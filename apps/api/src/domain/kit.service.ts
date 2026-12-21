/**
 * 공통 Claude Code 키트를 연결된 저장소에 PR 로 넣는다 (GitHub App).
 * 기본 브랜치의 파일을 읽어 옵션을 짐작하고(@cp/kit detect), 넣을 파일을 계획한 뒤(plan),
 * control-plane/claude-kit 브랜치에 커밋 하나로 올리고 PR 을 연다. 머지는 사람이 한다.
 * 권한: 보기·넣기 모두 repo.manage (팀장).
 */
import { changes, detect, GITLAB_DB_FILE, INFRA_SCRIPT, infraDeepDirs, installedVersion, KIT_VERSION, type KitModule, MODULES, modulesFor, plan, PROJECT_FILE, type Read, STACK_MARKERS, subdirs, usesHooksPath } from "@cp/kit";
import { z } from "zod";
import type { Db } from "../db/client.js";
import type { GithubAppClient } from "../github/app-client.js";
import { HostError } from "../repo/errors.js";
import { hostFor } from "../repo/host.js";
import { type Actor, require } from "./access.js";
import { invalid } from "./errors.js";

export const KIT_BRANCH = "control-plane/claude-kit";

const cmd = z.string().trim().max(300);
export const InstallKit = z.object({
  modules: z.array(z.enum(Object.keys(MODULES) as [KitModule, ...KitModule[]])).min(1, "넣을 묶음을 하나 이상 고르세요"),
  checkCommand: cmd.optional(),
  lintCommand: cmd.optional(),
  testCommand: cmd.optional(),
  protectedBranches: z.array(z.string().trim().min(1).max(100)).max(10).optional(),
  dbGuard: z.boolean().optional(),
});

/** 계획에 필요한 파일만 읽는다 */
const PROBE = [
  "package.json", "pnpm-lock.yaml", "pnpm-workspace.yaml", "yarn.lock", "bun.lockb", "bun.lock", ".nvmrc", "package-lock.json", "npm-shrinkwrap.json",
  "pyproject.toml", "setup.py", "setup.cfg", "requirements.txt", "requirements-dev.txt", "uv.lock", ".python-version",
  "poetry.lock", "pdm.lock", "Pipfile", "Pipfile.lock", "deno.json", "deno.jsonc", "deno.lock",
  ".terraform-version", ".terraform.lock.hcl", ".tflint.hcl",
  "go.mod", ".golangci.yml", ".golangci.yaml", ".golangci.toml", "Cargo.toml",
  "pom.xml", "build.gradle", "build.gradle.kts", ".java-version", "global.json",
  "Gemfile", "Rakefile", ".ruby-version", "composer.json",
  "CMakeLists.txt", "Makefile", "pubspec.yaml", "Package.swift", ".swiftlint.yml",
  "settings.gradle", "settings.gradle.kts", "app/build.gradle", "app/build.gradle.kts",
  "lefthook.yml", "lefthook.yaml", ".lefthook.yml", ".lefthook.yaml", ".husky/pre-push", ".pre-commit-config.yaml",
  "drizzle.config.ts", "drizzle.config.js", "prisma/schema.prisma", "supabase/config.toml", "alembic.ini", "knexfile.js",
];
/** 파일 이름 목록이 필요한 폴더 (맨 위: .NET 프로젝트 파일·빌드 래퍼·Terraform·Dockerfile, 다른 CI 워크플로, husky, 시험 폴더) */
const LIST_DIRS = ["", ".github/workflows", ".husky", "tests", "spec", "test", "src"];
/** 하위 폴더(여러 언어 저장소)에서 읽는 파일: 언어 짐작에 쓰는 것만 */
const PART_PROBE = PROBE.filter((p) => !p.includes("/") && !/^(\.?lefthook|\.husky|\.pre-commit)/.test(p));
const PART_LIST = ["", "tests", "spec", "test", "src"];


export class KitService {
  constructor(
    private readonly db: Db,
    private readonly gh: GithubAppClient | null,
  ) {}

  private why(e: unknown) {
    if (e instanceof HostError) {
      if (e.host === "GitLab" && (e.status === 401 || e.status === 403))
        return `GitLab 토큰 권한이 모자랍니다 (${e.message}). 범위 api, 역할 Developer 이상인 토큰으로 다시 연결하세요`;
      if (e.host === "Azure DevOps" && (e.status === 401 || e.status === 403))
        return `Azure DevOps 토큰 권한이 모자랍니다 (${e.message}). 범위 Code (Read & write)·Build (Read & execute) 인 토큰으로 다시 연결하세요`;
      if (e.host === "Bitbucket" && (e.status === 401 || e.status === 403))
        return `Bitbucket 토큰 권한이 모자랍니다 (${e.message}). 저장소 쓰기·PR 쓰기 권한이 있는 토큰으로 다시 연결하세요`;
      if (e.status === 403 || (e.status === 422 && /not granted/i.test(e.message)))
        return `GitHub App 권한이 모자랍니다 (${e.message}). App 설정에서 Contents·Pull requests·Workflows 를 Read and write 로 켜고 설치 화면에서 수락하세요`;
      return `${e.host} 오류 ${e.status}: ${e.message}`;
    }
    return (e as Error).message;
  }

