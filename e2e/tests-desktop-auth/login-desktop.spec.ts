/**
 * 데스크톱 앱 GitHub 로그인 QA.
 * 실제 데스크톱 앱을 띄워 로그인 버튼 → (시스템 브라우저 대신 QA 모드가 리다이렉트를 따라감) → 루프백으로 코드 수신
 * → 세션 토큰을 앱 쿠키에 저장 → 보드 표시까지 확인한다. 결과 화면은 e2e/desktop-qa/auth-*.png 에 남긴다.
 */
import { mkdirSync } from "node:fs";
import { createRequire } from "node:module";
import { dirname, join, resolve } from "node:path";
import { fileURLToPath } from "node:url";
import { _electron as electron, type ElectronApplication, expect, type Page, test } from "@playwright/test";

test.describe.configure({ mode: "serial" });

const here = dirname(fileURLToPath(import.meta.url));
const desktopDir = join(resolve(here, "..", ".."), "apps", "desktop");
const outDir = join(here, "..", "desktop-qa");
mkdirSync(outDir, { recursive: true });

let app: ElectronApplication;
let page: Page;
const shot = (name: string) => page.screenshot({ path: join(outDir, `auth-${name}.png`), timeout: 15_000 }).catch(() => {});

test.beforeAll(async () => {
  const electronPath = createRequire(join(desktopDir, "package.json"))("electron") as unknown as string;
  app = await electron.launch({
    executablePath: electronPath,
    args: [desktopDir],
    env: {
      ...process.env,
      CP_WEB_URL: "http://localhost:5175",
      CP_API_URL: "http://localhost:4200",
      CP_QA_LOGIN_AS: "demo-planner",
    } as Record<string, string>,
  });
  page = await app.firstWindow();
});

test.afterAll(async () => {
  await app?.close();
});

test("데스크톱: 로그인 화면에서 GitHub 로그인을 마치면 보드가 뜬다", async () => {
  const login = page.getByRole("region", { name: "로그인" });
  await expect(login).toContainText("기본 브라우저가 열립니다", { timeout: 30_000 });
  await shot("1-login");
  await login.getByRole("button", { name: "GitHub으로 로그인" }).click();
  await expect(page.locator(".side-foot .who")).toContainText("이기획 (@demo-planner)", { timeout: 30_000 });
  await expect(page.getByRole("heading", { name: "백로그", exact: true })).toBeVisible();
  await shot("2-board");
});

test("데스크톱: 세션 쿠키는 HttpOnly라 화면 스크립트에서 읽을 수 없다", async () => {
  expect(await page.evaluate(() => document.cookie)).not.toContain("cp_session");
  const cookies = await app.evaluate(async ({ session }) => session.defaultSession.cookies.get({ name: "cp_session" }));
  expect(cookies).toHaveLength(1);
  expect(cookies[0]!.httpOnly).toBe(true);
});

test("데스크톱: 앱을 다시 그려도(새로 고침) 로그인이 유지되고, 로그아웃하면 로그인 화면으로 간다", async () => {
  await page.reload();
  await expect(page.locator(".side-foot .who")).toContainText("@demo-planner");
  await page.getByRole("button", { name: "로그아웃" }).click();
  await expect(page.getByRole("region", { name: "로그인" })).toBeVisible();
  await shot("3-logout");
});
