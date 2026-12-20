/** 기획서 → 티켓: 승인으로 생긴 티켓에 기획서 원문이 보이고, 개발자가 가져오면 상세가 열리며 작업 안내가 나온다 */
import { expect, test } from "@playwright/test";

const API = "http://localhost:4100";

test("기획서 원문이 티켓에 붙고, 가져오면 작업 안내", async ({ page, request }) => {
  await page.goto("/");
  const sw = page.getByLabel("개발용 사용자 전환");
  const idOf = async (role: string) => (await sw.locator("option", { hasText: `(${role})` }).first().getAttribute("value"))!;
  const [lead, planner] = [await idOf("팀장"), await idOf("기획자")];
  const projectId = await page.getByLabel("프로젝트", { exact: true }).inputValue();
  const h = (u: string) => ({ "x-user-id": u, "x-cp-csrf": "1" });
  const stamp = Date.now();
  const title = `포인트 적립 ${stamp}`;
  const body = ["# 포인트 적립", "", "결제 금액의 1%를 포인트로 적립한다.", "", "## 예외", "- 취소된 주문은 적립하지 않는다", "- 쿠폰 할인분은 빼고 계산한다"].join("\n");

  const spec = await (await request.post(`${API}/projects/${projectId}/specs`, { headers: h(planner), data: { title: `${title} 기획`, body } })).json();
  const template = await (await request.get(`${API}/projects/${projectId}/ticket-template`, { headers: h(lead) })).json();
  const topic = (template.template ?? template).topics[0];
  const output = {
    ticket: { title, background: "재구매 유도", acceptanceCriteria: ["결제 완료 시 1% 적립", "취소 시 적립 안 함"], topics: [topic], impact: ["back"], priority: "medium", children: [] },
    questions: [],
  };
  const draft = await (await request.post(`${API}/projects/${projectId}/specs/${spec.id}/drafts`, { headers: h(planner), data: { output, generatedBy: "manual" } })).json();
  const dec = await request.post(`${API}/projects/${projectId}/drafts/${draft.id}/decision`, { headers: h(lead), data: { decision: "approved" } });
  expect(dec.status(), await dec.text()).toBe(201);

  // 개발자가 보드에서 가져오기 → 상세가 바로 열린다
  await sw.selectOption({ label: (await sw.locator("option", { hasText: "(개발자)" }).first().textContent())! });
  await page.getByRole("button", { name: "티켓", exact: true }).click();
  const card = page.locator("li, article, .card").filter({ has: page.getByRole("button", { name: title, exact: true }) }).last();
  await card.getByRole("button", { name: "가져오기" }).click();

  const panel = page.getByRole("complementary", { name: "티켓 상세" });
  await expect(panel.getByRole("heading", { name: title })).toBeVisible();
  const guide = panel.getByRole("note", { name: "작업 안내" });
  await expect(guide).toContainText(`기획서 «${title} 기획»`);
  await expect(guide).toContainText("완료 조건 2개");
  await expect(guide).toContainText("기획서 원문과 완료 조건이 함께 전달됩니다");
  const src = panel.getByRole("region", { name: "출처 기획서" });
  await expect(src).toContainText(`${title} 기획`);
  await expect(src).toContainText("결제 금액의 1%를 포인트로 적립한다.");
  await expect(src.getByRole("listitem")).toHaveCount(2);
  await expect(src.getByRole("heading", { name: "예외" })).toBeVisible();
  await panel.getByRole("button", { name: "닫기" }).click();
});
