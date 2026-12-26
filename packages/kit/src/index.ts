/**
 * Baton 공통 키트: 어느 프로젝트에나 도움이 되는 Claude Code 스킬·에이전트·훅과 CI·PR 틀.
 * (플래너 키트에서 프로젝트 고유 부분을 걷어 내고 일반화했다)
 *
 *   detect(읽기, 목록)    → 저장소를 보고 언어·패키지 관리자·검사 명령·훅 도구를 짐작
 *   plan(옵션, 읽기, 목록) → 넣을 파일 목록. 이미 있는 파일은 합치거나(settings.json·CLAUDE.md·.gitattributes·kit.json) 건너뛴다
 *
 * 이미 쓰던 저장소에 넣을 때
 * - 키트가 넣었던 파일은 kit.json 의 installed(경로 → 내용 해시)에 적어 둔다. 그 뒤 사람이 고친 파일, 원래 있던 같은 이름의 파일은 덮어쓰지 않는다
 * - husky·lefthook 이 git 훅을 맡고 있으면 core.hooksPath 를 바꾸지 않고 그쪽 pre-push 에서 키트 검사를 부른다
 * - 다른 CI 워크플로가 있으면 CI 묶음은 기본으로 빼 둔다 (같은 검사가 두 번 돌지 않게)
 * - Node 가 아닌 저장소(Python·Go·Rust)는 그 언어의 검사 명령과 CI 를 짐작한다. 모노레포는 하위 패키지를 모두 도는 명령을 쓴다
 * - 여러 언어가 섞인 저장소(backend/ 는 Java, web/ 은 Node 처럼)는 폴더마다 언어를 짐작해 parts 로 둔다.
 *   push 전 검사는 바뀐 폴더만, CI 는 폴더마다 따로 돈다
 *
 * 쓰는 곳: API(GitHub App 으로 PR 열기), CLI(baton kit, 로컬 폴더에 바로 쓰기)
 */
import { createHash } from "node:crypto";
import { FILES } from "./files.generated.js";

export const KIT_VERSION = "11";

export const MODULES = {
  claude: { label: "Claude Code (규칙·스킬·에이전트·훅)", detail: "KIT.md 규칙, /lesson, qa-review·screen-qa·spec·build-team·db-migration 스킬, 에이전트 6개, 안전 훅 6개" },
  githooks: { label: "git push 전 검사", detail: ".githooks/pre-push: 보호 브랜치 막기 + 타입·린트·시험 (core.hooksPath 설정 필요)" },
  ci: { label: "GitHub Actions CI", detail: ".github/workflows/ci.yml: PR 마다(보호 브랜치 push 도) 타입·린트·시험을 따로, Dockerfile·docker compose·Kubernetes·Helm 파일이 있으면 그 검사도" },
  pr: { label: "PR 틀", detail: "PR 템플릿과 CODEOWNERS 틀" },
} as const;
export type KitModule = keyof typeof MODULES;
/** 저장소가 있는 곳 (CI·PR 틀 파일이 달라진다) */
export type Host = "github" | "gitlab" | "azure" | "bitbucket";
/** 화면에 보이는 묶음 이름 (GitLab 이면 GitLab CI·MR 틀, Azure DevOps 면 Azure Pipelines·PR 틀) */
export function modulesFor(host: Host = "github"): Record<KitModule, { label: string; detail: string }> {
  if (host === "github") return MODULES;
  if (host === "bitbucket") {
    return {
      ...MODULES,
      ci: { label: "Bitbucket Pipelines", detail: "bitbucket-pipelines.yml: PR 마다 타입·린트·시험(인프라 파일이 있으면 그 검사도)을 동시에 (저장소 설정에서 Pipelines 를 켜야 돕니다)" },
      pr: { label: "PR 틀", detail: "Bitbucket Cloud 는 파일로 된 PR 틀이 없어 넣지 않습니다 (저장소 설정 → Pull requests → 기본 설명)" },
    };
  }
  if (host === "azure") {
    return {
      ...MODULES,
      ci: { label: "Azure Pipelines", detail: "azure-pipelines.yml: PR 마다 타입·린트·시험(인프라 파일이 있으면 그 검사도)을 따로 (기본 브랜치 보호를 걸면 PR 검사로 등록)" },
      pr: { label: "PR 틀", detail: "PR 기본 설명 틀(.azuredevops/pull_request_template.md)" },
    };
  }
  return {
    ...MODULES,
    ci: { label: "GitLab CI", detail: ".gitlab-ci.yml: MR 마다 타입·린트·시험을 따로, Dockerfile·docker compose·Kubernetes·Helm 파일이 있으면 그 검사도" },
    pr: { label: "MR 틀", detail: "MR 기본 설명 틀(.gitlab/merge_request_templates/Default.md)과 CODEOWNERS 틀" },
  };
}
const KIT_MARK = "Baton 키트";
/** 이름을 Baton 으로 바꾸기 전에 넣은 키트의 표식. 이미 설치된 저장소를 «우리 파일»로 알아보는 데만 쓴다 */
const LEGACY_KIT_MARK = "Control Plane 키트";
/** 키트가 넣은 파일인가 (예전 이름으로 넣은 것도) */
export const isKitFile = (text: string) => text.includes(KIT_MARK) || text.includes(LEGACY_KIT_MARK);
/** GitLab DB 파이프라인 (Baton 이 MR 로 넣는다). .gitlab-ci.yml 끝의 include 로 불러온다 */
export const GITLAB_DB_FILE = ".gitlab/control-plane-db.yml";
export const GITLAB_DB_INCLUDE = `# Baton DB 파이프라인 (설정 → DB 에서 넣음)\ninclude:\n  - local: ${GITLAB_DB_FILE}\n`;
/** .gitlab-ci.yml 끝에 DB 파이프라인 include 를 붙인다 (키트가 다시 만들어도 같은 글이 되게) */
export const withDbInclude = (text: string) => `${text.replace(/\s*$/, "")}\n\n${GITLAB_DB_INCLUDE}`;
/** GitLab: 키트가 넣지 않은 .gitlab-ci.yml 이 있는지 */
const otherGitlabCi = (read: Read) => {
  const cur = read(".gitlab-ci.yml");
  return cur !== null && !isKitFile(cur);
};
/**
 * Bitbucket DB 파이프라인: 파이프라인 파일이 bitbucket-pipelines.yml 하나뿐이라, 그 파일의 pipelines: 아래에 표시한 묶음으로 넣는다.
 * 키트가 파일을 다시 만들어도 이 묶음은 그대로 둔다.
 */
export const BB_DB_BEGIN = "  # --- Baton DB 파이프라인 시작";
export const BB_DB_END = "  # --- Baton DB 파이프라인 끝 ---";
/** 이름을 바꾸기 전에 넣은 묶음의 표식 (찾을 때만 쓰고, 다시 쓸 때는 새 표식으로) */
const BB_DB_LEGACY = ["  # --- Control Plane DB 파이프라인 시작", "  # --- Control Plane DB 파이프라인 끝 ---"] as const;
/** 일정·수동 실행에서 고르는 custom 파이프라인 이름 */
export const BB_DB_PIPELINE = "control-plane-db";
/** bitbucket-pipelines.yml 안의 DB 파이프라인 묶음 (시작 줄부터 끝 줄까지, 없으면 null) */
export function bitbucketDbBlock(text: string | null): string | null {
  if (!text) return null;
  const t = text.replace(/\r\n/g, "\n");
  for (const [begin, end] of [[BB_DB_BEGIN, BB_DB_END], BB_DB_LEGACY]) {
    const i = t.indexOf(begin);
    const j = i < 0 ? -1 : t.indexOf(end, i);
    if (i >= 0 && j >= 0) return t.slice(i, j + end.length);
  }
  return null;
}
/** DB 묶음을 바꿔 넣거나 끝에 붙인다 (block 이 null 이면 뺀다). 키트 파일처럼 pipelines: 가 마지막 최상위 칸이어야 한다 */
export function withBitbucketDb(text: string, block: string | null): string {
  const t = text.replace(/\r\n/g, "\n");
  const cur = bitbucketDbBlock(t);
  if (cur) return block ? t.replace(cur, () => block) : t.replace(`${cur}\n`, "").replace(cur, "");
  return block ? `${t.replace(/\s*$/, "")}\n${block}\n` : t;
}
/**
 * DB 묶음을 넣은 bitbucket-pipelines.yml. 파일이 없으면 묶음만 든 파일, 키트 파일이거나 이미 묶음이 있으면 그 자리에.
 * 남이 만든 파일이면 구조를 모르니 null (사람이 직접 더한다)
 */
export function bitbucketDbFile(cur: string | null, block: string): string | null {
  if (cur === null) return `# ${KIT_MARK}가 넣은 Bitbucket Pipelines 파일. 키트의 PR 검사를 넣으면 이 파일에 함께 들어갑니다.\npipelines:\n${block}\n`;
  if (!isKitFile(cur) && !bitbucketDbBlock(cur)) return null;
  return withBitbucketDb(cur, block);
}
/** Bitbucket: 키트가 넣지 않은 bitbucket-pipelines.yml 이 있는지 */
const otherBitbucketPipelines = (read: Read) => {
  const cur = read("bitbucket-pipelines.yml");
  return cur !== null && !isKitFile(cur);
};
/** Azure DevOps: 키트가 넣지 않은 azure-pipelines.yml 이 있는지 */
const otherAzurePipelines = (read: Read) => {
  const cur = read("azure-pipelines.yml");
  return cur !== null && !isKitFile(cur);
};

