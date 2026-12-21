/**
 * DB 파이프라인 원클릭 설치: 팀장이 버튼 한 번으로 고객 저장소에
 *   1) Actions 변수 CPLANE_API_URL · CPLANE_PROJECT · (선택) CP_RUNNER
 *   2) Actions 비밀 CPLANE_TOKEN (팀장 계정의 CI 전용 토큰을 새로 만들어 넣는다. 예전 자동 토큰은 폐기)
 *      · (넣었으면) DEV_DB_URL — 화면에서 받은 값을 저장하지 않고 저장소 공개 키로 봉인해 GitHub에만 보낸다
 *   3) 워크플로 파일 .github/workflows/control-plane-db.yml 을 새 브랜치에 넣고 PR을 연다
 *      (기본 브랜치는 보호 규칙상 PR·승인을 거쳐야 하므로 직접 넣지 않는다. 팀장이 PR을 머지하면 끝)
 * 를 넣는다. GitHub App에 권한이 모자라면 무엇을 켜야 하는지 알려 준다.
 */
import { existsSync, readFileSync } from "node:fs";
import { fileURLToPath } from "node:url";
import { and, eq, isNull } from "drizzle-orm";
import { z } from "zod";
import type { AuthService } from "../auth/auth.service.js";
import type { Db } from "../db/client.js";
import { apiTokens, projects, repoLinks } from "../db/schema.js";
import { GithubError, type GithubAppClient } from "../github/app-client.js";
import { type Actor, require } from "./access.js";
import { invalid, notFound } from "./errors.js";

export const WORKFLOW_PATH = ".github/workflows/control-plane-db.yml";
export const PIPELINE_BRANCH = "control-plane/db-pipeline";
export const CI_TOKEN_NAME = "ci-db (Control Plane 자동)";

/** App에 있어야 하는 권한 (설치 화면에서 수락해야 쓸 수 있다) */
export const PIPELINE_PERMISSIONS = "Contents·Pull requests·Workflows·Secrets·Variables (모두 Read and write)";

export function workflowTemplate(projectKey: string): string {
  const p = process.env.CP_DB_WORKFLOW_PATH ?? fileURLToPath(new URL("../../../../docs/db-pipeline-workflow.yml", import.meta.url));
  if (!existsSync(p)) throw notFound("워크플로 예시 파일이 없습니다");
  return readFileSync(p, "utf8").replaceAll("__PROJECT__", projectKey);
}

