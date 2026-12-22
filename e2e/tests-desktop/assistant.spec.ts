/**
 * 도우미 패널: 실제 Electron 을 띄워
 * 웹 화면의 «도우미 열기» → 앱에 들어 있는 로컬 패널이 앱 창 위에 뜨고 → «터미널»에서 cmd 명령이 돌고
 * → «Claude 시작»이 셸에 시작 줄을 넣고 → «도우미» 채팅이 이 PC 의 Claude Code 로 답한다.
 * 보안: 팀 서버의 웹 화면에는 셸·대화 함수가 없고, 패널에는 웹 화면용 함수가 없다.
 *
 * QA_SKIP_SKILL=1 이면 실제 Claude 대화를 건너뛴다 (Claude 계정이 없는 CI 등)
 */
import { mkdtempSync, writeFileSync } from "node:fs";
import { createRequire } from "node:module";
import { tmpdir } from "node:os";
import { dirname, join, resolve } from "node:path";
import { fileURLToPath } from "node:url";
import { _electron as electron, type ElectronApplication, expect, type Page, test } from "@playwright/test";

test.describe.configure({ mode: "serial" });
const here = dirname(fileURLToPath(import.meta.url));
const desktopDir = join(resolve(here, "..", ".."), "apps", "desktop");
const workspace = mkdtempSync(join(tmpdir(), "cp-assist-ws-"));
const SHOTS = process.env.SHOT_DIR;
let app: ElectronApplication;
let page: Page;
let panel: Page;

test.beforeAll(async () => {
  const electronPath = createRequire(join(desktopDir, "package.json"))("electron") as unknown as string;
  app = await electron.launch({
    executablePath: electronPath,
    args: [`--user-data-dir=${mkdtempSync(join(tmpdir(), "cp-desktop-e2e-"))}`, desktopDir],
    env: { ...process.env, CP_WEB_URL: "http://localhost:5174", CP_API_URL: "http://localhost:4100", CP_WORKSPACE_DIR: workspace } as Record<string, string>,
  });
  page = await app.firstWindow();
  await page.waitForURL(/localhost:5174/);
});
test.afterAll(async () => {
  await app?.close();
});

const panelPage = async () => {
  await expect.poll(() => app.windows().some((w) => w.url().endsWith("/assistant/index.html")), { timeout: 15_000 }).toBe(true);
  return app.windows().find((w) => w.url().endsWith("/assistant/index.html"))!;
};
/** 앱 창 전체(웹 화면 + 위에 겹친 패널)를 찍는다 */
const shoot = async (name: string) => {
  const png = await app.evaluate(async ({ BrowserWindow }) => {
    const win = BrowserWindow.getAllWindows()[0]!;
    return (await win.webContents.capturePage()).toPNG().toString("base64");
  });
  writeFileSync(join(SHOTS!, `${name}-page.png`), Buffer.from(png, "base64"));
  await panel.screenshot({ path: join(SHOTS!, `${name}-panel.png`) });
};
// 터미널 폭에서 접힌 줄을 이어 붙여 읽는다
const termText = async () => (await panel.locator(".xterm-rows").innerText()).replace(/\r?\n/g, "");

