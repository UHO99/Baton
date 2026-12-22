/** 보드에서 제목만으로 만든 티켓에 기획서 내용 채우기: 서랍의 «내용 고치기·기획서 연결» → 설명·완료 조건·기획서 원문이 보인다 */
import { expect, test } from "@playwright/test";

const API = "http://localhost:4100";
const SHOT = process.env.SHOT_DIR ?? "test-results";

test("서랍에서 티켓 내용을 고치고 기획서를 연결하면, 하위 티켓도 그 기획서를 보여 준다", async ({ page, request }) => {
  await page.setViewportSize({ width: 1400, height: 900 });
  await page.goto("/");
  const sw = page.getByLabel("개발용 사용자 전환");
  const id = async (role: string) => (await sw.locator("option", { hasText: `(${role})` }).first().getAttribute("value"))!;
  const [lead, planner] = [await id("팀장"), await id("기획자")];
  await sw.selectOption(lead);
  const P = await page.getByLabel("프로젝트").inputValue();
  const h = (u: string) => ({ "x-user-id": u, "x-cp-csrf": "1" });
  const stamp = Date.now();
  const specTitle = `배지 기획 ${stamp}`;
  expect((await request.post(`${API}/projects/${P}/specs`, { headers: h(planner), data: { title: specTitle, body: "## 배지\n상태 배지는 대기·진행·막힘·끝 4가지" } })).status()).toBe(201);
  const title = `상태 배지 확인 ${stamp}`;
  const created = await request.post(`${API}/projects/${P}/tickets`, { headers: h(lead), data: { title, topics: [] } });
  expect(created.status()).toBe(201);
  const tk = await created.json();
  await page.reload();

  await page.getByRole("button", { name: title }).click();
  const drawer = page.locator(".panel-wrap:not(.closing)");
  await expect(drawer).toContainText("설명·완료 조건·기획서가 없는 티켓입니다");
  await drawer.getByRole("button", { name: "내용 고치기·기획서 연결" }).click();
  const form = drawer.getByRole("form", { name: "티켓 내용 고치기" });
  await form.getByLabel("설명").fill("Herdr 탭 상태를 티켓 배지로 보인다");
  await form.getByLabel("완료 조건 (한 줄에 하나)").fill("배지 4종이 보인다\n새로 고침 없이 바뀐다");
  await form.getByLabel("기획서 연결").selectOption({ label: specTitle });
  // 쓰는 도중에 다른 곳에서 티켓이 바뀌어(화면이 다시 불러와도) 쓰던 글은 남는다
  await request.patch(`${API}/projects/${P}/tickets/${tk.id}/status`, { headers: h(lead), data: { status: "on_hold", version: tk.version } });
  await page.waitForTimeout(2500);
  await expect(drawer).toContainText("보류");
  await expect(form.getByLabel("설명")).toHaveValue("Herdr 탭 상태를 티켓 배지로 보인다");
  await form.getByRole("button", { name: "저장" }).click();

  await expect(form).toHaveCount(0);
  await expect(drawer.locator(".ticket-desc")).toHaveText("Herdr 탭 상태를 티켓 배지로 보인다");
  await expect(drawer.getByRole("list", { name: "완료 조건" }).getByRole("listitem")).toHaveText(["배지 4종이 보인다", "새로 고침 없이 바뀐다"]);
  const src = drawer.getByRole("region", { name: "출처 기획서" });
  await expect(src).toContainText(specTitle);
  await expect(src).toContainText("상태 배지는 대기·진행·막힘·끝 4가지");
  await expect(drawer).toContainText("기획서 연결");
  // 기획서 본문은 흐릿하지 않게 다 나타나야 한다 (나타나는 움직임이 끝난 뒤)
  const doc = src.locator(".spec-doc");
  await doc.evaluate((el) => Promise.all(el.getAnimations().map((a) => a.finished)));
  expect(Number(await doc.evaluate((el) => getComputedStyle(el).opacity))).toBe(1);
  await page.screenshot({ path: `${SHOT}/ticket-content.png` });

  // 하위 추가로 만든 티켓도 같은 기획서를 보여 준다
  await drawer.getByPlaceholder("하위 티켓 제목").fill(`배지 색 ${stamp}`);
  await drawer.getByRole("button", { name: "하위 추가" }).click();
  await drawer.getByRole("button", { name: new RegExp(`배지 색 ${stamp}$`) }).click();
  await expect(drawer.getByRole("heading", { level: 3 }).first()).toHaveText(`배지 색 ${stamp}`);
  await expect(drawer.getByRole("region", { name: "출처 기획서" })).toContainText(specTitle);
  // 상위 티켓으로 돌아간다
  await drawer.getByRole("button", { name: new RegExp(`${title}$`) }).click();
  await expect(drawer.getByRole("heading", { level: 3 }).first()).toHaveText(title);
});
