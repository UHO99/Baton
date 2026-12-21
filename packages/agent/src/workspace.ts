/**
 * 작업 폴더 동기화: 티켓의 draft 브랜치를 내 PC로 가져오고, 이후에는 최신으로 맞춘다.
 * Electron에 의존하지 않아 따로 테스트할 수 있다.
 *
 * 폴더 구조 (티켓마다 따로 → 같은 저장소의 티켓 여러 개를 동시에 작업할 수 있다)
 *   <root>/.repos/<owner>__<repo>.git   저장소마다 하나 (git 기록 공유, 파일 없음)
 *   <root>/<owner>__<repo>__<티켓키>      티켓마다 하나 (git worktree, 그 티켓의 draft 브랜치)
 * 같은 저장소의 git 작업(받기·폴더 만들기)은 저장소 잠금으로 한 번에 하나씩만 한다.
 *
 * 보안
 * - GitHub 토큰은 git 설정 파일이나 원격 주소에 남기지 않는다. 실행할 때 환경변수(GIT_CONFIG_*)로만 넘긴다.
 *   (명령줄 인자는 다른 프로그램이 볼 수 있어 쓰지 않는다)
 * - 작업 폴더 밖의 경로는 거부한다.
 * - 저장하지 않은 로컬 변경이 있으면 덮어쓰지 않고 멈춘다.
 */
import { execFile } from "node:child_process";
import { existsSync, statSync } from "node:fs";
import { mkdir, mkdtemp, rm, rmdir, writeFile } from "node:fs/promises";
import { tmpdir } from "node:os";
import { isAbsolute, join, relative, resolve } from "node:path";

export interface SyncInput {
  /** 모든 작업 폴더가 들어가는 상위 폴더 */
  root: string;
  /** owner/repo */
  fullName: string;
  cloneUrl: string;
  branch: string;
  /** 읽기 전용 설치 토큰. 없으면(공개 저장소·로컬 테스트) 인증 없이 받는다. */
  token?: string;
  /** 토큰과 함께 보낼 사용자 이름 (GitHub: x-access-token, GitLab 배포 토큰: gitlab+deploy-token-N) */
  username?: string;
  timeoutMs?: number;
}

export interface SyncResult {
  dir: string;
  branch: string;
  head: string;
  /** clone = 처음 받음, updated = 새 커밋을 받음, unchanged = 이미 최신 */
  action: "clone" | "updated" | "unchanged";
  /** 사람에게 알릴 것 (예: 예전 폴더의 변경을 옮겨 옴) */
  notice?: string;
}

export class SyncBlocked extends Error {}

function repoSlug(fullName: string): string {
  // owner/repo, GitLab 은 group/sub/repo 처럼 여러 단계
  if (!/^[A-Za-z0-9_.-]+(\/[A-Za-z0-9_.-]+){1,10}$/.test(fullName) || fullName.split("/").some((p) => p === "." || p === "..")) {
    throw new Error(`저장소 이름이 올바르지 않습니다: ${fullName}`);
  }
  return fullName.replaceAll("/", "__");
}

function inside(root: string, name: string): string {
  const dir = resolve(root, name);
  const rel = relative(resolve(root), dir);
  if (!rel || rel.startsWith("..") || isAbsolute(rel)) throw new Error("작업 폴더 밖으로는 받을 수 없습니다");
  return dir;
}

/**
 * 예전(저장소당 폴더 하나) 구조의 작업 폴더. 새 구조에서는 쓰지 않고,
 * 남아 있는 미제출 변경을 티켓 폴더로 옮길 때만 본다.
 */
export function workspaceDir(root: string, fullName: string): string {
  return inside(root, repoSlug(fullName));
}

/**
 * draft/PRJ-12-kim → PRJ-12 (티켓 키 모양이 아니면 브랜치 이름에서 만든다).
 * 티켓에 연결한 기존 브랜치(feature/login 등)는 이름 전체로 (feature_login)
 */
