/**
 * 데스크톱 앱의 서버 주소 화면: 실제 Electron 을 띄워
 * 시작하기의 «서버 주소 바꾸기» → 잘못된 주소는 이유를 보이고 → API 주소만 넣어 연결하면 서버가 알려 준 웹 화면이 열린다.
 * 고른 서버는 server.json 에 남는다 (CP_SERVER_FILE 로 시험 폴더에)
 */
import { createRequire } from "node:module";
import { existsSync, mkdtempSync, readFileSync, statSync } from "node:fs";
import { tmpdir } from "node:os";
import { dirname, join, resolve } from "node:path";
import { fileURLToPath } from "node:url";
import { _electron as electron, type ElectronApplication, expect, test } from "@playwright/test";

const here = dirname(fileURLToPath(import.meta.url));
const desktopDir = join(resolve(here, "..", ".."), "apps", "desktop");
const serverFile = join(mkdtempSync(join(tmpdir(), "cp-server-e2e-")), "server.json");
const SHOTS = process.env.SHOT_DIR;
let app: ElectronApplication;

test.beforeAll(async () => {
  const electronPath = createRequire(join(desktopDir, "package.json"))("electron") as unknown as string;
  app = await electron.launch({
    executablePath: electronPath,
    // 켜 둔 데스크톱 앱과 설정 폴더(userData)를 나누어 쓴다
    args: [`--user-data-dir=${mkdtempSync(join(tmpdir(), "cp-desktop-e2e-"))}`, desktopDir],
    env: { ...process.env, CP_WEB_URL: "http://localhost:5174", CP_API_URL: "http://localhost:4100", CP_SERVER_FILE: serverFile } as Record<string, string>,
  });
});
test.afterAll(async () => {
  await app?.close();
});

test("서버 주소 바꾸기: 잘못된 주소는 이유를 보이고, API 주소만 넣으면 웹 주소는 서버가 알려 준다", async () => {
  const page = await app.firstWindow();
  await page.waitForURL(/localhost:5174/);
  expect(await page.evaluate(() => window.cp!.server!.info())).toMatchObject({ kind: "remote", api: "http://localhost:4100", web: "http://localhost:5174" });

  await page.evaluate(() => void window.cp!.server!.change());
  await expect(page.getByRole("heading", { name: "서버 주소" })).toBeVisible();
  const api = page.getByLabel("서버(API) 주소");
  await expect(api).toHaveValue("http://localhost:4100");
  await expect(page.getByLabel("웹 화면 주소 (선택)")).toHaveValue("");
  // 지금 서버가 있으니 취소할 수 있다
  await expect(page.getByRole("button", { name: "취소" })).toBeVisible();

  // 웹 화면 주소를 API 자리에 넣은 실수
  await api.fill("localhost:5174");
  await page.getByRole("button", { name: "연결" }).click();
  await expect(page.getByRole("alert")).toContainText("Control Plane API 가 아닙니다");
  // 꺼진 서버
  await api.fill("http://127.0.0.1:9");
  await page.getByRole("button", { name: "연결" }).click();
  await expect(page.getByRole("alert")).toContainText("연결할 수 없습니다");
  if (SHOTS) await page.screenshot({ path: join(SHOTS, "desktop-server-address.png") });

  await api.fill("localhost:4100");
  await page.getByRole("button", { name: "연결" }).click();
  await page.waitForURL(/localhost:5174/);
  expect(JSON.parse(readFileSync(serverFile, "utf8"))).toEqual({ kind: "remote", api: "http://localhost:4100", web: "http://localhost:5174" });
  // 바꾼 뒤에도 앱 기능(IPC)이 그 화면에서 그대로 된다
  expect(await page.evaluate(() => window.cp!.server!.info())).toMatchObject({ kind: "remote", api: "http://localhost:4100" });
});

test("이 PC에서 서버를 켜는 시작 화면에서도 «팀 서버에 연결»로 팀 서버에 붙는다 (켜던 서버는 끈다)", async () => {
  test.setTimeout(240_000);
  const electronPath = createRequire(join(desktopDir, "package.json"))("electron") as unknown as string;
  const file = join(mkdtempSync(join(tmpdir(), "cp-server-e2e-")), "server.json");
  const env = { ...process.env, CP_SERVER_FILE: file, CP_SERVER_PORTS: "4391,5191", CP_NO_RELAY: "1", CP_PGLITE_DIR: mkdtempSync(join(tmpdir(), "cp-pglite-e2e-")) } as Record<string, string>;
  delete env.CP_API_URL;
  delete env.CP_WEB_URL;
  // 앱이 켜는 서버의 로그: 이번 실행에서 붙은 부분만 본다
  const log = join(desktopDir, ".dev", "servers.log");
  const logFrom = existsSync(log) ? statSync(log).size : 0;
  const local = await electron.launch({ executablePath: electronPath, args: [`--user-data-dir=${mkdtempSync(join(tmpdir(), "cp-desktop-e2e-"))}`, desktopDir], env });
  try {
    const page = await local.firstWindow();
    // 서버가 빨리 뜨면 이미 다음 단계(웹 화면 준비)로 넘어가 있다
    await expect(page.getByRole("status")).toContainText(/켜는 중|서버|준비/);
    await page.getByRole("button", { name: "팀 서버에 연결" }).click();
    await expect(page.getByRole("heading", { name: "서버 주소" })).toBeVisible();
    await page.getByLabel("서버(API) 주소").fill("localhost:4100");
    await page.getByRole("button", { name: "연결" }).click();
    await page.waitForURL(/localhost:5174/);
    expect(JSON.parse(readFileSync(file, "utf8"))).toMatchObject({ kind: "remote", api: "http://localhost:4100" });
    // 켜던 서버(4391)는 다 켜진 뒤 바로 꺼진다. 떠 있는 때가 짧아 직접 부르면 놓치므로, 켜졌다는 것은 로그로 보고
    await expect
      .poll(() => readFileSync(log).subarray(logFrom).toString("utf8"), { timeout: 180_000, intervals: [1000] })
      .toContain("API: http://localhost:4391");
    // 꺼졌는지는 포트로 본다 (127.0.0.1·::1 둘 다)
    for (const host of ["127.0.0.1", "[::1]"]) {
      await expect
        .poll(() => fetch(`http://${host}:4391/health`).then(() => "up", () => "down"), { timeout: 30_000, intervals: [500] })
        .toBe("down");
    }
  } finally {
    await local.close();
  }
});
