/**
 * cplane kit [폴더] [--only claude,githooks,ci,pr] [--host github|gitlab|azure|bitbucket] [--dry-run] [--json]
 * 공통 Claude Code 키트(규칙·스킬·에이전트·훅, push 전 검사, CI, PR 틀)를 프로젝트 폴더에 넣는다.
 * 이미 있는 settings.json·CLAUDE.md·.gitattributes 는 합치고, kit.json·다른 ci.yml·CODEOWNERS 는 건드리지 않는다.
 */
import { spawnSync } from "node:child_process";
import { chmodSync, existsSync, mkdirSync, readdirSync, readFileSync, statSync, writeFileSync } from "node:fs";
import { dirname, join, resolve } from "node:path";
import { changes, detect, type Host, type KitModule, MODULES, plan, usesHooksPath } from "@cp/kit";

export const KIT_HELP = `  kit [폴더] [--only claude,githooks,ci,pr] [--host github|gitlab|azure|bitbucket] [--dry-run]
                                    공통 키트(규칙·스킬·에이전트·훅·push 전 검사·CI·PR 틀)를 프로젝트에 넣기
                                    (GitLab 저장소면 .gitlab-ci.yml·MR 틀, Azure DevOps 면 azure-pipelines.yml·PR 틀, Bitbucket 이면 bitbucket-pipelines.yml.
                                     원격 주소로 짐작하고, 다르면 --host github|gitlab|azure|bitbucket)`;

/** 저장소가 GitHub·GitLab·Azure DevOps·Bitbucket 중 어디인지: --host, 그다음 .gitlab-ci.yml·azure-pipelines.yml·bitbucket-pipelines.yml, 그다음 origin 주소 */
export function guessHost(root: string, flag: string | true | undefined): Host | null {
  if (flag === "github" || flag === "gitlab" || flag === "azure" || flag === "bitbucket") return flag;
  if (flag !== undefined) return null;
  if (existsSync(join(root, ".gitlab-ci.yml"))) return "gitlab";
  if (existsSync(join(root, "azure-pipelines.yml")) || existsSync(join(root, ".azuredevops"))) return "azure";
  if (existsSync(join(root, "bitbucket-pipelines.yml"))) return "bitbucket";
  if (existsSync(join(root, ".github"))) return "github";
  const url = spawnSync("git", ["remote", "get-url", "origin"], { cwd: root, encoding: "utf8" }).stdout?.trim() ?? "";
  // dev.azure.com · *.visualstudio.com · 사내 Azure DevOps Server 의 …/_git/저장소
  if (/dev\.azure\.com|visualstudio\.com|\/_git\//i.test(url)) return "azure";
  if (/bitbucket\.org[/:]/i.test(url)) return "bitbucket";
  return /gitlab/i.test(url) ? "gitlab" : "github";
}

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
  const list = (d: string) => {
    const p = join(root, d);
    try {
      // 하위 폴더는 끝에 / 를 붙인다 (여러 언어 저장소의 폴더별 짐작)
      return readdirSync(p).flatMap((n) => {
        const st = statSync(join(p, n));
        return st.isFile() ? [n] : st.isDirectory() ? [`${n}/`] : [];
      });
    } catch {
      return [];
    }
  };
  const host = guessHost(root, flags.host);
  if (!host) {
    err("--host 는 github · gitlab · azure · bitbucket 중 하나입니다");
    return 1;
  }
  const opts = detect(read, list, host);
  if (typeof flags.only === "string") {
    const want = flags.only.split(",").map((s) => s.trim()) as KitModule[];
    const bad = want.filter((m) => !(m in MODULES));
    if (bad.length) {
      err(`모르는 묶음: ${bad.join(", ")} (쓸 수 있는 것: ${Object.keys(MODULES).join(", ")})`);
      return 1;
    }
    opts.modules = want;
  }
  const files = plan(opts, read, list, host);
  const todo = changes(files);
  if (flags.json === true) {
    out(JSON.stringify({ dir: root, host, options: opts, files: files.map(({ path, action, note }) => ({ path, action, note })) }, null, 2));
    if (flags["dry-run"]) return 0;
  } else {
    out(`키트 넣기: ${root} (${{ github: "GitHub", gitlab: "GitLab", azure: "Azure DevOps", bitbucket: "Bitbucket" }[host]})`);
    out(`  짐작: ${opts.stack === "node" || !opts.stack ? opts.packageManager : opts.stack}${opts.hookManager ? ` · 훅 도구 ${opts.hookManager}` : ""} · 타입 검사 ${opts.checkCommand || "(없음)"} · 린트 ${opts.lintCommand || "(없음)"} · 시험 ${opts.testCommand || "(없음)"}${opts.dbGuard ? " · DB 쓰기 막기 켬" : ""}`);
    for (const p of opts.parts ?? []) out(`  폴더 ${p.dir}/: ${p.stack ?? "node"} · 타입 검사 ${p.checkCommand || "(없음)"} · 린트 ${p.lintCommand || "(없음)"} · 시험 ${p.testCommand || "(없음)"}`);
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
  // push 전 검사: git 이 .githooks 를 쓰게 한다. 다른 훅 도구(husky 등)나 이미 정한 hooksPath 가 있으면 바꾸지 않는다
  let hooksSet = false;
  if (usesHooksPath(opts) && existsSync(join(root, ".git"))) {
    const cur = spawnSync("git", ["config", "--get", "core.hooksPath"], { cwd: root, encoding: "utf8" }).stdout.trim();
    // .git/hooks 에 직접 둔 훅(예제 .sample 말고)이 있으면, hooksPath 를 바꾸는 순간 그 훅들이 꺼진다
    const hooksDir = cur ? "" : spawnSync("git", ["rev-parse", "--git-path", "hooks"], { cwd: root, encoding: "utf8" }).stdout.trim();
    const own = hooksDir && existsSync(resolve(root, hooksDir)) ? readdirSync(resolve(root, hooksDir)).filter((n) => !n.endsWith(".sample")) : [];
    if (cur && cur !== ".githooks") {
      err(`core.hooksPath 가 이미 ${cur} 로 정해져 있어 바꾸지 않았습니다. 그 폴더의 pre-push 에서 node .githooks/pre-push.mjs "$@" 를 부르세요`);
    } else if (!cur && own.length) {
      err(`${hooksDir} 에 쓰고 있는 훅(${own.join(", ")})이 있어 hooksPath 를 바꾸지 않았습니다 (바꾸면 그 훅이 꺼집니다). ${hooksDir}/pre-push 에서 node .githooks/pre-push.mjs "$@" 를 부르세요`);
    } else {
      const r = spawnSync("git", ["config", "core.hooksPath", ".githooks"], { cwd: root, encoding: "utf8" });
      if (r.status === 0) {
        hooksSet = true;
        out("  git config core.hooksPath .githooks (push 전 검사 켬)");
      } else err("core.hooksPath 를 설정하지 못했습니다. 직접: git config core.hooksPath .githooks");
    }
  }
  if (flags.json !== true) {
    out(`\n${todo.length}개 파일을 썼습니다. 검사 명령은 .claude/kit.json 에서 고칠 수 있습니다.`);
    if (hooksSet) out("다른 팀원은 받은 뒤 한 번: git config core.hooksPath .githooks");
  }
  return 0;
}