export function ticketSlug(branch: string): string {
  assertBranchName(branch);
  if (!branch.startsWith("draft/")) return branch.replace(/[^A-Za-z0-9._-]/g, "_");
  const name = branch.slice("draft/".length);
  return /^([A-Za-z][A-Za-z0-9]*-\d+)(?:-|$)/.exec(name)?.[1] ?? name.replace(/[^A-Za-z0-9._-]/g, "_");
}

/** 티켓 작업 폴더: <root>/<owner>__<repo>__<티켓키> */
export function ticketDir(root: string, fullName: string, branch: string): string {
  return inside(root, `${repoSlug(fullName)}__${ticketSlug(branch)}`);
}

/** 저장소마다 하나인 공유 git 저장소 (bare) */
export function repoStore(root: string, fullName: string): string {
  return inside(root, join(".repos", `${repoSlug(fullName)}.git`));
}

/**
 * 저장소 잠금: 같은 저장소의 git 작업을 한 번에 하나씩. (폴더 하나를 동시에 두 브랜치로 바꾸는 경합 방지)
 * 디렉터리 만들기는 원자적이라 잠금으로 쓴다. 비정상 종료로 남은 잠금은 10분 뒤 풀린다.
 */
export async function withRepoLock<T>(store: string, fn: () => Promise<T>, waitMs = 120_000): Promise<T> {
  const lock = `${store}.lock`;
  await mkdir(join(store, ".."), { recursive: true });
  const until = Date.now() + waitMs;
  for (;;) {
    try {
      await mkdir(lock);
      break;
    } catch (e) {
      if ((e as NodeJS.ErrnoException).code !== "EEXIST") throw e;
      try {
        if (Date.now() - statSync(lock).mtimeMs > 10 * 60_000) await rmdir(lock).catch(() => {});
      } catch {
        /* 그새 풀림 */
      }
      if (Date.now() > until) throw new SyncBlocked("같은 저장소의 다른 작업(동기화)이 끝나지 않았습니다. 잠시 뒤 다시 시도하세요");
      await new Promise((r) => setTimeout(r, 150));
    }
  }
  try {
    return await fn();
  } finally {
    await rmdir(lock).catch(() => {});
  }
}

export function assertBranchName(branch: string) {
  // 티켓 브랜치: draft/PRJ-12-kim, 또는 티켓에 연결한 기존 브랜치(feature/login).
  // 옵션처럼 보이는 이름, 공백, .., //, 기본 브랜치(main·master) 등은 막는다.
  const ok =
    /^[A-Za-z0-9][A-Za-z0-9._/-]*$/.test(branch) &&
    !branch.includes("..") &&
    !branch.includes("//") &&
    !branch.includes("/.") &&
    !branch.endsWith("/") &&
    !branch.endsWith(".lock") &&
    !["main", "master", "HEAD", "develop"].includes(branch) &&
    (!branch.startsWith("draft/") || /^draft\/[A-Za-z0-9][A-Za-z0-9._-]*$/.test(branch));
  if (!ok) throw new Error(`티켓 브랜치 이름이 아닙니다: ${branch}`);
}

/** 토큰을 담은 git 환경변수. 이미 있는 GIT_CONFIG_* 설정(예: QA의 insteadOf)은 유지하고 뒤에 덧붙인다. */
export function gitEnv(token: string | undefined, base: NodeJS.ProcessEnv = process.env, username = "x-access-token"): NodeJS.ProcessEnv {
  const env: NodeJS.ProcessEnv = { ...base, GIT_TERMINAL_PROMPT: "0", GCM_INTERACTIVE: "never" };
  if (!token) return env;
  const n = Number(base.GIT_CONFIG_COUNT ?? 0);
  const basic = Buffer.from(`${username}:${token}`).toString("base64");
  env.GIT_CONFIG_COUNT = String(n + 1);
  env[`GIT_CONFIG_KEY_${n}`] = "http.extraHeader";
  env[`GIT_CONFIG_VALUE_${n}`] = `Authorization: Basic ${basic}`;
  return env;
}

