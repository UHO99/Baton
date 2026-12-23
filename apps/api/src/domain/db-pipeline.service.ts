/**
 * DB 파이프라인 원클릭 설치: 팀장이 버튼 한 번으로 고객 저장소에
 *   1) Actions 변수 BATON_API_URL · BATON_PROJECT · (선택) CP_RUNNER
 *   2) Actions 비밀 BATON_TOKEN (팀장 계정의 CI 전용 토큰을 새로 만들어 넣는다. 예전 자동 토큰은 폐기)
 *      · (넣었으면) DEV_DB_URL — 화면에서 받은 값을 저장하지 않고 저장소 공개 키로 봉인해 GitHub에만 보낸다
 *   3) 워크플로 파일 .github/workflows/control-plane-db.yml 을 새 브랜치에 넣고 PR을 연다
 *      (기본 브랜치는 보호 규칙상 PR·승인을 거쳐야 하므로 직접 넣지 않는다. 팀장이 PR을 머지하면 끝)
 * 를 넣는다. GitHub App에 권한이 모자라면 무엇을 켜야 하는지 알려 준다.
 *
 * GitLab 저장소면 (액세스 토큰으로):
 *   1) CI/CD 변수 BATON_API_URL · BATON_PROJECT · (선택) CP_RUNNER(러너 태그)
 *   2) 가림·보호 변수 BATON_TOKEN · (넣었으면) DEV_DB_URL
 *   3) 파이프라인 일정 "Baton DB" (매일 03:17 한국 시간, CP_DB_PIPELINE=1)
 *   4) .gitlab/control-plane-db.yml 과 .gitlab-ci.yml 의 include 를 새 브랜치에 넣고 MR
 *
 * Azure DevOps 저장소면 (PAT 로):
 *   1) .azuredevops/control-plane-db.yml (일정·마이그레이션 push 트리거·에이전트 풀이 든 파일) 을 새 브랜치에 넣고 PR
 *   2) 그 파일이 기본 브랜치에 들어오면 "\Baton" 폴더에 파이프라인으로 등록
 *   3) 그 파이프라인의 변수 BATON_API_URL · BATON_PROJECT · CP_RUNNER, 비밀 변수 BATON_TOKEN · (넣었으면) DEV_DB_URL
 *   Azure Pipelines 는 파일이 기본 브랜치에 있어야 등록할 수 있어서, PR 을 머지한 뒤 설치를 한 번 더 누른다.
 *
 * Bitbucket 저장소면 (액세스 토큰·API 토큰으로):
 *   1) 저장소 변수 BATON_API_URL · BATON_PROJECT, Secured 변수 BATON_TOKEN · (넣었으면) DEV_DB_URL
 *   2) bitbucket-pipelines.yml 의 pipelines: 아래에 DB 묶음(custom: control-plane-db + 기본 브랜치 마이그레이션 push)을 넣어 PR
 *      (파이프라인 파일이 그 하나뿐이다. 남이 만든 파일이면 구조를 몰라 손대지 않고 넣을 묶음을 알려 준다)
 *   3) 묶음이 기본 브랜치에 들어오면 Pipelines 를 켜고 일정(매일 03:17 한국 시간)을 만든다. 그래서 PR 을 머지한 뒤 설치를 한 번 더 누른다.
 */
import { existsSync, readFileSync } from "node:fs";
import { fileURLToPath } from "node:url";
import { and, eq, inArray, isNull } from "drizzle-orm";
import { z } from "zod";
import type { AuthService } from "../auth/auth.service.js";
import type { Db } from "../db/client.js";
import { BB_DB_PIPELINE, bitbucketDbBlock, bitbucketDbFile, GITLAB_DB_FILE, GITLAB_DB_INCLUDE, isKitFile, withDbInclude } from "@cp/kit";
import { apiTokens, azureLinks, bitbucketLinks, gitlabLinks, projects, repoLinks } from "../db/schema.js";
import { GithubError, type GithubAppClient } from "../github/app-client.js";
import { AzureError, type AzBuildDefinition } from "../repo/azure-client.js";
import { BitbucketError } from "../repo/bitbucket-client.js";
import { GitlabError } from "../repo/gitlab-client.js";
import { azureClientOf, azureHost, bitbucketClientOf, bitbucketHost, gitlabClientOf, gitlabHost } from "../repo/host.js";
import { PIPELINE_FOLDER } from "./azure.service.js";
import { type Actor, require } from "./access.js";
import { invalid, notFound } from "./errors.js";

export const WORKFLOW_PATH = ".github/workflows/control-plane-db.yml";
export const PIPELINE_BRANCH = "control-plane/db-pipeline";
export const CI_TOKEN_NAME = "ci-db (Baton 자동)";
/** 이름을 Baton 으로 바꾸기 전에 만든 CI 토큰 (찾아서 폐기·이어 쓰기에만) */
const LEGACY_CI_TOKEN_NAME = "ci-db (Control Plane 자동)";
/** 그 저장소의 CI 토큰 이름들 (새 이름, 예전 이름) */
const ciTokenNames = (repo: string) => [`${CI_TOKEN_NAME} ${repo}`, `${LEGACY_CI_TOKEN_NAME} ${repo}`];

/** App에 있어야 하는 권한 (설치 화면에서 수락해야 쓸 수 있다) */
export const PIPELINE_PERMISSIONS = "Contents·Pull requests·Workflows·Secrets·Variables (모두 Read and write)";

export function workflowTemplate(projectKey: string, host: "github" | "gitlab" = "github"): string {
  const p =
    host === "gitlab"
      ? (process.env.CP_DB_GITLAB_PATH ?? fileURLToPath(new URL("../../../../docs/db-pipeline-gitlab.yml", import.meta.url)))
      : (process.env.CP_DB_WORKFLOW_PATH ?? fileURLToPath(new URL("../../../../docs/db-pipeline-workflow.yml", import.meta.url)));
  if (!existsSync(p)) throw notFound("워크플로 예시 파일이 없습니다");
  return readFileSync(p, "utf8").replaceAll("__PROJECT__", projectKey);
}