test("도우미 열기: 로컬 패널이 뜨고, 웹 화면과 패널의 함수가 나뉘어 있다", async () => {
  await page.getByLabel("개발용 사용자 전환").selectOption({ label: "개발자 (개발자)" });
  const fab = page.getByRole("button", { name: "도우미 열기" });
  await fab.click();
  panel = await panelPage();
  await expect(page.getByRole("button", { name: "도우미 닫기" })).toHaveAttribute("aria-expanded", "true");
  await expect(panel.locator("#where")).toContainText("티켓 보드");
  // 데스크톱 앱은 처음부터 «움직임: 항상 켜기». 패널은 오른쪽 아래에서 용수철로 자라며 들어온다
  await expect(page.locator("html")).toHaveAttribute("data-motion", "full");
  await expect(panel.locator(".frame")).toHaveClass(/anim-in/);
  expect(await panel.locator(".frame").evaluate((el) => getComputedStyle(el).animationTimingFunction)).toMatch(/^linear\(/);
  // 웹 화면(팀 서버): 열기·닫기만. 패널: 웹 화면용 함수(workspace·agent 등)가 없다
  expect(await page.evaluate(() => Object.keys(window.cp!.assistant!).sort())).toEqual(["onVisible", "toggle"]);
  expect(await page.evaluate(() => "assistant" in window)).toBe(false);
  expect(await panel.evaluate(() => "cp" in window)).toBe(false);
  // 웹 화면에서 패널 전용 IPC 를 흉내 낼 길이 없다: preload 가 ipcRenderer 를 내주지 않는다
  expect(await page.evaluate(() => typeof (window as unknown as { require?: unknown }).require)).toBe("undefined");
  if (SHOTS) await shoot("assistant-open");
});

test("터미널: cmd 에서 명령이 돌고, «Claude 시작»이 안내서를 덧붙인 시작 줄을 넣는다", async () => {
  // 채팅 폭(560 + 그림자 자리 14×2) → 터미널 탭은 넓게(760 + 28): Claude Code 가 80칸 넘게 쓴다
  expect(await panel.evaluate(() => window.innerWidth)).toBe(588);
  await panel.getByRole("tab", { name: "터미널" }).click();
  await expect(panel.locator("#cwd")).toHaveText(workspace);
  await expect.poll(() => panel.evaluate(() => window.innerWidth)).toBe(788);
  // Windows 콘솔에 맞춘 터미널 설정 (없으면 크기를 바꿀 때 앞 줄이 사라진다)
  expect(await panel.evaluate(() => (window as unknown as { assistant: { os: { platform: string; build: number } } }).assistant.os)).toEqual({
    platform: "win32",
    build: expect.any(Number) as unknown as number,
  });
  // 패널이 다 넓어진 뒤에 셸을 열어, cmd 의 첫 두 줄이 잘리지 않는다
  await expect.poll(termText, { timeout: 15_000 }).toMatch(/^Microsoft Windows \[Version [^\]]+\]\(c\) Microsoft Corporation\. All rights reserved\./);
  // 셸이 출력한 뒤 폭을 바꿔도(크게 보기 → 원래대로) 앞 줄이 잘리지 않는다
  await panel.getByRole("button", { name: "크게 보기" }).click();
  await panel.waitForTimeout(600);
  await panel.getByRole("button", { name: "작게 보기" }).click();
  await panel.waitForTimeout(600);
  await expect.poll(termText, { timeout: 5_000 }).toMatch(/^Microsoft Windows \[Version [^\]]+\]\(c\) Microsoft Corporation\. All rights reserved\./);
  await panel.locator(".xterm").click();
  await panel.keyboard.type("echo cp-assist-%USERNAME:~0,0%ok\r");
  await expect.poll(termText, { timeout: 15_000 }).toContain("cp-assist-ok");
  await panel.getByRole("button", { name: "Claude 시작" }).click();
  await expect.poll(termText, { timeout: 15_000 }).toMatch(/claude --permission-mode manual --append-system-prompt-file "[^"]*control-plane-assistant[^"]*terminal-[^"]+\.md"/);
  // 실제 Claude Code 가 켜졌다 (처음 여는 폴더라 믿을지 묻는다)
  await expect.poll(termText, { timeout: 30_000 }).toMatch(/Trust this folder|Claude Code/);
  if (SHOTS) await shoot("assistant-terminal");
  // 믿지 않음(Esc)으로 Claude 를 끝내면 셸로 돌아온다
  // 질문이 그려진 직후에는 아직 키를 받지 못할 때가 있어, 끝날 때까지 Esc 를 다시 누른다
  await panel.locator(".xterm").click();
  await expect(async () => {
    await panel.keyboard.press("Escape");
    await expect.poll(termText, { timeout: 3000 }).toContain("isn't trusted");
  }).toPass({ timeout: 20_000 });
  await panel.keyboard.type("echo back-%USERNAME:~0,0%in-shell\r");
  await expect.poll(termText, { timeout: 20_000 }).toContain("back-in-shell");
});

test("도우미 채팅: 이 PC 의 Claude Code 가 안내서로 답하고, 이어서 물어도 앞 대화를 기억한다", async () => {
  test.skip(process.env.QA_SKIP_SKILL === "1", "실제 Claude 대화 건너뜀");
  await panel.getByRole("tab", { name: "도우미" }).click();
  const q = panel.getByLabel("질문");
  await q.fill("기획서를 올리는 화면 버튼 이름만 «» 로 감싸 한 줄로 알려 줘.");
  await q.press("Enter");
  const first = panel.locator(".msg-ai").first();
  await expect(panel.getByRole("button", { name: "답하는 중" })).toBeVisible();
  await expect(panel.getByRole("button", { name: "보내기" })).toBeEnabled({ timeout: 150_000 });
  await expect(panel.locator(".msg-err")).toHaveCount(0);
  await expect(first).toContainText("«");
  await q.fill("방금 내가 뭘 물었는지 한 줄로.");
  await q.press("Enter");
  await expect(panel.getByRole("button", { name: "보내기" })).toBeEnabled({ timeout: 150_000 });
  await expect(panel.locator(".msg-err")).toHaveCount(0);
  await expect(panel.locator(".msg-ai").nth(1)).toContainText("기획서");
  console.log("도우미 답:", await panel.locator(".msg-ai").allInnerTexts());
  if (SHOTS) await shoot("assistant-chat");
});

test("닫기: 웹 화면의 버튼으로 다시 누르면 패널이 접힌다", async () => {
  // 나가기 시작한 첫 프레임에는 아직 보인다 (곧바로 사라지지 않고 흐려지며 나간다)
  const firstOutOpacity = panel.evaluate(
    () =>
      new Promise<number>((done) => {
        const f = document.querySelector(".frame")!;
        const check = () => (f.classList.contains("anim-out") ? done(Number(getComputedStyle(f).opacity)) : requestAnimationFrame(check));
        check();
      }),
  );
  await page.getByRole("button", { name: "도우미 닫기" }).click();
  await expect(page.getByRole("button", { name: "도우미 열기" })).toHaveAttribute("aria-expanded", "false");
  expect(await firstOutOpacity).toBeGreaterThan(0.5);
  // 나가는 움직임을 보인 뒤에 숨는다
  await expect(panel.locator(".frame")).toHaveClass(/anim-out/);
  // 앱 창에 붙은 패널 보기(WebContentsView)가 그려지지 않게 된다
  const drawn = () =>
    app.evaluate(({ BrowserWindow }) =>
      BrowserWindow.getAllWindows()
        .flatMap((w) => w.contentView.children)
        .map((v) => v.getVisible()),
    );
  await expect.poll(drawn, { timeout: 3000 }).toEqual([false]);
});