function git(
  args: string[],
  opts: { cwd?: string; env: NodeJS.ProcessEnv; timeoutMs: number; raw?: boolean },
): Promise<string> {
  return new Promise((ok, fail) => {
    execFile("git", args, { cwd: opts.cwd, env: opts.env, timeout: opts.timeoutMs, windowsHide: true, maxBuffer: 4 << 20 }, (err, stdout, stderr) => {
      if (err) {
        // 오류 문구에 토큰이 섞여 나오지 않게 지운다.
        const msg = `${stderr || err.message}`.replace(/(Authorization: Basic )[A-Za-z0-9+/=]+/g, "$1***").trim();
        fail(new Error(`git ${args[0]} 실패: ${msg.split("\n").slice(-3).join(" ")}`));
      } else ok(opts.raw ? stdout : stdout.trim());
    });
  });
}

export async function syncWorkspace(input: SyncInput): Promise<SyncResult> {
  assertBranchName(input.branch);
  const dir = ticketDir(input.root, input.fullName, input.branch);
  const store = repoStore(input.root, input.fullName);
  const env = gitEnv(input.token, process.env, input.username);
  const timeoutMs = input.timeoutMs ?? 5 * 60_000;
  const run = (args: string[], cwd: string | undefined = dir) => git(args, { cwd, env, timeoutMs });
  const remote = `origin/${input.branch}`;
  await mkdir(input.root, { recursive: true });

  return withRepoLock(store, async () => {
    const r = await (async (): Promise<SyncResult> => {
      // 1) 저장소마다 하나인 공유 저장소. 원격 주소에는 토큰을 넣지 않는다 (인증은 환경변수로만).
      if (!existsSync(join(store, "HEAD"))) {
        await run(["clone", "--bare", "--", input.cloneUrl, store], input.root);
        await run(["config", "remote.origin.fetch", "+refs/heads/*:refs/remotes/origin/*"], store);
      }
      // 원격 주소가 다른 저장소를 가리키면 건드리지 않는다.
      // remote get-url은 사용자의 insteadOf 설정(프록시·SSH 변환 등)이 적용된 주소를 돌려주므로, 저장된 원래 값을 읽는다.
      const origin = await run(["config", "--get", "remote.origin.url"], store);
      if (origin !== input.cloneUrl) throw new SyncBlocked(`작업 폴더가 다른 저장소(${origin})를 가리킵니다`);
      await run(["fetch", "origin", `+refs/heads/${input.branch}:refs/remotes/origin/${input.branch}`], store);

      // 2) 티켓 폴더가 없으면 만든다 (git worktree)
      if (!existsSync(join(dir, ".git"))) {
        if (existsSync(dir)) throw new SyncBlocked(`작업 폴더 자리에 git 저장소가 아닌 폴더가 있습니다: ${dir}`);
        await run(["worktree", "prune"], store); // 손으로 지운 폴더의 기록 정리
        await run(["worktree", "add", "-f", "-B", input.branch, dir, remote], store);
        const notice = await adoptLegacyChanges(input, dir, env, timeoutMs);
        return { dir, branch: input.branch, head: await run(["rev-parse", "HEAD"]), action: "clone", ...(notice ? { notice } : {}) };
      }

      // 3) 있으면 최신으로. 이 폴더가 이 저장소·이 티켓의 것인지 먼저 확인한다.
      const common = resolve(dir, await run(["rev-parse", "--git-common-dir"]));
      const norm = (p: string) => (process.platform === "win32" ? resolve(p).toLowerCase() : resolve(p));
      if (norm(common) !== norm(store)) throw new SyncBlocked(`작업 폴더가 다른 저장소에 연결되어 있습니다: ${dir}`);
      const current = await run(["rev-parse", "--abbrev-ref", "HEAD"]);
      if (current !== input.branch) {
        throw new SyncBlocked(`작업 폴더가 다른 브랜치(${current})에 맞춰져 있습니다. 이 폴더는 ${input.branch} 전용입니다`);
      }
      const before = await run(["rev-parse", "HEAD"]).catch(() => "");

      // 제출이 수락되어 원격이 내 작업 폴더와 같아졌으면, 로컬 변경으로 보지 않고 원격 커밋으로 맞춘다.
      if (await sameAsCommit(dir, remote, env, timeoutMs)) {
        await run(["checkout", "-f", "-B", input.branch, remote]);
        const head = await run(["rev-parse", "HEAD"]);
        return { dir, branch: input.branch, head, action: head === before ? "unchanged" : "updated" };
      }
      // 로컬에만 있는 커밋이 있으면 덮어쓰지 않는다.
      const ahead = Number(await run(["rev-list", "--count", `${remote}..HEAD`]));
      if (ahead > 0) throw new SyncBlocked(`아직 올리지 않은 로컬 커밋 ${ahead}개가 있어 동기화를 멈췄습니다`);
      const incoming = before === (await run(["rev-parse", remote])) ? [] : splitLines(await run(["diff", "--name-only", "-z", "HEAD", remote]), "\0");
      if (!incoming.length) return { dir, branch: input.branch, head: before, action: "unchanged" };
      // 저장하지 않은 변경은, 새로 받을 커밋이 같은 파일을 건드리지 않으면 그대로 두고 받는다.
      // 겹치면 덮어쓰지 않고 어느 파일인지 알려 준다. (main 변경을 draft에 합친 뒤 흔히 생긴다)
      const local = localChangedPaths(await git(["status", "--porcelain", "-z", "--untracked-files=all"], { cwd: dir, env, timeoutMs, raw: true }));
      if (local.length) {
        const hit = incoming.filter((f) => local.includes(f));
        if (hit.length) {
          const shown = hit.slice(0, 5).join(", ") + (hit.length > 5 ? ` 외 ${hit.length - 5}개` : "");
          throw new SyncBlocked(
            `저장하지 않은 변경 ${local.length}개 중 새로 받을 커밋과 겹치는 파일이 있어 동기화를 멈췄습니다: ${shown}. ` +
              "그 파일을 제출하거나 되돌린 뒤 다시 시도하세요",
          );
        }
      }
      await run(["merge", "--ff-only", remote]);
      const head = await run(["rev-parse", "HEAD"]);
      return { dir, branch: input.branch, head, action: head === before ? "unchanged" : "updated" };
    })();
    await enableKitHooks(run, store, dir);
    return r;
  });
}

