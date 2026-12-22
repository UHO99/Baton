/** 오른쪽 아래 «도우미» 버튼: 브라우저에서는 데스크톱 앱에서만 된다고 알린다 (데스크톱은 tests-desktop/assistant.spec.ts) */
import { expect, test } from "@playwright/test";

test("브라우저의 도우미 버튼은 데스크톱 앱 안내를 보인다", async ({ page }) => {
  await page.setViewportSize({ width: 1400, height: 900 });
  await page.goto("/");
  const fab = page.getByRole("button", { name: "도우미 열기" });
  await expect(fab).toBeVisible();
  await fab.click();
  await expect(page.getByRole("status").filter({ hasText: "데스크톱 앱에서 쓸 수 있습니다" })).toBeVisible();
  // 다시 누르면 닫힌다
  await fab.click();
  await expect(page.getByText("데스크톱 앱에서 쓸 수 있습니다")).toHaveCount(0);
});
