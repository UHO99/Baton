/**
 * Control Plane 공통 키트: 어느 프로젝트에나 도움이 되는 Claude Code 스킬·에이전트·훅과 CI·PR 틀.
 * (플래너 키트에서 프로젝트 고유 부분을 걷어 내고 일반화했다)
 *
 *   detect(읽기)        → 저장소를 보고 패키지 관리자·검사 명령을 짐작
 *   plan(옵션, 읽기)     → 넣을 파일 목록. 이미 있는 파일은 합치거나(settings.json·CLAUDE.md·.gitattributes) 건너뛴다(CODEOWNERS)
 *
 * 쓰는 곳: API(GitHub App 으로 PR 열기), CLI(cplane kit, 로컬 폴더에 바로 쓰기)
 */
import { FILES } from "./files.generated.js";

export const KIT_VERSION = "1";

export const MODULES = {
  claude: { label: "Claude Code (규칙·스킬·에이전트·훅)", detail: "KIT.md 규칙, /lesson, qa-review·screen-qa·spec·build-team·db-migration 스킬, 에이전트 6개, 안전 훅 6개" },
  githooks: { label: "git push 전 검사", detail: ".githooks/pre-push: 보호 브랜치 막기 + 타입·린트·시험 (core.hooksPath 설정 필요)" },
  ci: { label: "GitHub Actions CI", detail: ".github/workflows/ci.yml: PR 마다 타입·린트·시험을 따로" },
  pr: { label: "PR 틀", detail: "PR 템플릿과 CODEOWNERS 틀" },
} as const;
export type KitModule = keyof typeof MODULES;

export type PackageManager = "pnpm" | "npm" | "yarn" | "bun";
export interface KitOptions {
  modules: KitModule[];
  packageManager: PackageManager;
  /** package.json 에 packageManager 칸이 있으면 CI 에서 pnpm 버전을 따로 적지 않는다 */
  pinnedPackageManager?: boolean;
  nodeVersion: string;
  checkCommand: string;
  lintCommand: string;
  testCommand: string;
  protectedBranches: string[];
  /** AI 의 DB 쓰기 명령을 막는 훅 */
  dbGuard: boolean;
  /** CI 시험의 시간대 (날짜 버그를 로컬과 같게) */
  timezone: string;
}

export type Read = (path: string) => string | null;

export interface PlannedFile {
  path: string;
  text: string;
  action: "create" | "update" | "merge" | "same" | "skip";
  /** 실행 권한이 필요한 파일 (git 훅) */
  executable?: boolean;
  note?: string;
}

const run = (pm: PackageManager, script: string) => (pm === "npm" ? `npm run ${script}` : pm === "yarn" ? `yarn ${script}` : `${pm} run ${script}`);

/** 저장소를 보고 옵션을 짐작한다 */
export function detect(read: Read): KitOptions {
  let pkg: { scripts?: Record<string, string>; engines?: { node?: string }; packageManager?: string } = {};
  try {
    pkg = JSON.parse(read("package.json") ?? "{}");
  } catch {
    /* package.json 이 깨졌으면 빈 것으로 */
  }
  const pm: PackageManager = read("pnpm-lock.yaml") !== null ? "pnpm" : read("yarn.lock") !== null ? "yarn" : read("bun.lockb") !== null || read("bun.lock") !== null ? "bun" : "npm";
  const s = pkg.scripts ?? {};
  const pick = (...names: string[]) => names.find((n) => s[n]);
  const check = pick("typecheck", "check", "type-check", "tsc");
  const lint = pick("lint");
  const test = pick("test:unit", "test");
  const nvm = read(".nvmrc")?.trim().replace(/^v/, "");
  const engines = pkg.engines?.node?.match(/\d+/)?.[0];
  return {
    modules: ["claude", "githooks", "ci", "pr"],
    packageManager: pm,
    pinnedPackageManager: !!pkg.packageManager,
    nodeVersion: nvm && /^\d/.test(nvm) ? nvm : (engines ?? "22"),
    checkCommand: check ? run(pm, check) : "",
    lintCommand: lint ? run(pm, lint) : "",
    testCommand: test && !/no test specified/.test(s[test]!) ? run(pm, test) : "",
    protectedBranches: ["main", "master"],
    dbGuard: ["drizzle.config.ts", "drizzle.config.js", "prisma/schema.prisma", "supabase/config.toml", "alembic.ini", "knexfile.js"].some((f) => read(f) !== null),
    timezone: "Asia/Seoul",
  };
}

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

export function kitConfig(o: KitOptions): string {
  return `${JSON.stringify(
    {
      $comment: "Control Plane 키트 설정. 훅과 .githooks/pre-push 가 읽습니다. 고쳐도 됩니다 (다시 넣어도 이 파일은 그대로 둡니다)",
      version: KIT_VERSION,
      protectedBranches: o.protectedBranches,
      checkCommand: o.checkCommand,
      lintCommand: o.lintCommand,
      testCommand: o.testCommand,
      dbGuard: o.dbGuard,
      mergeGate: true,
      blockPrToProtected: false,
      sensitiveWords: [],
    },
    null,
    2,
  )}\n`;
}

