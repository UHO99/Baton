/**
 * 5단계 데스크톱 작업 폴더 QA (GitHub 로그인 모드, 가짜 GitHub).
 * 준비(팀장, API로): App 설치 → 저장소 연결 → 티켓을 기획자에게 → draft 브랜치
 * 앱(기획자): 내 PC로 가져오기 → 원격 새 커밋 동기화 → 로컬 변경이 있으면 멈춤
 * GitHub 저장소 대신 로컬 bare 저장소를 쓰고, git insteadOf로 가짜 GitHub 주소를 그 경로로 바꾼다.
 */
import { execFileSync } from "node:child_process";
import { existsSync, mkdirSync, mkdtempSync, readFileSync, rmSync, writeFileSync } from "node:fs";
import { createRequire } from "node:module";
import { tmpdir } from "node:os";
import { dirname, join, resolve } from "node:path";
import { fileURLToPath } from "node:url";
import { _electron as electron, type ElectronApplication, expect, type Page, test } from "@playwright/test";

test.describe.configure({ mode: "serial" });

const API = "http://localhost:4200";
const WEB = "http://localhost:5175";
const GH = "http://127.0.0.1:4998";
const here = dirname(fileURLToPath(import.meta.url));
const desktopDir = join(resolve(here, "..", ".."), "apps", "desktop");
const outDir = join(here, "..", "desktop-qa");
const base = mkdtempSync(join(tmpdir(), "cp-qa-ws-"));
const reposDir = join(base, "github");
const author = join(base, "author");
const wsRoot = join(base, "workspaces");
const slash = (p: string) => p.replace(/\\/g, "/");
/** Windows의 Git은 기본 설정(core.autocrlf)으로 줄 끝을 CRLF로 바꿔 꺼내므로 비교 전에 맞춘다. */
const read = (p: string) => readFileSync(p, "utf8").replace(/\r\n/g, "\n");
const git = (cwd: string, ...args: string[]) =>
  execFileSync("git", ["-c", "user.name=qa", "-c", "user.email=qa@example.com", ...args], { cwd, encoding: "utf8" }).trim();

let app: ElectronApplication;
let page: Page;
let ticketTitle = "";
let branch = "";
const shot = (name: string) => page.screenshot({ path: join(outDir, `ws-${name}.png`), timeout: 15_000 }).catch(() => {});

/** Node에서 GitHub 로그인(가짜)을 끝내고 세션 쿠키를 돌려준다. */
async function nodeLogin(login: string): Promise<string> {
  const start = await fetch(`${API}/auth/github/start?redirect=${encodeURIComponent(`${WEB}/`)}&login=${login}`, { redirect: "manual" });
  const state = start.headers.getSetCookie().find((c) => c.startsWith("cp_oauth_state="))!.split(";")[0]!;
  const atGh = await fetch(start.headers.get("location")!, { redirect: "manual" });
  const done = await fetch(atGh.headers.get("location")!, { redirect: "manual", headers: { cookie: state } });
  return done.headers.getSetCookie().find((c) => c.startsWith("cp_session="))!.split(";")[0]!;
}
async function api(cookie: string, method: string, path: string, body?: unknown) {
  const res = await fetch(`${API}${path}`, {
    method,
    headers: { cookie, "x-cp-csrf": "1", ...(body !== undefined ? { "content-type": "application/json" } : {}) },
    body: body !== undefined ? JSON.stringify(body) : undefined,
  });
  const json = await res.json();
  expect(res.ok, `${method} ${path}: ${JSON.stringify(json)}`).toBe(true);
  return json;
}

