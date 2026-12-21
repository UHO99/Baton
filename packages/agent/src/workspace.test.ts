import { execFileSync } from "node:child_process";
import { existsSync, mkdirSync, mkdtempSync, readFileSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join, resolve } from "node:path";
import { beforeAll, describe, expect, it } from "vitest";
import {
  assertBranchName,
  collectChanges,
  gitEnv,
  removeTicketWorkspace,
  repoStore,
  SyncBlocked,
  syncWorkspace,
  ticketDir,
  ticketSlug,
  workspaceDir,
} from "./workspace";

/** Windows의 Git은 기본 설정(core.autocrlf)으로 줄 끝을 CRLF로 바꿔 꺼내므로 비교 전에 맞춘다. */
const read = (p: string) => readFileSync(p, "utf8").replace(/\r\n/g, "\n");
const g = (cwd: string, ...args: string[]) =>
  execFileSync("git", ["-c", "user.name=t", "-c", "user.email=t@t", ...args], { cwd, encoding: "utf8" }).trim();

let remote: string; // 가짜 GitHub 저장소 (bare)
let author: string; // 원격에 커밋을 올리는 다른 사람의 작업본
let root: string; // 데스크톱 작업 폴더
const BRANCH = "draft/PRJ-7-demo-planner";

beforeAll(() => {
  const base = mkdtempSync(join(tmpdir(), "cp-ws-"));
  remote = join(base, "shop.git");
  author = join(base, "author");
  root = join(base, "workspaces");
  execFileSync("git", ["init", "--bare", "-b", "main", remote]);
  execFileSync("git", ["clone", remote, author]);
  writeFileSync(join(author, "README.md"), "shop\n");
  g(author, "add", ".");
  g(author, "commit", "-m", "init");
  g(author, "push", "origin", "HEAD:main");
  g(author, "push", "origin", `HEAD:refs/heads/${BRANCH}`);
});

describe("경로·이름 검사", () => {
  it("작업 폴더 밖으로 나가는 저장소 이름은 거부한다", () => {
    expect(() => workspaceDir("/w", "../etc")).toThrow();
    expect(() => workspaceDir("/w", "a/..")).toThrow();
    expect(() => workspaceDir("/w", "a/../c")).toThrow();
    expect(() => workspaceDir("/w", "a")).toThrow();
    // GitLab 하위 그룹(group/sub/repo)은 폴더 안에 머문다
    expect(workspaceDir("/w", "a/b/c")).toBe(resolve("/w", "a__b__c"));
    // 드라이브 문자가 붙는 Windows에서도 맞도록 resolve로 비교한다
    expect(workspaceDir("/w", "demo-org/shop")).toBe(resolve("/w", "demo-org__shop"));
  });
  it("티켓마다 폴더가 따로: <owner>__<repo>__<티켓키>, 공유 저장소는 .repos 아래", () => {
    expect(ticketSlug("draft/PRJ-12-kim-lee")).toBe("PRJ-12");
    expect(ticketSlug("draft/weird_name")).toBe("weird_name");
    expect(ticketDir("/w", "demo-org/shop", "draft/PRJ-12-kim")).toBe(resolve("/w", "demo-org__shop__PRJ-12"));
    expect(repoStore("/w", "demo-org/shop")).toBe(resolve("/w", ".repos", "demo-org__shop.git"));
    expect(() => ticketDir("/w", "demo-org/shop", "draft/../x")).toThrow();
  });
  it("티켓 브랜치 이름만 받는다: draft 와 티켓에 연결한 기존 브랜치 (옵션처럼 보이는 이름·기본 브랜치 차단)", () => {
    expect(() => assertBranchName("--upload-pack=x")).toThrow();
    expect(() => assertBranchName("main")).toThrow();
    expect(() => assertBranchName("draft/../main")).toThrow();
    expect(() => assertBranchName("feature//x")).toThrow();
    expect(() => assertBranchName("feature/.hidden")).toThrow();
    expect(() => assertBranchName("draft/a/b")).toThrow();
    expect(() => assertBranchName(BRANCH)).not.toThrow();
    expect(() => assertBranchName("feature/login-PRJ-3")).not.toThrow();
    expect(ticketSlug("feature/login-PRJ-3")).toBe("feature_login-PRJ-3");
  });
});