/**
 * 저장소에 공통 키트의 push 전 검사(.githooks/pre-push)가 있으면 git 이 쓰게 한다.
 * 티켓 폴더에서 Claude 가 push 해도 보호 브랜치·검사 훅이 돈다. 팀원이 git config 를 따로 할 필요가 없다.
 * 다른 훅 도구(husky·lefthook·pre-commit)가 있거나 이미 hooksPath 를 정했으면 건드리지 않는다.
 * 설정은 공유 저장소에 두며, 상대 경로라 티켓 폴더마다 그 폴더의 .githooks 를 쓴다.
 */
async function enableKitHooks(run: (args: string[], cwd?: string) => Promise<string>, store: string, dir: string) {
  if (!existsSync(join(dir, ".githooks", "pre-push"))) return;
  const other = [".husky", "lefthook.yml", "lefthook.yaml", ".lefthook.yml", ".lefthook.yaml", ".pre-commit-config.yaml"].some((f) => existsSync(join(dir, f)));
  if (other) return;
  const cur = await run(["config", "--get", "core.hooksPath"], store).catch(() => "");
  if (cur) return;
  await run(["config", "core.hooksPath", ".githooks"], store);
}

function splitLines(out: string, sep: string): string[] {
  return out.split(sep).filter(Boolean);
}