export const InstallBody = z.object({
  apiUrl: z
    .string()
    .trim()
    .url("Control Plane 주소가 올바르지 않습니다 (예: https://cp.example.com)")
    .refine((u) => /^https?:\/\//.test(u), "http(s) 주소여야 합니다")
    .transform((u) => u.replace(/\/+$/, "")),
  /** 비우면 저장소의 DEV_DB_URL 비밀을 그대로 둔다 */
  devDbUrl: z
    .string()
    .trim()
    .max(2000)
    .refine((u) => !/^sqlite:/i.test(u), "SQLite 파일은 GitHub Actions 에서 닿지 않습니다. 내 PC 에서 cplane db snapshot --url sqlite:… 로 올리세요")
    .refine((u) => u === "" || /^sqlite:/i.test(u) || /^(postgres(ql)?|mysql|mariadb):\/\//.test(u), "dev DB 주소는 postgres:// 또는 mysql:// 로 시작해야 합니다")
    .optional(),
  /** 자체 호스팅 러너 라벨. 빈 문자열이면 변수를 지워 GitHub 러너(ubuntu-latest)를 쓴다. 생략하면 그대로 */
  runner: z
    .string()
    .trim()
    .max(100)
    .regex(/^[A-Za-z0-9_.-]*$/, "러너 라벨은 영문·숫자·_.- 만")
    .optional(),
  /** CI 토큰을 새로 만들어 바꿔 넣는다 (없으면 어차피 만든다) */
  rotateToken: z.boolean().default(false),
});

type Step = { step: "variables" | "dev_db_url" | "ci_token" | "workflow"; ok: boolean; detail: string };

export class DbPipelineService {
  constructor(
    private readonly db: Db,
    private readonly gh: GithubAppClient | null,
    private readonly auth: AuthService,
  ) {}

  private async ctx(actor: Actor) {
    if (!this.gh) throw invalid("GitHub App이 설정되지 않았습니다 (설정 → GitHub App 만들기)");
    const [link] = await this.db.select().from(repoLinks).where(eq(repoLinks.projectId, actor.projectId));
    if (!link) throw invalid("먼저 설정 → GitHub 저장소에서 저장소를 연결하세요");
    const [p] = await this.db.select({ key: projects.key }).from(projects).where(eq(projects.id, actor.projectId));
    return { gh: this.gh, link, key: p!.key, ids: [link.installationId, link.repoId, link.fullName] as const };
  }

  /** GitHub 오류를 사람이 할 일로 */
  private why(e: unknown): string {
    if (e instanceof GithubError) {
      if (e.status === 422 && /not granted/i.test(e.message)) return `GitHub App에 권한이 없습니다. App 설정 → Permissions에서 ${PIPELINE_PERMISSIONS}를 켜고, 설치 화면에서 새 권한을 수락하세요`;
      if (e.status === 403) return `GitHub이 거부했습니다 (${e.message}). App 권한(${PIPELINE_PERMISSIONS})과 설치 수락을 확인하세요`;
      return `GitHub 오류 ${e.status}: ${e.message}`;
    }
    return (e as Error).message;
  }

  /** 지금 상태: 워크플로가 기본 브랜치에 있는지, PR, 변수, 비밀 이름 (값은 볼 수 없다) */
  async status(actor: Actor) {
    require(actor, "repo.manage");
    const { gh, link, key, ids } = await this.ctx(actor);
    const out: {
      repo: string;
      project: string;
      workflow: "installed" | "outdated" | "missing" | "unknown";
      pull: { number: number; url: string } | null;
      variables: Record<string, string> | null;
      secrets: string[] | null;
      ciToken: { createdAt: string; expiresAt: string; lastUsedAt: string | null } | null;
      problems: string[];
    } = { repo: link.fullName, project: key, workflow: "unknown", pull: null, variables: null, secrets: null, ciToken: null, problems: [] };
    const want = workflowTemplate(key);
    try {
      const f = await gh.fileAt(...ids, WORKFLOW_PATH, link.defaultBranch);
      out.workflow = !f ? "missing" : f.text === want ? "installed" : "outdated";
    } catch (e) {
      out.problems.push(`워크플로: ${this.why(e)}`);
    }
    try {
      out.pull = await gh.findPull(...ids, PIPELINE_BRANCH, link.defaultBranch);
    } catch {
      /* PR을 못 읽어도 나머지는 보여 준다 */
    }
    try {
      out.variables = await gh.variables(...ids);
    } catch (e) {
      out.problems.push(`변수: ${this.why(e)}`);
    }
    try {
      out.secrets = await gh.secretNames(...ids);
    } catch (e) {
      out.problems.push(`비밀: ${this.why(e)}`);
    }
    const [tok] = await this.db
      .select({ createdAt: apiTokens.createdAt, expiresAt: apiTokens.expiresAt, lastUsedAt: apiTokens.lastUsedAt })
      .from(apiTokens)
      .where(and(eq(apiTokens.userId, actor.userId), eq(apiTokens.name, `${CI_TOKEN_NAME} ${link.fullName}`), isNull(apiTokens.revokedAt)));
    if (tok) out.ciToken = { createdAt: tok.createdAt.toISOString(), expiresAt: tok.expiresAt.toISOString(), lastUsedAt: tok.lastUsedAt?.toISOString() ?? null };
    return out;
  }

  async install(actor: Actor, input: z.infer<typeof InstallBody>) {
    require(actor, "repo.manage");
    const { gh, link, key, ids } = await this.ctx(actor);
    const steps: Step[] = [];
    let pull: { number: number; url: string; created: boolean } | null = null;

    // 1) 변수
    try {
      await gh.putVariable(...ids, "CPLANE_API_URL", input.apiUrl);
      await gh.putVariable(...ids, "CPLANE_PROJECT", key);
      if (input.runner) await gh.putVariable(...ids, "CP_RUNNER", input.runner);
      else if (input.runner === "") await gh.deleteVariable(...ids, "CP_RUNNER");
      steps.push({ step: "variables", ok: true, detail: `CPLANE_API_URL=${input.apiUrl} · CPLANE_PROJECT=${key}${input.runner ? ` · CP_RUNNER=${input.runner}` : input.runner === "" ? " · CP_RUNNER 지움(GitHub 러너)" : ""}` });
    } catch (e) {
      steps.push({ step: "variables", ok: false, detail: this.why(e) });
    }

    // 2) DEV_DB_URL (받은 값은 저장하지 않는다)
    if (input.devDbUrl) {
      try {
        await gh.putSecret(...ids, "DEV_DB_URL", input.devDbUrl);
        steps.push({ step: "dev_db_url", ok: true, detail: "DEV_DB_URL 비밀을 넣었습니다 (Control Plane에는 저장하지 않음)" });
      } catch (e) {
        steps.push({ step: "dev_db_url", ok: false, detail: this.why(e) });
      }
    }

    // 3) CI 토큰: 없거나 바꾸라면 새로 만들어 넣고, 예전 자동 토큰은 폐기
    const tokenName = `${CI_TOKEN_NAME} ${link.fullName}`;
    const old = await this.db
      .select({ id: apiTokens.id })
      .from(apiTokens)
      .where(and(eq(apiTokens.userId, actor.userId), eq(apiTokens.name, tokenName), isNull(apiTokens.revokedAt)));
    let hasSecret = false;
    try {
      hasSecret = (await gh.secretNames(...ids)).includes("CPLANE_TOKEN");
    } catch {
      /* 권한이 없으면 아래 넣기에서 알려 준다 */
    }
    if (input.rotateToken || !hasSecret || !old.length) {
      const t = await this.auth.createApiToken(actor.userId, tokenName, 180);
      try {
        await gh.putSecret(...ids, "CPLANE_TOKEN", t.token);
        for (const o of old) await this.auth.revokeApiToken(actor.userId, { id: o.id }).catch(() => undefined);
        steps.push({ step: "ci_token", ok: true, detail: `CPLANE_TOKEN 비밀을 넣었습니다 (팀장 계정의 CI 전용 토큰, 180일${old.length ? ", 예전 자동 토큰 폐기" : ""})` });
      } catch (e) {
        await this.auth.revokeApiToken(actor.userId, { id: t.id }).catch(() => undefined);
        steps.push({ step: "ci_token", ok: false, detail: this.why(e) });
      }
    } else {
      steps.push({ step: "ci_token", ok: true, detail: "CPLANE_TOKEN 비밀이 이미 있습니다 (바꾸려면 '토큰 새로 만들기')" });
    }

    // 4) 워크플로: 새 브랜치에 넣고 PR
    try {
      const want = workflowTemplate(key);
      const cur = await gh.fileAt(...ids, WORKFLOW_PATH, link.defaultBranch);
      if (cur?.text === want) {
        steps.push({ step: "workflow", ok: true, detail: `${WORKFLOW_PATH} 가 이미 ${link.defaultBranch}에 있습니다` });
      } else {
        const base = await gh.branchSha(link.installationId, link.repoId, link.fullName, link.defaultBranch);
        await gh.createBranch(link.installationId, link.repoId, link.fullName, PIPELINE_BRANCH, base);
        const onBranch = await gh.fileAt(...ids, WORKFLOW_PATH, PIPELINE_BRANCH);
        if (onBranch?.text !== want)
          await gh.putFile(...ids, {
            path: WORKFLOW_PATH,
            branch: PIPELINE_BRANCH,
            message: cur ? "Control Plane DB 파이프라인 워크플로 갱신" : "Control Plane DB 파이프라인 워크플로 추가",
            text: want,
            ...(onBranch ? { sha: onBranch.sha } : {}),
          });
        pull = await gh.openPull(...ids, {
          head: PIPELINE_BRANCH,
          base: link.defaultBranch,
          title: cur ? "Control Plane DB 파이프라인 워크플로 갱신" : "Control Plane DB 파이프라인 추가",
          body: [
            "Control Plane이 만든 PR입니다. 머지하면 매일 03:17(한국 시간)과 마이그레이션 변경 시에:",
            "1. dev DB 구조(데이터 없음)를 Control Plane에 올리고 (ERD·드리프트 기준)",
            "2. 개인정보를 가린 덤프를 이 저장소의 Actions 아티팩트로만 3일 남깁니다.",
            "",
            "필요한 변수·비밀(CPLANE_API_URL, CPLANE_PROJECT, CPLANE_TOKEN, DEV_DB_URL)은 Control Plane이 넣었습니다.",
            "머지 뒤 Actions 탭에서 control-plane-db 를 Run workflow로 바로 돌려 볼 수 있습니다.",
          ].join("\n"),
        });
        steps.push({ step: "workflow", ok: true, detail: `PR #${pull.number}${pull.created ? "을 열었습니다" : "이 이미 열려 있습니다"}. 머지하면 설치가 끝납니다` });
      }
    } catch (e) {
      steps.push({ step: "workflow", ok: false, detail: this.why(e) });
    }
    return { ok: steps.every((s) => s.ok), steps, pull: pull && { number: pull.number, url: pull.url }, repo: link.fullName };
  }
}
