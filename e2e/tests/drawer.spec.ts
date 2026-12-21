/** 티켓 서랍: 어느 화면에서나 같은 서랍. 빈 곳을 누르면 닫히고, 다른 카드·메뉴는 바로 동작하며, 넓은 화면에서는 본문을 가리지 않는다 */
import { expect, test } from "@playwright/test";

const API = "http://localhost:4100";
const SHOT = process.env.SHOT_DIR ?? "test-results";

test("서랍: 빈 곳 닫기 · 다른 카드 · 화면을 바꿔도 유지 · 마인드맵에서 그 자리에 열기 · 가리지 않기", async ({ page, request }) => {
  await page.setViewportSize({ width: 1400, height: 860 });
  await page.goto("/");
  const sw = page.getByLabel("개발용 사용자 전환");
  const lead = (await sw.locator("option", { hasText: "(팀장)" }).first().getAttribute("value"))!;
  await sw.selectOption(lead);
  const P = await page.getByLabel("프로젝트").inputValue();
  const stamp = Date.now();
  const [a, b] = [`서랍 A ${stamp}`, `서랍 B ${stamp}`];
  for (const title of [a, b]) {
    expect((await request.post(`${API}/projects/${P}/tickets`, { headers: { "x-user-id": lead, "x-cp-csrf": "1" }, data: { title, topics: [] } })).status()).toBe(201);
  }
  await page.reload();
  const drawer = page.locator(".panel-wrap:not(.closing)");
  const heading = drawer.getByRole("heading", { level: 3 }).first();
  const nav = (name: string) => page.locator(".sidebar").getByRole("button", { name, exact: true });

  // 카드를 누르면 열리고, 열린 카드가 표시된다
  await page.getByRole("button", { name: a }).click();
  await expect(heading).toHaveText(a);
  await expect(page.locator("article", { hasText: a })).toHaveAttribute("aria-current", "true");

  // 넓은 화면: 본문이 서랍 폭만큼 좁아져 서랍 아래에 가려지는 열이 없다 (마지막 열은 가로로 넘겨 본다)
  // 서랍이 다 들어오고(0.3초) 본문이 다 좁아질 때까지 기다린다: 서랍 왼쪽 = 1400 - 440
  const settled = async () => {
    await expect.poll(async () => Math.round((await drawer.boundingBox())!.x)).toBe(960);
    const body = page.locator(".main-col > main").first();
    await expect.poll(async () => Math.round((await body.boundingBox())!.x + (await body.boundingBox())!.width)).toBe(960);
  };
  await settled();
  // 머리말은 온 폭 그대로이고(알림 버튼이 오른쪽 끝), 서랍은 그 아래에서 시작한다
  expect(Math.round((await page.locator("header.topbar").boundingBox())!.width)).toBe(1400 - 232);
  expect(Math.round((await drawer.boundingBox())!.y)).toBe(48);
  expect((await page.getByRole("button", { name: /^알림/ }).first().boundingBox())!.x).toBeGreaterThan(1200);
  const drawerLeft = 960;
  const board = page.locator(".board");
  await board.evaluate((el) => (el.scrollLeft = el.scrollWidth));
  const done = page.locator(".board > section").last();
  expect((await done.boundingBox())!.x + (await done.boundingBox())!.width).toBeLessThanOrEqual(drawerLeft + 1);
  await page.screenshot({ path: `${SHOT}/drawer-board.png` });
  await board.evaluate((el) => (el.scrollLeft = 0));

  // 다른 카드를 누르면 닫히지 않고 그 티켓으로 바뀐다
  await page.getByRole("button", { name: b }).click();
  await expect(heading).toHaveText(b);

  // 서랍을 연 채 다른 화면으로 가도 서랍은 남는다
  await nav("배포").click();
  await expect(page.locator("header h1")).toHaveText("배포");
  await expect(heading).toHaveText(b);

  // 본문의 빈 곳을 누르면 닫힌다
  await page.locator("header h1").click();
  await expect(drawer).toHaveCount(0);
  await expect(page.locator(".shell")).not.toHaveClass(/drawer-open/);

  // 마인드맵에서 티켓을 누르면 화면을 떠나지 않고 서랍이 열린다
  await nav("마인드맵").click();
  await page.getByText(a, { exact: true }).first().click();
  await expect(heading).toHaveText(a);
  await expect(page.locator("header h1")).toHaveText("마인드맵");
  await settled();
  await page.screenshot({ path: `${SHOT}/drawer-mindmap.png` });

  // Esc 로도 닫히고, 서랍 안을 눌러서는 닫히지 않는다
  await drawer.getByText("타임라인").first().click();
  await expect(heading).toHaveText(a);
  await page.keyboard.press("Escape");
  await expect(drawer).toHaveCount(0);
});