/** Azure DevOps: 파이프라인 파일. 에이전트 풀은 변수로 고를 수 없어 파일에 적는다 */
export const AZURE_DB_FILE = ".azuredevops/control-plane-db.yml";
export function azureDbTemplate(projectKey: string, branch: string, runner: string): string {
  const p = process.env.CP_DB_AZURE_PATH ?? fileURLToPath(new URL("../../../../docs/db-pipeline-azure.yml", import.meta.url));
  if (!existsSync(p)) throw notFound("파이프라인 예시 파일이 없습니다");
  return readFileSync(p, "utf8")
    .replaceAll("__PROJECT__", projectKey)
    .replaceAll("__BRANCH__", branch)
    .replace("__POOL__", runner ? `  name: ${runner}` : "  vmImage: ubuntu-latest");
}
/** Bitbucket: bitbucket-pipelines.yml 에 넣을 DB 묶음. 자체 러너는 변수로 고를 수 없어 runs-on 으로 적는다 */
export const BB_PIPELINES_FILE = "bitbucket-pipelines.yml";
/** UTC 18:17 = 한국 03:17. Bitbucket 일정은 초까지 7칸 cron */
export const BB_DB_CRON = "0 17 18 * * ? *";
export function bitbucketDbTemplate(branch: string, runner: string): string {
  const p = process.env.CP_DB_BITBUCKET_PATH ?? fileURLToPath(new URL("../../../../docs/db-pipeline-bitbucket.yml", import.meta.url));
  if (!existsSync(p)) throw notFound("파이프라인 예시 파일이 없습니다");
  const text = readFileSync(p, "utf8")
    .replace(/\r\n/g, "\n")
    .replaceAll("__BRANCH__", JSON.stringify(branch))
    .replace(/^__RUNS_ON__\n/m, runner ? `          runs-on:\n            - self.hosted\n            - linux\n            - ${runner}\n` : "");
  const block = bitbucketDbBlock(text);
  if (!block) throw notFound("파이프라인 예시 파일에 DB 묶음이 없습니다");
  return block;
}
/** 묶음에 적힌 자체 러너 라벨 (Bitbucket 러너면 "", 묶음이 없으면 null) */
const bbRunnerOf = (block: string | null) => (block === null ? null : (/runs-on:\n\s+- self\.hosted\n\s+- linux\n\s+- (.+)/.exec(block)?.[1]?.trim() ?? ""));

/** 파이프라인 파일에 적힌 자체 에이전트 풀 (Microsoft 호스팅이면 "") */
const poolOf = (yml: string | null) => (yml ? (/^pool:\r?\n {2}name: (.+)$/m.exec(yml)?.[1]?.trim() ?? "") : null);

export const SCHEDULE_NAME = "Baton DB";
/** 이름을 바꾸기 전에 만든 일정도 «이미 있음»으로 본다 */
const isOurSchedule = (description: string) => description === SCHEDULE_NAME || description === "Control Plane DB";
/** 비밀로 넣는 변수 (가림·보호) */
const SECRET_KEYS = ["BATON_TOKEN", "DEV_DB_URL"];