/** `git status --porcelain -z` 결과 → 바뀐 경로 (이름 바꾸기는 새·옛 경로 둘 다) */
function localChangedPaths(out: string): string[] {
  const parts = out.split("\0");
  const paths: string[] = [];
  for (let i = 0; i < parts.length; i++) {
    const e = parts[i]!;
    if (!e) continue;
    paths.push(e.slice(3));
    if (e[0] === "R" || e[0] === "C") paths.push(parts[++i]!);
  }
  return paths;
}

/**
 * 예전 구조(저장소당 폴더 하나)에서 이 티켓 브랜치로 작업하던 미제출 변경이 있으면 새 티켓 폴더로 옮겨 온다.
 * 예전 폴더는 지우지 않는다 (열려 있는 편집기·터미널이 있을 수 있다).
 */
async function adoptLegacyChanges(input: SyncInput, dir: string, env: NodeJS.ProcessEnv, timeoutMs: number): Promise<string | undefined> {
  const legacy = workspaceDir(input.root, input.fullName);
  if (!existsSync(join(legacy, ".git")) || !statSync(join(legacy, ".git")).isDirectory()) return undefined;
  if ((await currentBranch(legacy)) !== input.branch) return undefined;
  let base: string;
  try {
    base = await git(["rev-parse", `origin/${input.branch}`], { cwd: legacy, env, timeoutMs });
  } catch {
    return undefined;
  }
  const changes = await changesAgainst(legacy, base, env, timeoutMs);
  if (!changes.length) return undefined;
  // 새 폴더도 같은 기준에서 시작해야 그대로 옮길 수 있다
  const newBase = await git(["rev-parse", "HEAD"], { cwd: dir, env, timeoutMs });
  if (newBase !== base) {
    return `예전 작업 폴더(${legacy})에 미제출 변경 ${changes.length}개가 있지만 기준 커밋이 달라 옮기지 않았습니다. 그 폴더에서 직접 확인하세요`;
  }
  for (const c of changes) {
    const target = join(dir, c.path);
    if (c.action === "delete") await rm(target, { force: true });
    else {
      await mkdir(join(target, ".."), { recursive: true });
      await writeFile(target, Buffer.from(c.contentBase64!, "base64"));
    }
  }
  return `예전 작업 폴더의 미제출 변경 ${changes.length}개를 이 티켓 폴더로 옮겨 왔습니다. 예전 폴더(${legacy})는 더 이상 쓰지 않습니다`;
}

/**
 * 작업 폴더(추적 안 하는 새 파일 포함, .gitignore 제외)를 임시 인덱스에 담는다.
 * 사용자의 실제 인덱스(.git/index)는 건드리지 않는다.
 */
async function withTempIndex<T>(dir: string, base: string, env: NodeJS.ProcessEnv, timeoutMs: number, fn: (e: NodeJS.ProcessEnv) => Promise<T>) {
  const tmp = await mkdtemp(join(tmpdir(), "cp-idx-"));
  const e = { ...env, GIT_INDEX_FILE: join(tmp, "index") };
  try {
    await git(["read-tree", base], { cwd: dir, env: e, timeoutMs });
    await git(["add", "-A", "--", "."], { cwd: dir, env: e, timeoutMs });
    return await fn(e);
  } finally {
    await rm(tmp, { recursive: true, force: true });
  }
}

async function sameAsCommit(dir: string, commit: string, env: NodeJS.ProcessEnv, timeoutMs: number): Promise<boolean> {
  return withTempIndex(dir, commit, env, timeoutMs, (e) =>
    git(["diff", "--cached", "--quiet", commit], { cwd: dir, env: e, timeoutMs }).then(
      () => true,
      () => false,
    ),
  );
}

export interface Change {
  path: string;
  action: "add" | "modify" | "delete";
  /** 삭제는 null. git 이 저장소에 넣는 내용 (줄바꿈 정리·LFS 등 git 필터를 거친 것) */
  contentBase64: string | null;
  bytes: number;
  /** git 파일 모드: 일반 100644, 실행 파일 100755, 심볼릭 링크 120000 (삭제는 없음) */
  mode?: FileMode;
}

