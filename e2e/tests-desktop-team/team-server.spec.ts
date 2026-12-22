/**
 * «이 PC를 팀 서버로» (docs/specs/team-server.md §4.5~4.8): 실제 Electron 두 벌.
 * 팀장 PC: 서버 주소 화면 → 이 PC를 팀 서버로 → 켜기(처음 설정 전·코드) → 처음 설정(가짜 GitHub) → 다시 켜져 GitHub 로그인
 *   → 이 팀 서버로 작업하기 → 로그인 → 티켓 만들기·팀원 초대 → 창을 닫아도 서버는 계속
 * 팀원 PC: 같은 주소로 연결 → 로그인 → 같은 티켓이 보임 → 버전이 조금 다르면 머리말에 알림
 * 팀장 앱을 끝내면 팀 서버도 꺼지고, 팀원 앱은 "팀 서버에 연결되지 않았습니다"
 * Windows 방화벽 창이 뜨지 않게 이 PC(127.0.0.1)에서만 연다 (사내망 접속은 별도 확인)
 */
import { existsSync, mkdirSync, mkdtempSync, readFileSync, writeFileSync } from "node:fs";
import { createRequire } from "node:module";
import { tmpdir } from "node:os";
import { dirname, join, resolve } from "node:path";
import { fileURLToPath } from "node:url";
import { _electron as electron, type ElectronApplication, expect, type Page, test } from "@playwright/test";
import { GH_PORT } from "../playwright.desktop-team.config";

test.describe.configure({ mode: "serial" });

const here = dirname(fileURLToPath(import.meta.url));
const root = resolve(here, "..", "..");
const desktopDir = join(root, "apps", "desktop");
const bundle = join(root, "apps", "api", "bundle");
const outDir = join(here, "..", "desktop-qa");
mkdirSync(outDir, { recursive: true });
const tmp = mkdtempSync(join(tmpdir(), "cp-desktop-team-"));
const PORT = 4327;
const URL_ = `http://127.0.0.1:${PORT}`;
const GH = `http://127.0.0.1:${GH_PORT}`;
const electronPath = createRequire(join(desktopDir, "package.json"))("electron") as unknown as string;

function launch(name: string, env: Record<string, string>) {
  const dir = join(tmp, name);
  mkdirSync(dir, { recursive: true });
  return electron.launch({
    executablePath: electronPath,
    args: [`--user-data-dir=${join(dir, "user-data")}`, desktopDir],
    env: {
      ...process.env,
      CP_SERVER_FILE: join(dir, "server.json"),
      CP_TEAM_FILE: join(dir, "team-server.json"),
      CP_TEAM_DATA_DIR: join(dir, "team-data"),
      CP_TEAM_BUNDLE: bundle,
      CP_WORKSPACE_DIR: join(dir, "work"),
      CP_NO_PROTOCOL: "1",
      CP_APP_VERSION: "0.1.0",
      // 팀 서버(자식 프로세스)도 이 값을 물려받는다: 가짜 GitHub, 바깥 중계 없음, 이 PC 에서만
      GITHUB_OAUTH_BASE: GH,
      GITHUB_API_BASE: GH,
      WEBHOOK_PROXY_URL: "https://smee.io/e2e-team-not-used",
      CP_RELAY_URL: "",
      CP_POLL_SECONDS: "0",
      CP_LISTEN_HOST: "127.0.0.1",
      ...env,
    } as Record<string, string>,
  });
}

let lead: ElectronApplication;
let mate: ElectronApplication | undefined;
let page: Page;
const shot = (p: Page, name: string) => p.screenshot({ path: join(outDir, `team-${name}.png`), timeout: 15_000 }).catch(() => {});

test.beforeAll(() => {
  if (!existsSync(join(bundle, "main.mjs"))) throw new Error("서버 묶음이 없습니다: pnpm --filter @cp/api bundle");
});
test.afterAll(async () => {
  await mate?.close().catch(() => {});
  await lead?.close().catch(() => {});
});