export type PackageManager = "pnpm" | "npm" | "yarn" | "bun";
export type Stack = "node" | "python" | "go" | "rust" | "java" | "dotnet" | "ruby" | "php" | "cpp" | "dart" | "swift" | "deno" | "terraform";
/** git 훅을 이미 맡고 있는 도구 (있으면 core.hooksPath 를 바꾸지 않는다) */
export type HookManager = "husky" | "lefthook" | "simple-git-hooks" | "pre-commit";
const LEFTHOOK_FILES = ["lefthook.yml", "lefthook.yaml", ".lefthook.yml", ".lefthook.yaml"];
/** pre-commit(파이썬 도구)은 .git/hooks 에 훅을 깔고, core.hooksPath 가 정해져 있으면 설치를 거부한다 */
export const PRE_COMMIT_FILE = ".pre-commit-config.yaml";
export interface KitOptions {
  modules: KitModule[];
  /** 저장소의 주 언어 (CI 준비 단계가 달라진다) */
  stack?: Stack;
  packageManager: PackageManager;
  /** package.json 에 packageManager 칸이 있으면 CI 에서 pnpm 버전을 따로 적지 않는다 */
  pinnedPackageManager?: boolean;
  nodeVersion: string;
  /** Python: 버전과 의존성 설치 명령 */
  pythonVersion?: string;
  installCommand?: string;
  /** Java: 빌드 도구·JDK 버전 */
  javaBuild?: "maven" | "gradle";
  javaVersion?: string;
  /** .NET: SDK 버전 (global.json 이 있으면 그것을 따른다) */
  dotnetVersion?: string;
  dotnetGlobalJson?: boolean;
  rubyVersion?: string;
  phpVersion?: string;
  /** Java(Gradle): 안드로이드 앱 (Android Gradle 플러그인) */
  android?: boolean;
  /** Dart: Flutter 앱·패키지 */
  flutter?: boolean;
  /** CI 러너 (Xcode 프로젝트는 macOS 가 있어야 빌드된다) */
  runner?: "ubuntu-latest" | "macos-latest";
  /** Deno: CI 에 깔 버전 (예: v2.x) */
  denoVersion?: string;
  /** Terraform: .terraform-version 의 버전 (없으면 최신), tflint 설정이 있는지 */
  terraformVersion?: string;
  tflint?: boolean;
  /** CI 에서 hadolint 로 검사할 Dockerfile (저장소 기준 경로) */
  dockerfiles?: string[];
  /** CI 에서 검사할 인프라 파일 (저장소 기준 경로): docker compose 파일, Helm 차트·kustomize·Kubernetes YAML 폴더 */
  infra?: InfraTargets;
  hookManager?: HookManager | null;
  checkCommand: string;
  lintCommand: string;
  testCommand: string;
  protectedBranches: string[];
  /** AI 의 DB 쓰기 명령을 막는 훅 */
  dbGuard: boolean;
  /** CI 시험의 시간대 (날짜 버그를 로컬과 같게) */
  timezone: string;
  /** Node: lock 파일이 없으면 CI 에서 npm ci 대신 npm install */
  noLockfile?: boolean;
  /** 루트와 다른 언어의 하위 폴더 (그 폴더에서 따로 검사한다) */
  parts?: KitPart[];
}

/** 하위 폴더 하나의 언어·검사 명령 */
export type KitPart = { dir: string } & Pick<
  KitOptions,
  | "stack" | "packageManager" | "pinnedPackageManager" | "nodeVersion" | "noLockfile" | "pythonVersion" | "installCommand" | "javaBuild" | "javaVersion"
  | "dotnetVersion" | "dotnetGlobalJson" | "rubyVersion" | "phpVersion" | "android" | "flutter" | "runner" | "checkCommand" | "lintCommand" | "testCommand"
  | "denoVersion" | "terraformVersion" | "tflint"
>;

export type Read = (path: string) => string | null;
/** 폴더 바로 아래 파일 이름들 (없으면 빈 배열). 하위 폴더는 이름 끝에 / 를 붙여 함께 줄 수 있다 */
export type List = (dir: string) => string[];
const noList: List = () => [];

export interface PlannedFile {
  path: string;
  text: string;
  action: "create" | "update" | "merge" | "same" | "skip";
  /** 실행 권한이 필요한 파일 (git 훅) */
  executable?: boolean;
  note?: string;
}

const run = (pm: PackageManager, script: string) => (pm === "npm" ? `npm run ${script}` : pm === "yarn" ? `yarn ${script}` : `${pm} run ${script}`);

/** 이 저장소의 다른 CI 워크플로 (키트의 ci.yml 말고) */
export function otherWorkflows(read: Read, list: List): string[] {
  const ours = isKitFile(read(".github/workflows/ci.yml") ?? "");
  return list(".github/workflows").filter((n) => /\.ya?ml$/.test(n) && !(n === "ci.yml" && ours));
}

