/** 티켓 상세 타임라인: 기획서 → 초안 → 승인 → 생성 → 하위 티켓을 한 줄기로, 묶음 필터, 관련 ERD 테이블 */
import { expect, test } from "@playwright/test";

const API = "http://localhost:4100";

test("티켓 타임라인", async ({ page, request }) => {
  await page.goto("/");
  const sw = page.getByLabel("개발용 사용자 전환");
  const opt = (r: string) => sw.locator("option", { hasText: `(${r})` }).first();
  const lead = { "x-user-id": (await opt("팀장").getAttribute("value"))!, "x-cp-csrf": "1" };
  const planner = { "x-user-id": (await opt("기획자").getAttribute("value"))!, "x-cp-csrf": "1" };
  const P = await page.getByLabel("프로젝트").inputValue();
  const stamp = Date.now();
  const title = `orders 환불 사유 ${stamp}`;
  const ticket = { title, background: "문의 증가", acceptanceCriteria: ["사유 5종"], topics: ["결제>환불"], impact: ["front"], priority: "medium" };
  const spec = await (await request.post(`${API}/projects/${P}/specs`, { headers: planner, data: { title: `기획 ${stamp}`, body: "본문" } })).json();
  const d = await (
    await request.post(`${API}/projects/${P}/specs/${spec.id}/drafts`, {
      headers: planner,
      data: { output: { ticket: { ...ticket, children: [{ ...ticket, title: `사유 화면 ${stamp}`, priority: "low" }] }, questions: [] }, generatedBy: "skill", skillVersion: "1.2.0" },
    })
  ).json();
  expect((await request.post(`${API}/projects/${P}/drafts/${d.id}/decision`, { headers: lead, data: { decision: "approved" } })).status()).toBe(201);
  // ERD 구조: orders 테이블
  const col = (name: string) => ({ name, type: "integer", nullable: false, default: null });
  await request.post(`${API}/projects/${P}/db/snapshots`, {
    headers: lead,
    data: { source: "dev", label: "tl", snapshot: { version: 1, schema: "public", enums: [], sequences: [], tables: [{ name: "orders", columns: [col("id")], primaryKey: ["id"], uniques: [], foreignKeys: [], indexes: [] }] } },
  });

  await sw.selectOption({ label: (await opt("개발자").textContent())! });
  await page.getByRole("button", { name: "티켓", exact: true }).click();
  await page.getByText(title, { exact: true }).first().click();
  const tl = page.getByRole("complementary", { name: "티켓 상세" }).getByRole("region", { name: "타임라인" });
  const list = tl.locator("ol.timeline");
  await expect(list).toContainText(`기획서 제출`);
  await expect(list).toContainText(`기획 ${stamp}`);
  await expect(list).toContainText("AI 초안 1");
  await expect(list).toContainText("스킬 1.2.0");
  await expect(list).toContainText("초안 1 승인");
  await expect(list).toContainText("생성");
  await expect(list).toContainText(`사유 화면 ${stamp}`);
  await expect(tl.getByLabel("관련 ERD 테이블")).toContainText("orders");

  await tl.getByRole("button", { name: "배포", exact: true }).click();
  await expect(list).toContainText("해당하는 기록이 없습니다");
  await tl.getByRole("button", { name: "기획", exact: true }).click();
  await expect(list).toContainText("AI 초안 1");
});
