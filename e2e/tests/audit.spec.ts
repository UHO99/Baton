/** 감사 로그 화면 (팀장) */
import { expect, test } from "@playwright/test";

const API = "http://localhost:4100";

test("팀장: 설정의 감사 로그에서 거부된 시도까지 보고, 실패만 걸러 보고, CSV로 내려받는다", async ({ page }) => {
  const projects = (await (await fetch(`${API}/dev/projects`)).json()) as { id: string; members: { userId: string; name: string; role: string }[] }[];
  const P = projects[0]!;
  const lead = P.members.find((m) => m.role === "lead")!;
  const planner = P.members.find((m) => m.role === "planner")!;
  const title = `감사 화면 QA ${Date.now()}`;
  const h = (u: string) => ({ "x-user-id": u, "content-type": "application/json", "x-cp-csrf": "1" });
  await fetch(`${API}/projects/${P.id}/tickets`, { method: "POST", headers: h(lead.userId), body: JSON.stringify({ title }) });
  const denied = await fetch(`${API}/projects/${P.id}/tickets`, { method: "POST", headers: h(planner.userId), body: JSON.stringify({ title: `${title} 몰래` }) });
  expect(denied.status).toBe(403);

  await page.goto("/");
  await page.getByLabel("개발용 사용자 전환").selectOption({ label: `${lead.name} (팀장)` });
  await page.getByRole("button", { name: "설정", exact: true }).click();
  await page.getByRole("tab", { name: "감사 로그" }).click();
  const box = page.getByRole("region", { name: "감사 로그" });
  await expect(box.locator("tr", { hasText: `"${title}"` })).toContainText("티켓 만들기");
  const row = box.locator("tr", { hasText: `"${title} 몰래"` });
  await expect(row).toContainText(planner.name);
  await expect(row).toContainText("권한 없음 (403)");

  await box.getByLabel("실패·거부만").check();
  await expect(box.locator("tbody tr").first()).toContainText("(403)");
  await expect(box.locator("tbody tr", { hasText: `"${title}"` }).filter({ hasNotText: "몰래" })).toHaveCount(0);

  const [dl] = await Promise.all([page.waitForEvent("download"), box.getByRole("button", { name: /CSV로 내려받기/ }).click()]);
  expect(dl.suggestedFilename()).toMatch(/^audit-.*\.csv$/);
  const text = await (await dl.createReadStream()).toArray().then((b) => Buffer.concat(b).toString("utf8"));
  expect(text.startsWith("\ufeff시각,사람")).toBe(true);
  expect(text).toContain("권한 없음");

  // 개발자는 설정 탭이 없고, API도 막힌다
  const dev = P.members.find((m) => m.role === "developer")!;
  expect((await fetch(`${API}/projects/${P.id}/audit`, { headers: h(dev.userId) })).status).toBe(403);
});