describe("토큰 취급", () => {
  it("토큰은 환경변수로만 넘기고, 이미 있는 GIT_CONFIG 설정 뒤에 덧붙인다", () => {
    const env = gitEnv("ghs_secret", { GIT_CONFIG_COUNT: "1", GIT_CONFIG_KEY_0: "url.x.insteadOf", GIT_CONFIG_VALUE_0: "y" });
    expect(env.GIT_CONFIG_COUNT).toBe("2");
    expect(env.GIT_CONFIG_KEY_0).toBe("url.x.insteadOf");
    expect(env.GIT_CONFIG_KEY_1).toBe("http.extraHeader");
    expect(Buffer.from(env.GIT_CONFIG_VALUE_1!.split(" ").pop()!, "base64").toString()).toBe("x-access-token:ghs_secret");
    expect(env.GIT_TERMINAL_PROMPT).toBe("0"); // 비밀번호 입력 창을 띄우지 않는다
  });
  it("GitLab 배포 토큰은 그 사용자 이름과 함께 보낸다", () => {
    const env = gitEnv("gldt-secret", {}, "gitlab+deploy-token-7");
    expect(Buffer.from(env.GIT_CONFIG_VALUE_0!.split(" ").pop()!, "base64").toString()).toBe("gitlab+deploy-token-7:gldt-secret");
  });
});

describe("GitLab 하위 그룹 저장소", () => {
  it("group/sub/repo 도 작업 폴더 이름이 되고, 상위 폴더 이동은 막는다", () => {
    const root = resolve("ws-root");
    expect(ticketDir(root, "team/web/shop", "draft/PRJ-3-kim")).toBe(join(root, "team__web__shop__PRJ-3"));
    expect(ticketDir(root, "demo-org/shop", "draft/PRJ-3-kim")).toBe(join(root, "demo-org__shop__PRJ-3"));
    expect(() => ticketDir(root, "team/../shop", "draft/PRJ-3-kim")).toThrow("저장소 이름");
  });
});

