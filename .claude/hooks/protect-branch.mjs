#!/usr/bin/env node
// 보호 브랜치(kit.json protectedBranches, 기본 main·master)에 직접 commit·push 하지 않게 한다.
// gh pr create 는 --base 를 꼭 적게 한다 (기본값이 의도와 다른 브랜치가 되는 일이 잦다).
// 예외: .claude/branch-allowlist.txt 에 git user.email 이 있으면 통과.
import { existsSync, readFileSync } from "node:fs";
import { join } from "node:path";
import { block, config, cwdOf, git, input, isGit, stripHeredocs } from "./lib.mjs";

const inp = input();
if (inp.tool_name !== "Bash") process.exit(0);
const cmd = stripHeredocs(String(inp.tool_input?.command ?? ""));
const cwd = cwdOf(inp);
const cfg = config(cwd);
const protectedList = cfg.protectedBranches ?? ["main", "master"];
const esc = (s) => s.replace(/[.*+?^${}()|[\]\\/]/g, "\\$&");
const names = protectedList.map(esc).join("|");
if (!names) process.exit(0);

const current = git(cwd, "branch", "--show-current");
const onProtected = protectedList.includes(current);
const push = isGit(cmd, "push");
let why = "";
if (push && new RegExp(String.raw`[\s(=:/](${names})(\s|$)`).test(cmd)) why = "보호 브랜치로 push 하려고 합니다";
else if (push && onProtected) why = `지금 브랜치(${current})가 보호 브랜치입니다. push 하지 않습니다`;
else if (isGit(cmd, "commit") && onProtected) why = `지금 브랜치(${current})가 보호 브랜치입니다. 새 브랜치에서 커밋하세요`;
else if (/(^|[\s;&|(])gh\s+pr\s+create\b/.test(cmd)) {
  const base = cmd.match(/(?:--base|-B)[\s=]+["']?([^\s"']+)/);
  if (!base) why = "gh pr create 에 --base <브랜치> 를 꼭 적으세요 (빠뜨리면 기본 브랜치로 열립니다)";
  else if (cfg.blockPrToProtected && protectedList.includes(base[1])) why = `${base[1]} 로 바로 PR 을 열지 않습니다. 통합 브랜치를 base 로 쓰세요`;
}
if (!why) process.exit(0);

const allow = join(cfg.root, ".claude", "branch-allowlist.txt");
if (existsSync(allow)) {
  const me = git(cwd, "config", "user.email");
  const list = readFileSync(allow, "utf8").split(/\r?\n/).map((l) => l.trim()).filter((l) => l && !l.startsWith("#"));
  if (me && list.includes(me)) process.exit(0);
}
block(`${why}.\n작업 브랜치(feat/…)를 만들어 PR 로 올리세요. 꼭 필요하면 사용자가 직접 실행합니다 (프롬프트에서 ! 를 붙여 실행).`);