export function ciWorkflow(o: KitOptions): string {
  const install = { pnpm: "pnpm install --frozen-lockfile", npm: "npm ci", yarn: "yarn install --frozen-lockfile", bun: "bun install --frozen-lockfile" }[o.packageManager];
  const setup = [
    "      - uses: actions/checkout@v4",
    ...(o.packageManager === "pnpm" ? ["      - uses: pnpm/action-setup@v4", ...(o.pinnedPackageManager ? [] : ["        with:", "          version: 10"])] : []),
    ...(o.packageManager === "bun" ? ["      - uses: oven-sh/setup-bun@v2"] : []),
    "      - uses: actions/setup-node@v4",
    "        with:",
    `          node-version: ${JSON.stringify(o.nodeVersion)}`,
    ...(o.packageManager === "bun" ? [] : [`          cache: ${o.packageManager}`]),
    `      - run: ${install}`,
  ];
  const job = (id: string, name: string, cmd: string, extra: string[] = []) =>
    cmd ? [`  ${id}:`, `    name: ${name}`, "    runs-on: ubuntu-latest", "    timeout-minutes: 20", "    steps:", ...setup, `      - run: ${cmd}`, ...extra] : [];
  const jobs = [
    ...job("typecheck", "타입 검사", o.checkCommand, ["        env:", "          NODE_OPTIONS: --max-old-space-size=4096"]),
    ...job("lint", "린트", o.lintCommand),
    ...job("test", "시험", o.testCommand, ["        env:", `          TZ: ${o.timezone}`]),
  ];
  return [
    "# Control Plane 키트가 넣은 CI. PR 마다 타입 검사·린트·시험을 따로 돌린다 (하나가 느려도 다른 결과는 먼저 본다).",
    "# 명령은 .claude/kit.json 과 같게 두세요. 시험이 느리면 matrix 로 나눌 수 있습니다 (vitest --shard=${{ matrix.shard }}/4).",
    "name: ci",
    "on:",
    "  pull_request:",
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

const CLAUDE_IMPORT = "@.claude/KIT.md";
const ATTR = ["# Control Plane 키트: 훅은 LF 여야 Windows 에서도 돈다", ".claude/hooks/* text eol=lf", ".githooks/* text eol=lf"];

/** 넣을 파일 목록 */
export function plan(o: KitOptions, read: Read): PlannedFile[] {
  const out: PlannedFile[] = [];
  const put = (path: string, text: string, extra: Partial<PlannedFile> = {}) => {
    const cur = read(path);
    out.push({ path, text, action: cur === null ? "create" : cur.replace(/\r\n/g, "\n") === text ? "same" : "update", ...extra });
  };
  const has = (m: KitModule) => o.modules.includes(m);
  const files = Object.entries(FILES);

  if (has("claude")) {
    for (const [p, t] of files.filter(([p]) => p.startsWith(".claude/"))) {
      if (p === ".claude/branch-allowlist.txt" && read(p) !== null) continue;
      put(p, t);
    }
    const cfg = read(".claude/kit.json");
    if (cfg === null) put(".claude/kit.json", kitConfig(o));
    else out.push({ path: ".claude/kit.json", text: cfg, action: "skip", note: "이미 있어 그대로 둡니다" });
    const st = read(".claude/settings.json");
    try {
      const merged = mergeSettings(st);
      out.push({ path: ".claude/settings.json", text: merged, action: st === null ? "create" : merged === st.replace(/\r\n/g, "\n") ? "same" : "merge", note: st === null ? undefined : "기존 설정에 키트의 훅·금지 규칙만 더합니다" });
    } catch {
      out.push({ path: ".claude/settings.json", text: st ?? "", action: "skip", note: "JSON 이 아니라 합치지 못했습니다. 직접 훅을 더하세요" });
    }
    const md = read("CLAUDE.md");
    if (md === null) put("CLAUDE.md", `# 프로젝트 규칙\n\n<!-- 이 프로젝트의 스택, 명령, 근거 문서 위치를 적으세요 -->\n\n${CLAUDE_IMPORT}\n`);
    else if (md.includes(CLAUDE_IMPORT)) out.push({ path: "CLAUDE.md", text: md, action: "same" });
    else out.push({ path: "CLAUDE.md", text: `${md.replace(/\s*$/, "")}\n\n<!-- Control Plane 공통 규칙 -->\n${CLAUDE_IMPORT}\n`, action: "merge", note: "끝에 공통 규칙 불러오기 한 줄을 더합니다" });
  }
  if (has("claude") || has("githooks")) {
    const ga = read(".gitattributes");
    const missing = ATTR.filter((l) => !(ga ?? "").split(/\r?\n/).includes(l));
    if (ga === null) put(".gitattributes", `${ATTR.join("\n")}\n`);
    else if (missing.length) out.push({ path: ".gitattributes", text: `${ga.replace(/\s*$/, "")}\n\n${missing.join("\n")}\n`, action: "merge", note: "훅 줄바꿈(LF) 규칙을 더합니다" });
  }
  if (has("githooks")) {
    for (const [p, t] of files.filter(([p]) => p.startsWith(".githooks/"))) put(p, t, { executable: p === ".githooks/pre-push" });
    if (!has("claude") && read(".claude/kit.json") === null) put(".claude/kit.json", kitConfig(o));
  }
  if (has("ci")) {
    const p = ".github/workflows/ci.yml";
    const cur = read(p);
    if (cur !== null && !cur.includes("Control Plane 키트")) out.push({ path: p, text: cur, action: "skip", note: "이미 다른 ci.yml 이 있어 건드리지 않습니다" });
    else put(p, ciWorkflow(o));
  }
  if (has("pr")) {
    put(".github/pull_request_template.md", FILES[".github/pull_request_template.md"]!);
    if (read(".github/CODEOWNERS") === null) put(".github/CODEOWNERS", FILES[".github/CODEOWNERS"]!);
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
