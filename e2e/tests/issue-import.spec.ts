/**
 * 이미 쓰던 이슈 가져오기 (가짜 GitLab): 팀장이 보드의 «가져오기» → 열린 이슈 목록에서 골라 → 티켓이 생기고, 담당자가 멤버면 할당된다.
 * 이미 가져온 것은 다시 고를 수 없다.
 */
import { expect, test } from "@playwright/test";
import { GL_MAINTAINER, startMockGitlab } from "../../apps/api/src/dev/mock-gitlab";

const API = "http://localhost:4100";
const SHOT = process.env.SHOT_DIR ?? "test-results";
let gl: Awaited<ReturnType<typeof startMockGitlab>>;
test.beforeAll(async () => {
  gl = await startMockGitlab(0);
  gl.state.rejectLocalHooks = true;
  const shop = gl.state.projects.find((p) => p.id === 42)!;
  shop.issues.push(
    { iid: 7, title: "결제 실패 시 다시 시도 버튼", description: "결제가 실패하면 다시 시도할 수 있어야 한다\n\n- [ ] 버튼이 보인다\n- [ ] 3번까지", state: "opened", labels: ["결제", "priority: high"], assignees: [{ username: "demo-dev", name: "개발자" }] },
    { iid: 8, title: "회원 탈퇴 안내 문구", description: "탈퇴 전에 안내를 보여 준다", state: "opened", labels: ["회원"] },
    { iid: 9, title: "닫힌 이슈", state: "closed" },
  );
});
test.afterAll(async () => gl?.close());

test("보드의 «가져오기»로 GitLab 열린 이슈를 골라 티켓으로 만든다", async ({ page, request }) => {
  await page.setViewportSize({ width: 1400, height: 900 });
  await page.goto("/");
  const sw = page.getByLabel("개발용 사용자 전환");
  const lead = (await sw.locator("option", { hasText: "(팀장)" }).first().getAttribute("value"))!;
  await sw.selectOption(lead);
  // 데모 프로젝트(PRJ)보다 뒤에 오게 Z 로 시작한다
  const key = `ZI${Date.now().toString(36).toUpperCase().slice(-5)}`;
  await page.getByRole("button", { name: "새로 만들기" }).click();
  const dlg = page.getByRole("dialog", { name: "새 프로젝트" });
  await dlg.getByLabel("프로젝트 키").fill(key);
  await dlg.getByLabel("프로젝트 이름").fill("이슈 가져오기");
  await dlg.getByRole("button", { name: "만들기" }).click();
  await expect(dlg).toHaveCount(0);
  const P = await page.getByLabel("프로젝트").inputValue();
  const linked = await request.post(`${API}/projects/${P}/gitlab/link`, {
    headers: { "x-user-id": lead, "x-cp-csrf": "1" },
    data: { baseUrl: gl.url, project: "team/shop", token: GL_MAINTAINER },
  });
  expect(linked.status()).toBe(201);
  // 개발자를 이 프로젝트에 넣어 둔다 (담당자 맞추기)
  const invited = await request.post(`${API}/projects/${P}/members`, { headers: { "x-user-id": lead, "x-cp-csrf": "1" }, data: { login: "demo-dev", role: "developer" } });
  expect(invited.status()).toBeLessThan(300);
  await page.reload();
  await page.getByRole("button", { name: "티켓", exact: true }).click();

  await page.getByRole("button", { name: "이슈 가져오기" }).click();
  const modal = page.getByRole("dialog", { name: "이슈 가져오기" });
  await expect(modal).toContainText("GitLab team/shop");
  await expect(modal).toContainText("열린 이슈 2개");
  const list = modal.getByRole("list", { name: "열린 이슈" });
  await expect(list.getByRole("listitem")).toHaveCount(2);
  await expect(list).not.toContainText("닫힌 이슈");
  await expect(list.getByRole("listitem").filter({ hasText: "#7" })).toContainText("→ 개발자");
  await expect(list.getByRole("listitem").filter({ hasText: "#7" })).toContainText("완료 조건 2");
  await page.screenshot({ path: `${SHOT}/issue-import.png` });

  await modal.getByLabel("#7 결제 실패 시 다시 시도 버튼").check();
  await modal.getByRole("button", { name: "선택한 1개 가져오기" }).click();
  await expect(modal.getByRole("status")).toContainText("티켓 1개를 만들었습니다");
  await expect(modal.getByRole("status")).toContainText(`${key}-1 (개발자)`);
  // 가져온 것은 다시 고를 수 없다
  await expect(modal.getByLabel("#7 결제 실패 시 다시 시도 버튼")).toBeDisabled();
  await expect(list.getByRole("listitem").filter({ hasText: "#7" })).toContainText(`${key}-1 로 가져옴`);
  await expect(modal).toContainText("이미 가져옴 1개");

  // 만든 티켓을 바로 연다
  await modal.getByRole("button", { name: `${key}-1` }).click();
  await modal.getByRole("button", { name: "닫기" }).click();
  const drawer = page.locator(".panel-wrap:not(.closing)");
  await expect(drawer.getByRole("heading", { level: 3 }).first()).toHaveText("결제 실패 시 다시 시도 버튼");
  await expect(drawer.locator(".ticket-desc")).toContainText("결제가 실패하면 다시 시도할 수 있어야 한다");
  await expect(drawer.locator(".ticket-desc")).toContainText("원본: GitLab team/shop #7");
  await expect(drawer.getByRole("list", { name: "완료 조건" }).getByRole("listitem")).toHaveText(["버튼이 보인다", "3번까지"]);
  await expect(drawer).toContainText("GitLab 이슈에서 가져옴");
  // 보드에는 할당됨 칸에
  await expect(page.locator(".board section").filter({ hasText: "할당됨" })).toContainText("결제 실패 시 다시 시도 버튼");
});

test("개발자에게는 «가져오기»가 없다", async ({ page }) => {
  await page.goto("/");
  const sw = page.getByLabel("개발용 사용자 전환");
  await sw.selectOption((await sw.locator("option", { hasText: "(개발자)" }).first().getAttribute("value"))!);
  await expect(page.getByRole("button", { name: "기획서" })).toBeVisible();
  await expect(page.getByRole("button", { name: "이슈 가져오기" })).toHaveCount(0);
});