test.beforeAll(async () => {
  // 가짜 GitHub의 demo-org/shop 저장소 (bare)
  mkdirSync(join(reposDir, "demo-org"), { recursive: true });
  execFileSync("git", ["init", "--bare", "-b", "main", join(reposDir, "demo-org", "shop.git")]);
  execFileSync("git", ["clone", join(reposDir, "demo-org", "shop.git"), author]);
  writeFileSync(join(author, "README.md"), "shop\n");
  git(author, "add", ".");
  git(author, "commit", "-m", "init");
  git(author, "push", "origin", "HEAD:main");

  // 팀장 준비: App 설치 → 저장소 연결 → 티켓을 기획자에게 → draft 브랜치
  const lead = await nodeLogin("demo-lead");
  const { url } = await api(lead, "POST", `/projects/${(await api(lead, "GET", "/me")).projects[0].id}/github/install`, { redirect: `${WEB}/` });
  const atGh = await fetch(url, { redirect: "manual" });
  await fetch(atGh.headers.get("location")!, { redirect: "manual" });
  const me = await api(lead, "GET", "/me");
  const P = me.projects[0].id as string;
  await api(lead, "POST", `/projects/${P}/github/link`, { installationId: 777, repoId: 9001 });
  ticketTitle = `작업 폴더 QA ${Date.now() % 10000}`;
  const t = await api(lead, "POST", `/projects/${P}/tickets`, { title: ticketTitle });
  const planner = me.projects[0].members.find((m: { login: string }) => m.login === "demo-planner");
  await api(lead, "POST", `/projects/${P}/tickets/${t.id}/assign`, { assigneeId: planner.userId });
  branch = (await api(lead, "POST", `/projects/${P}/tickets/${t.id}/branch`)).branch;
  // 가짜 GitHub API에 만든 브랜치를 실제 git 저장소에도 만든다
  git(author, "push", "origin", `HEAD:refs/heads/${branch}`);

  const electronPath = createRequire(join(desktopDir, "package.json"))("electron") as unknown as string;
  app = await electron.launch({
    executablePath: electronPath,
    args: [desktopDir],
    env: {
      ...process.env,
      CP_WEB_URL: WEB,
      CP_API_URL: API,
      CP_QA_LOGIN_AS: "demo-planner",
      CP_WORKSPACE_DIR: wsRoot,
      // git이 가짜 GitHub 주소(http://127.0.0.1:4998/...)를 로컬 bare 저장소 경로로 바꿔 읽게 한다.
      GIT_CONFIG_COUNT: "1",
      GIT_CONFIG_KEY_0: `url.${slash(reposDir)}/.insteadOf`,
      GIT_CONFIG_VALUE_0: `${GH}/`,
    } as Record<string, string>,
  });
  page = await app.firstWindow();
  await page.getByRole("region", { name: "로그인" }).getByRole("button", { name: "GitHub으로 로그인" }).click();
  await expect(page.locator(".side-foot .who")).toContainText("@demo-planner", { timeout: 30_000 });
});

test.afterAll(async () => {
  await app?.close();
});

const panel = () => page.getByRole("complementary", { name: "티켓 상세" });
/** 티켓마다 작업 폴더: <owner>__<repo>__<티켓키> (draft/PRJ-3-demo-planner → PRJ-3) */
const dir = () => join(wsRoot, `demo-org__shop__${/^draft\/([A-Z]+-\d+)-/.exec(branch)![1]}`);

test("기획자: 내 티켓의 draft 브랜치를 내 PC로 가져온다 (토큰은 디스크에 남지 않는다)", async () => {
  await page.getByRole("button", { name: ticketTitle }).click();
  await expect(panel().locator(".branch")).toContainText(branch);
  await panel().getByRole("button", { name: "내 PC로 가져오기" }).click();
  const status = panel().locator(".workspace").getByRole("status");
  await expect(status).toContainText("처음 받음", { timeout: 60_000 });
  await expect(status).toContainText(git(author, "rev-parse", "--short=7", "HEAD"));
  await shot("1-clone");
  expect(read(join(dir(), "README.md"))).toBe("shop\n");
  expect(git(dir(), "rev-parse", "--abbrev-ref", "HEAD")).toBe(branch);
  // 티켓 폴더는 git worktree: 설정은 저장소마다 하나인 공유 저장소(.repos/<owner>__<repo>.git)에 있다
  const config = readFileSync(join(wsRoot, ".repos", "demo-org__shop.git", "config"), "utf8");
  expect(config).not.toMatch(/ghs_|extraHeader|x-access-token/);
  expect(git(dir(), "remote", "get-url", "origin")).toBe(`${GH}/demo-org/shop.git`);
});

test("원격에 새 커밋이 오면 다시 동기화로 받는다", async () => {
  writeFileSync(join(author, "screen.md"), "시안 v2\n");
  git(author, "add", ".");
  git(author, "commit", "-m", "v2");
  git(author, "push", "origin", `HEAD:refs/heads/${branch}`);
  await panel().getByRole("button", { name: "다시 동기화" }).click();
  await expect(panel().locator(".workspace").getByRole("status")).toContainText("새 커밋을 받음", { timeout: 60_000 });
  expect(existsSync(join(dir(), "screen.md"))).toBe(true);
});