describe("동기화", () => {
  it("처음에는 draft 브랜치로 받아 오고, 토큰은 .git 어디에도 남지 않는다", async () => {
    const r = await syncWorkspace({ root, fullName: "demo-org/shop", cloneUrl: remote, branch: BRANCH, token: "ghs_secret" });
    expect(r.action).toBe("clone");
    expect(g(r.dir, "rev-parse", "--abbrev-ref", "HEAD")).toBe(BRANCH);
    expect(read(join(r.dir, "README.md"))).toBe("shop\n");
    expect(r.dir).toBe(ticketDir(root, "demo-org/shop", BRANCH));
    const config = readFileSync(join(repoStore(root, "demo-org/shop"), "config"), "utf8");
    expect(config).not.toContain("ghs_secret");
    expect(config).not.toContain(Buffer.from("x-access-token:ghs_secret").toString("base64"));
    expect(g(r.dir, "remote", "get-url", "origin")).toBe(remote);
  });

  it("다시 누르면 이미 최신, 원격에 새 커밋이 오면 받아 온다", async () => {
    const input = { root, fullName: "demo-org/shop", cloneUrl: remote, branch: BRANCH };
    expect((await syncWorkspace(input)).action).toBe("unchanged");
    writeFileSync(join(author, "screen.md"), "시안 v2\n");
    g(author, "add", ".");
    g(author, "commit", "-m", "v2");
    g(author, "push", "origin", `HEAD:refs/heads/${BRANCH}`);
    const r = await syncWorkspace(input);
    expect(r.action).toBe("updated");
    expect(r.head).toBe(g(author, "rev-parse", "HEAD"));
    expect(read(join(r.dir, "screen.md"))).toBe("시안 v2\n");
  });

  it("저장하지 않은 변경은 받을 커밋이 없으면 그대로 두고 '이미 최신'", async () => {
    const dir = ticketDir(root, "demo-org/shop", BRANCH);
    writeFileSync(join(dir, "README.md"), "내가 고친 내용\n");
    const r = await syncWorkspace({ root, fullName: "demo-org/shop", cloneUrl: remote, branch: BRANCH });
    expect(r.action).toBe("unchanged");
    expect(read(join(dir, "README.md"))).toBe("내가 고친 내용\n");
    g(dir, "checkout", "--", "README.md");
  });

  it("저장하지 않은 변경과 겹치지 않는 새 커밋(main 반영 등)은 받아 오고, 내 변경은 그대로 둔다", async () => {
    const dir = ticketDir(root, "demo-org/shop", BRANCH);
    writeFileSync(join(dir, "README.md"), "내가 고친 내용\n");
    writeFileSync(join(dir, "새파일.md"), "새 파일\n");
    writeFileSync(join(author, "main-only.md"), "main에서 온 내용\n");
    g(author, "add", ".");
    g(author, "commit", "-m", "main 반영");
    g(author, "push", "origin", `HEAD:refs/heads/${BRANCH}`);
    const r = await syncWorkspace({ root, fullName: "demo-org/shop", cloneUrl: remote, branch: BRANCH });
    expect(r.action).toBe("updated");
    expect(read(join(dir, "main-only.md"))).toBe("main에서 온 내용\n");
    expect(read(join(dir, "README.md"))).toBe("내가 고친 내용\n");
    expect(read(join(dir, "새파일.md"))).toBe("새 파일\n");
    g(dir, "checkout", "--", "README.md");
    rmSync(join(dir, "새파일.md"));
  });

  it("새 커밋이 내가 고치는 파일(새로 만든 파일 포함)을 건드리면 덮어쓰지 않고 어느 파일인지 알려 준다", async () => {
    const dir = ticketDir(root, "demo-org/shop", BRANCH);
    writeFileSync(join(dir, "README.md"), "내가 고친 내용\n");
    writeFileSync(join(dir, "겹침.md"), "내 새 파일\n");
    writeFileSync(join(author, "README.md"), "다른 사람이 고친 내용\n");
    writeFileSync(join(author, "겹침.md"), "원격 새 파일\n");
    g(author, "add", ".");
    g(author, "commit", "-m", "겹치는 변경");
    g(author, "push", "origin", `HEAD:refs/heads/${BRANCH}`);
    const p = syncWorkspace({ root, fullName: "demo-org/shop", cloneUrl: remote, branch: BRANCH });
    await expect(p).rejects.toBeInstanceOf(SyncBlocked);
    await expect(p).rejects.toThrow(/저장하지 않은 변경 2개 중 .*README\.md/);
    await expect(p).rejects.toThrow("겹침.md");
    expect(read(join(dir, "README.md"))).toBe("내가 고친 내용\n");
    expect(read(join(dir, "겹침.md"))).toBe("내 새 파일\n");
    g(dir, "checkout", "--", "README.md");
    rmSync(join(dir, "겹침.md"));
    // 되돌리면 받아진다
    expect((await syncWorkspace({ root, fullName: "demo-org/shop", cloneUrl: remote, branch: BRANCH })).action).toBe("updated");
    expect(read(join(dir, "README.md"))).toBe("다른 사람이 고친 내용\n");
  });

  it("올리지 않은 로컬 커밋이 있어도 멈춘다", async () => {
    const dir = ticketDir(root, "demo-org/shop", BRANCH);
    writeFileSync(join(dir, "local.md"), "x\n");
    g(dir, "add", ".");
    g(dir, "commit", "-m", "local");
    await expect(syncWorkspace({ root, fullName: "demo-org/shop", cloneUrl: remote, branch: BRANCH })).rejects.toThrow("로컬 커밋 1개");
    g(dir, "reset", "--hard", "HEAD~1");
  });

  it("사용자 git 설정에 주소 바꾸기(insteadOf)가 있어도 같은 저장소로 알아본다", async () => {
    const prev = { ...process.env };
    try {
      Object.assign(process.env, { GIT_CONFIG_COUNT: "1", GIT_CONFIG_KEY_0: `url.${remote}.insteadOf`, GIT_CONFIG_VALUE_0: "https://gh.example/shop.git" });
      const r2 = join(root, "..", "ws-insteadof");
      const input = { root: r2, fullName: "demo-org/shop", cloneUrl: "https://gh.example/shop.git", branch: BRANCH };
      expect((await syncWorkspace(input)).action).toBe("clone");
      expect((await syncWorkspace(input)).action).toBe("unchanged");
    } finally {
      for (const k of ["GIT_CONFIG_COUNT", "GIT_CONFIG_KEY_0", "GIT_CONFIG_VALUE_0"]) {
        if (prev[k] === undefined) delete process.env[k];
        else process.env[k] = prev[k];
      }
    }
  });

  it("작업 폴더가 다른 저장소를 가리키면 건드리지 않는다", async () => {
    await expect(syncWorkspace({ root, fullName: "demo-org/shop", cloneUrl: `${remote}-other`, branch: BRANCH })).rejects.toThrow(
      "다른 저장소",
    );
  });

  it("원격에 없는 브랜치면 git 오류를 알려 준다 (토큰은 오류 문구에 나오지 않는다)", async () => {
    const p = syncWorkspace({ root: join(root, "x"), fullName: "demo-org/shop", cloneUrl: remote, branch: "draft/PRJ-999-x", token: "ghs_leak" });
    await expect(p).rejects.toThrow(/git fetch 실패/);
    await expect(p).rejects.not.toThrow(/ghs_leak|eC1hY2Nlc3M/);
  });
});