export type FileMode = "100644" | "100755" | "120000";

/** git 을 실행하고 출력을 바이트 그대로 받는다 (input 이 있으면 표준 입력으로 넘긴다) */
function gitBytes(args: string[], opts: { cwd: string; env: NodeJS.ProcessEnv; timeoutMs: number; input?: string }): Promise<Buffer> {
  return new Promise((ok, fail) => {
    const child = execFile(
      "git",
      args,
      { cwd: opts.cwd, env: opts.env, timeout: opts.timeoutMs, windowsHide: true, maxBuffer: 64 << 20, encoding: "buffer" },
      (err, stdout, stderr) => {
        if (err) fail(new Error(`git ${args[0]} 실패: ${String(stderr || err.message).trim().split("\n").slice(-3).join(" ")}`));
        else ok(stdout);
      },
    );
    if (opts.input !== undefined) child.stdin?.end(opts.input);
  });
}

const LFS_POINTER = Buffer.from("version https://git-lfs.github.com/spec/v1");

/** 작업 폴더가 지금 맞춰진 브랜치 (없거나 분리된 HEAD면 null) */
export async function currentBranch(dir: string): Promise<string | null> {
  if (!existsSync(join(dir, ".git"))) return null;
  try {
    return (await git(["symbolic-ref", "--short", "-q", "HEAD"], { cwd: dir, env: gitEnv(undefined), timeoutMs: 15_000 })) || null;
  } catch {
    return null;
  }
}

/**
 * 폴더에 보이는 내용(추적 안 하는 새 파일 포함, .gitignore 제외)과 기준 커밋의 차이.
 * 내용은 디스크의 바이트가 아니라 git 이 임시 인덱스에 넣은 것(blob)을 보낸다:
 * - Windows 의 autocrlf·.gitattributes eol 로 CRLF 가 된 파일도 저장소의 LF 로 (파일 전체가 바뀐 것처럼 되지 않게)
 * - 실행 권한·심볼릭 링크는 git 모드(100755·120000)로 함께 보낸다
 * - Git LFS 파일은 실제 내용을 GitHub 에 올릴 방법이 없어 멈춘다 (포인터만 커밋되면 파일이 깨진다)
 * - 서브모듈(160000)은 파일이 아니라 건너뛴다
 */
async function changesAgainst(dir: string, baseSha: string, env: NodeJS.ProcessEnv, timeoutMs: number): Promise<Change[]> {
  return withTempIndex(dir, baseSha, env, timeoutMs, async (e) => {
    // --raw -z: ":옛모드 새모드 옛sha 새sha 상태\0경로\0". 한글 경로도 그대로. --no-renames: 이름 바꾸기는 삭제+추가로.
    const out = await git(["diff", "--cached", "--raw", "--no-renames", "--no-abbrev", "-z", baseSha], { cwd: dir, env: e, timeoutMs, raw: true });
    const parts = out.split("\0").filter(Boolean);
    const rows: { path: string; status: string; mode: string; sha: string }[] = [];
    for (let i = 0; i + 1 < parts.length; i += 2) {
      const [, newMode, , newSha, status] = parts[i]!.slice(1).split(" ") as [string, string, string, string, string];
      rows.push({ path: parts[i + 1]!, status: status[0]!, mode: newMode, sha: newSha });
    }
    const files = rows.filter((r) => r.status !== "D" && r.mode !== "160000");
    // LFS: .gitattributes 의 filter=lfs 이거나, 내용이 LFS 포인터인 파일
    const attrs = files.length
      ? (await gitBytes(["check-attr", "-z", "--stdin", "filter"], { cwd: dir, env: e, timeoutMs, input: files.map((f) => f.path).join("\0") + "\0" }))
          .toString("utf8")
          .split("\0")
      : [];
    const lfs = new Set<string>();
    for (let i = 0; i + 2 < attrs.length; i += 3) if (attrs[i + 2] === "lfs") lfs.add(attrs[i]!);
    const changes: Change[] = [];
    for (const r of rows) {
      if (r.mode === "160000") continue; // 서브모듈
      if (r.status === "D") {
        changes.push({ path: r.path, action: "delete", contentBase64: null, bytes: 0 });
        continue;
      }
      const content = await gitBytes(["cat-file", "blob", r.sha], { cwd: dir, env: e, timeoutMs });
      if (content.subarray(0, LFS_POINTER.length).equals(LFS_POINTER)) lfs.add(r.path);
      const mode: FileMode = r.mode === "100755" || r.mode === "120000" ? r.mode : "100644";
      changes.push({ path: r.path, action: r.status === "A" ? "add" : "modify", contentBase64: content.toString("base64"), bytes: content.length, mode });
    }
    if (lfs.size) {
      const list = [...lfs].slice(0, 5).join(", ") + (lfs.size > 5 ? ` 외 ${lfs.size - 5}개` : "");
      throw new SyncBlocked(
        `Git LFS 로 관리하는 파일은 제출로 올릴 수 없습니다: ${list}. 이 파일들을 되돌리거나 지운 뒤 제출하고, 파일은 개발자에게 git push 로 올려 달라고 하세요`,
      );
    }
    return changes;
  });
}

