/** 마인드맵 탭: 토픽 계층 → 상위 티켓 → 하위 티켓, 상태·담당자 역할 표시, 필터, 티켓을 누르면 상세가 열린다 */
import { expect, test } from "@playwright/test";

const API = "http://localhost:4100";

test("마인드맵: 트리·필터·티켓 열기", async ({ page, request }) => {
  await page.goto("/");
  const sw = page.getByLabel("개발용 사용자 전환");
  const opt = (r: string) => sw.locator("option", { hasText: `(${r})` }).first();
  const leadId = (await opt("팀장").getAttribute("value"))!;
  const devId = (await opt("개발자").getAttribute("value"))!;
  const projectId = await page.getByLabel("프로젝트").inputValue();
  const h = { "x-user-id": leadId, "x-cp-csrf": "1" };
  const stamp = Date.now();
  const parent = await (await request.post(`${API}/projects/${projectId}/tickets`, { headers: h, data: { title: `정산 개편 ${stamp}`, topics: ["결제>환불"] } })).json();
  const childRes = await request.post(`${API}/projects/${projectId}/tickets/${parent.id}/children`, { headers: h, data: { title: `마감 화면 ${stamp}` } });
  const child = await childRes.json();
  expect(childRes.status(), JSON.stringify(child)).toBe(201);
  expect((await request.post(`${API}/projects/${projectId}/tickets/${child.id}/assign`, { headers: h, data: { assigneeId: devId } })).status()).toBeLessThan(300);

  await sw.selectOption({ label: (await opt("기획자").textContent())! });
  await page.getByRole("button", { name: "마인드맵", exact: true }).click();
  const canvas = page.getByLabel("마인드맵 그림");
  await expect(canvas.getByRole("group", { name: "토픽 결제", exact: true })).toBeVisible();
  await expect(canvas.getByRole("group", { name: "토픽 결제>환불" })).toBeVisible();
  await expect(canvas.getByRole("group", { name: "토픽 결제>환불" })).toContainText(/[2-9]|\d\d/);
  const childNode = canvas.getByRole("button", { name: `티켓 ${child.key} 마감 화면 ${stamp}` });
  await expect(childNode).toBeVisible();
  await expect(childNode).toContainText("할당됨");
  await expect(childNode).toContainText("개발 ·");

  // 토픽으로 거르기
  await page.getByLabel("마인드맵 토픽").selectOption("토픽 없음");
  await expect(childNode).toHaveCount(0);
  await page.getByLabel("마인드맵 토픽").selectOption("결제");
  await expect(childNode).toBeVisible();
  // 찾기: 맞지 않는 노드는 흐리게
  await page.getByLabel("티켓 찾기").fill("마감 화면");
  await expect(canvas.getByRole("button", { name: `티켓 ${parent.key} 정산 개편 ${stamp}` })).toHaveClass(/dim/);
  await expect(childNode).not.toHaveClass(/dim/);

  // 누르면 티켓 상세
  await childNode.click();
  await expect(page.getByRole("complementary", { name: "티켓 상세" })).toContainText(`마감 화면 ${stamp}`);
});

test("마인드맵 편집: 팀장이 하위 티켓을 다른 상위 티켓 위로 끌어 놓고 확인하면 옮겨진다. 기획자는 끌 수 없다", async ({ page, request }) => {
  await page.goto("/");
  const sw = page.getByLabel("개발용 사용자 전환");
  const opt = (r: string) => sw.locator("option", { hasText: `(${r})` }).first();
  const h = { "x-user-id": (await opt("팀장").getAttribute("value"))!, "x-cp-csrf": "1" };
  const projectId = await page.getByLabel("프로젝트").inputValue();
  const stamp = Date.now();
  const mk = async (title: string) => (await (await request.post(`${API}/projects/${projectId}/tickets`, { headers: h, data: { title, topics: ["회원"] } })).json()) as { id: string; key: string };
  const A = await mk(`가입 개편 ${stamp}`);
  const B = await mk(`탈퇴 개편 ${stamp}`);
  const c = (await (await request.post(`${API}/projects/${projectId}/tickets/${A.id}/children`, { headers: h, data: { title: `약관 화면 ${stamp}` } })).json()) as { id: string; key: string };

  await sw.selectOption({ label: (await opt("팀장").textContent())! });
  await page.getByRole("button", { name: "마인드맵", exact: true }).click();
  await page.getByLabel("마인드맵 토픽").selectOption("회원");
  const canvas = page.getByLabel("마인드맵 그림");
  const child = canvas.getByRole("button", { name: `티켓 ${c.key} 약관 화면 ${stamp}` });
  const target = canvas.getByRole("button", { name: `티켓 ${B.key} 탈퇴 개편 ${stamp}` });
  await expect(child).toBeVisible();
  await page.waitForTimeout(800); // 자동 배치·화면 맞춤이 끝나기를 기다린다
  // 끌어 놓기
  const from = (await child.boundingBox())!;
  const to = (await target.boundingBox())!;
  await page.mouse.move(from.x + 20, from.y + 20);
  await page.mouse.down();
  await page.mouse.move(from.x + 40, from.y + 40, { steps: 5 });
  await page.mouse.move(to.x + to.width / 2, to.y + to.height / 2, { steps: 15 });
  await page.mouse.up();
  const confirm = page.getByRole("alertdialog", { name: "옮기기 확인" });
  await expect(confirm).toContainText(`${c.key}를 ${B.key} 탈퇴 개편 ${stamp} 아래로 옮깁니다`);
  await confirm.getByRole("button", { name: "옮기기" }).click();
  await expect(page.getByRole("status")).toContainText("옮겼습니다");
  // 서버에 반영됨
  const t = await (await request.get(`${API}/projects/${projectId}/tickets/${c.id}`, { headers: h })).json();
  expect(t.ticket.parentId).toBe(B.id);

  // 기획자는 끌 수 없다 (보기 전용 안내)
  await sw.selectOption({ label: (await opt("기획자").textContent())! });
  await page.getByRole("button", { name: "마인드맵", exact: true }).click();
  await expect(page.getByLabel("마인드맵 요약")).toContainText("보기 전용");
});
