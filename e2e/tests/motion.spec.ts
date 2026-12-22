/**
 * 움직임(Mac 느낌): 겹창은 용수철로 들어오고, 닫으면 사본이 짧게 사라진 뒤 지워진다.
 * 사본은 누를 수 없고, 글자로 찾아지지 않으며, 열 때(개발 실행의 StrictMode)는 생기지 않는다.
 */
import { expect, test } from "@playwright/test";

const SHOTS = process.env.SHOT_DIR;

test("겹창이 닫힐 때 사본이 짧게 사라지고, 글자로 찾아지지 않는다", async ({ page }) => {
  await page.setViewportSize({ width: 1400, height: 900 });
  await page.goto("/");
  await expect(page.locator("html")).toHaveAttribute("data-motion", "full");

  // 검색 창 (팔레트)
  await page.keyboard.press("Control+k");
  const pal = page.getByRole("dialog", { name: "검색 또는 이동" });
  await expect(pal).toBeVisible();
  // 용수철 곡선으로 들어온다
  expect(await pal.evaluate((el) => getComputedStyle(el).animationTimingFunction)).toMatch(/^linear\(/);
  // 열 때 사본이 생기지 않는다 (StrictMode 의 정리 흉내)
  await expect(page.locator(".leaving")).toHaveCount(0);
  await page.keyboard.press("Escape");
  await expect(pal).toHaveCount(0);
  const ghost = page.locator(".palette-back.leaving");
  await expect(ghost).toHaveCount(1);
  if (SHOTS) await page.screenshot({ path: `${SHOTS}/motion-palette-leaving.png` });
  // 사본: 화면 읽기·누르기에서 빠지고, 글자는 CSS 가 그린다
  expect(await ghost.evaluate((el) => ({ hidden: el.getAttribute("aria-hidden"), inert: el.hasAttribute("inert"), text: el.textContent }))).toEqual({
    hidden: "true",
    inert: true,
    text: "",
  });
  await expect(page.getByText("찾는 것이 없습니다")).toHaveCount(0);
  // 곧 지워진다
  await expect(ghost).toHaveCount(0, { timeout: 1000 });

  // 알림 목록 (위쪽 띠 안: 사본도 같은 자리)
  await page.getByRole("button", { name: /^알림/ }).click();
  const bell = page.getByRole("dialog", { name: "알림 목록" });
  await expect(bell).toBeVisible();
  const box = await bell.boundingBox();
  await page.getByRole("button", { name: /^알림/ }).click();
  const bellGhost = page.locator(".bell-list.leaving");
  await expect(bellGhost).toHaveCount(1);
  const gbox = await bellGhost.boundingBox();
  // 오른쪽 위를 기준으로 줄어들므로 오른쪽 끝은 그대로다
  expect(Math.abs((gbox!.x + gbox!.width) - (box!.x + box!.width))).toBeLessThan(3);
  await expect(bellGhost).toHaveCount(0, { timeout: 1000 });
});

test("«줄이기»를 고르면 짧은 페이드만", async ({ page }) => {
  await page.goto("/");
  await page.getByLabel("움직임").selectOption("reduce");
  await expect(page.locator("html")).toHaveAttribute("data-motion", "reduce");
  await page.keyboard.press("Control+k");
  const pal = page.getByRole("dialog", { name: "검색 또는 이동" });
  await expect(pal).toBeVisible();
  expect(await pal.evaluate((el) => getComputedStyle(el).animationName)).toBe("fadeIn");
  await page.keyboard.press("Escape");
  await expect(page.locator(".leaving")).toHaveCount(0, { timeout: 1000 });
  await page.getByLabel("움직임").selectOption("system");
});