describe("제출할 변경 모으기 (6단계)", () => {
  const input = () => ({ root, fullName: "demo-org/shop", branch: BRANCH });

  it("수정·새 파일·삭제를 원격 브랜치 대비로 모으고, .gitignore 대상과 내 인덱스는 건드리지 않는다", async () => {
    const dir = ticketDir(root, "demo-org/shop", BRANCH);
    await syncWorkspace({ ...input(), cloneUrl: remote });
    writeFileSync(join(dir, "README.md"), "shop v3\n");
    mkdirSync(join(dir, "화면"), { recursive: true });
    writeFileSync(join(dir, "화면", "결제.md"), "# 결제\n");
    rmSync(join(dir, "screen.md"));
    writeFileSync(join(dir, ".gitignore"), "*.log\n");
    writeFileSync(join(dir, "debug.log"), "x\n");
    const indexPath = resolve(dir, g(dir, "rev-parse", "--git-path", "index"));
    const indexBefore = readFileSync(indexPath);

    const r = await collectChanges(input());
    expect(r.baseSha).toBe(g(author, "rev-parse", "HEAD"));
    const byPath = Object.fromEntries(r.changes.map((c) => [c.path, c]));
    expect(Object.keys(byPath).sort()).toEqual([".gitignore", "README.md", "screen.md", "화면/결제.md"].sort());
    expect(byPath["README.md"]!.action).toBe("modify");
    expect(Buffer.from(byPath["README.md"]!.contentBase64!, "base64").toString().replace(/\r\n/g, "\n")).toBe("shop v3\n");
    expect(byPath["화면/결제.md"]!.action).toBe("add"); // 한글 경로도 그대로
    expect(byPath["screen.md"]).toMatchObject({ action: "delete", contentBase64: null });
    expect(byPath["debug.log"]).toBeUndefined(); // .gitignore 대상 제외
    expect(readFileSync(indexPath).equals(indexBefore)).toBe(true);
  });

  it("제출이 수락되어 원격이 내 폴더와 같아지면, 동기화가 막지 않고 원격 커밋으로 맞춘다", async () => {
    const dir = ticketDir(root, "demo-org/shop", BRANCH);
    // 서버가 수락해 커밋한 것처럼, 같은 내용을 다른 사람이 원격에 올린다
    for (const c of (await collectChanges(input())).changes) {
      const target = join(author, c.path);
      if (c.action === "delete") rmSync(target);
      else {
        mkdirSync(join(target, ".."), { recursive: true });
        writeFileSync(target, Buffer.from(c.contentBase64!, "base64"));
      }
    }
    g(author, "add", "-A");
    g(author, "commit", "-m", "제출 #1 수락");
    g(author, "push", "origin", `HEAD:refs/heads/${BRANCH}`);

    const r = await syncWorkspace({ ...input(), cloneUrl: remote });
    expect(r.action).toBe("updated");
    expect(r.head).toBe(g(author, "rev-parse", "HEAD"));
    expect(g(dir, "status", "--porcelain")).toBe(""); // 깨끗한 상태 (debug.log는 .gitignore 대상)
    expect((await collectChanges(input())).changes).toEqual([]);
  });

  it("아직 가져오지 않았으면 먼저 가져오라고 알려 준다", async () => {
    await expect(collectChanges({ root: join(root, "none"), fullName: "demo-org/shop", branch: BRANCH })).rejects.toThrow("먼저");
  });
});

