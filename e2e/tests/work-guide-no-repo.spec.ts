/** 저장소가 연결되지 않은 프로젝트: 작업 안내가 만들 수 없는 브랜치를 만들라고 하지 않고, 팀장에게 연결을 요청하라고 한다 */
import { expect, test } from "@playwright/test";

const API = "http://localhost:4100";

test("저장소 없는 프로젝트의 작업 안내", async ({ page, request }) => {
  await page.setViewportSize({ width: 1400, height: 900 });
  await page.goto("/");
  const sw = page.getByLabel("개발용 사용자 전환");
  const id = async (role: string) => (await sw.locator("option", { hasText: `(${role})` }).first().getAttribute("value"))!;
  const [lead, dev] = [await id("팀장"), await id("개발자")];
  const h = (u: string) => ({ "x-user-id": u, "x-cp-csrf": "1" });
  await sw.selectOption(lead);

  // 저장소를 잇지 않은 새 프로젝트
  const key = `WG${Date.now().toString(36).toUpperCase().slice(-5)}`;
  await page.getByRole("button", { name: "새로 만들기" }).click();
  const dlg = page.getByRole("dialog", { name: "새 프로젝트" });
  await dlg.getByLabel("프로젝트 키").fill(key);
  await dlg.getByLabel("프로젝트 이름").fill("저장소 없음");
  await dlg.getByRole("button", { name: "만들기" }).click();
  await expect(dlg).toHaveCount(0);
  const P = await page.getByLabel("프로젝트").inputValue();
  expect((await request.post(`${API}/projects/${P}/members`, { headers: h(lead), data: { login: "demo-dev", role: "developer" } })).status()).toBeLessThan(300);
  const t = await (await request.post(`${API}/projects/${P}/tickets`, { headers: h(lead), data: { title: "저장소 없이 시작", topics: [] } })).json();
  expect((await request.post(`${API}/projects/${P}/tickets/${t.id}/assign`, { headers: h(lead), data: { assigneeId: dev } })).status()).toBeLessThan(300);

  await page.reload();
  await expect(page.getByLabel("프로젝트")).toHaveValue(P);
  await sw.selectOption(dev);
  await page.getByRole("button", { name: "저장소 없이 시작" }).click();
  const guide = page.getByRole("complementary", { name: "티켓 상세" }).getByRole("note", { name: "작업 안내" });
  await expect(guide).toContainText("저장소가 연결되지 않아 브랜치를 만들 수 없습니다");
  await expect(guide).not.toContainText("draft 브랜치를 만든 뒤");
});