/**
 * 제출할 변경을 모은다: 원격 draft 브랜치(origin/<branch>) 대비 티켓 작업 폴더의 차이.
 * 커밋했든 안 했든, 새 파일이든 상관없이 "지금 폴더에 보이는 내용"이 기준이다. (.gitignore 대상은 제외)
 */
export async function collectChanges(input: { root: string; fullName: string; branch: string }): Promise<{
  dir: string;
  baseSha: string;
  changes: Change[];
}> {
  assertBranchName(input.branch);
  const dir = ticketDir(input.root, input.fullName, input.branch);
  if (!existsSync(join(dir, ".git"))) throw new SyncBlocked("아직 내 PC로 가져오지 않았습니다. 먼저 '내 PC로 가져오기'를 누르세요");
  const env = gitEnv(undefined);
  const timeoutMs = 60_000;
  // 폴더가 이 티켓의 브랜치가 아니면 (손으로 브랜치를 바꾼 경우 등) 다른 티켓의 변경이 섞인다.
  const head = await currentBranch(dir);
  if (head !== input.branch) {
    throw new SyncBlocked(
      `작업 폴더가 다른 브랜치(${head ?? "알 수 없음"})에 맞춰져 있습니다. 이 폴더는 ${input.branch} 전용입니다. 브랜치를 되돌린 뒤 다시 시도하세요`,
    );
  }
  const baseSha = await git(["rev-parse", `origin/${input.branch}`], { cwd: dir, env, timeoutMs });
  return { dir, baseSha, changes: await changesAgainst(dir, baseSha, env, timeoutMs) };
}

/**
 * 티켓 작업 폴더를 지운다 (완료·취소된 티켓 정리). 제출하지 않은 변경이 있으면 지우지 않는다.
 * 공유 저장소(git 기록)는 남겨 다른 티켓이 계속 쓴다.
 */
export async function removeTicketWorkspace(input: { root: string; fullName: string; branch: string }): Promise<{ dir: string; removed: boolean; reason?: string }> {
  const dir = ticketDir(input.root, input.fullName, input.branch);
  if (!existsSync(dir)) return { dir, removed: false, reason: "없음" };
  const { changes } = await collectChanges(input);
  if (changes.length) return { dir, removed: false, reason: `제출하지 않은 변경 ${changes.length}개` };
  const store = repoStore(input.root, input.fullName);
  const env = gitEnv(undefined);
  await withRepoLock(store, () => git(["worktree", "remove", "--force", dir], { cwd: store, env, timeoutMs: 60_000 }));
  return { dir, removed: true };
}
