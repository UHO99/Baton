/** 개발 계정 화면: 팀장 등록 → 가려진 값 → [보기]로 잠깐 표시 → 기획자는 사본 계정만 보인다 */
import { expect, test } from "@playwright/test";

test("개발 계정: 등록·보기·역할별 목록, 운영 계정은 거부", async ({ page }) => {
  const stamp = Date.now();
  await page.goto("/");
  await page.getByLabel("개발용 사용자 전환").selectOption({ index: 0 });
  const lead = await page.getByLabel("개발용 사용자 전환").locator("option", { hasText: "(팀장)" }).first().textContent();
  await page.getByLabel("개발용 사용자 전환").selectOption({ label: lead! });
  await page.getByRole("button", { name: "개발 계정", exact: true }).click();
  const box = page.getByRole("region", { name: "개발 계정" });
  const form = box.getByRole("form", { name: "개발 계정 추가" });

  // 운영 계정으로 보이면 거부
  await form.getByLabel("계정 이름").fill(`prod 관리자 ${stamp}`);
  await form.getByLabel("비밀번호").fill("x");
  await form.getByRole("button", { name: "등록" }).click();
  await expect(box.getByRole("alert")).toContainText("운영(prod) 계정");

  await form.getByLabel("계정 이름").fill(`관리자 ${stamp}`);
  await form.getByLabel("계정 환경").selectOption("dev");
  await form.getByLabel("로그인 주소").fill("https://dev.shop.test/admin");
  await form.getByLabel("아이디").fill("admin@test");
  await form.getByLabel("비밀번호").fill(`dev-secret-${stamp}`);
  await form.getByRole("button", { name: "등록" }).click();
  await expect(box.getByRole("status")).toContainText("등록했습니다");

  await form.getByLabel("계정 이름").fill(`사본 사용자 ${stamp}`);
  await form.getByLabel("계정 환경").selectOption("local-copy");
  await form.getByLabel("비밀번호").fill(`copy-secret-${stamp}`);
  await form.getByRole("button", { name: "등록" }).click();

  const row = box.locator("tr", { hasText: `관리자 ${stamp}` });
  await expect(row.getByLabel(`관리자 ${stamp} 비밀번호`)).toHaveText("••••••••");
  await expect(page.locator("body")).not.toContainText(`dev-secret-${stamp}`);
  await row.getByRole("button", { name: "보기" }).click();
  await expect(row.getByLabel(`관리자 ${stamp} 비밀번호`)).toHaveText(`dev-secret-${stamp}`);
  await row.getByRole("button", { name: "가리기" }).click();
  await expect(row.getByLabel(`관리자 ${stamp} 비밀번호`)).toHaveText("••••••••");
  await row.getByRole("button", { name: "본 사람" }).click();
  await expect(row).toContainText("본 사람:");

  // 기획자: dev 계정은 안 보이고 사본 계정만
  const planner = await page.getByLabel("개발용 사용자 전환").locator("option", { hasText: "(기획자)" }).first().textContent();
  await page.getByLabel("개발용 사용자 전환").selectOption({ label: planner! });
  await page.getByRole("button", { name: "개발 계정", exact: true }).click();
  await expect(box.locator("tr", { hasText: `사본 사용자 ${stamp}` })).toBeVisible();
  await expect(box.locator("tr", { hasText: `관리자 ${stamp}` })).toHaveCount(0);
  await expect(box.getByRole("form", { name: "개발 계정 추가" })).toHaveCount(0);
});
