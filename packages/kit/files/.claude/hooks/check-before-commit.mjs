#!/usr/bin/env node
// git commit 전에 kit.json checkCommand(예: pnpm typecheck)를 돌려서, 실패하면 커밋을 멈춘다.
// 바뀐(staged) 파일 중 checkExtensions 에 맞는 것이 없으면 건너뛴다 (-a/--all 이면 항상 돌린다).
// parts(폴더별 검사)가 있으면 바뀐 파일이 있는 폴더의 checkCommand 도 그 폴더에서 돌린다.
import { join } from "node:path";
import { block, config, cwdOf, git, input, isGit, run, stripHeredocs } from "./lib.mjs";

const inp = input();
if (inp.tool_name !== "Bash") process.exit(0);
const cmd = stripHeredocs(String(inp.tool_input?.command ?? ""));
if (!isGit(cmd, "commit")) process.exit(0);
const cwd = cwdOf(inp);
const cfg = config(cwd);
const parts = (Array.isArray(cfg.parts) ? cfg.parts : []).filter((p) => p && typeof p.dir === "string" && p.dir && p.checkCommand);
if (!cfg.checkCommand && !parts.length) process.exit(0);

const all = /\scommit\b[^|;&]*\s(-a|--all|-[a-zA-Z]*a[a-zA-Z]*)(\s|$)/.test(cmd);
const ext = new RegExp(`\\.(${(cfg.checkExtensions ?? ["ts", "tsx", "js", "jsx", "mjs", "cjs", "py", "go", "rs", "java", "kt", "kts", "gradle", "cs", "fs", "csproj", "rb", "erb", "php", "c", "cc", "cpp", "cxx", "h", "hpp", "cmake", "dart", "swift", "tf", "tfvars", "hcl"]).join("|")})$`);
// 저장소 루트 기준 경로 (git 이 그렇게 준다)
const staged = git(cfg.root, "diff", "--cached", "--name-only").split(/\r?\n/).filter(Boolean);
const code = staged.filter((f) => ext.test(f));
if (!all && !code.length) process.exit(0);
const inside = (f, dir) => f.startsWith(`${dir.replace(/\/+$/, "")}/`);
const units = [
  ...(cfg.checkCommand && (all || !parts.length || code.some((f) => !parts.some((p) => inside(f, p.dir)))) ? [{ dir: "", check: cfg.checkCommand }] : []),
  ...parts.filter((p) => all || code.some((f) => inside(f, p.dir))).map((p) => ({ dir: p.dir, check: p.checkCommand })),
];
for (const u of units) {
  const r = run(u.check, [], u.dir ? join(cfg.root, u.dir) : cfg.root, 55_000);
  if (r.code === 0) continue;
  const lines = r.out.split(/\r?\n/);
  const errs = lines.filter((l) => /error\b|Error:|✗|FAIL/.test(l)).slice(0, 20);
  block(`커밋 전 검사(${u.dir ? `${u.dir}: ` : ""}${u.check})가 실패했습니다. 고친 뒤 다시 커밋하세요.\n${(errs.length ? errs : lines.slice(-20)).join("\n")}`);
}