test("팀장 PC: 서버 주소 화면에서 이 PC를 팀 서버로 켜면 처음 설정 전과 코드가 보인다", async () => {
  // 붙을 서버가 없는 처음 실행 (개발 실행은 CP_NO_SERVERS 로 이 PC 서버를 켜지 않고, 꺼진 주소를 저장해 서버 주소 화면이 뜨게)
  mkdirSync(join(tmp, "lead"), { recursive: true });
  writeFileSync(join(tmp, "lead", "server.json"), JSON.stringify({ kind: "remote", api: "http://127.0.0.1:9", web: "http://127.0.0.1:9" }));
  lead = await launch("lead", { CP_NO_SERVERS: "1", CP_QA_LOGIN_AS: "team-boss" });
  page = await lead.firstWindow();
  await expect(page.getByRole("heading", { name: "서버 주소" })).toBeVisible({ timeout: 30_000 });
  await page.getByRole("button", { name: "이 PC를 팀 서버로 쓰기" }).click();
  await expect(page.getByRole("heading", { name: "이 PC를 팀 서버로" })).toBeVisible();
  await expect(page.getByRole("status")).toHaveText("팀 서버 꺼짐");
  // 사설 주소 후보가 있으면 보인다 (이 시험은 127.0.0.1 로 연다)
  await page.getByLabel("직접 넣을 주소").fill(URL_);
  await page.getByRole("button", { name: "팀 서버 켜기" }).click();
  await expect(page.getByRole("status")).toHaveText(`처음 설정 전 · ${URL_}`, { timeout: 90_000 });
  await expect(page.getByRole("radio", { name: "직접 넣기" })).toBeChecked();
  // 버튼 신호(cp:…)가 작업 표시줄의 창 제목에 보이지 않는다
  expect(await lead.evaluate(({ BrowserWindow }) => BrowserWindow.getAllWindows()[0]!.getTitle())).toBe("Control Plane");
  const code = (await page.locator("#code").textContent())!.trim();
  expect(code).toMatch(/^[0-9A-F]{10}$/);
  await expect(page.getByRole("button", { name: "브라우저에서 처음 설정 열기" })).toBeVisible();
  await expect(page.getByRole("button", { name: "이 팀 서버로 작업하기" })).toBeHidden();
  await shot(page, "setup");
  expect(JSON.parse(readFileSync(join(tmp, "lead", "team-server.json"), "utf8"))).toMatchObject({ enabled: true, publicUrl: URL_, port: PORT });

  // 브라우저 대신 시험이 처음 설정을 따라간다: 코드 → GitHub(가짜)에 App 만들기 → 돌아오기 → 서버가 다시 켜짐
  const start = await fetch(`${URL_}/setup/github/start`, { method: "POST", headers: { "content-type": "application/json", "x-cp-csrf": "1" }, body: JSON.stringify({ code, adminLogin: "team-boss" }) });
  expect(start.status).toBe(201);
  const { action, manifest } = (await start.json()) as { action: string; manifest: string };
  expect(JSON.parse(manifest).callback_urls).toContain(`${URL_}/auth/github/callback`);
  const toGh = await fetch(action, { method: "POST", body: new URLSearchParams({ manifest }), redirect: "manual" });
  const back = new URL(toGh.headers.get("location")!);
  const done = await fetch(`${URL_}${back.pathname}${back.search}`, { redirect: "manual" });
  expect(done.headers.get("location")).toContain("setup=github_app");

  await expect(page.getByRole("status")).toHaveText(`팀 서버 켜짐 · ${URL_}`, { timeout: 90_000 });
  expect(await (await fetch(`${URL_}/auth/config`)).json()).toMatchObject({ mode: "github", webUrl: URL_ });
  expect(JSON.parse(readFileSync(join(tmp, "lead", "team-server.json"), "utf8")).githubUrl).toBe(URL_);
  await shot(page, "on");
});

test("팀장 PC: 이 팀 서버로 작업하기 → 로그인하면 첫 프로젝트 팀장, 티켓을 만들고 팀원을 초대한다", async () => {
  await page.getByRole("button", { name: "이 팀 서버로 작업하기" }).click();
  await page.waitForURL(`${URL_}/**`);
  await page.getByRole("region", { name: "로그인" }).getByRole("button", { name: "GitHub으로 로그인" }).click();
  await expect(page.locator(".side-foot .who")).toContainText("@team-boss", { timeout: 30_000 });
  await expect(page.getByRole("heading", { name: "백로그", exact: true })).toBeVisible();
  await page.getByLabel("새 티켓 제목", { exact: true }).fill("팀 서버에서 만든 티켓");
  await page.getByRole("button", { name: "추가" }).click();
  await expect(page.locator("article", { hasText: "팀 서버에서 만든 티켓" })).toBeVisible();

  await page.getByRole("button", { name: "설정", exact: true }).click();
  await page.getByRole("tab", { name: "멤버" }).click();
  const members = page.getByRole("region", { name: "멤버" });
  await members.getByLabel("초대할 GitHub 아이디").fill("team-dev");
  await members.getByLabel("초대할 역할").selectOption({ label: "개발자" });
  await members.getByRole("button", { name: "초대" }).click();
  await expect(members.locator("tr", { hasText: "@team-dev" })).toBeVisible();
  expect(await page.evaluate(() => window.cp!.server!.info())).toMatchObject({ kind: "remote", api: URL_, web: URL_, versionNotice: null });
  await shot(page, "lead-board");
});