  private async ctx(actor: Actor) {
    require(actor, "repo.manage");
    const host = await hostFor(this.db, this.gh, actor.projectId).catch(() => {
      throw invalid("GitHub App이 설정되지 않았습니다 (설정 → GitHub App 만들기)");
    });
    if (!host) throw invalid("먼저 설정 → 저장소에서 GitHub·GitLab·Azure DevOps·Bitbucket 저장소를 연결하세요");
    return { gh: host, link: host };
  }

  /** 기본 브랜치의 파일을 읽는 함수 (계획에 쓰이는 파일만 미리 받아 둔다) */
  private async reader(actor: Actor) {
    const { gh, link } = await this.ctx(actor);
    const head = await gh.branchSha(link.defaultBranch);
    const all = { ...detect(() => null), modules: Object.keys(MODULES) as KitModule[] };
    // 네 곳(GitHub·GitLab·Azure DevOps·Bitbucket)의 키트 파일과, GitLab 이 CODEOWNERS 를 찾는 곳
    const want = new Set([
      ...PROBE,
      ...(["github", "gitlab", "azure", "bitbucket"] as const).flatMap((h) => plan(all, () => null, undefined, h).map((f) => f.path)),
      "CODEOWNERS",
      "docs/CODEOWNERS",
      GITLAB_DB_FILE,
      INFRA_SCRIPT,
    ]);
    const first = await gh.treeOf(head, { paths: want, dirs: LIST_DIRS });
    const files = new Map(first.files);
    const dirs = new Set(first.dirs);
    const list = (dir: string) => {
      const pre = dir ? `${dir}/` : "";
      const direct = (p: string) => p.startsWith(pre) && p.length > pre.length && !p.slice(pre.length).includes("/");
      return [...[...files.keys()].filter(direct).map((p) => p.slice(pre.length)), ...[...dirs].filter(direct).map((p) => `${p.slice(pre.length)}/`)];
    };
    // 여러 언어 저장소: 맨 위 폴더, 그리고 표시 파일이 없는 맨 위 폴더의 한 단계 아래에서 언어 짐작 파일을 받는다
    const exists: Read = (p) => (files.has(p) ? "" : null);
    const level = async (folders: string[]) => {
      const paths = folders.flatMap((d) => PART_PROBE.map((p) => `${d}/${p}`));
      for (const p of paths) want.add(p);
      if (!first.partial || !folders.length) return;
      const more = await gh.treeOf(head, { paths, dirs: folders.flatMap((d) => PART_LIST.map((x) => (x ? `${d}/${x}` : d))) });
      for (const [k, v] of more.files) files.set(k, v);
      for (const d of more.dirs) dirs.add(d);
    };
    const top = subdirs(list, "").slice(0, 40);
    await level(top);
    const marked = (d: string) => STACK_MARKERS.some((m) => exists(`${d}/${m}`) !== null) || list(d).some((f) => PROJECT_FILE.test(f));
    await level(top.filter((d) => !marked(d)).flatMap((d) => subdirs(list, d).map((s) => `${d}/${s}`)).slice(0, 60));
    // 인프라 폴더(k8s·deploy·charts…)는 한 단계 더 (k8s/overlays/prod 의 kustomization, charts/app 의 Chart.yaml)
    const deep = infraDeepDirs(list);
    if (first.partial && deep.length) {
      const more = await gh.treeOf(head, { paths: new Set<string>(), dirs: deep });
      for (const [k, v] of more.files) files.set(k, v);
      for (const d of more.dirs) dirs.add(d);
    }
    const text = new Map<string, string>();
    await Promise.all(
      [...want].filter((p) => files.has(p)).map(async (p) => {
        text.set(p, (await gh.blob(files.get(p)!)).toString("utf8"));
      }),
    );
    return { read: (p: string) => text.get(p) ?? null, list, link, gh, head };
  }

  /** 지금 상태와, 넣으면 바뀔 파일 미리 보기 */
  async status(actor: Actor) {
    const { read, list, link, gh } = await this.reader(actor).catch((e) => {
      throw e instanceof HostError ? invalid(this.why(e)) : e;
    });
    const options = detect(read, list, link.kind);
    const files = plan(options, read, list, link.kind);
    const pull = await gh.findPull(KIT_BRANCH, link.defaultBranch).catch(() => null);
    return {
      host: link.kind,
      repo: link.fullName,
      branch: link.defaultBranch,
      installed: installedVersion(read),
      latest: KIT_VERSION,
      options,
      modules: modulesFor(link.kind),
      files: files.map(({ path, action, note }) => ({ path, action, note: note ?? null })),
      pull,
    };
  }