/** 이 파일이 있으면 그 폴더는 따로 빌드되는 프로젝트다 */
export const STACK_MARKERS = [
  "package.json", "pyproject.toml", "setup.py", "requirements.txt", "go.mod", "Cargo.toml",
  "pom.xml", "build.gradle", "build.gradle.kts", "global.json", "Gemfile", "composer.json",
  "CMakeLists.txt", "pubspec.yaml", "Package.swift", "Pipfile", "deno.json", "deno.jsonc", ".terraform.lock.hcl",
];
/** 파일 이름으로 아는 프로젝트 (.NET 프로젝트 파일, Xcode 프로젝트 폴더, Terraform 파일) */
export const PROJECT_FILE = /\.(sln|slnx|csproj|fsproj|tf)$|\.(xcodeproj|xcworkspace)\/$/i;
/** 인프라 검사 대상. 비어 있는 종류는 칸이 없다 */
export interface InfraTargets {
  compose?: string[];
  charts?: string[];
  kustomize?: string[];
  manifests?: string[];
}
/** 키트가 넣는 인프라 검사 스크립트 (CI 가 sh 로 부른다) */
export const INFRA_SCRIPT = ".claude/ci/infra-check.sh";
/** 인프라 파일이 있을 법한 맨 위 폴더 (세 단계까지 본다: k8s/overlays/prod) */
export const INFRA_DIR = /^(k8s|kube|kubernetes|manifests|deploy|deployments?|helm|charts?|kustomize|infra|infrastructure|ops|platform|gitops)$/i;
/** Kubernetes YAML 만 둔다고 보는 폴더 이름 (그 밖의 폴더의 YAML 은 무엇인지 몰라 보지 않는다) */
const K8S_DIR = /^(k8s|kube|kubernetes|manifests)$/i;
const COMPOSE_FILE = /^(docker-)?compose\.ya?ml$/;
const KUSTOMIZATION = /^(kustomization\.ya?ml|Kustomization)$/;
/** 인프라 폴더 아래 세 번째 단계 (API 가 미리 목록을 받아 둔다) */
export function infraDeepDirs(list: List): string[] {
  return subdirs(list, "")
    .filter((d) => INFRA_DIR.test(d))
    .flatMap((d) => subdirs(list, d).flatMap((s) => subdirs(list, `${d}/${s}`).map((t) => `${d}/${s}/${t}`)))
    .slice(0, 60);
}
/** 파일·폴더 이름만 보고 인프라 검사 대상을 짐작한다 */
export function detectInfra(list: List): InfraTargets | undefined {
  const top = subdirs(list, "");
  const dirs = ["", ...top];
  for (const d of top)
    for (const s of subdirs(list, d)) {
      dirs.push(`${d}/${s}`);
      if (INFRA_DIR.test(d)) for (const t of subdirs(list, `${d}/${s}`)) dirs.push(`${d}/${s}/${t}`);
    }
  const filesIn = (d: string) => list(d).filter((n) => !n.endsWith("/"));
  const at = (d: string, n: string) => (d ? `${d}/${n}` : n);
  const under = (d: string, r: string) => d.startsWith(`${r}/`);
  const last = (d: string) => d.split("/").pop()!;
  const compose = dirs.flatMap((d) => filesIn(d).filter((n) => COMPOSE_FILE.test(n)).map((n) => at(d, n)));
  const chartDirs = dirs.filter((d) => d && filesIn(d).includes("Chart.yaml"));
  // 차트 안의 charts/ (하위 차트) 는 그 차트가 함께 검사한다
  const charts = chartDirs.filter((d) => !chartDirs.some((r) => under(d, r)));
  const kz = dirs.filter((d) => d && filesIn(d).some((n) => KUSTOMIZATION.test(n)) && !chartDirs.some((r) => d === r || under(d, r)));
  // overlays 가 있으면 그것만 (base 는 overlays 가 불러 쓴다), 없으면 base·components 가 아닌 것
  const overlays = kz.filter((d) => d.split("/").includes("overlays"));
  const leaves = overlays.length ? overlays : kz.filter((d) => !/^(base|bases|components?)$/i.test(last(d)));
  const kustomize = leaves.length ? leaves : kz;
  const yamlIn = (d: string) => dirs.filter((x) => x === d || under(x, d)).some((x) => filesIn(x).some((n) => /\.ya?ml$/i.test(n)));
  const covered = (d: string) => [...kz, ...chartDirs].some((x) => x === d || under(x, d) || under(d, x));
  const k8s = dirs.filter((d) => d && K8S_DIR.test(last(d)) && !covered(d) && yamlIn(d));
  const manifests = k8s.filter((d) => !k8s.some((r) => under(d, r)));
  const out: InfraTargets = {};
  if (compose.length) out.compose = compose.slice(0, 10);
  if (charts.length) out.charts = charts.slice(0, 10);
  if (kustomize.length) out.kustomize = kustomize.slice(0, 10);
  if (manifests.length) out.manifests = manifests.slice(0, 10);
  return Object.keys(out).length ? out : undefined;
}
/** 인프라 스크립트에 줄 인자 (k8s: Helm·kustomize·YAML, compose: docker compose, 생략하면 모두). 대상이 없으면 "" */
export function infraArgs(o: Pick<KitOptions, "infra">, only?: "k8s" | "compose"): string {
  const q = (v: string) => (/^[\w./-]+$/.test(v) ? v : `'${v.replace(/'/g, `'\\''`)}'`);
  const i = o.infra ?? {};
  const k8s = [...(i.charts ?? []).map((d) => `--chart ${q(d)}`), ...(i.kustomize ?? []).map((d) => `--kustomize ${q(d)}`), ...(i.manifests ?? []).map((d) => `--manifests ${q(d)}`)];
  const compose = (i.compose ?? []).map((f) => `--compose ${q(f)}`);
  return (only === "k8s" ? k8s : only === "compose" ? compose : [...k8s, ...compose]).join(" ");
}
/** hadolint 로 검사할 Dockerfile 이름 */
const DOCKERFILE = /^(Dockerfile|Containerfile)(\.[\w.-]+)?$|\.Dockerfile$/i;
const hasMarker = (read: Read, list: List) => STACK_MARKERS.some((f) => read(f) !== null) || list("").some((f) => PROJECT_FILE.test(f)) || cMakefile(read("Makefile"));
/** C/C++ 를 빌드하는 Makefile (다른 언어의 명령 모음 Makefile 과 구별) */
const cMakefile = (mk: string | null) => mk !== null && /\$\((CC|CXX)\)|\b(gcc|g\+\+|clang\+\+|clang)\b|\.(c|cc|cpp)\b/.test(mk);
/** Flutter 앱 안의 플랫폼 폴더 (Flutter 가 빌드하므로 따로 보지 않는다) */
const FLUTTER_PLATFORM_DIR = /^(android|ios|macos|windows|linux|web)$/;
/** 프로젝트로 보지 않는 폴더 (의존성·빌드 결과·문서·예제·시험 자료) */
const SKIP_DIR = /^(\.|_|node_modules$|vendor$|dist$|build$|target$|out$|bin$|obj$|coverage$|docs?$|examples?$|samples?$|fixtures?$|testdata$|tests?$|spec$|third_party$|venv$|env$|tmp$|__)/i;
const MAX_PARTS = 12;

/** 하위 폴더 이름 (list 가 / 를 붙여 준 것) */
export const subdirs = (list: List, dir: string) => list(dir).filter((n) => n.endsWith("/")).map((n) => n.slice(0, -1)).filter((n) => !SKIP_DIR.test(n));
const scoped = (read: Read, list: List, dir: string): [Read, List] => [(p) => read(`${dir}/${p}`), (d) => list(d ? `${dir}/${d}` : dir)];

/**
 * 따로 검사할 하위 폴더 후보: 맨 위 폴더, 그리고 표시 파일이 없는 맨 위 폴더(apps/·services/ 같은)의 한 단계 아래.
 * API 는 이 순서대로 파일을 받아 온다 (먼저 1단계의 표시 파일과 목록, 그다음 2단계)
 */
export function partCandidates(read: Read, list: List): string[] {
  const out: string[] = [];
  for (const d of subdirs(list, "")) {
    const [r, l] = scoped(read, list, d);
    if (hasMarker(r, l)) out.push(d);
    else for (const s of subdirs(list, d)) out.push(`${d}/${s}`);
  }
  return out.sort().slice(0, 60);
}

/** 저장소를 보고 옵션을 짐작한다 (루트, 그리고 루트와 다른 언어의 하위 폴더) */
export function detect(read: Read, list: List = noList, host: Host = "github"): KitOptions {
  const root = detectOne(read, list);
  // GitLab 이면 다른 CI 는 .gitlab-ci.yml 로 본다
  if (host === "gitlab") root.modules = otherGitlabCi(read) ? ["claude", "githooks", "pr"] : ["claude", "githooks", "ci", "pr"];
  // Azure DevOps 면 azure-pipelines.yml 로 본다
  if (host === "azure") root.modules = otherAzurePipelines(read) ? ["claude", "githooks", "pr"] : ["claude", "githooks", "ci", "pr"];
  // Bitbucket 은 파일로 된 PR 틀이 없다
  if (host === "bitbucket") root.modules = otherBitbucketPipelines(read) ? ["claude", "githooks"] : ["claude", "githooks", "ci"];
  const rootMarked = hasMarker(read, list);
  const workspaces = read("pnpm-workspace.yaml") !== null || /"workspaces"\s*:/.test(read("package.json") ?? "");
  const parts: KitPart[] = [];
  for (const dir of partCandidates(read, list)) {
    const [r, l] = scoped(read, list, dir);
    if (!hasMarker(r, l)) continue;
    if (root.flutter && FLUTTER_PLATFORM_DIR.test(dir)) continue;
    const o = detectOne(r, l);
    // 루트의 같은 언어 도구가 하위 폴더까지 돈다 (Node 워크스페이스·Maven 모듈·Cargo 워크스페이스·.NET 솔루션…).
    // 워크스페이스가 아닌 Node 패키지와 따로 go.mod 를 가진 Go 모듈은 루트 명령이 닿지 않아 따로 둔다
    const covered = o.stack === "node" ? workspaces : o.stack !== "go";
    if (rootMarked && o.stack === root.stack && covered) continue;
    if (!o.checkCommand && !o.lintCommand && !o.testCommand) continue;
    const { modules: _m, protectedBranches: _p, dbGuard: _d, timezone: _t, hookManager: _h, parts: _x, ...rest } = o;
    parts.push({ dir, ...rest });
    if (o.dbGuard) root.dbGuard = true;
    if (parts.length >= MAX_PARTS) break;
  }
  // Dockerfile: 맨 위와 하위 폴더 후보에서 (CI 에서 hadolint)
  const dockerfiles = [
    ...list("").filter((f) => DOCKERFILE.test(f)),
    ...partCandidates(read, list).flatMap((d) => list(d).filter((f) => DOCKERFILE.test(f)).map((f) => `${d}/${f}`)),
  ].slice(0, 10);
  if (dockerfiles.length) root.dockerfiles = dockerfiles;
  const infra = detectInfra(list);
  if (infra) root.infra = infra;
  return parts.length ? { ...root, parts: parts.sort((x, y) => (x.dir < y.dir ? -1 : 1)) } : root;
}

function detectOne(read: Read, list: List): KitOptions {
  const pkgRaw = read("package.json");
  let pkg: { scripts?: Record<string, string>; engines?: { node?: string }; packageManager?: string; workspaces?: unknown } = {};
  try {
    pkg = JSON.parse(pkgRaw ?? "{}");
  } catch {
    /* package.json 이 깨졌으면 빈 것으로 */
  }
  const pm: PackageManager = read("pnpm-lock.yaml") !== null ? "pnpm" : read("yarn.lock") !== null ? "yarn" : read("bun.lockb") !== null || read("bun.lock") !== null ? "bun" : "npm";
  const py = read("pyproject.toml") ?? read("setup.py") ?? read("requirements.txt") ?? read("Pipfile");
  const denoRaw = read("deno.json") ?? read("deno.jsonc");
  const pom = read("pom.xml");
  const gradle = read("build.gradle.kts") ?? read("build.gradle");
  const rootFiles = list("").filter((n) => !n.endsWith("/"));
  const dotnet = rootFiles.some((f) => /\.(sln|slnx|csproj|fsproj)$/i.test(f)) || read("global.json") !== null;
  const gemfile = read("Gemfile");
  const composer = read("composer.json");
  const pubspec = read("pubspec.yaml");
  const xcode = list("").find((f) => /\.(xcworkspace|xcodeproj)\/$/i.test(f));
  const swift = read("Package.swift") !== null || !!xcode;
  const cmake = read("CMakeLists.txt");
  const makefile = read("Makefile");
  const terraform = list("").some((f) => /\.tf$/i.test(f)) || read(".terraform.lock.hcl") !== null;
  const other: Stack | null =
    denoRaw !== null ? "deno" : py !== null ? "python" : read("go.mod") !== null ? "go" : read("Cargo.toml") !== null ? "rust" : pubspec !== null ? "dart" : pom !== null || gradle !== null ? "java" : dotnet ? "dotnet" : gemfile !== null ? "ruby" : composer !== null ? "php" : swift ? "swift" : cmake !== null || cMakefile(makefile) ? "cpp" : terraform ? "terraform" : null;
  // Rails·Laravel·Spring 처럼 화면용 package.json 이 같이 있으면, 검사 스크립트가 없는 package.json 은 주 언어로 보지 않는다
  const nodeScripts = /"(typecheck|check|type-check|tsc|lint|test|test:unit)"\s*:/.test(/"scripts"\s*:\s*\{[^}]*\}/.exec(pkgRaw ?? "")?.[0] ?? "");
  const stack: Stack = pkgRaw !== null && (other === null || nodeScripts) ? "node" : (other ?? "node");
  const hookManager: HookManager | null =
    list(".husky").length || /"husky"\s*:/.test(pkgRaw ?? "")
      ? "husky"
      : LEFTHOOK_FILES.some((f) => read(f) !== null)
        ? "lefthook"
        : /"simple-git-hooks"\s*:/.test(pkgRaw ?? "")
          ? "simple-git-hooks"
          : read(PRE_COMMIT_FILE) !== null
            ? "pre-commit"
            : null;
  const nvm = read(".nvmrc")?.trim().replace(/^v/, "");
  const engines = pkg.engines?.node?.match(/\d+/)?.[0];
  const base = {
    modules: (otherWorkflows(read, list).length ? ["claude", "githooks", "pr"] : ["claude", "githooks", "ci", "pr"]) as KitModule[],
    stack,
    packageManager: pm,
    pinnedPackageManager: !!pkg.packageManager,
    nodeVersion: nvm && /^\d/.test(nvm) ? nvm : (engines ?? "22"),
    hookManager,
    protectedBranches: ["main", "master"],
    dbGuard: ["drizzle.config.ts", "drizzle.config.js", "prisma/schema.prisma", "supabase/config.toml", "alembic.ini", "knexfile.js"].some((f) => read(f) !== null),
    timezone: "Asia/Seoul",
  };
  if (stack === "python") {
    const pyproject = read("pyproject.toml") ?? "";
    const text = [pyproject, read("requirements.txt"), read("requirements-dev.txt"), read("setup.cfg"), read("Pipfile")].join("\n");
    const p = pythonTool(read, pyproject);
    const px = p.run;
    return {
      ...base,
      pythonVersion: read(".python-version")?.trim() || "3.12",
      installCommand: p.install,
      checkCommand: /\bmypy\b/.test(text) ? `${px}mypy .` : "",
      lintCommand: /\bruff\b/.test(text) ? `${px}ruff check .` : "",
      testCommand: /\bpytest\b/.test(text) || list("tests").length ? `${px}pytest` : "",
    };
  }
  if (stack === "deno") {
    const tasks = taskNames(denoRaw ?? "");
    const isTest = (f: string) => /(^|[._])test\.(ts|tsx|js|jsx|mjs|mts)$/.test(f);
    const hasTests = list("").some(isTest) || list("tests").length > 0 || list("test").length > 0 || list("src").some(isTest);
    return {
      ...base,
      denoVersion: "v2.x",
      installCommand: read("deno.lock") !== null ? "deno install" : "",
      checkCommand: tasks.includes("check") ? "deno task check" : "deno check",
      lintCommand: tasks.includes("lint") ? "deno task lint" : "deno lint && deno fmt --check",
      testCommand: tasks.includes("test") ? "deno task test" : hasTests ? "deno test --allow-all" : "",
    };
  }
  if (stack === "terraform") {
    const tflint = read(".tflint.hcl") !== null;
    return {
      ...base,
      terraformVersion: read(".terraform-version")?.trim() || "",
      tflint,
      // 상태 저장소(backend)에 닿지 않고 문법·참조만 본다. terraform test 는 실제 자원을 만들 수 있어 넣지 않는다
      checkCommand: "terraform init -backend=false -input=false && terraform validate",
      lintCommand: `terraform fmt -check -recursive${tflint ? " && tflint --init && tflint --recursive" : ""}`,
      testCommand: "",
    };
  }
  if (stack === "go") {
    const golangci = [".golangci.yml", ".golangci.yaml", ".golangci.toml"].some((f) => read(f) !== null);
    return { ...base, checkCommand: "go vet ./...", lintCommand: golangci ? "golangci-lint run" : "", testCommand: "go test ./..." };
  }
  if (stack === "rust") {
    return { ...base, checkCommand: "cargo check --all-targets", lintCommand: "cargo clippy --all-targets -- -D warnings", testCommand: "cargo test" };
  }
  if (stack === "dart") {
    const flutter = /^\s*flutter\s*:\s*\n\s+sdk\s*:\s*flutter/m.test(pubspec ?? "") || /\bsdk:\s*flutter\b/.test(pubspec ?? "");
    const tool = flutter ? "flutter" : "dart";
    const hasTests = list("test").length > 0;
    return {
      ...base,
      flutter,
      installCommand: `${tool} pub get`,
      checkCommand: `${tool} analyze`,
      lintCommand: "dart format --output=none --set-exit-if-changed .",
      testCommand: hasTests ? `${tool} test` : "",
    };
  }
  if (stack === "swift") {
    if (read("Package.swift") !== null) {
      return {
        ...base,
        checkCommand: "swift build --build-tests",
        lintCommand: read(".swiftlint.yml") !== null ? "swiftlint --strict" : "",
        testCommand: "swift test",
      };
    }
    // Xcode 프로젝트: 스킴 이름은 프로젝트 이름으로 짐작한다 (다르면 kit.json 에서 고친다). macOS 러너에서만 빌드된다
    const name = xcode!.replace(/\.(xcworkspace|xcodeproj)\/$/i, "");
    const flag = /xcworkspace/i.test(xcode!) ? `-workspace "${name}.xcworkspace"` : `-project "${name}.xcodeproj"`;
    const dest = "-destination 'platform=iOS Simulator,name=iPhone 16'";
    return {
      ...base,
      runner: "macos-latest" as const,
      checkCommand: `xcodebuild build-for-testing ${flag} -scheme "${name}" ${dest} -quiet`,
      lintCommand: read(".swiftlint.yml") !== null ? "swiftlint --strict" : "",
      testCommand: `xcodebuild test ${flag} -scheme "${name}" ${dest} -quiet`,
    };
  }
  if (stack === "cpp") {
    if (cmake !== null) {
      const tests = /\benable_testing\s*\(|\badd_test\s*\(|\bgtest_discover_tests\s*\(|\bcatch_discover_tests\s*\(|include\s*\(\s*CTest\s*\)/i.test(cmake);
      return {
        ...base,
        // Windows 의 Visual Studio 처럼 구성이 여럿인 생성기도 같게 돌도록 --config·-C 를 함께 준다
        checkCommand: "cmake -S . -B build -DCMAKE_BUILD_TYPE=Debug && cmake --build build --config Debug --parallel",
        lintCommand: "",
        testCommand: tests ? "ctest --test-dir build -C Debug --output-on-failure" : "",
      };
    }
    const target = ["test", "check"].find((t) => new RegExp(`^${t}\\s*:`, "m").test(makefile ?? ""));
    return { ...base, checkCommand: "make", lintCommand: "", testCommand: target ? `make ${target}` : "" };
  }
  if (stack === "java") {
    const javaVersion =
      read(".java-version")?.trim().match(/^\d+/)?.[0] ??
      (pom ?? "").match(/<(?:maven\.compiler\.release|maven\.compiler\.source|java\.version|release)>\s*(?:1\.)?(\d+)/)?.[1] ??
      (gradle ?? "").match(/(?:JavaLanguageVersion\.of\(|jvmToolchain\(|JavaVersion\.VERSION_(?:1_)?)(\d+)/)?.[1] ??
      "21";
    if (pom !== null && gradle === null) {
      const mvn = rootFiles.includes("mvnw") || read("mvnw") !== null ? "./mvnw" : "mvn";
      return {
        ...base,
        javaBuild: "maven" as const,
        javaVersion,
        checkCommand: `${mvn} -B -q test-compile`,
        lintCommand: /spotless-maven-plugin/.test(pom) ? `${mvn} -B -q spotless:check` : /maven-checkstyle-plugin/.test(pom) ? `${mvn} -B -q checkstyle:check` : "",
        testCommand: `${mvn} -B test`,
      };
    }
    const g = rootFiles.includes("gradlew") || read("gradlew") !== null ? "./gradlew" : "gradle";
    const text = gradle ?? "";
    // 안드로이드: 루트나 app/ 의 build.gradle 에 Android Gradle 플러그인이 보이면
    const androidText = [text, read("app/build.gradle.kts"), read("app/build.gradle"), read("settings.gradle.kts"), read("settings.gradle")].join("\n");
    if (/com\.android\.(application|library)|\bandroid\s*\{/.test(androidText)) {
      return {
        ...base,
        javaBuild: "gradle" as const,
        android: true,
        javaVersion: read(".java-version")?.trim().match(/^\d+/)?.[0] ?? "17",
        checkCommand: `${g} compileDebugSources compileDebugUnitTestSources`,
        lintCommand: /ktlint/.test(androidText) ? `${g} ktlintCheck` : /detekt/.test(androidText) ? `${g} detekt` : `${g} lintDebug`,
        testCommand: `${g} testDebugUnitTest`,
      };
    }
    return {
      ...base,
      javaBuild: "gradle" as const,
      javaVersion,
      checkCommand: `${g} classes testClasses`,
      lintCommand: /spotless/.test(text) ? `${g} spotlessCheck` : /ktlint/.test(text) ? `${g} ktlintCheck` : /detekt/.test(text) ? `${g} detekt` : /checkstyle/.test(text) ? `${g} checkstyleMain` : "",
      testCommand: `${g} test`,
    };
  }
  if (stack === "dotnet") {
    const gj = read("global.json");
    const sdk = gj?.match(/"version"\s*:\s*"(\d+)\.(\d+)/);
    return {
      ...base,
      dotnetVersion: sdk ? `${sdk[1]}.${sdk[2]}.x` : "8.0.x",
      dotnetGlobalJson: gj !== null,
      installCommand: "dotnet restore",
      checkCommand: "dotnet build --no-restore -warnaserror",
      lintCommand: "dotnet format --verify-no-changes --no-restore",
      testCommand: "dotnet test --no-restore",
    };
  }
  if (stack === "ruby") {
    const gems = gemfile ?? "";
    const has = (name: string) => new RegExp(`gem\\s+['"]${name}['"]`).test(gems);
    return {
      ...base,
      rubyVersion: read(".ruby-version")?.trim().replace(/^ruby-/, "") || "3.3",
      installCommand: "bundle install",
      checkCommand: has("sorbet") ? "bundle exec srb tc" : has("steep") ? "bundle exec steep check" : "",
      lintCommand: has("rubocop") || /rubocop-/.test(gems) ? "bundle exec rubocop" : has("standard") ? "bundle exec standardrb" : "",
      testCommand: has("rspec") || has("rspec-rails") || list("spec").length ? "bundle exec rspec" : read("Rakefile") !== null ? "bundle exec rake test" : "",
    };
  }
  if (stack === "php") {
    let c: { require?: Record<string, string>; "require-dev"?: Record<string, string>; scripts?: Record<string, unknown> } = {};
    try {
      c = JSON.parse(composer ?? "{}");
    } catch {
      /* 깨진 composer.json */
    }
    const deps = { ...c.require, ...c["require-dev"] };
    const has = (name: string) => Object.keys(deps).some((k) => k === name || k.endsWith(`/${name}`));
    const php = deps.php?.match(/(\d+\.\d+)/)?.[1] ?? "8.3";
    return {
      ...base,
      phpVersion: php,
      installCommand: "composer install --no-interaction --prefer-dist --no-progress",
      checkCommand: has("phpstan") || has("larastan") ? "vendor/bin/phpstan analyse --no-progress" : has("psalm") ? "vendor/bin/psalm --no-progress" : "",
      lintCommand: has("php-cs-fixer") ? "vendor/bin/php-cs-fixer fix --dry-run --diff" : has("pint") ? "vendor/bin/pint --test" : has("php_codesniffer") ? "vendor/bin/phpcs" : "",
      testCommand: c.scripts?.test ? "composer test" : has("pest") ? "vendor/bin/pest" : has("phpunit") ? "vendor/bin/phpunit" : "",
    };
  }
  const s = pkg.scripts ?? {};
  const pick = (...names: string[]) => names.find((n) => s[n]);
  // 모노레포: 루트에 스크립트가 없으면 하위 패키지를 모두 돈다 (없는 패키지는 건너뜀)
  const workspaces = read("pnpm-workspace.yaml") !== null || !!pkg.workspaces;
  const all = (name: string) =>
    !workspaces ? "" : pm === "pnpm" ? `pnpm -r --if-present run ${name}` : pm === "npm" ? `npm run ${name} --workspaces --if-present` : pm === "bun" ? `bun run --filter '*' ${name}` : "";
  const check = pick("typecheck", "check", "type-check", "tsc");
  const lint = pick("lint");
  const test = pick("test:unit", "test");
  return {
    ...base,
    ...(pkgRaw !== null && pm === "npm" && read("package-lock.json") === null && read("npm-shrinkwrap.json") === null ? { noLockfile: true } : {}),
    checkCommand: check ? run(pm, check) : all("typecheck"),
    lintCommand: lint ? run(pm, lint) : all("lint"),
    testCommand: test ? (/no test specified/.test(s[test]!) ? "" : run(pm, test)) : all("test"),
  };
}

/** Python 의존성 도구: lock 파일·pyproject 설정으로 고르고, 설치 명령과 실행 앞말을 정한다 */
function pythonTool(read: Read, pyproject: string): { install: string; run: string } {
  if (read("uv.lock") !== null) return { install: "pip install uv && uv sync --all-extras --dev", run: "uv run " };
  if (read("poetry.lock") !== null || /^\[tool\.poetry\]/m.test(pyproject)) {
    // 기본으로 dev 그룹까지 깐다 (optional = true 인 그룹은 빼고)
    return { install: "pip install poetry && poetry install --no-interaction --all-extras", run: "poetry run " };
  }
  if (read("pdm.lock") !== null || /^\[tool\.pdm/m.test(pyproject)) return { install: "pip install pdm && pdm install -G :all", run: "pdm run " };
  if (read("Pipfile") !== null) {
    return { install: `pip install pipenv && pipenv install --dev${read("Pipfile.lock") !== null ? " --deploy" : ""}`, run: "pipenv run " };
  }
  if (/^\[tool\.hatch\.envs/m.test(pyproject)) return { install: "pip install hatch && hatch env create", run: "hatch run " };
  if (read("requirements-dev.txt") !== null) return { install: "pip install -r requirements-dev.txt", run: "" };
  if (read("requirements.txt") !== null) return { install: "pip install -r requirements.txt", run: "" };
  // PEP 735 dependency-groups (pip 25.1 이상의 --group)
  if (/^\[dependency-groups\]/m.test(pyproject) && /^dev\s*=/m.test(pyproject.split(/^\[dependency-groups\]/m)[1] ?? "")) {
    return { install: "pip install --upgrade pip && pip install -e . --group dev", run: "" };
  }
  return { install: 'pip install -e ".[dev]" || pip install -e .', run: "" };
}

/** deno.json(c) 의 tasks 이름 (값이 객체여도, 주석이 있어도) */
export function taskNames(text: string): string[] {
  const src = text.replace(/\/\*[\s\S]*?\*\//g, "").replace(/(^|[^:"])\/\/.*$/gm, "$1");
  const at = /"tasks"\s*:\s*\{/.exec(src);
  if (!at) return [];
  const names: string[] = [];
  let depth = 1;
  for (let i = at.index + at[0].length; i < src.length && depth > 0; i++) {
    const c = src[i]!;
    if (c === '"') {
      const end = src.indexOf('"', i + 1);
      if (end < 0) break;
      const key = src.slice(i + 1, end);
      i = end;
      if (depth === 1 && /^\s*:/.test(src.slice(end + 1))) names.push(key);
    } else if (c === "{" || c === "[") depth++;
    else if (c === "}" || c === "]") depth--;
  }
  return names;
}

/** push 전 검사를 core.hooksPath=.githooks 로 켜는지 (다른 훅 도구가 있으면 그쪽에서 부른다) */
export const usesHooksPath = (o: KitOptions) => o.modules.includes("githooks") && !o.hookManager;

const digest = (text: string) => createHash("sha256").update(text.replace(/\r\n/g, "\n")).digest("hex").slice(0, 16);

const HOOK = (f: string) => ({ type: "command", command: `node "$CLAUDE_PROJECT_DIR/.claude/hooks/${f}"`, timeout: 60 });

const KIT_SETTINGS = {
  env: { BASH_DEFAULT_TIMEOUT_MS: "600000", BASH_MAX_TIMEOUT_MS: "1800000" },
  permissions: {
    deny: [
      "Read(**/.env)",
      "Read(**/.env.local)",
      "Read(**/.env.development)",
      "Read(**/.env.production)",
      "Read(**/.env.staging)",
      "Read(**/.env.test)",
      "Read(**/.env.*.local)",
      "Edit(**/.env)",
      "Edit(**/.env.local)",
      "Edit(**/.env.production)",
    ],
  },
  hooks: {
    PreToolUse: [
      {
        matcher: "Bash",
        hooks: [HOOK("block-env-print.mjs"), HOOK("protect-branch.mjs"), HOOK("block-db-write.mjs"), HOOK("check-sensitive-logging.mjs"), HOOK("check-before-commit.mjs"), HOOK("pr-merge-gate.mjs")],
      },
      { matcher: "Read|Grep", hooks: [HOOK("block-env-print.mjs")] },
    ],
  },
};

type Settings = {
  env?: Record<string, string>;
  permissions?: { deny?: string[]; allow?: string[]; ask?: string[] };
  hooks?: Record<string, { matcher?: string; hooks: { type: string; command: string; timeout?: number }[] }[]>;
  [k: string]: unknown;
};

/** 기존 settings.json 에 키트 설정을 더한다 (있는 것은 건드리지 않는다) */
export function mergeSettings(existing: string | null): string {
  const cur: Settings = existing ? (JSON.parse(existing) as Settings) : {};
  const out: Settings = { ...cur };
  out.env = { ...KIT_SETTINGS.env, ...(cur.env ?? {}) };
  out.permissions = { ...(cur.permissions ?? {}), deny: [...new Set([...(cur.permissions?.deny ?? []), ...KIT_SETTINGS.permissions.deny])] };
  const hooks: NonNullable<Settings["hooks"]> = { ...(cur.hooks ?? {}) };
  for (const [event, groups] of Object.entries(KIT_SETTINGS.hooks)) {
    const list = [...(hooks[event] ?? [])];
    const has = (cmd: string) => list.some((g) => g.hooks?.some((h) => h.command === cmd));
    for (const g of groups) {
      const missing = g.hooks.filter((h) => !has(h.command));
      if (!missing.length) continue;
      const same = list.find((x) => x.matcher === g.matcher);
      if (same) same.hooks = [...same.hooks, ...missing];
      else list.push({ matcher: g.matcher, hooks: missing });
    }
    hooks[event] = list;
  }
  out.hooks = hooks;
  return `${JSON.stringify(out, null, 2)}\n`;
}

export function kitConfig(o: KitOptions, installed: Record<string, string> = {}): string {
  return `${JSON.stringify(
    {
      $comment: "Baton 키트 설정. 훅과 .githooks/pre-push 가 읽습니다. 고쳐도 됩니다 (다시 넣어도 이 파일은 그대로 둡니다)",
      version: KIT_VERSION,
      protectedBranches: o.protectedBranches,
      checkCommand: o.checkCommand,
      lintCommand: o.lintCommand,
      testCommand: o.testCommand,
      ...(o.parts?.length ? { parts: o.parts.map(kitPartConfig) } : {}),
      dbGuard: o.dbGuard,
      mergeGate: true,
      blockPrToProtected: false,
      sensitiveWords: [],
      installed,
    },
    null,
    2,
  )}\n`;
}

/** kit.json 의 parts 한 줄 (훅이 읽는 것만) */
const kitPartConfig = (p: KitPart) => ({ dir: p.dir, stack: p.stack, checkCommand: p.checkCommand, lintCommand: p.lintCommand, testCommand: p.testCommand });

const LOCKS: Record<PackageManager, string> = { pnpm: "pnpm-lock.yaml", npm: "package-lock.json", yarn: "yarn.lock", bun: "bun.lock" };

/** CI 의 준비 단계 (dir 이 있으면 그 폴더 기준) */
function setupSteps(o: Omit<KitPart, "dir">, dir = ""): string[] {
  const at = (p: string) => (dir ? `${dir}/${p}` : p);
  const install = o.noLockfile ? "npm install" : { pnpm: "pnpm install --frozen-lockfile", npm: "npm ci", yarn: "yarn install --frozen-lockfile", bun: "bun install --frozen-lockfile" }[o.packageManager];
  const stack = o.stack ?? "node";
  const other: Record<Exclude<Stack, "node">, string[]> = {
    python: [
      "      - uses: actions/checkout@v4",
      "      - uses: actions/setup-python@v5",
      "        with:",
      `          python-version: ${JSON.stringify(o.pythonVersion ?? "3.12")}`,
      `      - run: ${o.installCommand ?? "pip install -e ."}`,
    ],
    go: ["      - uses: actions/checkout@v4", "      - uses: actions/setup-go@v5", "        with:", `          go-version-file: ${at("go.mod")}`],
    rust: ["      - uses: actions/checkout@v4", "      - run: rustup toolchain install stable --profile minimal --component clippy && rustup default stable"],
    java: [
      "      - uses: actions/checkout@v4",
      "      - uses: actions/setup-java@v4",
      "        with:",
      "          distribution: temurin",
      `          java-version: ${JSON.stringify(o.javaVersion ?? "21")}`,
      `          cache: ${o.javaBuild ?? "maven"}`,
    ],
    dotnet: [
      "      - uses: actions/checkout@v4",
      "      - uses: actions/setup-dotnet@v4",
      "        with:",
      o.dotnetGlobalJson ? `          global-json-file: ${at("global.json")}` : `          dotnet-version: ${JSON.stringify(o.dotnetVersion ?? "8.0.x")}`,
      `      - run: ${o.installCommand ?? "dotnet restore"}`,
    ],
    ruby: [
      "      - uses: actions/checkout@v4",
      "      - uses: ruby/setup-ruby@v1",
      "        with:",
      `          ruby-version: ${JSON.stringify(o.rubyVersion ?? "3.3")}`,
      "          bundler-cache: true",
      ...(dir ? [`          working-directory: ${dir}`] : []),
    ],
    cpp: ["      - uses: actions/checkout@v4"],
    deno: [
      "      - uses: actions/checkout@v4",
      "      - uses: denoland/setup-deno@v2",
      "        with:",
      `          deno-version: ${o.denoVersion ?? "v2.x"}`,
      "          cache: true",
      ...(o.installCommand ? [`      - run: ${o.installCommand}`] : []),
    ],
    terraform: [
      "      - uses: actions/checkout@v4",
      "      - uses: hashicorp/setup-terraform@v4",
      "        with:",
      "          terraform_wrapper: false",
      ...(o.terraformVersion ? [`          terraform_version: ${JSON.stringify(o.terraformVersion)}`] : []),
      ...(o.tflint ? ["      - uses: terraform-linters/setup-tflint@v4"] : []),
    ],
    swift: ["      - uses: actions/checkout@v4"],
    dart: o.flutter
      ? ["      - uses: actions/checkout@v4", "      - uses: subosito/flutter-action@v2", "        with:", "          channel: stable", "          cache: true", `      - run: ${o.installCommand ?? "flutter pub get"}`]
      : ["      - uses: actions/checkout@v4", "      - uses: dart-lang/setup-dart@v1", `      - run: ${o.installCommand ?? "dart pub get"}`],
    php: [
      "      - uses: actions/checkout@v4",
      "      - uses: shivammathur/setup-php@v2",
      "        with:",
      `          php-version: ${JSON.stringify(o.phpVersion ?? "8.3")}`,
      "          tools: composer",
      `      - run: ${o.installCommand ?? "composer install --no-interaction --prefer-dist --no-progress"}`,
    ],
  };
  return stack !== "node" ? other[stack] : [
    "      - uses: actions/checkout@v4",
    ...(o.packageManager === "pnpm"
      ? ["      - uses: pnpm/action-setup@v4", ...(o.pinnedPackageManager ? (dir ? ["        with:", `          package_json_file: ${at("package.json")}`] : []) : ["        with:", "          version: 10"])]
      : []),
    ...(o.packageManager === "bun" ? ["      - uses: oven-sh/setup-bun@v2"] : []),
    "      - uses: actions/setup-node@v4",
    "        with:",
    `          node-version: ${JSON.stringify(o.nodeVersion)}`,
    ...(o.packageManager === "bun" || o.noLockfile ? [] : [`          cache: ${o.packageManager}`, ...(dir ? [`          cache-dependency-path: ${at(LOCKS[o.packageManager])}`] : [])]),
    `      - run: ${install}`,
  ];
}

export function ciWorkflow(o: KitOptions): string {
  const job = (p: Omit<KitPart, "dir">, dir: string, id: string, name: string, cmd: string, extra: string[] = []) =>
    cmd
      ? [
          `  ${dir ? `${dir.replace(/[^A-Za-z0-9_-]/g, "-")}-` : ""}${id}:`,
          `    name: ${dir ? `${dir} ` : ""}${name}`,
          `    runs-on: ${p.runner ?? "ubuntu-latest"}`,
          `    timeout-minutes: ${p.runner === "macos-latest" || p.android ? 40 : 20}`,
          ...(dir ? ["    defaults:", "      run:", `        working-directory: ${dir}`] : []),
          "    steps:",
          ...setupSteps(p, dir),
          `      - run: ${cmd}`,
          ...extra,
        ]
      : [];
  const three = (p: Omit<KitPart, "dir">, dir = "") => [
    ...job(p, dir, "typecheck", "타입 검사", p.checkCommand, (p.stack ?? "node") === "node" ? ["        env:", "          NODE_OPTIONS: --max-old-space-size=4096"] : []),
    ...job(p, dir, "lint", "린트", p.lintCommand),
    ...job(p, dir, "test", "시험", p.testCommand, ["        env:", `          TZ: ${o.timezone}`]),
  ];
  // Dockerfile 은 hadolint 로 (오류만 실패, 경고는 표시만)
  const docker = o.dockerfiles?.length
    ? [
        "  dockerfile-lint:",
        "    name: Dockerfile 린트",
        "    runs-on: ubuntu-latest",
        "    timeout-minutes: 10",
        "    steps:",
        "      - uses: actions/checkout@v4",
        ...o.dockerfiles.flatMap((f) => ["      - uses: hadolint/hadolint-action@v3.1.0", "        with:", `          dockerfile: ${f}`, "          failure-threshold: error"]),
      ]
    : [];
  // 인프라 파일(docker compose·Helm·kustomize·Kubernetes YAML)은 키트의 스크립트로 (도구는 러너에 있으면 쓰고 없으면 받는다)
  const infra = infraArgs(o)
    ? [
        "  infra:",
        "    name: 인프라 검사 (Kubernetes·Helm·docker compose)",
        "    runs-on: ubuntu-latest",
        "    timeout-minutes: 15",
        "    steps:",
        "      - uses: actions/checkout@v4",
        `      - run: ${JSON.stringify(`sh ${INFRA_SCRIPT} ${infraArgs(o)}`)}`,
      ]
    : [];
  const jobs = [...three(o), ...(o.parts ?? []).flatMap((p) => three(p, p.dir)), ...docker, ...infra];
  return [
    "# Baton 키트가 넣은 CI. PR 마다, 그리고 보호 브랜치에 바로 push 했을 때도 타입 검사·린트·시험을 따로 돌린다 (하나가 느려도 다른 결과는 먼저 본다).",
    "# 명령은 .claude/kit.json 과 같게 두세요. 시험이 느리면 matrix 로 나눌 수 있습니다 (vitest --shard=${{ matrix.shard }}/4).",
    "name: ci",
    "on:",
    "  pull_request:",
    ...(o.protectedBranches.length ? ["  push:", `    branches: ${JSON.stringify(o.protectedBranches)}`] : []),
    "  workflow_dispatch: {}",
    "permissions:",
    "  contents: read",
    "concurrency:",
    "  group: ci-${{ github.ref }}",
    "  cancel-in-progress: true",
    "jobs:",
    ...(jobs.length ? jobs : ["  noop:", "    runs-on: ubuntu-latest", "    steps:", '      - run: echo ".claude/kit.json 에 검사 명령을 적고 이 파일을 다시 만드세요"']),
    "",
  ].join("\n");
}

/** GitLab CI: 언어마다 이미지와 준비 명령 */
function gitlabSetup(o: Omit<KitPart, "dir">, cmd: string): { image: string; entrypoint?: boolean; tags?: string[]; setup: string[] } {
  const stack = o.stack ?? "node";
  const apt = (pkgs: string) => `apt-get update -qq && apt-get install -y -qq ${pkgs} > /dev/null`;
  switch (stack) {
    case "node": {
      if (o.packageManager === "bun") return { image: "oven/bun:1", setup: ["bun install --frozen-lockfile"] };
      const install = o.noLockfile ? "npm install" : { pnpm: "pnpm install --frozen-lockfile", npm: "npm ci", yarn: "yarn install --frozen-lockfile", bun: "" }[o.packageManager];
      const pm = o.packageManager === "pnpm" ? [o.pinnedPackageManager ? "npm install -g corepack && corepack enable" : "npm install -g pnpm@10"] : o.packageManager === "yarn" && o.pinnedPackageManager ? ["npm install -g corepack && corepack enable"] : [];
      return { image: `node:${o.nodeVersion}`, setup: [...pm, install] };
    }
    case "python":
      return { image: `python:${o.pythonVersion ?? "3.12"}`, setup: [o.installCommand ?? "pip install -e ."] };
    case "go":
      return { image: /golangci-lint/.test(cmd) ? "golangci/golangci-lint:latest" : "golang:latest", setup: [] };
    case "rust":
      return { image: "rust:latest", setup: ["rustup component add clippy"] };
    case "java": {
      const v = o.javaVersion ?? "21";
      if (o.android) return { image: "ghcr.io/cirruslabs/android-sdk:35", setup: [] };
      if (o.javaBuild === "gradle") return { image: /\.\/gradlew/.test(cmd) ? `eclipse-temurin:${v}` : `gradle:jdk${v}`, setup: [] };
      return { image: /\.\/mvnw/.test(cmd) ? `eclipse-temurin:${v}` : `maven:3-eclipse-temurin-${v}`, setup: [] };
    }
    case "dotnet":
      return { image: `mcr.microsoft.com/dotnet/sdk:${(o.dotnetVersion ?? "8.0.x").replace(/\.x$/, "")}`, setup: [o.installCommand ?? "dotnet restore"] };
    case "ruby":
      return { image: `ruby:${o.rubyVersion ?? "3.3"}`, setup: ["bundle install"] };
    case "php":
      return {
        image: `php:${o.phpVersion ?? "8.3"}-cli`,
        setup: [apt("git unzip"), "curl -sS https://getcomposer.org/installer | php -- --install-dir=/usr/local/bin --filename=composer", o.installCommand ?? "composer install --no-interaction --prefer-dist --no-progress"],
      };
    case "cpp":
      return { image: "gcc:latest", setup: /cmake/.test(cmd) ? [apt("cmake")] : [] };
    case "dart":
      return { image: o.flutter ? "ghcr.io/cirruslabs/flutter:stable" : "dart:stable", setup: [o.installCommand ?? "dart pub get"] };
    case "swift":
      // Xcode 는 GitLab 의 macOS 러너 (gitlab.com Premium 이상, 사내 GitLab 은 macOS 러너를 따로 등록)
      if (o.runner === "macos-latest") return { image: "", tags: ["saas-macos-medium-m1"], setup: [] };
      return { image: /swiftlint/.test(cmd) ? "ghcr.io/realm/swiftlint:latest" : "swift:latest", setup: [] };
    case "deno":
      return { image: "denoland/deno:latest", setup: o.installCommand ? [o.installCommand] : [] };
    case "terraform":
      return {
        image: `hashicorp/terraform:${o.terraformVersion || "latest"}`,
        entrypoint: true,
        setup: /tflint/.test(cmd)
          ? ["wget -qO /tmp/tflint.zip https://github.com/terraform-linters/tflint/releases/latest/download/tflint_linux_amd64.zip && unzip -qo /tmp/tflint.zip -d /usr/local/bin"]
          : [],
      };
  }
}

/** .gitlab-ci.yml: MR 마다 타입 검사·린트·시험을 따로 (폴더별 검사·Dockerfile 린트 포함) */
export function gitlabCi(o: KitOptions, opts: { dbPipeline?: boolean } = {}): string {
  const s = (v: string) => JSON.stringify(v);
  const job = (p: Omit<KitPart, "dir">, dir: string, id: string, name: string, cmd: string, env: Record<string, string> = {}) => {
    if (!cmd) return [];
    const g = gitlabSetup(p, cmd);
    const vars = Object.entries(env);
    return [
      "",
      `${dir ? `${dir.replace(/[^A-Za-z0-9_-]/g, "-")}-` : ""}${id}:`,
      `  # ${dir ? `${dir} ` : ""}${name}`,
      "  extends: .cp-check",
      ...(g.image ? (g.entrypoint ? [`  image:`, `    name: ${s(g.image)}`, `    entrypoint: [""]`] : [`  image: ${s(g.image)}`]) : []),
      ...(g.tags ? ["  tags:", ...g.tags.map((t) => `    - ${t}`)] : []),
      `  timeout: ${p.runner === "macos-latest" || p.android ? 40 : 20} minutes`,
      ...(vars.length ? ["  variables:", ...vars.map(([k, v]) => `    ${k}: ${s(v)}`)] : []),
      ...(dir || g.setup.length ? ["  before_script:", ...(dir ? [`    - cd ${s(dir)}`] : []), ...g.setup.map((x) => `    - ${s(x)}`)] : []),
      "  script:",
      `    - ${s(cmd)}`,
    ];
  };
  const three = (p: Omit<KitPart, "dir">, dir = "") => [
    ...job(p, dir, "typecheck", "타입 검사", p.checkCommand, (p.stack ?? "node") === "node" ? { NODE_OPTIONS: "--max-old-space-size=4096" } : {}),
    ...job(p, dir, "lint", "린트", p.lintCommand),
    ...job(p, dir, "test", "시험", p.testCommand, { TZ: o.timezone }),
  ];
  const docker = o.dockerfiles?.length
    ? [
        "",
        "dockerfile-lint:",
        "  # Dockerfile 린트 (오류만 실패, 경고는 표시만)",
        "  extends: .cp-check",
        "  image: hadolint/hadolint:latest-debian",
        "  timeout: 10 minutes",
        "  script:",
        ...o.dockerfiles.map((f) => `    - ${s(`hadolint --failure-threshold error ${f}`)}`),
      ]
    : [];
  // 인프라: Kubernetes·Helm 은 alpine 에 도구를 받아서, docker compose 는 docker CLI 이미지에서
  const k8s = infraArgs(o, "k8s");
  const compose = infraArgs(o, "compose");
  const infra = [
    ...(k8s ? ["", "k8s-check:", "  # Kubernetes·Helm·kustomize (kubeconform)", "  extends: .cp-check", '  image: "alpine:3.20"', "  timeout: 15 minutes", "  script:", `    - ${s(`sh ${INFRA_SCRIPT} ${k8s}`)}`] : []),
    ...(compose ? ["", "compose-check:", "  # docker compose 파일 검사", "  extends: .cp-check", '  image: "docker:cli"', "  timeout: 10 minutes", "  script:", `    - ${s(`sh ${INFRA_SCRIPT} ${compose}`)}`] : []),
  ];
  const jobs = [...three(o), ...(o.parts ?? []).flatMap((p) => three(p, p.dir)), ...docker, ...infra];
  const text = [
    `# ${KIT_MARK}가 넣은 CI. MR 마다 타입 검사·린트·시험을 따로 돌린다 (하나가 느려도 다른 결과는 먼저 본다).`,
    "# 명령은 .claude/kit.json 과 같게 두세요. 같은 MR 에 새 커밋이 오면 앞의 파이프라인은 멈춥니다.",
    "# 일정·기본 브랜치 push 파이프라인은 DB 파이프라인처럼 그때 도는 작업만 돌고, 아래 검사는 돌지 않습니다.",
    "workflow:",
    "  auto_cancel:",
    "    on_new_commit: interruptible",
    "  rules:",
    '    - if: $CI_PIPELINE_SOURCE == "merge_request_event"',
    '    - if: $CI_PIPELINE_SOURCE == "web"',
    '    - if: $CI_PIPELINE_SOURCE == "schedule"',
    '    - if: $CI_COMMIT_BRANCH == $CI_DEFAULT_BRANCH && $CI_PIPELINE_SOURCE == "push"',
    "",
    "default:",
    "  interruptible: true",
    "",
    ".cp-check:",
    "  rules:",
    '    - if: $CI_PIPELINE_SOURCE == "merge_request_event"',
    '    - if: $CI_PIPELINE_SOURCE == "web" && $CP_DB_PIPELINE != "1"',
    ...(jobs.length ? jobs : ["", "noop:", "  extends: .cp-check", "  script:", `    - ${s("echo .claude/kit.json 에 검사 명령을 적고 이 파일을 다시 만드세요")}`]),
    "",
  ].join("\n");
  return opts.dbPipeline ? withDbInclude(text) : text;
}

/**
 * azure-pipelines.yml: PR 마다 타입 검사·린트·시험을 따로.
 * Azure Repos 는 YAML 의 pr 트리거를 쓰지 않아, Baton 이 기본 브랜치 보호를 걸 때 이 파일을 빌드 유효성 검사로 등록한다.
 * 작업은 Microsoft 호스팅 ubuntu 에이전트에서 GitLab 판과 같은 언어 이미지를 docker 로 돌린다 (컨테이너 작업의 glibc·ENTRYPOINT 제약을 피함).
 */
export function azurePipelines(o: KitOptions): string {
  const sq = (v: string) => `'${v.replace(/'/g, `'\\''`)}'`;
  const s = (v: string) => JSON.stringify(v);
  const job = (p: Omit<KitPart, "dir">, dir: string, id: string, name: string, cmd: string, env: Record<string, string> = {}) => {
    if (!cmd) return [];
    const g = gitlabSetup(p, cmd);
    const label = `${dir ? `${dir} ` : ""}${name}`;
    const lines = ["set -e", ...(dir ? [`cd ${sq(dir)}`] : []), ...g.setup, cmd];
    const mac = !g.image;
    const run = mac
      ? lines.map((l) => `          ${l}`)
      : [
          `          docker run --rm --entrypoint sh -v "$(Build.SourcesDirectory):/src" -w /src \\`,
          ...Object.entries(env).map(([k, v]) => `            -e ${k}=${sq(v)} \\`),
          `            ${g.image} -c ${sq(lines.join("; "))}`,
        ];
    return [
      "",
      `  - job: ${`${dir ? `${dir.replace(/[^A-Za-z0-9_]/g, "_")}_` : ""}${id}`}`,
      `    displayName: ${s(label)}`,
      "    pool:",
      `      vmImage: ${mac ? "macOS-latest" : "ubuntu-latest"}`,
      `    timeoutInMinutes: ${mac || p.android ? 40 : 20}`,
      "    steps:",
      "      - checkout: self",
      "      - script: |",
      ...run,
      `        displayName: ${s(label)}`,
      ...(mac && Object.keys(env).length ? ["        env:", ...Object.entries(env).map(([k, v]) => `          ${k}: ${s(v)}`)] : []),
    ];
  };
  const three = (p: Omit<KitPart, "dir">, dir = "") => [
    ...job(p, dir, "typecheck", "타입 검사", p.checkCommand, (p.stack ?? "node") === "node" ? { NODE_OPTIONS: "--max-old-space-size=4096" } : {}),
    ...job(p, dir, "lint", "린트", p.lintCommand),
    ...job(p, dir, "test", "시험", p.testCommand, { TZ: o.timezone }),
  ];
  const docker = o.dockerfiles?.length
    ? [
        "",
        "  - job: dockerfile_lint",
        `    displayName: ${s("Dockerfile 린트")}`,
        "    pool:",
        "      vmImage: ubuntu-latest",
        "    timeoutInMinutes: 10",
        "    steps:",
        "      - checkout: self",
        "      - script: |",
        ...o.dockerfiles.map((f) => `          docker run --rm -i hadolint/hadolint:latest-debian hadolint --failure-threshold error - < ${sq(f)}`),
        `        displayName: ${s("Dockerfile 린트 (오류만 실패)")}`,
      ]
    : [];
  // 인프라: Microsoft 호스팅 ubuntu 에이전트에 docker compose·helm·kustomize 가 있다 (없는 것은 스크립트가 받는다)
  const infra = infraArgs(o)
    ? [
        "",
        "  - job: infra",
        `    displayName: ${s("인프라 검사 (Kubernetes·Helm·docker compose)")}`,
        "    pool:",
        "      vmImage: ubuntu-latest",
        "    timeoutInMinutes: 15",
        "    steps:",
        "      - checkout: self",
        `      - script: ${s(`sh ${INFRA_SCRIPT} ${infraArgs(o)}`)}`,
        `        displayName: ${s("인프라 검사")}`,
      ]
    : [];
  const jobs = [...three(o), ...(o.parts ?? []).flatMap((p) => three(p, p.dir)), ...docker, ...infra];
  return [
    `# ${KIT_MARK}가 넣은 CI. PR 마다 타입 검사·린트·시험을 따로 돌린다 (하나가 느려도 다른 결과는 먼저 본다).`,
    "# 명령은 .claude/kit.json 과 같게 두세요.",
    "# Azure Repos 는 YAML 로 PR 트리거를 걸 수 없습니다. Baton 설정에서 기본 브랜치 보호를 걸면 이 파일을 PR 검사(빌드 유효성 검사)로 등록합니다.",
    "# 작업은 Microsoft 호스팅 에이전트에서 언어 이미지를 docker 로 돌립니다. 자체 에이전트를 쓰면 그 에이전트에 docker 가 있어야 합니다.",
    "trigger: none",
    "",
    "jobs:",
    ...(jobs.length
      ? jobs
      : ["", "  - job: noop", "    pool:", "      vmImage: ubuntu-latest", "    steps:", `      - script: echo ${sq(".claude/kit.json 에 검사 명령을 적고 이 파일을 다시 만드세요")}`]),
    "",
  ].join("\n");
}

/**
 * bitbucket-pipelines.yml: PR 마다 타입 검사·린트·시험을 동시에(parallel). 단계마다 GitLab 판과 같은 언어 이미지.
 * 환경변수는 단계마다 export 로 (Bitbucket 은 단계별 variables 가 없다). macOS 는 Bitbucket 클라우드에 없어 자체 러너(self.hosted, macos)로.
 */
export function bitbucketPipelines(o: KitOptions): string {
  const s = (v: string) => JSON.stringify(v);
  const step = (p: Omit<KitPart, "dir">, dir: string, name: string, cmd: string, env: Record<string, string> = {}) => {
    if (!cmd) return [];
    const g = gitlabSetup(p, cmd);
    const mac = !g.image;
    return [
      "          - step:",
      `              name: ${s(`${dir ? `${dir} ` : ""}${name}`)}`,
      ...(mac ? ["              runs-on:", "                - self.hosted", "                - macos"] : [`              image: ${s(g.image)}`]),
      `              max-time: ${mac || p.android ? 40 : 20}`,
      "              script:",
      ...Object.entries(env).map(([k, v]) => `                - ${s(`export ${k}=${JSON.stringify(v)}`)}`),
      ...(dir ? [`                - ${s(`cd ${JSON.stringify(dir)}`)}`] : []),
      ...g.setup.map((x) => `                - ${s(x)}`),
      `                - ${s(cmd)}`,
    ];
  };
  const three = (p: Omit<KitPart, "dir">, dir = "") => [
    step(p, dir, "타입 검사", p.checkCommand, (p.stack ?? "node") === "node" ? { NODE_OPTIONS: "--max-old-space-size=4096" } : {}),
    step(p, dir, "린트", p.lintCommand),
    step(p, dir, "시험", p.testCommand, { TZ: o.timezone }),
  ];
  const docker = o.dockerfiles?.length
    ? [
        [
          "          - step:",
          `              name: ${s("Dockerfile 린트 (오류만 실패)")}`,
          '              image: "hadolint/hadolint:latest-debian"',
          "              max-time: 10",
          "              script:",
          ...o.dockerfiles.map((f) => `                - ${s(`hadolint --failure-threshold error ${f}`)}`),
        ],
      ]
    : [];
  // 인프라: Kubernetes·Helm 은 alpine 에 도구를 받아서, docker compose 는 docker CLI 이미지에서
  const k8s = infraArgs(o, "k8s");
  const compose = infraArgs(o, "compose");
  const infraStep = (name: string, image: string, args: string) => [
    "          - step:",
    `              name: ${s(name)}`,
    `              image: ${s(image)}`,
    "              max-time: 15",
    "              script:",
    `                - ${s(`sh ${INFRA_SCRIPT} ${args}`)}`,
  ];
  const infra = [...(k8s ? [infraStep("Kubernetes·Helm 검사", "alpine:3.20", k8s)] : []), ...(compose ? [infraStep("docker compose 검사", "docker:cli", compose)] : [])];
  const steps = [...three(o), ...(o.parts ?? []).flatMap((p) => three(p, p.dir)), ...docker, ...infra].filter((x) => x.length);
  // parallel 은 단계가 둘 이상일 때만 쓸 수 있다
  const body = !steps.length
    ? ["      - step:", `          name: ${s("검사 명령 없음")}`, "          script:", `            - ${s("echo .claude/kit.json 에 검사 명령을 적고 이 파일을 다시 만드세요")}`]
    : steps.length === 1
      ? steps[0]!.map((l) => l.slice(4))
      : ["      - parallel:", ...steps.flat()];
  return [
    `# ${KIT_MARK}가 넣은 CI. PR 마다 타입 검사·린트·시험을 동시에 돌린다 (하나가 느려도 다른 결과는 먼저 본다).`,
    "# 명령은 .claude/kit.json 과 같게 두세요.",
    "# 저장소 설정 → Pipelines → Settings 에서 Pipelines 를 켜야 돕니다. 기본 브랜치 보호를 걸면 '빌드 통과' 조건이 함께 걸립니다.",
    "pipelines:",
    "  pull-requests:",
    "    '**':",
    ...body,
    "",
  ].join("\n");
}

const CLAUDE_IMPORT = "@.claude/KIT.md";
const ATTR = ["# Baton 키트: 훅은 LF 여야 Windows 에서도 돈다", ".claude/hooks/* text eol=lf", ".githooks/* text eol=lf", ".claude/ci/* text eol=lf"];

/** 넣을 파일 목록 */
export function plan(o: KitOptions, read: Read, list: List = noList, host: Host = "github"): PlannedFile[] {
  const out: PlannedFile[] = [];
  const put = (path: string, text: string, extra: Partial<PlannedFile> = {}) => {
    const cur = read(path);
    out.push({ path, text, action: cur === null ? "create" : cur.replace(/\r\n/g, "\n") === text ? "same" : "update", ...extra });
  };
  // 키트가 넣었던 파일의 해시 (kit.json installed). 이것과 다르면 사람이 고친 것이라 덮어쓰지 않는다
  const cfgRaw = read(".claude/kit.json");
  let cfg: Record<string, unknown> | null = null;
  try {
    cfg = cfgRaw === null ? null : (JSON.parse(cfgRaw) as Record<string, unknown>);
  } catch {
    cfg = null;
  }
  const installed: Record<string, string> = { ...((cfg?.installed as Record<string, string> | undefined) ?? {}) };
  const managed: string[] = [];
  const own = (path: string, text: string, extra: Partial<PlannedFile> = {}) => {
    const cur = read(path);
    managed.push(path);
    if (cur === null || cur.replace(/\r\n/g, "\n") === text || installed[path] === digest(cur)) return put(path, text, extra);
    out.push({
      path,
      text: cur,
      action: "skip",
      note: installed[path] ? "키트가 넣은 뒤 직접 고친 파일이라 그대로 둡니다 (키트 판으로 바꾸려면 지우고 다시 넣으세요)" : "원래 있던 같은 이름의 파일이라 그대로 둡니다",
    });
  };
  const has = (m: KitModule) => o.modules.includes(m);
  const files = Object.entries(FILES);
  const stack = o.stack ?? "node";

  if (has("claude")) {
    for (const [p, t] of files.filter(([p]) => p.startsWith(".claude/") && p !== INFRA_SCRIPT)) {
      if (p === ".claude/branch-allowlist.txt" && read(p) !== null) continue;
      own(p, t);
    }
    const st = read(".claude/settings.json");
    const nodeNote = stack === "node" ? undefined : "훅은 Node 로 돕니다. Claude Code 를 쓰는 PC 에 Node 가 있어야 합니다";
    try {
      const merged = mergeSettings(st);
      out.push({
        path: ".claude/settings.json",
        text: merged,
        action: st === null ? "create" : merged === st.replace(/\r\n/g, "\n") ? "same" : "merge",
        note: [st === null ? undefined : "기존 설정에 키트의 훅·금지 규칙만 더합니다", nodeNote].filter(Boolean).join(". ") || undefined,
      });
    } catch {
      out.push({ path: ".claude/settings.json", text: st ?? "", action: "skip", note: "JSON 이 아니라 합치지 못했습니다. 직접 훅을 더하세요" });
    }
    const md = read("CLAUDE.md");
    if (md === null) put("CLAUDE.md", `# 프로젝트 규칙\n\n<!-- 이 프로젝트의 스택, 명령, 근거 문서 위치를 적으세요 -->\n\n${CLAUDE_IMPORT}\n`);
    else if (md.includes(CLAUDE_IMPORT)) out.push({ path: "CLAUDE.md", text: md, action: "same" });
    else out.push({ path: "CLAUDE.md", text: `${md.replace(/\s*$/, "")}\n\n<!-- Baton 공통 규칙 -->\n${CLAUDE_IMPORT}\n`, action: "merge", note: "끝에 공통 규칙 불러오기 한 줄을 더합니다" });
  }
  if (has("claude") || has("githooks")) {
    const ga = read(".gitattributes");
    const missing = ATTR.filter((l) => !(ga ?? "").split(/\r?\n/).includes(l));
    if (ga === null) put(".gitattributes", `${ATTR.join("\n")}\n`);
    else if (missing.length) out.push({ path: ".gitattributes", text: `${ga.replace(/\s*$/, "")}\n\n${missing.join("\n")}\n`, action: "merge", note: "훅 줄바꿈(LF) 규칙을 더합니다" });
  }
  if (has("githooks")) {
    for (const [p, t] of files.filter(([p]) => p.startsWith(".githooks/"))) own(p, t, { executable: p === ".githooks/pre-push" });
    const call = 'node .githooks/pre-push.mjs "$@"';
    if (o.hookManager === "husky") {
      const cur = read(".husky/pre-push");
      const note = "husky 가 git 훅을 맡고 있어 hooksPath 는 그대로 두고, husky 의 pre-push 에서 키트 검사를 부릅니다";
      if (cur === null) put(".husky/pre-push", `${call}\n`, { executable: true, note });
      else if (!cur.includes(".githooks/pre-push.mjs")) out.push({ path: ".husky/pre-push", text: `${cur.replace(/\s*$/, "")}\n${call}\n`, action: "merge", executable: true, note });
    } else if (o.hookManager === "pre-commit") {
      out.push({
        path: PRE_COMMIT_FILE,
        text: read(PRE_COMMIT_FILE) ?? "",
        action: "skip",
        note:
          "pre-commit 이 git 훅을 맡고 있어 hooksPath 를 바꾸지 않습니다 (바꾸면 pre-commit 훅이 꺼집니다). " +
          "이 파일의 repos 에 local 훅(id: cp-pre-push, entry: `node .githooks/pre-push.mjs`, language: system, stages: [pre-push], pass_filenames: false, always_run: true)을 더하고, 각자 한 번 `pre-commit install --hook-type pre-push`",
      });
    } else if (o.hookManager) {
      const where = o.hookManager === "lefthook" ? (LEFTHOOK_FILES.find((f) => read(f) !== null) ?? "lefthook.yml") : "package.json";
      out.push({
        path: where,
        text: read(where) ?? "",
        action: "skip",
        note: `${o.hookManager} 가 git 훅을 맡고 있어 hooksPath 를 바꾸지 않습니다. ${o.hookManager} 의 pre-push 에 \`${call}\` 를 더하세요`,
      });
    }
  }
  // 인프라 파일이 있으면 CI 가 부르는 검사 스크립트
  if (has("ci") && o.infra) own(INFRA_SCRIPT, FILES[INFRA_SCRIPT]!, { executable: true });
  if (has("ci") && host === "bitbucket") {
    const p = "bitbucket-pipelines.yml";
    if (otherBitbucketPipelines(read)) out.push({ path: p, text: read(p)!, action: "skip", note: "이미 다른 bitbucket-pipelines.yml 이 있어 건드리지 않습니다. 키트 검사를 쓰려면 그 파일의 pull-requests 에 같은 일을 더하세요" });
    else put(p, withBitbucketDb(bitbucketPipelines(o), bitbucketDbBlock(read(p))));
  } else if (has("ci") && host === "azure") {
    const p = "azure-pipelines.yml";
    if (otherAzurePipelines(read)) out.push({ path: p, text: read(p)!, action: "skip", note: "이미 다른 azure-pipelines.yml 이 있어 건드리지 않습니다. 키트 검사를 쓰려면 그 파일에 같은 일을 더하세요" });
    else put(p, azurePipelines(o));
  } else if (has("ci") && host === "gitlab") {
    const p = ".gitlab-ci.yml";
    if (otherGitlabCi(read)) out.push({ path: p, text: read(p)!, action: "skip", note: "이미 다른 .gitlab-ci.yml 이 있어 건드리지 않습니다. 키트 검사를 쓰려면 그 파일에 같은 일을 더하세요" });
    else put(p, gitlabCi(o, { dbPipeline: read(GITLAB_DB_FILE) !== null }));
  } else if (has("ci")) {
    const p = ".github/workflows/ci.yml";
    const cur = read(p);
    const others = otherWorkflows(read, list).filter((n) => n !== "ci.yml");
    if (cur !== null && !isKitFile(cur)) out.push({ path: p, text: cur, action: "skip", note: "이미 다른 ci.yml 이 있어 건드리지 않습니다" });
    else put(p, ciWorkflow(o), others.length ? { note: `다른 워크플로(${others.join(", ")})가 이미 있어 같은 검사가 두 번 돌 수 있습니다. 겹치면 하나를 끄세요` } : {});
  }
  if (has("pr") && host === "bitbucket") {
    // Bitbucket Cloud 는 파일로 된 PR 틀·CODEOWNERS 를 쓰지 않는다
  } else if (has("pr") && host === "azure") {
    // Azure Repos 는 CODEOWNERS 를 쓰지 않는다 (자동 검토자는 브랜치 정책에서)
    own(".azuredevops/pull_request_template.md", FILES[".github/pull_request_template.md"]!);
  } else if (has("pr") && host === "gitlab") {
    own(".gitlab/merge_request_templates/Default.md", FILES[".github/pull_request_template.md"]!);
    // GitLab 은 CODEOWNERS 를 루트·docs/·.gitlab/ 순서로 찾고 처음 것만 쓴다
    if (["CODEOWNERS", "docs/CODEOWNERS", ".gitlab/CODEOWNERS"].every((f) => read(f) === null)) put(".gitlab/CODEOWNERS", FILES[".github/CODEOWNERS"]!.replace("/.github/", "/.gitlab/"));
  } else if (has("pr")) {
    own(".github/pull_request_template.md", FILES[".github/pull_request_template.md"]!);
    // GitHub 은 .github/ → 루트 → docs/ 순서로 찾아 처음 것만 쓴다. 어디든 이미 있으면 새로 넣지 않는다 (넣으면 기존 규칙을 덮는다)
    const owners = [".github/CODEOWNERS", "CODEOWNERS", "docs/CODEOWNERS"].find((f) => read(f) !== null);
    if (!owners) put(".github/CODEOWNERS", FILES[".github/CODEOWNERS"]!);
    else if (owners !== ".github/CODEOWNERS") out.push({ path: owners, text: read(owners)!, action: "skip", note: "이미 있는 CODEOWNERS 를 그대로 씁니다 (키트 것은 넣지 않습니다)" });
  }
  // kit.json: 처음이면 만들고, 있으면 사람이 고친 값은 두고 버전·설치 기록만 고친다
  for (const f of out) if (managed.includes(f.path) && f.action !== "skip") installed[f.path] = digest(f.text);
  if (has("claude") || has("githooks")) {
    if (cfgRaw === null) put(".claude/kit.json", kitConfig(o, installed));
    else if (!cfg) out.push({ path: ".claude/kit.json", text: cfgRaw, action: "skip", note: "JSON 이 아니라 고치지 못했습니다" });
    else {
      const { installed: _old, ...rest } = cfg;
      // 폴더별 검사(parts)는 처음 짐작할 때만 넣는다. 이미 있으면 사람이 고친 것으로 보고 그대로 둔다
      const parts = rest.parts === undefined && o.parts?.length ? { parts: o.parts.map(kitPartConfig) } : {};
      const text = `${JSON.stringify({ ...rest, ...parts, version: KIT_VERSION, installed }, null, 2)}\n`;
      out.push({
        path: ".claude/kit.json",
        text,
        action: text === cfgRaw.replace(/\r\n/g, "\n") ? "same" : "merge",
        note: "검사 명령 등 고친 값은 그대로 두고 키트 버전·설치 기록만 고칩니다",
      });
    }
  }
  return out;
}

/** 바뀌는 것만 */
export const changes = (files: PlannedFile[]) => files.filter((f) => f.action === "create" || f.action === "update" || f.action === "merge");

/** 이 저장소에 키트가 들어 있는지와 버전 */
export function installedVersion(read: Read): string | null {
  try {
    const c = read(".claude/kit.json");
    return c === null ? null : String((JSON.parse(c) as { version?: unknown }).version ?? "?");
  } catch {
    return "?";
  }
}