test("팀원 PC: 같은 주소로 연결해 로그인하면 같은 티켓이 보이고, 버전이 조금 다르면 머리말에 알린다", async () => {
  mkdirSync(join(tmp, "mate"), { recursive: true });
  writeFileSync(join(tmp, "mate", "server.json"), JSON.stringify({ kind: "remote", api: URL_, web: URL_ }));
  mate = await launch("mate", { CP_NO_SERVERS: "1", CP_QA_LOGIN_AS: "team-dev", CP_APP_VERSION: "0.1.3" });
  const p = await mate.firstWindow();
  await p.waitForURL(`${URL_}/**`);
  await p.getByRole("region", { name: "로그인" }).getByRole("button", { name: "GitHub으로 로그인" }).click();
  await expect(p.locator(".side-foot .who")).toContainText("@team-dev", { timeout: 30_000 });
  await p.getByRole("button", { name: "티켓", exact: true }).click().catch(() => {});
  await expect(p.locator("article", { hasText: "팀 서버에서 만든 티켓" })).toBeVisible();
  await expect(p.locator(".version-notice")).toHaveText("팀 서버와 버전이 다릅니다 (서버 0.1.0, 내 앱 0.1.3)");
  await shot(p, "mate-board");
});

test("팀원 앱의 큰 버전이 다르면 붙지 않고 이유를 보인다", async () => {
  // 꺼진 주소를 저장해 둔다 (아무것도 없으면 개발 실행은 이 PC 의 5173 화면을 연다)
  mkdirSync(join(tmp, "old"), { recursive: true });
  writeFileSync(join(tmp, "old", "server.json"), JSON.stringify({ kind: "remote", api: "http://127.0.0.1:9", web: "http://127.0.0.1:9" }));
  const other = await launch("old", { CP_NO_SERVERS: "1", CP_APP_VERSION: "0.2.0" });
  const p = await other.firstWindow();
  await expect(p.getByRole("heading", { name: "서버 주소" })).toBeVisible({ timeout: 30_000 });
  await p.getByLabel("서버(API) 주소").fill(URL_);
  await p.getByRole("button", { name: "연결" }).click();
  await expect(p.getByRole("alert")).toHaveText("팀 서버(버전 0.1.0)와 이 앱(버전 0.2.0)이 맞지 않습니다. 둘 중 오래된 쪽을 업데이트하세요");
  await other.close();
});

test("팀장 창을 닫아도 팀 서버는 계속, 앱을 끝내면 팀 서버도 꺼지고 팀원은 연결 안내를 받는다", async () => {
  // 사용자가 창의 닫기(X)를 누른 것과 같게 (page.close 는 창을 바로 없앤다)
  await lead.evaluate(({ BrowserWindow }) => BrowserWindow.getAllWindows()[0]!.close());
  await new Promise((r) => setTimeout(r, 1500));
  expect((await fetch(`${URL_}/health`)).ok).toBe(true);
  expect(await lead.evaluate(({ BrowserWindow }) => BrowserWindow.getAllWindows().map((w) => w.isVisible()))).toEqual([false]);

  await lead.close();
  await expect.poll(async () => fetch(`${URL_}/health`).then(() => "on", () => "off"), { timeout: 15_000 }).toBe("off");
  const log = readFileSync(join(tmp, "lead", "team-data", "server.log"), "utf8");
  expect(log).toContain("서버를 끕니다");

  const p = mate!.windows()[0]!;
  const err = await p.evaluate(async () => {
    try {
      await window.cp!.workspace!.sync({ projectId: "00000000-0000-4000-8000-000000000000", ticketId: "00000000-0000-4000-8000-000000000000" });
      return "보냄";
    } catch (e) {
      return (e as Error).message;
    }
  });
  expect(err).toContain("팀 서버에 연결되지 않았습니다. 팀 서버 PC 가 켜져 있는지 확인하세요");

  // 팀원 화면: 잠시 뒤 끊김을 설명하는 알림, 새로 고치면 서버 주소 화면에 알아들을 말로 (ERR_… 없이)
  const off = p.locator(".topbar .offline-notice");
  await expect(off).toHaveText("서버와 연결이 끊겼습니다 · 서버 PC 를 확인하세요", { timeout: 20_000 });
  // 제목 줄에 떠서 보드가 밀리지 않는다 (창 전체 스크롤이 생기지 않음)
  expect(await p.evaluate(() => document.documentElement.scrollHeight <= window.innerHeight)).toBe(true);
  await p.reload().catch(() => {});
  await expect(p.getByRole("heading", { name: "서버 주소" })).toBeVisible({ timeout: 30_000 });
  await expect(p.getByRole("alert")).toHaveText(`${URL_} 에 연결하지 못했습니다: 서버가 꺼져 있습니다. 서버 PC 가 켜져 있는지 확인하세요. 서버가 다시 켜지면 저절로 다시 붙습니다.`);
  await expect(p.getByLabel("서버(API) 주소")).toHaveAttribute("placeholder", /192\.168\.0\.10:4320/);
});