  async install(actor: Actor, input: z.infer<typeof InstallKit>) {
    const r = await this.reader(actor).catch((e) => {
      throw e instanceof HostError ? invalid(this.why(e)) : e;
    });
    const { read, list, link, gh, head } = r;
    const options = { ...detect(read, list, link.kind), ...Object.fromEntries(Object.entries(input).filter(([, v]) => v !== undefined)) } as ReturnType<typeof detect>;
    const planned = plan(options, read, list, link.kind);
    const todo = changes(planned);
    // 키트가 건너뛴 파일 중 사람이 할 일이 있는 것 (원래 있던 파일·다른 훅 도구·다른 CI). PR 본문에 적어 놓치지 않게
    const manual = planned.filter((f) => f.action === "skip" && f.note);
    if (!todo.length) return { ok: true, pull: null, files: [], message: `${link.defaultBranch} 에 이미 최신 키트가 있습니다` };
    try {
      await gh.createBranch(KIT_BRANCH, head);
      const branchHead = await gh.branchSha(KIT_BRANCH);
      const base = await gh.treeOf(branchHead);
      await gh.commitChanges({
        branch: KIT_BRANCH,
        baseSha: branchHead,
        base,
        message: `Control Plane 공통 키트 v${KIT_VERSION} 넣기 (${input.modules.join(", ")})`,
        author: { name: "Control Plane", email: "control-plane@users.noreply.github.com" },
        changes: todo.map((f) => ({ path: f.path, contentBase64: Buffer.from(f.text, "utf8").toString("base64"), ...(f.executable ? { mode: "100755" } : {}) })),
      });
      const pull = await gh.openPull({
        head: KIT_BRANCH,
        base: link.defaultBranch,
        title: `Control Plane 공통 키트 v${KIT_VERSION}`,
        body: [
          `Control Plane 이 만든 ${link.pr} 입니다. 머지하면 이 저장소에서 Claude Code 를 쓸 때 공통 규칙·스킬·안전 훅이 켜집니다.`,
          "",
          ...input.modules.map((m) => `- **${modulesFor(link.kind)[m].label}**: ${modulesFor(link.kind)[m].detail}`),
          "",
          "| 파일 | 변경 |",
          "|---|---|",
          ...todo.map((f) => `| \`${f.path}\` | ${{ create: "새로", update: "고침", merge: "합침" }[f.action as "create"]}${f.note ? ` - ${f.note}` : ""} |`),
          "",
          ...(manual.length
            ? ["### 직접 할 일 (키트가 건드리지 않은 파일)", "", ...manual.map((f) => `- [ ] \`${f.path}\`: ${f.note}`), ""]
            : []),
          `검사 명령: 타입 \`${options.checkCommand || "없음"}\` · 린트 \`${options.lintCommand || "없음"}\` · 시험 \`${options.testCommand || "없음"}\` (\`.claude/kit.json\` 에서 고칠 수 있습니다)`,
          ...(usesHooksPath(options)
            ? ["", "push 전 검사를 켜려면 각자 한 번: `git config core.hooksPath .githooks` (또는 `cplane kit`)"]
            : input.modules.includes("githooks") && options.hookManager
              ? ["", `git 훅은 ${options.hookManager} 가 맡고 있어 hooksPath 는 바꾸지 않습니다. ${options.hookManager} 의 pre-push 에서 키트 검사를 부릅니다`]
              : []),
          "",
          ...(link.kind === "bitbucket" && input.modules.includes("ci")
            ? ["머지하면 Bitbucket 저장소 설정에서 **Pipelines 를 켜야** 돕니다. 그 뒤 Control Plane 설정 → Bitbucket 저장소에서 **기본 브랜치 보호**를 (다시) 적용하면 '빌드 통과' 조건이 걸립니다.", ""]
            : []),
          ...(link.kind === "azure" && input.modules.includes("ci")
            ? ["Azure Repos 는 YAML 로 PR 트리거를 걸 수 없습니다. 머지한 뒤 Control Plane 설정 → Azure DevOps 저장소에서 **기본 브랜치 보호**를 (다시) 적용하면 `azure-pipelines.yml` 을 PR 검사로 등록합니다.", ""]
            : []),
          "훅은 Node 로 돌아 Windows·macOS·Linux 에서 같게 동작합니다. 머지 전에 내용을 확인하세요.",
        ].join("\n"),
      });
      const no = link.kind === "gitlab" ? `MR !${pull.number}` : `PR #${pull.number}`;
      return { ok: true, pull, files: todo.map((f) => ({ path: f.path, action: f.action })), message: `${no}${pull.created ? "을 열었습니다" : "을 갱신했습니다"}. 머지하면 들어갑니다` };
    } catch (e) {
      if (e instanceof HostError) throw invalid(this.why(e));
      throw e;
    }
  }
}
