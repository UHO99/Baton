#!/usr/bin/env node
// git commit 전에 kit.json checkCommand(예: pnpm typecheck)를 돌려서, 실패하면 커밋을 멈춘다.
// 바뀐(staged) 파일 중 checkExtensions 에 맞는 것이 없으면 건너뛴다 (-a/--all 이면 항상 돌린다).
import { block, config, cwdOf, git, input, isGit, run, stripHeredocs } from "./lib.mjs";

const inp = input();
if (inp.tool_name !== "Bash") process.exit(0);
const cmd = stripHeredocs(String(inp.tool_input?.command ?? ""));
if (!isGit(cmd, "commit")) process.exit(0);
const cwd = cwdOf(inp);
const cfg = config(cwd);
const check = cfg.checkCommand;
if (!check) process.exit(0);

const all = /\scommit\b[^|;&]*\s(-a|--all|-[a-zA-Z]*a[a-zA-Z]*)(\s|$)/.test(cmd);
const ext = new RegExp(`\\.(${(cfg.checkExtensions ?? ["ts", "tsx", "js", "jsx", "mjs", "cjs", "py", "go", "rs", "java", "kt", "kts", "gradle", "cs", "fs", "csproj", "rb", "erb", "php"]).join("|")})$`);
const staged = git(cwd, "diff", "--cached", "--name-only").split(/\r?\n/).filter(Boolean);
if (!all && !staged.some((f) => ext.test(f))) process.exit(0);

const r = run(check, [], cfg.root, 55_000);
if (r.code === 0) process.exit(0);
const lines = r.out.split(/\r?\n/);
const errs = lines.filter((l) => /error\b|Error:|✗|FAIL/.test(l)).slice(0, 20);
block(`커밋 전 검사(${check})가 실패했습니다. 고친 뒤 다시 커밋하세요.\n${(errs.length ? errs : lines.slice(-20)).join("\n")}`);