export const InstallBody = z.object({
  apiUrl: z
    .string()
    .trim()
    .url("Baton 주소가 올바르지 않습니다 (예: https://cp.example.com)")
    .refine((u) => /^https?:\/\//.test(u), "http(s) 주소여야 합니다")
    .transform((u) => u.replace(/\/+$/, "")),
  /** 비우면 저장소의 DEV_DB_URL 비밀을 그대로 둔다 */
  devDbUrl: z
    .string()
    .trim()
    .max(2000)
    .refine((u) => !/^sqlite:/i.test(u), "SQLite 파일은 CI(GitHub Actions·GitLab CI) 에서 닿지 않습니다. 내 PC 에서 baton db snapshot --url sqlite:… 로 올리세요")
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

/** pending: 아직 할 수 없어 다음 설치 때 하는 단계 (Azure DevOps: PR 머지 뒤) */
type Step = { step: "variables" | "dev_db_url" | "ci_token" | "schedule" | "workflow" | "pipeline"; ok: boolean; pending?: boolean; detail: string };
type Status = {
  host: "github" | "gitlab" | "azure" | "bitbucket";
  repo: string;
  project: string;
  workflow: "installed" | "outdated" | "missing" | "unknown";
  pull: { number: number; url: string } | null;
  variables: Record<string, string> | null;
  secrets: string[] | null;
  ciToken: { createdAt: string; expiresAt: string; lastUsedAt: string | null } | null;
  /** GitLab·Bitbucket: 파이프라인 일정 · Azure DevOps: 파이프라인 파일의 schedules */
  schedule?: { cron: string; timezone: string; nextRunAt: string | null; active: boolean } | null;
  /** Azure DevOps: 등록한 파이프라인 */
  pipeline?: { id: number; name: string; url: string } | null;
  /** 지금 쓰는 자체 러너·에이전트 풀 ("" 면 호스팅) */
  runner?: string;
  problems: string[];
};

export class DbPipelineService {
  constructor(
    private readonly db: Db,
    private readonly gh: GithubAppClient | null,
    private readonly auth: AuthService,
  ) {}

  private async gitlabLink(actor: Actor) {
    const [gl] = await this.db.select().from(gitlabLinks).where(eq(gitlabLinks.projectId, actor.projectId));
    return gl ?? null;
  }

  private async azureLink(actor: Actor) {
    const [az] = await this.db.select().from(azureLinks).where(eq(azureLinks.projectId, actor.projectId));
    return az ?? null;
  }

  private async bitbucketLink(actor: Actor) {
    const [bb] = await this.db.select().from(bitbucketLinks).where(eq(bitbucketLinks.projectId, actor.projectId));
    return bb ?? null;
  }

  private async ctx(actor: Actor) {
    const [link] = await this.db.select().from(repoLinks).where(eq(repoLinks.projectId, actor.projectId));
    if (!link) throw invalid("먼저 설정 → 저장소에서 GitHub·GitLab·Azure DevOps·Bitbucket 저장소를 연결하세요");
    if (!this.gh) throw invalid("GitHub App이 설정되지 않았습니다 (설정 → GitHub App 만들기)");
    const [p] = await this.db.select({ key: projects.key }).from(projects).where(eq(projects.id, actor.projectId));
    return { gh: this.gh, link, key: p!.key, ids: [link.installationId, link.repoId, link.fullName] as const };
  }

  /** GitHub 오류를 사람이 할 일로 */
  private why(e: unknown): string {
    if (e instanceof BitbucketError) {
      if (e.status === 401 || e.status === 403)
        return `Bitbucket 이 거부했습니다 (${e.message}). 토큰에 저장소 쓰기·PR 쓰기와 Pipelines(변수·일정) 쓰기 권한이 있고, 토큰 주인이 저장소 관리자인지 확인하세요`;
      return `Bitbucket 오류 ${e.status}: ${e.message}`;
    }
    if (e instanceof AzureError) {
      if (e.status === 401 || e.status === 403)
        return `Azure DevOps 가 거부했습니다 (${e.message}). 토큰 범위에 Code (Read & write) 와 Build (Read & execute) 가 있고, 토큰 주인이 이 프로젝트의 파이프라인을 만들고 고칠 수 있는지(프로젝트 관리자 등) 확인하세요`;
      return `Azure DevOps 오류 ${e.status}: ${e.message}`;
    }
    if (e instanceof GitlabError) {
      if (e.status === 401 || e.status === 403) return `GitLab 이 거부했습니다 (${e.message}). 액세스 토큰의 역할이 Maintainer 이상이고 범위가 api 인지 확인하세요 (CI/CD 변수·파이프라인 일정은 Maintainer 가 필요합니다)`;
      return `GitLab 오류 ${e.status}: ${e.message}`;
    }
    if (e instanceof GithubError) {
      if (e.status === 422 && /not granted/i.test(e.message)) return `GitHub App에 권한이 없습니다. App 설정 → Permissions에서 ${PIPELINE_PERMISSIONS}를 켜고, 설치 화면에서 새 권한을 수락하세요`;
      if (e.status === 403) return `GitHub이 거부했습니다 (${e.message}). App 권한(${PIPELINE_PERMISSIONS})과 설치 수락을 확인하세요`;
      return `GitHub 오류 ${e.status}: ${e.message}`;
    }
    return (e as Error).message;
  }

  /** 지금 상태: 워크플로가 기본 브랜치에 있는지, PR, 변수, 비밀 이름 (값은 볼 수 없다) */
  async status(actor: Actor): Promise<Status> {
    require(actor, "repo.manage");
    const gl = await this.gitlabLink(actor);
    if (gl) return this.statusGitlab(actor, gl);
    const az = await this.azureLink(actor);
    if (az) return this.statusAzure(actor, az);
    const bb = await this.bitbucketLink(actor);
    if (bb) return this.statusBitbucket(actor, bb);
    const { gh, link, key, ids } = await this.ctx(actor);
    const out: Status = { host: "github", repo: link.fullName, project: key, workflow: "unknown", pull: null, variables: null, secrets: null, ciToken: null, problems: [] };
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
    out.ciToken = await this.ciTokenInfo(actor, link.fullName);
    return out;
  }

  private async ciTokenInfo(actor: Actor, repo: string) {
    const [tok] = await this.db
      .select({ createdAt: apiTokens.createdAt, expiresAt: apiTokens.expiresAt, lastUsedAt: apiTokens.lastUsedAt })
      .from(apiTokens)
      .where(and(eq(apiTokens.userId, actor.userId), inArray(apiTokens.name, ciTokenNames(repo)), isNull(apiTokens.revokedAt)));
    return tok ? { createdAt: tok.createdAt.toISOString(), expiresAt: tok.expiresAt.toISOString(), lastUsedAt: tok.lastUsedAt?.toISOString() ?? null } : null;
  }

  private async projectKey(actor: Actor) {
    const [p] = await this.db.select({ key: projects.key }).from(projects).where(eq(projects.id, actor.projectId));
    return p!.key;
  }

  /** GitLab: .gitlab-ci.yml 이 DB 파이프라인 파일을 불러오는지 */
  private static includes(ci: string | null) {
    return !!ci && new RegExp(`^\\s*-\\s*(local:\\s*)?["']?/?${GITLAB_DB_FILE.replace(/[.]/g, "\\.")}["']?\\s*$`, "m").test(ci);
  }

  private async statusGitlab(actor: Actor, link: typeof gitlabLinks.$inferSelect): Promise<Status> {
    const gl = gitlabClientOf(link);
    const pid = link.glProjectId;
    const key = await this.projectKey(actor);
    const out: Status = { host: "gitlab", repo: link.fullName, project: key, workflow: "unknown", pull: null, variables: null, secrets: null, ciToken: null, schedule: null, problems: [] };
    try {
      const [f, ci] = await Promise.all([gl.fileAt(pid, GITLAB_DB_FILE, link.defaultBranch), gl.fileAt(pid, ".gitlab-ci.yml", link.defaultBranch)]);
      out.workflow = !f ? "missing" : f === workflowTemplate(key, "gitlab") && DbPipelineService.includes(ci) ? "installed" : "outdated";
      if (f && !DbPipelineService.includes(ci)) out.problems.push(`.gitlab-ci.yml 이 ${GITLAB_DB_FILE} 를 불러오지 않습니다 (include 가 필요합니다)`);
    } catch (e) {
      out.problems.push(`파이프라인 파일: ${this.why(e)}`);
    }
    try {
      out.pull = await gitlabHost(link, gl).findPull(PIPELINE_BRANCH, link.defaultBranch);
    } catch {
      /* MR 을 못 읽어도 나머지는 보여 준다 */
    }
    try {
      const vars = await gl.variables(pid);
      out.variables = Object.fromEntries(vars.filter((v) => !SECRET_KEYS.includes(v.key) && v.value !== null).map((v) => [v.key, v.value!]));
      out.secrets = vars.filter((v) => SECRET_KEYS.includes(v.key)).map((v) => v.key);
      const plain = vars.filter((v) => SECRET_KEYS.includes(v.key) && !v.masked).map((v) => v.key);
      if (plain.length) out.problems.push(`${plain.join("·")} 가 가려지지 않았습니다 (이 GitLab 이 그 값을 가리지 못함). 작업 기록에 나오지 않게 baton 은 값을 출력하지 않습니다`);
    } catch (e) {
      out.problems.push(`변수: ${this.why(e)}`);
    }
    try {
      const s = (await gl.schedules(pid)).find((x) => isOurSchedule(x.description));
      out.schedule = s ? { cron: s.cron, timezone: s.cron_timezone, nextRunAt: s.next_run_at, active: s.active } : null;
    } catch (e) {
      out.problems.push(`파이프라인 일정: ${this.why(e)}`);
    }
    out.ciToken = await this.ciTokenInfo(actor, link.fullName);
    return out;
  }

  private async installGitlab(actor: Actor, link: typeof gitlabLinks.$inferSelect, input: z.infer<typeof InstallBody>) {
    const gl = gitlabClientOf(link);
    const host = gitlabHost(link, gl);
    const pid = link.glProjectId;
    const key = await this.projectKey(actor);
    const steps: Step[] = [];
    let pull: { number: number; url: string; created: boolean } | null = null;

    // 1) 변수
    try {
      await gl.putVariable(pid, "BATON_API_URL", input.apiUrl);
      await gl.putVariable(pid, "BATON_PROJECT", key);
      if (input.runner) await gl.putVariable(pid, "CP_RUNNER", input.runner);
      else if (input.runner === "") await gl.deleteVariable(pid, "CP_RUNNER");
      steps.push({ step: "variables", ok: true, detail: `BATON_API_URL=${input.apiUrl} · BATON_PROJECT=${key}${input.runner ? ` · CP_RUNNER=${input.runner}` : input.runner === "" ? " · CP_RUNNER 지움(GitLab 러너)" : ""}` });
    } catch (e) {
      steps.push({ step: "variables", ok: false, detail: this.why(e) });
    }
    const maskNote = (m: { masked: boolean }) => (m.masked ? "가림·보호 변수" : "보호 변수. 이 GitLab 이 값을 가리지 못해 가림은 못 켬");

    // 2) DEV_DB_URL (받은 값은 저장하지 않는다)
    if (input.devDbUrl) {
      try {
        const m = await gl.putVariable(pid, "DEV_DB_URL", input.devDbUrl, { secret: true });
        steps.push({ step: "dev_db_url", ok: true, detail: `DEV_DB_URL 을 넣었습니다 (${maskNote(m)}, Baton에는 저장하지 않음)` });
      } catch (e) {
        steps.push({ step: "dev_db_url", ok: false, detail: this.why(e) });
      }
    }

    // 3) CI 토큰
    const tokenName = `${CI_TOKEN_NAME} ${link.fullName}`;
    const old = await this.db
      .select({ id: apiTokens.id })
      .from(apiTokens)
      .where(and(eq(apiTokens.userId, actor.userId), inArray(apiTokens.name, ciTokenNames(link.fullName)), isNull(apiTokens.revokedAt)));
    let hasSecret = false;
    try {
      hasSecret = (await gl.variables(pid)).some((v) => v.key === "BATON_TOKEN");
    } catch {
      /* 권한이 없으면 아래 넣기에서 알려 준다 */
    }
    if (input.rotateToken || !hasSecret || !old.length) {
      const t = await this.auth.createApiToken(actor.userId, tokenName, 180);
      try {
        const m = await gl.putVariable(pid, "BATON_TOKEN", t.token, { secret: true });
        for (const o of old) await this.auth.revokeApiToken(actor.userId, { id: o.id }).catch(() => undefined);
        steps.push({ step: "ci_token", ok: true, detail: `BATON_TOKEN 을 넣었습니다 (팀장 계정의 CI 전용 토큰, 180일, ${maskNote(m)}${old.length ? ", 예전 자동 토큰 폐기" : ""})` });
      } catch (e) {
        await this.auth.revokeApiToken(actor.userId, { id: t.id }).catch(() => undefined);
        steps.push({ step: "ci_token", ok: false, detail: this.why(e) });
      }
    } else {
      steps.push({ step: "ci_token", ok: true, detail: "BATON_TOKEN 이 이미 있습니다 (바꾸려면 '토큰 새로 만들기')" });
    }

    // 4) 파이프라인 일정
    try {
      const s = (await gl.schedules(pid)).find((x) => isOurSchedule(x.description));
      if (s) steps.push({ step: "schedule", ok: true, detail: `"${SCHEDULE_NAME}" 일정이 이미 있습니다 (${s.cron} ${s.cron_timezone})` });
      else {
        await gl.createSchedule(pid, { description: SCHEDULE_NAME, ref: link.defaultBranch, cron: "17 3 * * *", timezone: "Asia/Seoul", variables: { CP_DB_PIPELINE: "1" } });
        steps.push({ step: "schedule", ok: true, detail: `"${SCHEDULE_NAME}" 일정을 만들었습니다 (매일 03:17 한국 시간, ${link.defaultBranch})` });
      }
    } catch (e) {
      steps.push({ step: "schedule", ok: false, detail: this.why(e) });
    }

    // 5) 파이프라인 파일과 include: 새 브랜치에 넣고 MR
    try {
      const want = workflowTemplate(key, "gitlab");
      const [cur, ci] = await Promise.all([gl.fileAt(pid, GITLAB_DB_FILE, link.defaultBranch), gl.fileAt(pid, ".gitlab-ci.yml", link.defaultBranch)]);
      const included = DbPipelineService.includes(ci);
      // include 를 붙일 수 없는 .gitlab-ci.yml (이미 include: 가 있음) 은 손대지 않고 알린다
      const manualInclude = !included && ci !== null && /^include\s*:/m.test(ci);
      const nextCi = included || manualInclude ? null : ci === null ? GITLAB_DB_INCLUDE : withDbInclude(ci);
      const blocked = ci !== null && !isKitFile(ci) && /^workflow\s*:/m.test(ci) && !/schedule/.test(ci);
      if (cur === want && !nextCi) {
        steps.push({
          step: "workflow",
          ok: !manualInclude,
          detail: manualInclude ? `${GITLAB_DB_FILE} 는 있지만 .gitlab-ci.yml 의 include: 아래에 "- local: ${GITLAB_DB_FILE}" 를 직접 더해야 합니다` : `${GITLAB_DB_FILE} 가 이미 ${link.defaultBranch}에 있습니다`,
        });
      } else {
        const base = await host.branchSha(link.defaultBranch);
        await host.createBranch(PIPELINE_BRANCH, base);
        const head = await host.branchSha(PIPELINE_BRANCH);
        const [onBranch, ciOnBranch] = await Promise.all([gl.fileAt(pid, GITLAB_DB_FILE, PIPELINE_BRANCH), gl.fileAt(pid, ".gitlab-ci.yml", PIPELINE_BRANCH)]);
        const changes = [
          ...(onBranch !== want ? [{ path: GITLAB_DB_FILE, contentBase64: Buffer.from(want).toString("base64") }] : []),
          ...(nextCi && !DbPipelineService.includes(ciOnBranch) ? [{ path: ".gitlab-ci.yml", contentBase64: Buffer.from(ciOnBranch === null ? GITLAB_DB_INCLUDE : withDbInclude(ciOnBranch)).toString("base64") }] : []),
        ];
        if (changes.length)
          await host.commitChanges({
            branch: PIPELINE_BRANCH,
            baseSha: head,
            base: await host.treeOf(head),
            message: cur ? "Baton DB 파이프라인 갱신" : "Baton DB 파이프라인 추가",
            author: { name: "Baton", email: "baton@users.noreply.gitlab.com" },
            changes,
          });
        pull = await host.openPull({
          head: PIPELINE_BRANCH,
          base: link.defaultBranch,
          title: cur ? "Baton DB 파이프라인 갱신" : "Baton DB 파이프라인 추가",
          body: [
            "Baton이 만든 MR입니다. 머지하면 매일 03:17(한국 시간, 파이프라인 일정)과 기본 브랜치의 마이그레이션 변경 때:",
            "1. dev DB 구조(데이터 없음)를 Baton에 올리고 (ERD·드리프트 기준)",
            "2. 개인정보를 가린 덤프를 이 프로젝트의 작업 아티팩트로만 3일 남깁니다 (Developer 이상만 받음).",
            "",
            "필요한 CI/CD 변수(BATON_API_URL, BATON_PROJECT, BATON_TOKEN, DEV_DB_URL)와 파이프라인 일정은 Baton이 넣었습니다.",
            "BATON_TOKEN·DEV_DB_URL 은 보호 변수라 보호된 브랜치(기본 브랜치)의 파이프라인에서만 보입니다.",
            `머지 뒤 Build → Pipeline schedules 에서 "${SCHEDULE_NAME}" 의 ▶ 로 바로 돌려 볼 수 있습니다.`,
            ...(manualInclude ? ["", `⚠ .gitlab-ci.yml 에 이미 include: 가 있어 손대지 않았습니다. 그 아래에 \`- local: ${GITLAB_DB_FILE}\` 를 더해 주세요.`] : []),
            ...(blocked ? ["", "⚠ .gitlab-ci.yml 의 workflow:rules 가 일정(schedule) 파이프라인을 막을 수 있습니다. `$CI_PIPELINE_SOURCE == \"schedule\"` 을 허용해 주세요."] : []),
          ].join("\n"),
        });
        steps.push({
          step: "workflow",
          ok: !manualInclude,
          detail: `MR !${pull.number}${pull.created ? "을 열었습니다" : "이 이미 열려 있습니다"}. ${manualInclude ? `.gitlab-ci.yml 의 include: 아래에 "- local: ${GITLAB_DB_FILE}" 를 직접 더한 뒤 머지하세요` : "머지하면 설치가 끝납니다"}${blocked ? ". .gitlab-ci.yml 의 workflow:rules 가 일정 파이프라인을 막지 않는지 확인하세요" : ""}`,
        });
      }
    } catch (e) {
      steps.push({ step: "workflow", ok: false, detail: this.why(e) });
    }
    return { ok: steps.every((s) => s.ok), steps, pull: pull && { number: pull.number, url: pull.url }, repo: link.fullName };
  }

  /** Azure DevOps: 등록한 DB 파이프라인과 그 정의 (없으면 null) */
  private static async azurePipeline(az: ReturnType<typeof azureClientOf>, link: typeof azureLinks.$inferSelect) {
    const name = `${link.repoName} - Baton DB`;
    const found = (await az.pipelines(link.adoProjectId)).find((x) => x.name === name);
    return { name, found: found ?? null, def: found ? await az.buildDefinition(link.adoProjectId, found.id) : null };
  }

  private static pipelineUrl(link: typeof azureLinks.$inferSelect, id: number) {
    return `${link.baseUrl}/${encodeURIComponent(link.adoProject)}/_build?definitionId=${id}`;
  }

  private async statusAzure(actor: Actor, link: typeof azureLinks.$inferSelect): Promise<Status> {
    const az = azureClientOf(link);
    const key = await this.projectKey(actor);
    const out: Status = { host: "azure", repo: link.fullName, project: key, workflow: "unknown", pull: null, variables: null, secrets: null, ciToken: null, schedule: null, pipeline: null, problems: [] };
    let file: string | null = null;
    let def: AzBuildDefinition | null = null;
    try {
      const pl = await DbPipelineService.azurePipeline(az, link);
      def = pl.def;
      if (pl.found) out.pipeline = { id: pl.found.id, name: pl.found.name, url: DbPipelineService.pipelineUrl(link, pl.found.id) };
      const vars = def?.variables ?? null;
      if (vars) {
        out.variables = Object.fromEntries(Object.entries(vars).filter(([k, v]) => !SECRET_KEYS.includes(k) && !v.isSecret && v.value !== null).map(([k, v]) => [k, v.value!]));
        out.secrets = Object.keys(vars).filter((k) => SECRET_KEYS.includes(k));
        const plain = SECRET_KEYS.filter((k) => vars[k] && !vars[k]!.isSecret);
        if (plain.length) out.problems.push(`${plain.join("·")} 가 비밀 변수가 아닙니다. 파이프라인 → Edit → Variables 에서 "Keep this value secret" 을 켜세요`);
      }
    } catch (e) {
      out.problems.push(`파이프라인: ${this.why(e)}`);
    }
    try {
      file = await az.fileAt(link.adoProjectId, link.repoId, AZURE_DB_FILE, link.defaultBranch);
      out.runner = def?.variables?.CP_RUNNER?.value ?? poolOf(file) ?? "";
      out.workflow = file === null ? "missing" : file === azureDbTemplate(key, link.defaultBranch, out.runner) ? "installed" : "outdated";
    } catch (e) {
      out.problems.push(`파이프라인 파일: ${this.why(e)}`);
    }
    try {
      out.pull = await azureHost(link, az).findPull(PIPELINE_BRANCH, link.defaultBranch);
    } catch {
      /* PR 을 못 읽어도 나머지는 보여 준다 */
    }
    if (file !== null) out.schedule = { cron: "17 18 * * *", timezone: "UTC, 한국 03:17", nextRunAt: null, active: !!out.pipeline };
    if (file !== null && !out.pipeline && !out.problems.length) out.problems.push(`${AZURE_DB_FILE} 는 ${link.defaultBranch}에 있지만 파이프라인으로 등록되지 않았습니다. 설치를 한 번 더 누르세요`);
    out.ciToken = await this.ciTokenInfo(actor, link.fullName);
    return out;
  }

  private async installAzure(actor: Actor, link: typeof azureLinks.$inferSelect, input: z.infer<typeof InstallBody>) {
    const az = azureClientOf(link);
    const host = azureHost(link, az);
    const p = link.adoProjectId;
    const key = await this.projectKey(actor);
    const steps: Step[] = [];
    let pull: { number: number; url: string; created: boolean } | null = null;

    // 지금 상태: 기본 브랜치의 파일, 등록한 파이프라인
    let cur: string | null;
    let pl: Awaited<ReturnType<typeof DbPipelineService.azurePipeline>>;
    try {
      [cur, pl] = await Promise.all([az.fileAt(p, link.repoId, AZURE_DB_FILE, link.defaultBranch), DbPipelineService.azurePipeline(az, link)]);
    } catch (e) {
      return { ok: false, steps: [{ step: "workflow" as const, ok: false, detail: this.why(e) }], pull: null, repo: link.fullName };
    }
    const runner = input.runner ?? pl.def?.variables?.CP_RUNNER?.value ?? poolOf(cur) ?? "";
    const want = azureDbTemplate(key, link.defaultBranch, runner);

    // 1) 파이프라인 파일: 새 브랜치에 넣고 PR (풀을 바꿨으면 파일도 바뀐다)
    try {
      if (cur === want) steps.push({ step: "workflow", ok: true, detail: `${AZURE_DB_FILE} 가 이미 ${link.defaultBranch}에 있습니다` });
      else {
        const base = await host.branchSha(link.defaultBranch);
        await host.createBranch(PIPELINE_BRANCH, base);
        const head = await host.branchSha(PIPELINE_BRANCH);
        if ((await az.fileAt(p, link.repoId, AZURE_DB_FILE, PIPELINE_BRANCH)) !== want)
          await host.commitChanges({
            branch: PIPELINE_BRANCH,
            baseSha: head,
            base: await host.treeOf(head),
            message: cur ? "Baton DB 파이프라인 갱신" : "Baton DB 파이프라인 추가",
            author: { name: "Baton", email: "baton@users.noreply.dev.azure.com" },
            changes: [{ path: AZURE_DB_FILE, contentBase64: Buffer.from(want).toString("base64") }],
          });
        pull = await host.openPull({
          head: PIPELINE_BRANCH,
          base: link.defaultBranch,
          title: cur ? "Baton DB 파이프라인 갱신" : "Baton DB 파이프라인 추가",
          body: [
            "Baton이 만든 PR입니다. 머지하면 매일 03:17(한국 시간)과 기본 브랜치의 마이그레이션 변경 때:",
            "1. dev DB 구조(데이터 없음)를 Baton에 올리고 (ERD·드리프트 기준)",
            "2. 개인정보를 가린 덤프를 그 실행의 아티팩트로만 남깁니다.",
            "",
            `머지한 뒤 Baton 설정 → DB → "설치"를 한 번 더 누르면 "${PIPELINE_FOLDER}" 폴더에 파이프라인을 등록하고 변수(BATON_API_URL, BATON_PROJECT)와 비밀 변수(BATON_TOKEN, DEV_DB_URL)를 넣습니다.`,
            runner ? `에이전트 풀: ${runner} (자체 에이전트)` : "에이전트: Microsoft 호스팅 ubuntu-latest",
          ].join("\n"),
        });
        steps.push({ step: "workflow", ok: true, detail: `PR #${pull.number}${pull.created ? "을 열었습니다" : "이 이미 열려 있습니다"}. 머지한 뒤 설치를 한 번 더 누르세요` });
      }
    } catch (e) {
      steps.push({ step: "workflow", ok: false, detail: this.why(e) });
    }

    // 2) 파이프라인 등록 (파일이 기본 브랜치에 있어야 한다)
    let def = pl.def;
    if (pl.found) steps.push({ step: "pipeline", ok: true, detail: `"${pl.name}" 파이프라인이 이미 있습니다` });
    else if (cur === null) {
      steps.push({ step: "pipeline", ok: true, pending: true, detail: `PR 을 머지한 뒤 설치를 한 번 더 누르면 "${pl.name}" 파이프라인을 등록합니다` });
    } else {
      try {
        const made = await az.createPipeline(p, { name: pl.name, folder: PIPELINE_FOLDER, path: `/${AZURE_DB_FILE}`, repoId: link.repoId, repoName: link.repoName });
        def = await az.buildDefinition(p, made.id);
        steps.push({ step: "pipeline", ok: true, detail: `"${PIPELINE_FOLDER}" 폴더에 "${pl.name}" 파이프라인을 등록했습니다` });
      } catch (e) {
        steps.push({ step: "pipeline", ok: false, detail: this.why(e) });
      }
    }

    // 3) 변수·비밀 변수 (파이프라인이 있어야 넣을 곳이 있다). 받은 dev DB 주소는 저장하지 않는다
    if (!def) {
      const wait = "파이프라인을 등록한 뒤 넣습니다";
      steps.push({ step: "variables", ok: true, pending: true, detail: wait });
      if (input.devDbUrl) steps.push({ step: "dev_db_url", ok: true, pending: true, detail: `${wait}. 넣지 않았으니 그때 dev DB 주소를 다시 넣어 주세요` });
      steps.push({ step: "ci_token", ok: true, pending: true, detail: wait });
    } else {
      const tokenName = `${CI_TOKEN_NAME} ${link.fullName}`;
      const old = await this.db
        .select({ id: apiTokens.id })
        .from(apiTokens)
        .where(and(eq(apiTokens.userId, actor.userId), inArray(apiTokens.name, ciTokenNames(link.fullName)), isNull(apiTokens.revokedAt)));
      const vars = { ...(def.variables ?? {}) };
      const fresh = input.rotateToken || !vars.BATON_TOKEN || !old.length ? await this.auth.createApiToken(actor.userId, tokenName, 180) : null;
      vars.BATON_API_URL = { value: input.apiUrl, allowOverride: false };
      vars.BATON_PROJECT = { value: key, allowOverride: false };
      if (runner) vars.CP_RUNNER = { value: runner, allowOverride: false };
      else delete vars.CP_RUNNER;
      if (input.devDbUrl) vars.DEV_DB_URL = { value: input.devDbUrl, isSecret: true, allowOverride: false };
      if (fresh) vars.BATON_TOKEN = { value: fresh.token, isSecret: true, allowOverride: false };
      try {
        await az.updateBuildDefinition(p, { ...def, variables: vars });
        if (fresh) for (const o of old) await this.auth.revokeApiToken(actor.userId, { id: o.id }).catch(() => undefined);
        steps.push({ step: "variables", ok: true, detail: `BATON_API_URL=${input.apiUrl} · BATON_PROJECT=${key}${runner ? ` · CP_RUNNER=${runner}` : ""} (파이프라인 변수)` });
        if (input.devDbUrl) steps.push({ step: "dev_db_url", ok: true, detail: "DEV_DB_URL 비밀 변수를 넣었습니다 (Baton에는 저장하지 않음)" });
        steps.push({
          step: "ci_token",
          ok: true,
          detail: fresh ? `BATON_TOKEN 비밀 변수를 넣었습니다 (팀장 계정의 CI 전용 토큰, 180일${old.length ? ", 예전 자동 토큰 폐기" : ""})` : "BATON_TOKEN 비밀 변수가 이미 있습니다 (바꾸려면 '토큰 새로 만들기')",
        });
      } catch (e) {
        if (fresh) await this.auth.revokeApiToken(actor.userId, { id: fresh.id }).catch(() => undefined);
        const why = this.why(e);
        steps.push({ step: "variables", ok: false, detail: why });
        if (input.devDbUrl) steps.push({ step: "dev_db_url", ok: false, detail: why });
        steps.push({ step: "ci_token", ok: false, detail: why });
      }
      if (!vars.DEV_DB_URL) steps.push({ step: "dev_db_url", ok: false, detail: "DEV_DB_URL 이 없습니다. dev DB 주소를 넣고 다시 설치하세요" });
    }
    return { ok: steps.every((s) => s.ok), steps, pull: pull && { number: pull.number, url: pull.url }, repo: link.fullName };
  }

  private async statusBitbucket(actor: Actor, link: typeof bitbucketLinks.$inferSelect): Promise<Status> {
    const bb = bitbucketClientOf(link);
    const ids = [link.workspace, link.repoSlug] as const;
    const key = await this.projectKey(actor);
    const out: Status = { host: "bitbucket", repo: link.fullName, project: key, workflow: "unknown", pull: null, variables: null, secrets: null, ciToken: null, schedule: null, problems: [] };
    let block: string | null = null;
    try {
      const file = await bb.fileAt(...ids, BB_PIPELINES_FILE, link.defaultBranch);
      block = bitbucketDbBlock(file);
      out.runner = bbRunnerOf(block) ?? "";
      out.workflow = block === null ? "missing" : block === bitbucketDbTemplate(link.defaultBranch, out.runner) ? "installed" : "outdated";
      if (block === null && file !== null && bitbucketDbFile(file, "") === null)
        out.problems.push(`${BB_PIPELINES_FILE} 가 Baton 키트 파일이 아니라 손대지 않습니다. 설치를 누르면 넣을 묶음을 알려 드립니다`);
    } catch (e) {
      out.problems.push(`파이프라인 파일: ${this.why(e)}`);
    }
    try {
      out.pull = await bitbucketHost(link, bb).findPull(PIPELINE_BRANCH, link.defaultBranch);
    } catch {
      /* PR 을 못 읽어도 나머지는 보여 준다 */
    }
    try {
      const vars = await bb.variables(...ids);
      out.variables = Object.fromEntries(vars.filter((v) => !SECRET_KEYS.includes(v.key) && !v.secured && v.value !== undefined).map((v) => [v.key, v.value!]));
      out.secrets = vars.filter((v) => SECRET_KEYS.includes(v.key)).map((v) => v.key);
      const plain = vars.filter((v) => SECRET_KEYS.includes(v.key) && !v.secured).map((v) => v.key);
      if (plain.length) out.problems.push(`${plain.join("·")} 가 Secured 변수가 아닙니다. 저장소 설정 → Repository variables 에서 지우고 설치를 다시 누르세요`);
    } catch (e) {
      out.problems.push(`변수: ${this.why(e)}`);
    }
    try {
      const s = (await bb.schedules(...ids)).find((x) => x.target?.selector?.pattern === BB_DB_PIPELINE);
      out.schedule = s ? { cron: s.cron_pattern, timezone: "UTC, 한국 03:17", nextRunAt: null, active: s.enabled } : null;
      if (block !== null && !(await bb.pipelinesEnabled(...ids))) out.problems.push("이 저장소의 Pipelines 가 꺼져 있습니다. 설치를 한 번 더 누르면 켭니다");
      if (block !== null && !s && !out.problems.length) out.problems.push(`DB 묶음은 ${link.defaultBranch}에 있지만 일정이 없습니다. 설치를 한 번 더 누르세요`);
    } catch (e) {
      out.problems.push(`파이프라인 일정: ${this.why(e)}`);
    }
    out.ciToken = await this.ciTokenInfo(actor, link.fullName);
    return out;
  }

  private async installBitbucket(actor: Actor, link: typeof bitbucketLinks.$inferSelect, input: z.infer<typeof InstallBody>) {
    const bb = bitbucketClientOf(link);
    const host = bitbucketHost(link, bb);
    const ids = [link.workspace, link.repoSlug] as const;
    const key = await this.projectKey(actor);
    const steps: Step[] = [];
    let pull: { number: number; url: string; created: boolean } | null = null;

    let cur: string | null;
    try {
      cur = await bb.fileAt(...ids, BB_PIPELINES_FILE, link.defaultBranch);
    } catch (e) {
      return { ok: false, steps: [{ step: "workflow" as const, ok: false, detail: this.why(e) }], pull: null, repo: link.fullName };
    }
    const curBlock = bitbucketDbBlock(cur);
    const runner = input.runner ?? bbRunnerOf(curBlock) ?? "";
    const want = bitbucketDbTemplate(link.defaultBranch, runner);

    // 1) 변수 (러너는 파일의 runs-on 이라 변수가 아니다)
    try {
      await bb.putVariable(...ids, "BATON_API_URL", input.apiUrl);
      await bb.putVariable(...ids, "BATON_PROJECT", key);
      steps.push({ step: "variables", ok: true, detail: `BATON_API_URL=${input.apiUrl} · BATON_PROJECT=${key} (저장소 변수)` });
    } catch (e) {
      steps.push({ step: "variables", ok: false, detail: this.why(e) });
    }

    // 2) DEV_DB_URL (받은 값은 저장하지 않는다)
    let hasDb = false;
    if (input.devDbUrl) {
      try {
        await bb.putVariable(...ids, "DEV_DB_URL", input.devDbUrl, true);
        hasDb = true;
        steps.push({ step: "dev_db_url", ok: true, detail: "DEV_DB_URL 을 넣었습니다 (Secured 변수, Baton에는 저장하지 않음)" });
      } catch (e) {
        steps.push({ step: "dev_db_url", ok: false, detail: this.why(e) });
      }
    }

    // 3) CI 토큰
    const tokenName = `${CI_TOKEN_NAME} ${link.fullName}`;
    const old = await this.db
      .select({ id: apiTokens.id })
      .from(apiTokens)
      .where(and(eq(apiTokens.userId, actor.userId), inArray(apiTokens.name, ciTokenNames(link.fullName)), isNull(apiTokens.revokedAt)));
    let hasSecret = false;
    try {
      const vars = await bb.variables(...ids);
      hasSecret = vars.some((v) => v.key === "BATON_TOKEN");
      hasDb ||= vars.some((v) => v.key === "DEV_DB_URL");
    } catch {
      /* 권한이 없으면 아래 넣기에서 알려 준다 */
    }
    if (input.rotateToken || !hasSecret || !old.length) {
      const t = await this.auth.createApiToken(actor.userId, tokenName, 180);
      try {
        await bb.putVariable(...ids, "BATON_TOKEN", t.token, true);
        for (const o of old) await this.auth.revokeApiToken(actor.userId, { id: o.id }).catch(() => undefined);
        steps.push({ step: "ci_token", ok: true, detail: `BATON_TOKEN 을 넣었습니다 (팀장 계정의 CI 전용 토큰, 180일, Secured 변수${old.length ? ", 예전 자동 토큰 폐기" : ""})` });
      } catch (e) {
        await this.auth.revokeApiToken(actor.userId, { id: t.id }).catch(() => undefined);
        steps.push({ step: "ci_token", ok: false, detail: this.why(e) });
      }
    } else {
      steps.push({ step: "ci_token", ok: true, detail: "BATON_TOKEN 이 이미 있습니다 (바꾸려면 '토큰 새로 만들기')" });
    }
    if (!hasDb && !input.devDbUrl) steps.push({ step: "dev_db_url", ok: false, detail: "DEV_DB_URL 이 없습니다. dev DB 주소를 넣고 다시 설치하세요" });

    // 4) bitbucket-pipelines.yml 에 DB 묶음: 새 브랜치에 넣고 PR
    try {
      if (curBlock === want) steps.push({ step: "workflow", ok: true, detail: `${BB_PIPELINES_FILE} 에 DB 파이프라인이 이미 ${link.defaultBranch}에 있습니다` });
      else if (bitbucketDbFile(cur, want) === null) {
        steps.push({
          step: "workflow",
          ok: false,
          detail: `${BB_PIPELINES_FILE} 가 Baton 키트 파일이 아니라 손대지 않았습니다. docs/db-pipeline-bitbucket.yml 의 "시작"~"끝" 묶음을 그 파일의 pipelines: 아래에 직접 더한 뒤 설치를 다시 누르세요`,
        });
      } else {
        const base = await host.branchSha(link.defaultBranch);
        await host.createBranch(PIPELINE_BRANCH, base);
        const head = await host.branchSha(PIPELINE_BRANCH);
        const onBranch = await bb.fileAt(...ids, BB_PIPELINES_FILE, PIPELINE_BRANCH);
        const next = bitbucketDbFile(onBranch, want);
        if (next !== null && next !== onBranch?.replace(/\r\n/g, "\n"))
          await host.commitChanges({
            branch: PIPELINE_BRANCH,
            baseSha: head,
            base: await host.treeOf(head),
            message: curBlock ? "Baton DB 파이프라인 갱신" : "Baton DB 파이프라인 추가",
            author: { name: "Baton", email: "baton@users.noreply.bitbucket.org" },
            changes: [{ path: BB_PIPELINES_FILE, contentBase64: Buffer.from(next).toString("base64") }],
          });
        pull = await host.openPull({
          head: PIPELINE_BRANCH,
          base: link.defaultBranch,
          title: curBlock ? "Baton DB 파이프라인 갱신" : "Baton DB 파이프라인 추가",
          body: [
            "Baton이 만든 PR입니다. 머지하면 매일 03:17(한국 시간, 일정)과 기본 브랜치의 마이그레이션 변경 때:",
            "1. dev DB 구조(데이터 없음)를 Baton에 올리고 (ERD·드리프트 기준)",
            "2. 개인정보를 가린 덤프를 그 실행의 아티팩트로만 남깁니다 (Bitbucket 기본 14일).",
            "",
            "저장소 변수(BATON_API_URL, BATON_PROJECT)와 Secured 변수(BATON_TOKEN, DEV_DB_URL)는 Baton이 넣었습니다.",
            `머지한 뒤 Baton 설정 → DB → "설치"를 한 번 더 누르면 Pipelines 를 켜고 일정(custom: ${BB_DB_PIPELINE})을 만듭니다.`,
            runner ? `러너: 자체 러너 (runs-on: self.hosted, linux, ${runner})` : "러너: Bitbucket 클라우드 러너",
          ].join("\n"),
        });
        steps.push({ step: "workflow", ok: true, detail: `PR #${pull.number}${pull.created ? "을 열었습니다" : "이 이미 열려 있습니다"}. 머지한 뒤 설치를 한 번 더 누르세요` });
      }
    } catch (e) {
      steps.push({ step: "workflow", ok: false, detail: this.why(e) });
    }

    // 5) Pipelines 켜기·일정 (일정은 기본 브랜치의 파일에 custom 파이프라인이 있어야 고를 수 있다)
    if (curBlock === null) {
      steps.push({ step: "schedule", ok: true, pending: true, detail: "PR 을 머지한 뒤 설치를 한 번 더 누르면 Pipelines 를 켜고 매일 03:17 일정을 만듭니다" });
    } else {
      try {
        const notes: string[] = [];
        if (!(await bb.pipelinesEnabled(...ids))) {
          await bb.enablePipelines(...ids);
          notes.push("Pipelines 를 켰습니다");
        }
        const s = (await bb.schedules(...ids)).find((x) => x.target?.selector?.pattern === BB_DB_PIPELINE);
        if (s) notes.push(`일정이 이미 있습니다 (${s.cron_pattern} UTC)`);
        else {
          await bb.createSchedule(...ids, { branch: link.defaultBranch, pipeline: BB_DB_PIPELINE, cron: BB_DB_CRON });
          notes.push(`일정을 만들었습니다 (매일 03:17 한국 시간, ${link.defaultBranch})`);
        }
        steps.push({ step: "schedule", ok: true, detail: notes.join(". ") });
      } catch (e) {
        steps.push({ step: "schedule", ok: false, detail: this.why(e) });
      }
    }
    return { ok: steps.every((s) => s.ok), steps, pull: pull && { number: pull.number, url: pull.url }, repo: link.fullName };
  }

  async install(actor: Actor, input: z.infer<typeof InstallBody>) {
    require(actor, "repo.manage");
    const gitlab = await this.gitlabLink(actor);
    if (gitlab) return this.installGitlab(actor, gitlab, input);
    const azure = await this.azureLink(actor);
    if (azure) return this.installAzure(actor, azure, input);
    const bitbucket = await this.bitbucketLink(actor);
    if (bitbucket) return this.installBitbucket(actor, bitbucket, input);
    const { gh, link, key, ids } = await this.ctx(actor);
    const steps: Step[] = [];
    let pull: { number: number; url: string; created: boolean } | null = null;

    // 1) 변수
    try {
      await gh.putVariable(...ids, "BATON_API_URL", input.apiUrl);
      await gh.putVariable(...ids, "BATON_PROJECT", key);
      if (input.runner) await gh.putVariable(...ids, "CP_RUNNER", input.runner);
      else if (input.runner === "") await gh.deleteVariable(...ids, "CP_RUNNER");
      steps.push({ step: "variables", ok: true, detail: `BATON_API_URL=${input.apiUrl} · BATON_PROJECT=${key}${input.runner ? ` · CP_RUNNER=${input.runner}` : input.runner === "" ? " · CP_RUNNER 지움(GitHub 러너)" : ""}` });
    } catch (e) {
      steps.push({ step: "variables", ok: false, detail: this.why(e) });
    }

    // 2) DEV_DB_URL (받은 값은 저장하지 않는다)
    if (input.devDbUrl) {
      try {
        await gh.putSecret(...ids, "DEV_DB_URL", input.devDbUrl);
        steps.push({ step: "dev_db_url", ok: true, detail: "DEV_DB_URL 비밀을 넣었습니다 (Baton에는 저장하지 않음)" });
      } catch (e) {
        steps.push({ step: "dev_db_url", ok: false, detail: this.why(e) });
      }
    }

    // 3) CI 토큰: 없거나 바꾸라면 새로 만들어 넣고, 예전 자동 토큰은 폐기
    const tokenName = `${CI_TOKEN_NAME} ${link.fullName}`;
    const old = await this.db
      .select({ id: apiTokens.id })
      .from(apiTokens)
      .where(and(eq(apiTokens.userId, actor.userId), inArray(apiTokens.name, ciTokenNames(link.fullName)), isNull(apiTokens.revokedAt)));
    let hasSecret = false;
    try {
      hasSecret = (await gh.secretNames(...ids)).includes("BATON_TOKEN");
    } catch {
      /* 권한이 없으면 아래 넣기에서 알려 준다 */
    }
    if (input.rotateToken || !hasSecret || !old.length) {
      const t = await this.auth.createApiToken(actor.userId, tokenName, 180);
      try {
        await gh.putSecret(...ids, "BATON_TOKEN", t.token);
        for (const o of old) await this.auth.revokeApiToken(actor.userId, { id: o.id }).catch(() => undefined);
        steps.push({ step: "ci_token", ok: true, detail: `BATON_TOKEN 비밀을 넣었습니다 (팀장 계정의 CI 전용 토큰, 180일${old.length ? ", 예전 자동 토큰 폐기" : ""})` });
      } catch (e) {
        await this.auth.revokeApiToken(actor.userId, { id: t.id }).catch(() => undefined);
        steps.push({ step: "ci_token", ok: false, detail: this.why(e) });
      }
    } else {
      steps.push({ step: "ci_token", ok: true, detail: "BATON_TOKEN 비밀이 이미 있습니다 (바꾸려면 '토큰 새로 만들기')" });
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
            message: cur ? "Baton DB 파이프라인 워크플로 갱신" : "Baton DB 파이프라인 워크플로 추가",
            text: want,
            ...(onBranch ? { sha: onBranch.sha } : {}),
          });
        pull = await gh.openPull(...ids, {
          head: PIPELINE_BRANCH,
          base: link.defaultBranch,
          title: cur ? "Baton DB 파이프라인 워크플로 갱신" : "Baton DB 파이프라인 추가",
          body: [
            "Baton이 만든 PR입니다. 머지하면 매일 03:17(한국 시간)과 마이그레이션 변경 시에:",
            "1. dev DB 구조(데이터 없음)를 Baton에 올리고 (ERD·드리프트 기준)",
            "2. 개인정보를 가린 덤프를 이 저장소의 Actions 아티팩트로만 3일 남깁니다.",
            "",
            "필요한 변수·비밀(BATON_API_URL, BATON_PROJECT, BATON_TOKEN, DEV_DB_URL)은 Baton이 넣었습니다.",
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