describe("한 저장소의 티켓 여러 개를 동시에 (티켓마다 작업 폴더)", () => {
  const B1 = "draft/PRJ-21-demo-planner", B2 = "draft/PRJ-22-demo-planner";
  let r2: string;
  const input = (branch: string) => ({ root: r2, fullName: "demo-org/shop", cloneUrl: remote, branch });
  beforeAll(() => {
    r2 = mkdtempSync(join(tmpdir(), "cp-ws2-"));
    g(author, "push", "origin", `HEAD:refs/heads/${B1}`);
    g(author, "push", "origin", `HEAD:refs/heads/${B2}`);
  }, 60_000);

  it("두 티켓을 동시에 받아 각자 폴더에서 고치고, 변경은 자기 티켓으로만 잡힌다", async () => {
    const [a, b] = await Promise.all([syncWorkspace(input(B1)), syncWorkspace(input(B2))]);
    expect(a.dir).not.toBe(b.dir);
    expect(g(a.dir, "rev-parse", "--abbrev-ref", "HEAD")).toBe(B1);
    expect(g(b.dir, "rev-parse", "--abbrev-ref", "HEAD")).toBe(B2);
    writeFileSync(join(a.dir, "README.md"), "PRJ-21 작업\n");
    writeFileSync(join(b.dir, "new.md"), "PRJ-22 작업\n");
    const [ca, cb] = await Promise.all([collectChanges(input(B1)), collectChanges(input(B2))]);
    expect(ca.changes.map((c) => c.path)).toEqual(["README.md"]);
    expect(cb.changes.map((c) => c.path)).toEqual(["new.md"]);
    // 한쪽에 변경이 있어도 다른 쪽 동기화는 막히지 않고, 변경도 건드리지 않는다
    expect((await syncWorkspace(input(B2))).action).not.toBe("clone");
    expect(read(join(a.dir, "README.md"))).toBe("PRJ-21 작업\n");
    g(a.dir, "checkout", "--", "README.md");
    rmSync(join(b.dir, "new.md"));
  }, 60_000);

  it("같은 티켓 동기화를 동시에 여러 번 눌러도 잠금으로 차례대로 처리된다", async () => {
    writeFileSync(join(author, "race.md"), "경합\n");
    g(author, "add", ".");
    g(author, "commit", "-m", "race");
    g(author, "push", "origin", `HEAD:refs/heads/${B1}`, `HEAD:refs/heads/${B2}`);
    const rs = await Promise.all([B1, B2, B1, B2, B1, B2].map((b) => syncWorkspace(input(b))));
    expect(rs.every((r) => r.head === g(author, "rev-parse", "HEAD"))).toBe(true);
    expect(g(ticketDir(r2, "demo-org/shop", B1), "rev-parse", "--abbrev-ref", "HEAD")).toBe(B1);
    expect(g(ticketDir(r2, "demo-org/shop", B2), "rev-parse", "--abbrev-ref", "HEAD")).toBe(B2);
  }, 60_000);

  it("티켓 폴더의 브랜치를 손으로 바꾸면 제출·동기화가 섞지 않고 멈춘다", async () => {
    const dir = ticketDir(r2, "demo-org/shop", B1);
    g(dir, "checkout", "-q", "-b", "draft/PRJ-99-hand");
    await expect(collectChanges(input(B1))).rejects.toThrow(/다른 브랜치\(draft\/PRJ-99-hand\)/);
    await expect(syncWorkspace(input(B1))).rejects.toThrow(/전용입니다/);
    g(dir, "checkout", "-q", B1);
  }, 60_000);

  it("다 끝난 티켓 폴더 정리: 제출 안 한 변경이 있으면 남기고, 없으면 지운다 (다시 받으면 새로 만든다)", async () => {
    const dir = ticketDir(r2, "demo-org/shop", B2);
    writeFileSync(join(dir, "README.md"), "아직 안 냄\n");
    expect(await removeTicketWorkspace(input(B2))).toMatchObject({ removed: false, reason: "제출하지 않은 변경 1개" });
    g(dir, "checkout", "--", "README.md");
    expect(await removeTicketWorkspace(input(B2))).toMatchObject({ removed: true });
    expect(existsSync(dir)).toBe(false);
    expect(existsSync(ticketDir(r2, "demo-org/shop", B1))).toBe(true); // 다른 티켓은 그대로
    expect((await syncWorkspace(input(B2))).action).toBe("clone");
  }, 60_000);
});

