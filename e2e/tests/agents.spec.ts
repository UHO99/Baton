/** Herdr 연동: 데스크톱 앱이 알린 AI 에이전트 상태가 보드와 티켓 상세에 배지로, 입력 대기는 타임라인에 남는다 */
import { expect, test } from "@playwright/test";

const API = "http://localhost:4100";

test("AI 에이전트 상태 배지", async ({ page, request }) => {
  await page.goto("/");
  const sw = page.getByLabel("개발용 사용자 전환");
  const opt = (r: string) => sw.locator("option", { hasText: `(${r})` }).first();
  const leadId = (await opt("팀장").getAttribute("value"))!;
  const devId = (await opt("개발자").getAttribute("value"))!;
  const lead = { "x-user-id": leadId, "x-cp-csrf": "1" };
  const dev = { "x-user-id": devId, "x-cp-csrf": "1" };
  const P = await page.getByLabel("프로젝트").inputValue();
  const title = `에이전트 배지 ${Date.now()}`;
  const t = await (await request.post(`${API}/projects/${P}/tickets`, { headers: lead, data: { title } })).json();
  await request.post(`${API}/projects/${P}/tickets/${t.id}/assign`, { headers: lead, data: { assigneeId: devId } });
  const report = (state: string) => request.post(`${API}/projects/${P}/tickets/${t.id}/agent`, { headers: dev, data: { state } });
  expect((await report("working")).status()).toBe(201);

  await sw.selectOption({ label: (await opt("개발자").textContent())! });
  await page.getByRole("button", { name: "티켓", exact: true }).click();
  const card = page.locator("article", { hasText: title });
  await expect(card.locator(".agent")).toHaveText("AI 작업 중");

  await report("blocked");
  await expect(card.locator(".agent")).toHaveText("AI 입력 대기", { timeout: 10_000 });
  await card.getByText(title, { exact: true }).click();
  const panel = page.getByRole("complementary", { name: "티켓 상세" });
  await expect(panel.getByLabel("AI 에이전트 상태")).toHaveText("AI 입력 대기");
  await expect(panel.locator("ol.timeline")).toContainText("AI가 입력을 기다림");
  // 브라우저에는 Herdr 버튼이 없다 (데스크톱 앱 전용)
  await expect(panel.getByRole("button", { name: "Herdr에서 작업 시작" })).toHaveCount(0);
});
