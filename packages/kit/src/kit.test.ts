/** 키트: 옵션 짐작, 파일 계획(합치기·건너뛰기), 그리고 훅이 실제로 막는지 (stdin JSON 으로 실행) */
import { execFileSync, spawnSync } from "node:child_process";
import { mkdirSync, mkdtempSync, readFileSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { dirname, join } from "node:path";

import { describe, expect, it } from "vitest";
import { changes, ciWorkflow, detect, installedVersion, mergeSettings, plan } from "./index.js";

const reader = (files: Record<string, string>) => (p: string) => files[p] ?? null;
const HOOKS = join(__dirname, "..", "files", ".claude", "hooks");

describe("짐작과 계획", () => {
  it("lock 파일과 scripts 로 명령을 짐작한다", () => {
    const o = detect(reader({ "pnpm-lock.yaml": "", "package.json": JSON.stringify({ packageManager: "pnpm@10.1.0", scripts: { typecheck: "tsc", lint: "eslint .", test: "vitest run" } }), ".nvmrc": "v24\n", "drizzle.config.ts": "" }));
    expect(o).toMatchObject({ packageManager: "pnpm", pinnedPackageManager: true, nodeVersion: "24", checkCommand: "pnpm run typecheck", lintCommand: "pnpm run lint", testCommand: "pnpm run test", dbGuard: true });
    expect(detect(reader({ "package.json": JSON.stringify({ scripts: { test: 'echo "Error: no test specified" && exit 1' } }) }))).toMatchObject({ packageManager: "npm", testCommand: "", dbGuard: false });
  });

  it("빈 저장소: 모두 새로 만든다. 다시 계획하면 바뀌는 것이 없다", () => {
    const o = detect(reader({ "package.json": JSON.stringify({ scripts: { test: "vitest" } }) }));
    const first = plan(o, reader({}));
    const paths = first.map((f) => f.path);
    expect(paths).toEqual(expect.arrayContaining([".claude/KIT.md", ".claude/settings.json", ".claude/kit.json", ".claude/hooks/block-env-print.mjs", ".claude/skills/qa-review/SKILL.md", ".claude/agents/qa-reviewer.md", ".claude/commands/lesson.md", "CLAUDE.md", ".gitattributes", ".githooks/pre-push", ".github/workflows/ci.yml", ".github/pull_request_template.md", ".github/CODEOWNERS"]));
    expect(first.every((f) => f.action === "create")).toBe(true);
    expect(first.find((f) => f.path === ".githooks/pre-push")!.executable).toBe(true);
    const repo = Object.fromEntries(first.map((f) => [f.path, f.text]));
    expect(changes(plan(o, reader(repo)))).toEqual([]);
    expect(installedVersion(reader(repo))).toBe("1");
  });

  it("기존 파일: settings.json·CLAUDE.md 는 합치고, kit.json·남의 ci.yml 은 그대로 둔다", () => {
    const o = { ...detect(reader({})), modules: ["claude", "ci"] as ("claude" | "ci")[] };
    const settings = JSON.stringify({ permissions: { deny: ["Bash(rm -rf:*)"], allow: ["Bash(ls)"] }, hooks: { PreToolUse: [{ matcher: "Bash", hooks: [{ type: "command", command: "my-hook.sh" }] }] }, model: "opus" });
    const files = plan(o, reader({ ".claude/settings.json": settings, "CLAUDE.md": "# 우리 규칙\n", ".claude/kit.json": '{"version":"1","checkCommand":"make check"}', ".github/workflows/ci.yml": "name: ours\n" }));
    const s = JSON.parse(files.find((f) => f.path === ".claude/settings.json")!.text);
    expect(s.model).toBe("opus");
    expect(s.permissions.allow).toEqual(["Bash(ls)"]);
    expect(s.permissions.deny).toEqual(expect.arrayContaining(["Bash(rm -rf:*)", "Read(**/.env)"]));
    expect(s.hooks.PreToolUse[0].hooks[0].command).toBe("my-hook.sh");
    expect(s.hooks.PreToolUse[0].hooks.length).toBe(7);
    expect(mergeSettings(mergeSettings(settings))).toBe(mergeSettings(settings));
    expect(files.find((f) => f.path === "CLAUDE.md")).toMatchObject({ action: "merge", text: expect.stringMatching(/^# 우리 규칙\n[\s\S]*@\.claude\/KIT\.md\n$/) });
    expect(files.find((f) => f.path === ".claude/kit.json")!.action).toBe("skip");
    expect(files.find((f) => f.path === ".github/workflows/ci.yml")!.action).toBe("skip");
    expect(files.some((f) => f.path.startsWith(".githooks/"))).toBe(false);
  });

  it("CI: 명령이 있는 일만 만들고, pnpm 버전·시간대를 넣는다", () => {
    const y = ciWorkflow({ ...detect(reader({})), packageManager: "pnpm", pinnedPackageManager: false, checkCommand: "pnpm run typecheck", lintCommand: "", testCommand: "pnpm test" });
    expect(y).toContain("pnpm/action-setup@v4");
    expect(y).toContain("version: 10");
    expect(y).toContain("pnpm install --frozen-lockfile");
    expect(y).toContain("typecheck:");
    expect(y).not.toContain("  lint:");
    expect(y).toContain("TZ: Asia/Seoul");
  });
});

/** 훅 실행: exit 2 면 막음 */
function hook(name: string, input: unknown, cwd?: string) {
  const r = spawnSync(process.execPath, [join(HOOKS, name)], { input: JSON.stringify({ cwd, ...(input as object) }), encoding: "utf8" });
  return { blocked: r.status === 2, err: r.stderr };
}
const bash = (command: string, cwd?: string) => ({ tool_name: "Bash", tool_input: { command }, cwd });

function repo(kit: object, branch = "feat/x") {
  const d = mkdtempSync(join(tmpdir(), "kit-"));
  const g = (...a: string[]) => execFileSync("git", a, { cwd: d, stdio: "pipe" });
  g("init", "-q", "-b", branch);
  g("config", "user.email", "dev@example.test");
  g("config", "user.name", "dev");
  mkdirSync(join(d, ".claude"), { recursive: true });
  writeFileSync(join(d, ".claude", "kit.json"), JSON.stringify(kit));
  return { dir: d, g };
}

// 훅 시험은 node 를 여러 번 띄운다. 전체 시험을 함께 돌리면 5초를 넘길 때가 있어 넉넉히 준다
describe("훅", { timeout: 30_000 }, () => {
  it("block-env-print: .env 읽기·출력은 막고, 예시 파일·process.env·커밋 메시지는 통과", () => {
    expect(hook("block-env-print.mjs", { tool_name: "Read", tool_input: { file_path: "/a/b/.env.local" } }).blocked).toBe(true);
    expect(hook("block-env-print.mjs", { tool_name: "Read", tool_input: { file_path: "/a/.env.example" } }).blocked).toBe(false);
    expect(hook("block-env-print.mjs", { tool_name: "Grep", tool_input: { pattern: "KEY", glob: "**/.env*", output_mode: "content" } }).blocked).toBe(true);
    expect(hook("block-env-print.mjs", { tool_name: "Grep", tool_input: { pattern: "KEY", glob: "**/.env*", output_mode: "files_with_matches" } }).blocked).toBe(false);
    for (const c of ["cat .env", "grep DATABASE .env.production", "node -e \"require('fs').readFileSync('.env')\"", "tail -n 5 apps/api/.env"]) expect(hook("block-env-print.mjs", bash(c)).blocked, c).toBe(true);
    for (const c of ["cat .env.example", "echo $NODE_ENV && node -p process.env.HOME", 'git commit -m "add .env to gitignore"', "grep -l SECRET .env", "ls -a"]) expect(hook("block-env-print.mjs", bash(c)).blocked, c).toBe(false);
  });

  it("block-env-print: 검색어 자리의 .env 는 파일이 아니라 통과, 파일 자리·Windows 경로·파이프는 막음", () => {
    const pass = [
      'git status --short -uall | grep -iE "secret|\\.env" | head',
      'git status --short | grep -vE "^\\?\\? (apps|docs)/"; git check-ignore -q .env && echo ignored',
      "rg -n '\\.env' src --glob '*.ts'",
      "grep -e '.env' -r src",
      "grep -o 'DATABASE_URL=' .env",
      "grep -c KEY .env.local",
      "git check-ignore .env",
    ];
    const stop = [
      'grep -iE "x" .env',
      "cat .env | sort",
      "git status && cat .env.local",
      "cat < .env",
      "grep -e KEY .env",
      "grep 'DATABASE_URL=' .env",
      "type C:\\proj\\.env",
      'cat "C:\\Users\\me\\app\\.env"',
      "Select-String -Path .env -Pattern KEY",
      "rg TOKEN apps/api/.env",
      "grep -A 3 KEY .env.production",
      "echo .env | xargs cat",
    ];
    for (const c of pass) expect(hook("block-env-print.mjs", bash(c)).blocked, c).toBe(false);
    for (const c of stop) expect(hook("block-env-print.mjs", bash(c)).blocked, c).toBe(true);
  });

  it("protect-branch: 보호 브랜치 commit·push 와 --base 없는 PR 을 막고, 허용 목록은 통과", () => {
    const { dir, g } = repo({ protectedBranches: ["main", "develop"] }, "main");
    expect(hook("protect-branch.mjs", bash('git commit -m "x"', dir)).blocked).toBe(true);
    expect(hook("protect-branch.mjs", bash("git -C . push", dir)).blocked).toBe(true);
    g("checkout", "-q", "-b", "feat/a");
    expect(hook("protect-branch.mjs", bash('git commit -m "x"', dir)).blocked).toBe(false);
    expect(hook("protect-branch.mjs", bash("git push origin develop", dir)).blocked).toBe(true);
    expect(hook("protect-branch.mjs", bash("git push -u origin feat/a", dir)).blocked).toBe(false);
    expect(hook("protect-branch.mjs", bash('gh pr create --title "x" --body "y"', dir)).blocked).toBe(true);
    expect(hook("protect-branch.mjs", bash('gh pr create --base develop --title "x"', dir)).blocked).toBe(false);
    writeFileSync(join(dir, ".claude", "branch-allowlist.txt"), "# 주석\ndev@example.test\n");
    expect(hook("protect-branch.mjs", bash("git push origin develop", dir)).blocked).toBe(false);
  });

  it("check-before-commit: 검사 명령이 실패하면 커밋을 막는다 (코드 파일이 staged 일 때만)", () => {
    const { dir, g } = repo({ checkCommand: `node -e "console.error('error TS2322: nope'); process.exit(1)"` });
    writeFileSync(join(dir, "a.md"), "doc");
    g("add", "a.md");
    expect(hook("check-before-commit.mjs", bash('git commit -m "doc"', dir)).blocked).toBe(false);
    writeFileSync(join(dir, "a.ts"), "const x: number = 'a'");
    g("add", "a.ts");
    const r = hook("check-before-commit.mjs", bash('git commit -m "code"', dir));
    expect(r.blocked).toBe(true);
    expect(r.err).toContain("error TS2322");
    expect(hook("check-before-commit.mjs", bash("git status", dir)).blocked).toBe(false);
  });

  it("check-sensitive-logging: 민감 값을 로그로 남기는 줄을 막는다", () => {
    const { dir, g } = repo({});
    writeFileSync(join(dir, "ok.ts"), "console.log('saved', user.id)\n");
    g("add", "ok.ts");
    expect(hook("check-sensitive-logging.mjs", bash('git commit -m "x"', dir)).blocked).toBe(false);
    writeFileSync(join(dir, "bad.ts"), "logger.info({ body: req.body })\nconsole.log('pw', user.pass" + "word)\n");
    g("add", "bad.ts");
    const r = hook("check-sensitive-logging.mjs", bash('git commit -m "x"', dir));
    expect(r.blocked).toBe(true);
    expect(r.err).toContain("req.body");
    // 키트 훅 파일 자체는 자기에게 걸리지 않는다
    const { dir: d2, g: g2 } = repo({});
    mkdirSync(join(d2, ".claude", "hooks"), { recursive: true });
    for (const f of ["check-sensitive-logging.mjs", "block-env-print.mjs", "lib.mjs"]) writeFileSync(join(d2, ".claude", "hooks", f), readFileSync(join(HOOKS, f), "utf8"));
    g2("add", ".");
    expect(hook("check-sensitive-logging.mjs", bash('git commit -m "kit"', d2)).blocked).toBe(false);
  });

  it("block-db-write: dbGuard 를 켰을 때만, DB 쓰기 명령을 막는다", () => {
    const off = repo({ dbGuard: false }).dir;
    expect(hook("block-db-write.mjs", bash("npx drizzle-kit push", off)).blocked).toBe(false);
    const on = repo({ dbGuard: true }).dir;
    for (const c of ["npx drizzle-kit push", 'psql "$DATABASE_URL" -c "DELETE FROM users"', "pnpm db:migrate", "npx prisma migrate deploy", "pg_restore -d app dump.sql"]) expect(hook("block-db-write.mjs", bash(c, on)).blocked, c).toBe(true);
    for (const c of ["npx drizzle-kit generate --name add_x", 'psql "$DATABASE_URL" -c "SELECT count(*) FROM users"', "pnpm test", 'git commit -m "DROP old column"']) expect(hook("block-db-write.mjs", bash(c, on)).blocked, c).toBe(false);
  });

  it("pr-merge-gate: 번호 없는 머지·두 개 머지를 막는다", () => {
    const d = repo({}).dir;
    expect(hook("pr-merge-gate.mjs", bash("gh pr merge --squash", d)).blocked).toBe(true);
    expect(hook("pr-merge-gate.mjs", bash("gh pr merge 1 && gh pr merge 2", d)).err).toContain("하나만");
    expect(hook("pr-merge-gate.mjs", bash("gh pr view 3", d)).blocked).toBe(false);
    expect(hook("pr-merge-gate.mjs", bash("gh pr merge 3", repo({ mergeGate: false }).dir)).blocked).toBe(false);
  });
});

void dirname;
