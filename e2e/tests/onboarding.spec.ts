/** 시작하기 점검표: 팀장만, 남은 필수 단계 수, "가기"로 그 화면 */
import { expect, test } from "@playwright/test";

test("시작하기 점검표", async ({ page }) => {
  await page.goto("/");
  const sw = page.getByLabel("개발용 사용자 전환");
  const opt = (r: string) => sw.locator("option", { hasText: `(${r})` }).first();
  await sw.selectOption({ label: (await opt("개발자").textContent())! });
  await expect(page.getByRole("button", { name: /^시작하기/ })).toHaveCount(0);
  await sw.selectOption({ label: (await opt("팀장").textContent())! });
  await page.getByRole("button", { name: /^시작하기/ }).click();
  const card = page.getByRole("region", { name: "시작하기" });
  const req = card.getByRole("list", { name: "필수 단계" });
  await expect(req.locator("li", { hasText: "팀원 초대" })).toHaveClass(/ok/);
  await expect(req.locator("li", { hasText: "저장소 연결" })).not.toHaveClass(/ok/);
  await expect(card.getByRole("heading", { level: 3 })).toContainText("남음");
  // 다른 시험이 dev DB 구조를 올렸을 수도 있어 선택 단계는 보기만 한다
  await expect(card.getByRole("list", { name: "선택 단계" })).toContainText("DB 파이프라인");
  await req.locator("li", { hasText: "저장소 연결" }).getByRole("button", { name: "가기 →" }).click();
  await expect(page.getByRole("button", { name: "설정", exact: true })).toHaveClass(/on/);
});