describe("예전 구조(저장소당 폴더 하나)에서 넘어오기", () => {
  it("예전 폴더에 이 티켓의 미제출 변경이 있으면 새 티켓 폴더로 옮겨 오고, 예전 폴더는 건드리지 않는다", async () => {
    const r3 = mkdtempSync(join(tmpdir(), "cp-ws3-"));
    const B = "draft/PRJ-31-demo-planner";
    g(author, "push", "origin", `HEAD:refs/heads/${B}`);
    const legacy = workspaceDir(r3, "demo-org/shop");
    execFileSync("git", ["clone", "-q", "-b", B, remote, legacy]);
    writeFileSync(join(legacy, "README.md"), "예전 폴더에서 고친 것\n");
    writeFileSync(join(legacy, "added.md"), "새 파일\n");
    const r = await syncWorkspace({ root: r3, fullName: "demo-org/shop", cloneUrl: remote, branch: B });
    expect(r.action).toBe("clone");
    expect(r.notice).toContain("미제출 변경 2개를 이 티켓 폴더로 옮겨 왔습니다");
    expect(read(join(r.dir, "README.md"))).toBe("예전 폴더에서 고친 것\n");
    expect((await collectChanges({ root: r3, fullName: "demo-org/shop", branch: B })).changes.map((c) => c.path).sort()).toEqual(["README.md", "added.md"]);
    expect(read(join(legacy, "README.md"))).toBe("예전 폴더에서 고친 것\n");
    // 다른 티켓에는 옮기지 않는다
    const B9 = "draft/PRJ-39-demo-planner";
    g(author, "push", "origin", `HEAD:refs/heads/${B9}`);
    const r9 = await syncWorkspace({ root: r3, fullName: "demo-org/shop", cloneUrl: remote, branch: B9 });
    expect(r9.notice).toBeUndefined();
    expect((await collectChanges({ root: r3, fullName: "demo-org/shop", branch: B9 })).changes).toEqual([]);
  }, 60_000);
});

describe("제출 내용은 git 이 저장소에 넣는 모양 그대로 (줄바꿈·실행 권한·LFS)", () => {
  let r2: string;
  let up: string;
  const B = "draft/PRJ-31-demo-planner";
  const input = () => ({ root: r2, fullName: "demo-org/files", branch: B });
  beforeAll(async () => {
    const base = mkdtempSync(join(tmpdir(), "cp-ws-fid-"));
    const bare = join(base, "files.git");
    up = join(base, "up");
    r2 = join(base, "ws");
    execFileSync("git", ["init", "--bare", "-b", "main", bare]);
    execFileSync("git", ["clone", bare, up]);
    g(up, "config", "core.autocrlf", "false");
    writeFileSync(join(up, "README.md"), "files\n");
    writeFileSync(join(up, "run.sh"), "#!/bin/sh\necho hi\n");
    writeFileSync(join(up, ".gitattributes"), "*.bin filter=lfs diff=lfs merge=lfs -text\n");
    g(up, "add", ".");
    g(up, "update-index", "--chmod=+x", "run.sh");
    g(up, "commit", "-m", "init");
    g(up, "push", "origin", `HEAD:refs/heads/${B}`);
    await syncWorkspace({ ...input(), cloneUrl: bare });
  });

  it("Windows 줄바꿈(autocrlf)으로 고친 파일도 LF 로 보낸다 (파일 전체가 바뀐 것처럼 되지 않게)", async () => {
    const dir = ticketDir(r2, "demo-org/files", B);
    g(dir, "config", "core.autocrlf", "true");
    writeFileSync(join(dir, "README.md"), "files\r\nmore\r\n");
    const c = (await collectChanges(input())).changes.find((x) => x.path === "README.md")!;
    expect(Buffer.from(c.contentBase64!, "base64").toString()).toBe("files\nmore\n");
    expect(c.mode).toBe("100644");
  });

  it("실행 파일을 고쳐도 실행 권한(100755)을 그대로 보낸다", async () => {
    const dir = ticketDir(r2, "demo-org/files", B);
    writeFileSync(join(dir, "run.sh"), "#!/bin/sh\necho bye\n");
    const c = (await collectChanges(input())).changes.find((x) => x.path === "run.sh")!;
    expect(c).toMatchObject({ action: "modify", mode: "100755" });
    expect(Buffer.from(c.contentBase64!, "base64").toString()).toBe("#!/bin/sh\necho bye\n");
  });

  it("Git LFS 로 관리하는 파일은 실제 내용을 보내지 않고 어느 파일인지 알려 멈춘다", async () => {
    const dir = ticketDir(r2, "demo-org/files", B);
    writeFileSync(join(dir, "image.bin"), Buffer.from([1, 2, 3, 0, 4]));
    await expect(collectChanges(input())).rejects.toThrow(/Git LFS.*image\.bin/);
    rmSync(join(dir, "image.bin"));
    expect((await collectChanges(input())).changes.map((x) => x.path).sort()).toEqual(["README.md", "run.sh"]);
  });
});