test("저장하지 않은 변경이 있어도 받을 커밋이 없으면 그대로 두고 '이미 최신'", async () => {
  writeFileSync(join(dir(), "README.md"), "내가 고친 내용\n");
  await panel().getByRole("button", { name: "다시 동기화" }).click();
  await expect(panel().locator(".workspace").getByRole("status")).toContainText("이미 최신", { timeout: 60_000 });
  expect(read(join(dir(), "README.md"))).toBe("내가 고친 내용\n");
  await shot("2-dirty-unchanged");
});

test("기획자: 바뀐 파일을 확인하고 제출하면, 개발자가 수락한 뒤 다시 동기화가 막히지 않는다", async () => {
  // 가짜 GitHub이 실제 git 저장소의 브랜치 커밋을 알도록 등록한다 (서버가 이 커밋과 비교해 diff를 만든다)
  const head = git(author, "rev-parse", "HEAD");
  const files: Record<string, string> = {};
  for (const p of git(author, "ls-tree", "-r", "--name-only", "HEAD").split("\n").filter(Boolean)) files[p] = git(author, "show", `HEAD:${p}`) + "\n";
  await fetch(`${GH}/_mock/commit`, {
    method: "POST",
    headers: { "content-type": "application/json" },
    body: JSON.stringify({ fullName: "demo-org/shop", sha: head, files, branch }),
  });

  // 앞 단계의 README 수정 + 새 파일 + 삭제
  mkdirSync(join(dir(), "화면"), { recursive: true });
  writeFileSync(join(dir(), "화면", "결제.md"), "# 결제 화면\n");
  rmSync(join(dir(), "screen.md"));
  await panel().getByRole("button", { name: "바뀐 파일 확인" }).click();
  const list = panel().getByRole("list", { name: "바뀐 파일" });
  await expect(list.locator("li")).toHaveCount(3);
  await expect(list).toContainText("화면/결제.md");
  await panel().getByLabel("제출 설명").fill("결제 화면 시안 초안");
  await panel().getByRole("button", { name: "파일 3개 제출" }).click();
  const sub = panel().getByRole("listitem", { name: "제출 #1" });
  await expect(sub).toContainText("검토 대기", { timeout: 30_000 });
  await expect(sub.locator(".diff")).toContainText("+내가 고친 내용");
  await expect(panel().locator(".panel-head")).toContainText("리뷰");
  await shot("3-submitted");

  // 개발자가 수락 (API로)
  const dev = await nodeLogin("demo-dev");
  const me = await api(dev, "GET", "/me");
  const P = me.projects[0].id as string;
  const ticketId = (await api(dev, "GET", `/projects/${P}/tickets`)).find((x: { title: string }) => x.title === ticketTitle).id;
  const [s] = await api(dev, "GET", `/projects/${P}/tickets/${ticketId}/submissions`);
  await api(dev, "POST", `/projects/${P}/submissions/${s.id}/review`, { decision: "accept" });

  // 서버가 GitHub에 만든 커밋과 같은 내용을 실제 git 저장소에도 올린다 (가짜 GitHub과 git 저장소를 맞추기 위함)
  writeFileSync(join(author, "README.md"), "내가 고친 내용\n");
  mkdirSync(join(author, "화면"), { recursive: true });
  writeFileSync(join(author, "화면", "결제.md"), "# 결제 화면\n");
  rmSync(join(author, "screen.md"));
  git(author, "add", "-A");
  git(author, "commit", "-m", "제출 #1 수락");
  git(author, "push", "origin", `HEAD:refs/heads/${branch}`);

  await page.reload();
  await page.getByRole("button", { name: ticketTitle }).click();
  await expect(panel().getByRole("listitem", { name: "제출 #1" })).toContainText("수락됨");
  await panel().getByRole("button", { name: "내 PC로 가져오기" }).click();
  await expect(panel().locator(".workspace").getByRole("status")).toContainText("새 커밋을 받음", { timeout: 60_000 });
  expect(git(dir(), "status", "--porcelain")).toBe("");
  await shot("4-after-accept");
});
