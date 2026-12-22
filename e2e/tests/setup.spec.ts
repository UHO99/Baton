/** 처음 설정: GitHub App이 없는 서버에서 설정 화면에 "GitHub App 자동 만들기"가 보이고, 처음 설정 코드가 틀리면 막힌다 (전체 흐름은 API 시험 setup.test.ts) */
import { expect, test } from "@playwright/test";

test("처음 설정: GitHub App 자동 만들기 양식", async ({ page, request }) => {
  await page.goto("/");
  const sw = page.getByLabel("개발용 사용자 전환");
  await sw.selectOption({ label: (await sw.locator("option", { hasText: "(팀장)" }).first().textContent())! });
  await page.getByRole("button", { name: "설정", exact: true }).click();
  await page.getByRole("tab", { name: "저장소" }).click();
  const form = page.getByRole("form", { name: "GitHub App 자동 만들기" });
  await expect(form).toBeVisible();
  await form.getByLabel("처음 설정 코드").fill("WRONG123");
  await form.getByLabel("내 GitHub 아이디").fill("boss");
  await form.getByRole("button", { name: "GitHub에서 만들기" }).click();
  await expect(form.getByRole("alert")).toContainText("처음 설정 코드가 맞지 않습니다");
  const st = await (await request.get("http://localhost:4100/setup/status")).json();
  expect(st).toMatchObject({ githubApp: { configured: false }, authMode: "dev" });
});