describe("티켓에 연결한 기존 브랜치 (feature/…)", () => {
  it("draft 가 아닌 브랜치도 티켓 폴더로 받아 와서 변경을 모은다", async () => {
    const B = "feature/login-flow";
    g(author, "push", "origin", `HEAD:refs/heads/${B}`);
    const r = await syncWorkspace({ root, fullName: "demo-org/shop", branch: B, cloneUrl: remote });
    expect(r.action).toBe("clone");
    expect(r.dir).toBe(ticketDir(root, "demo-org/shop", B));
    expect(r.dir.endsWith("demo-org__shop__feature_login-flow")).toBe(true);
    writeFileSync(join(r.dir, "login.md"), "# 로그인\n");
    expect((await collectChanges({ root, fullName: "demo-org/shop", branch: B })).changes.map((c) => c.path)).toEqual(["login.md"]);
  });
});

describe("공통 키트의 push 전 검사를 티켓 폴더에서 자동으로 켠다", () => {
  /** .githooks/pre-push (와 다른 파일들) 이 든 원격 저장소 하나 */
  const repoWith = (name: string, files: Record<string, string>) => {
    const base = mkdtempSync(join(tmpdir(), `cp-hooks-${name}-`));
    const bare = join(base, `${name}.git`);
    const work = join(base, "w");
    execFileSync("git", ["init", "--bare", "-b", "main", bare]);
    execFileSync("git", ["clone", bare, work]);
    for (const [p, t] of Object.entries(files)) {
      mkdirSync(join(work, p, ".."), { recursive: true });
      writeFileSync(join(work, p), t);
    }
    g(work, "add", ".");
    g(work, "commit", "-m", "init");
    g(work, "push", "origin", `HEAD:refs/heads/${BRANCH}`);
    return bare;
  };
  const hooksPath = (fullName: string) => {
    try {
      return execFileSync("git", ["config", "--get", "core.hooksPath"], { cwd: repoStore(root, fullName), encoding: "utf8" }).trim();
    } catch {
      return "";
    }
  };

  it("키트 훅이 있으면 켜고, 다시 받아도 그대로다", async () => {
    const cloneUrl = repoWith("kitted", { ".githooks/pre-push": "#!/bin/sh\nnode .githooks/pre-push.mjs \"$@\"\n", "a.txt": "a\n" });
    await syncWorkspace({ root, fullName: "demo-org/kitted", branch: BRANCH, cloneUrl });
    expect(hooksPath("demo-org/kitted")).toBe(".githooks");
    await syncWorkspace({ root, fullName: "demo-org/kitted", branch: BRANCH, cloneUrl });
    expect(hooksPath("demo-org/kitted")).toBe(".githooks");
  });

  it("husky·pre-commit 같은 다른 훅 도구가 있거나 키트 훅이 없으면 건드리지 않는다", async () => {
    const husky = repoWith("husky", { ".githooks/pre-push": "x\n", ".husky/pre-push": "npm test\n" });
    await syncWorkspace({ root, fullName: "demo-org/husky", branch: BRANCH, cloneUrl: husky });
    expect(hooksPath("demo-org/husky")).toBe("");
    // pre-commit 은 hooksPath 가 정해져 있으면 훅 설치를 거부한다
    const pc = repoWith("precommit", { ".githooks/pre-push": "x\n", ".pre-commit-config.yaml": "repos: []\n" });
    await syncWorkspace({ root, fullName: "demo-org/precommit", branch: BRANCH, cloneUrl: pc });
    expect(hooksPath("demo-org/precommit")).toBe("");
    const plain = repoWith("plain", { "a.txt": "a\n" });
    await syncWorkspace({ root, fullName: "demo-org/plain", branch: BRANCH, cloneUrl: plain });
    expect(hooksPath("demo-org/plain")).toBe("");
  });
});
