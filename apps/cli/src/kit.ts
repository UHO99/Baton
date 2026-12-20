/**
 * cplane kit [폴더] [--only claude,githooks,ci,pr] [--dry-run] [--json]
 * 공통 Claude Code 키트(규칙·스킬·에이전트·훅, push 전 검사, CI, PR 틀)를 프로젝트 폴더에 넣는다.
 * 이미 있는 settings.json·CLAUDE.md·.gitattributes 는 합치고, kit.json·다른 ci.yml·CODEOWNERS 는 건드리지 않는다.
 */
import { spawnSync } from "node:child_process";
import { chmodSync, existsSync, mkdirSync, readFileSync, writeFileSync } from "node:fs";
import { dirname, join, resolve } from "node:path";
import { changes, detect, type KitModule, MODULES, plan } from "@cp/kit";

export const KIT_HELP = `  kit [폴더] [--only claude,githooks,ci,pr] [--dry-run]
                                    공통 키트(규칙·스킬·에이전트·훅·push 전 검사·CI·PR 틀)를 프로젝트에 넣기`;

const ACTION = { create: "새로", update: "고침", merge: "합침", same: "그대로", skip: "건너뜀" } as const;

export function kitCommand(dir: string, flags: Record<string, string | true>, out: (s: string) => void, err: (s: string) => void): number {
  const root = resolve(dir);
  if (!existsSync(root)) {
    err(`폴더가 없습니다: ${root}`);
    return 1;
  }
  const read = (p: string) => {
    const f = join(root, p);
    return existsSync(f) ? readFileSync(f, "utf8") : null;
  };
  const opts = detect(read);
  if (typeof flags.only === "string") {
    const want = flags.only.split(",").map((s) => s.trim()) as KitModule[];
    const bad = want.filter((m) => !(m in MODULES));
    if (bad.length) {
      err(`모르는 묶음: ${bad.join(", ")} (쓸 수 있는 것: ${Object.keys(MODULES).join(", ")})`);
      return 1;
    }
    opts.modules = want;
  }
  const files = plan(opts, read);
  const todo = changes(files);
  if (flags.json === true) {
    out(JSON.stringify({ dir: root, options: opts, files: files.map(({ path, action, note }) => ({ path, action, note })) }, null, 2));
    if (flags["dry-run"]) return 0;
  } else {
    out(`키트 넣기: ${root}`);
    out(`  짐작: ${opts.packageManager} · 타입 검사 ${opts.checkCommand || "(없음)"} · 린트 ${opts.lintCommand || "(없음)"} · 시험 ${opts.testCommand || "(없음)"}${opts.dbGuard ? " · DB 쓰기 막기 켬" : ""}`);
    for (const f of files) if (f.action !== "same") out(`  ${ACTION[f.action].padEnd(3)} ${f.path}${f.note ? `  - ${f.note}` : ""}`);
    if (!todo.length) out("  바뀌는 파일이 없습니다 (이미 최신).");
  }
  if (flags["dry-run"]) {
    out("(--dry-run: 아무것도 쓰지 않았습니다)");
    return 0;
  }
  for (const f of todo) {
    const p = join(root, f.path);
    mkdirSync(dirname(p), { recursive: true });
    writeFileSync(p, f.text);
    if (f.executable && process.platform !== "win32") chmodSync(p, 0o755);
  }
  // push 전 검사: git 이 .githooks 를 쓰게 한다
  if (opts.modules.includes("githooks") && existsSync(join(root, ".git"))) {
    const r = spawnSync("git", ["config", "core.hooksPath", ".githooks"], { cwd: root, encoding: "utf8" });
    if (r.status === 0) out("  git config core.hooksPath .githooks (push 전 검사 켬)");
    else err("core.hooksPath 를 설정하지 못했습니다. 직접: git config core.hooksPath .githooks");
  }
  if (flags.json !== true) {
    out(`\n${todo.length}개 파일을 썼습니다. 검사 명령은 .claude/kit.json 에서 고칠 수 있습니다.`);
    out("다른 팀원은 받은 뒤 한 번: git config core.hooksPath .githooks");
  }
  return 0;
}
