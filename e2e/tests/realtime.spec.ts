/**
 * 실시간 갱신과 알림: 다른 사람이 API로 바꾼 것이 새로 고침 없이 화면에 들어오고, 알림이 뜬다.
 */
import { expect, test } from "@playwright/test";

const API = "http://localhost:4100";

test("팀장이 티켓을 맡기면 기획자 화면에 새로 고침 없이 카드·알림이 뜨고, 알림을 누르면 상세가 열린다", async ({ page }) => {
  const projects = (await (await fetch(`${API}/dev/projects`)).json()) as { id: string; members: { userId: string; name: string; role: string }[] }[];
  const P = projects[0]!;
  const lead = P.members.find((m) => m.role === "lead")!;
  const planner = P.members.find((m) => m.role === "planner")!;
  const as = (u: string) => ({ "x-user-id": u, "content-type": "application/json" });

  await page.goto("/");
  await page.getByLabel("개발용 사용자 전환").selectOption({ label: `${planner.name} (기획자)` });
  const bell = page.getByRole("button", { name: /^알림 \d+개 안 읽음$/ });
  await expect(bell).toBeVisible();
  // 이미 있는 알림은 모두 읽음으로
  await fetch(`${API}/projects/${P.id}/notifications/read`, { method: "POST", headers: as(planner.userId), body: "{}" });
  await page.reload();
  await page.getByLabel("개발용 사용자 전환").selectOption({ label: `${planner.name} (기획자)` });
  await expect(page.getByRole("button", { name: "알림 0개 안 읽음" })).toBeVisible();
  await expect(page.getByText("실시간 끊김")).toHaveCount(0);

  // 다른 사람(팀장)이 API로 티켓을 만들어 기획자에게 맡긴다
  const title = `실시간 알림 QA ${Date.now()}`;
  const t = await (await fetch(`${API}/projects/${P.id}/tickets`, { method: "POST", headers: as(lead.userId), body: JSON.stringify({ title }) })).json();
  await fetch(`${API}/projects/${P.id}/tickets/${t.id}/assign`, {
    method: "POST",
    headers: as(lead.userId),
    body: JSON.stringify({ assigneeId: planner.userId }),
  });

  // 새로 고침 없이: 카드가 '할당됨' 칸에, 알림 토스트와 숫자
  await expect(page.locator("article", { hasText: title })).toBeVisible({ timeout: 10_000 });
  const toast = page.locator(".toast:not(.leaving)");
  await expect(toast).toContainText(`${t.key}의 담당자로 지정했습니다`, { timeout: 10_000 });
  await expect(page.getByRole("button", { name: "알림 1개 안 읽음" })).toBeVisible();

  // 알림 목록에서 누르면 그 티켓 상세가 열리고 읽음이 된다
  await page.getByRole("button", { name: "알림 1개 안 읽음" }).click();
  const list = page.getByRole("dialog", { name: "알림 목록" });
  await list.getByRole("button", { name: new RegExp(t.key) }).click();
  await expect(page.getByRole("complementary", { name: "티켓 상세" })).toContainText(title);
  await expect(page.getByRole("button", { name: "알림 0개 안 읽음" })).toBeVisible();

  // 팀장이 상태를 바꾸면 열려 있는 상세도 바로 바뀐다
  const cur = (await (await fetch(`${API}/projects/${P.id}/tickets/${t.id}`, { headers: as(lead.userId) })).json()).ticket;
  await fetch(`${API}/projects/${P.id}/tickets/${t.id}/status`, {
    method: "PATCH",
    headers: as(lead.userId),
    body: JSON.stringify({ status: "on_hold", version: cur.version }),
  });
  await expect(page.getByRole("complementary", { name: "티켓 상세" })).toContainText(`${t.key} · 보류`, { timeout: 10_000 });
  await expect(toast).toContainText("할당됨 → 보류");
});
