// 공통 훅 도우미. 훅은 Claude Code 가 도구를 쓰기 전에 JSON(stdin)을 받아 실행한다.
// 막을 때는 exit 2 + stderr(이유). 읽기에 실패하면 막지 않는다(안전망이지 문지기가 아니다).
import { spawnSync } from "node:child_process";
import { existsSync, readFileSync } from "node:fs";
import { dirname, join } from "node:path";

export function input() {
  try {
    return JSON.parse(readFileSync(0, "utf8") || "{}");
  } catch {
    return {};
  }
}

export const cwdOf = (inp) => inp.cwd || process.env.CLAUDE_PROJECT_DIR || process.cwd();

/** .claude/kit.json (위로 올라가며 찾는다) */
export function config(cwd) {
  let d = cwd;
  for (let i = 0; i < 20; i++) {
    const f = join(d, ".claude", "kit.json");
    if (existsSync(f)) {
      try {
        return { ...JSON.parse(readFileSync(f, "utf8")), root: d };
      } catch {
        return { root: d };
      }
    }
    const up = dirname(d);
    if (up === d) break;
    d = up;
  }
  return { root: cwd };
}

export function block(msg) {
  process.stderr.write(`${msg}\n`);
  process.exit(2);
}

/** heredoc 본문을 지운다 (커밋 메시지·문서 안의 단어로 오탐하지 않게) */
export function stripHeredocs(cmd) {
  const out = [];
  let end = null;
  for (const line of cmd.split("\n")) {
    if (end) {
      if (line.trim() === end) end = null;
      continue;
    }
    out.push(line);
    const m = line.match(/<<-?\s*(['"]?)([A-Za-z_][A-Za-z0-9_]*)\1/);
    if (m) end = m[2];
  }
  return out.join("\n");
}

/** 따옴표 안의 글을 지운다 (실행되는 프로그램만 보려고) */
export const stripQuoted = (cmd) => cmd.replace(/'[^']*'/g, "''").replace(/"(?:[^"\\]|\\.)*"/g, '""');

/** git 전역 옵션(-C 경로, -c k=v, --no-pager…)을 건너뛰고 하위 명령을 본다 */
const GIT_OPTS = String.raw`(?:\s+(?:-C\s+\S+|-c\s+\S+|--[a-z-]+(?:=\S+)?|-[a-zA-Z]))*`;
export const isGit = (cmd, sub) => new RegExp(String.raw`(^|[\s|&;(])git${GIT_OPTS}\s+${sub}(\s|$)`).test(cmd);

/** Windows 의 cmd 는 ./mvnw·vendor/bin/phpunit 같은 경로를 못 읽는다: .\mvnw·vendor\bin\phpunit 로 바꾼다 (.cmd·.bat 를 찾는다) */
export const forShell = (cmd) => (process.platform === "win32" ? cmd.replace(/(^|&&\s*|\|\|\s*|;\s*)((?:\.\/|vendor\/bin\/)\S*)/g, (_, p, t) => p + t.replace(/^\.\//, ".\\").replace(/\//g, "\\")) : cmd);
export function run(cmd, args, cwd, timeout = 55_000) {
  // 인자 없이 받은 것은 kit.json 의 명령 한 줄(예: "pnpm run typecheck")이라 셸로 돌린다. Windows 는 git 말고는 늘 셸 (.cmd 를 찾으려고)
  const shell = process.platform === "win32" ? !/^git$/.test(cmd) : args.length === 0;
  const r = spawnSync(process.platform === "win32" ? forShell(cmd) : cmd, args, { cwd, encoding: "utf8", timeout, shell });
  return { code: r.status ?? (r.error ? 127 : 1), out: `${r.stdout ?? ""}${r.stderr ?? ""}`, error: r.error };
}

export const git = (cwd, ...args) => run("git", args, cwd).out.trim();
