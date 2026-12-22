/**
 * Jira 직접 연결 (가짜 Jira Cloud): 설정의 Jira 카드에서 주소·키·메일·API 토큰으로 연결 →
 * 보드 «가져오기»에서 저장소 이슈와 Jira 를 골라 보고 → Jira 이슈를 티켓으로.
 */
import { expect, test } from "@playwright/test";
import { GL_MAINTAINER, startMockGitlab } from "../../apps/api/src/dev/mock-gitlab";
import { JIRA_EMAIL, JIRA_TOKEN, startMockJira } from "../../apps/api/src/dev/mock-jira";

const API = "http://localhost:4100";
const SHOT = process.env.SHOT_DIR ?? "test-results";
let jr: Awaited<ReturnType<typeof startMockJira>>;
let gl: Awaited<ReturnType<typeof startMockGitlab>>;
test.beforeAll(async () => {
  jr = await startMockJira(0);
  gl = await startMockGitlab(0);
  gl.state.rejectLocalHooks = true;
  gl.state.projects.find((p) => p.id === 42)!.issues.push({ iid: 3, title: "GitLab 쪽 이슈", state: "opened" });
  const adf = (text: string) => ({ type: "doc", version: 1, content: [{ type: "paragraph", content: [{ type: "text", text }] }, { type: "taskList", content: [{ type: "taskItem", attrs: { state: "TODO" }, content: [{ type: "text", text: "주문 목록에 보인다" }] }] }] });
  jr.state.issues.push(
    { id: "20001", key: "ACME-11", project: "ACME", summary: "주문 취소 사유 저장", description: adf("취소할 때 사유를 저장한다"), status: "To Do", priority: "High", issuetype: "스토리", labels: ["결제"] },
    { id: "20002", key: "ACME-12", project: "ACME", summary: "끝난 Jira 이슈", status: "Done" },
  );
});
test.afterAll(async () => {
  await jr?.close();
  await gl?.close();
});

test("설정에서 Jira 를 연결하고, 보드 «가져오기»에서 Jira 이슈를 티켓으로 가져온다", async ({ page, request }) => {
  await page.setViewportSize({ width: 1400, height: 900 });
  await page.goto("/");
  const sw = page.getByLabel("개발용 사용자 전환");
  const lead = (await sw.locator("option", { hasText: "(팀장)" }).first().getAttribute("value"))!;
  await sw.selectOption(lead);
  const key = `ZJ${Date.now().toString(36).toUpperCase().slice(-5)}`;
  await page.getByRole("button", { name: "새로 만들기" }).click();
  const dlg = page.getByRole("dialog", { name: "새 프로젝트" });
  await dlg.getByLabel("프로젝트 키").fill(key);
  await dlg.getByLabel("프로젝트 이름").fill("Jira 가져오기");
  await dlg.getByRole("button", { name: "만들기" }).click();
  await expect(dlg).toHaveCount(0);
  const P = await page.getByLabel("프로젝트").inputValue();
  // 저장소도 이어 둔다 (가져올 곳을 고르는 것까지 본다)
  expect((await request.post(`${API}/projects/${P}/gitlab/link`, { headers: { "x-user-id": lead, "x-cp-csrf": "1" }, data: { baseUrl: gl.url, project: "team/shop", token: GL_MAINTAINER } })).status()).toBe(201);

  await page.getByRole("button", { name: "설정", exact: true }).click();
  await page.getByRole("tab", { name: "연동" }).click();
  const card = page.getByRole("region", { name: "Jira" });
  await card.scrollIntoViewIfNeeded();
  await card.getByLabel("Jira 주소").fill(jr.url);
  await card.getByLabel("Jira 프로젝트 키").fill("ACME");
  await card.getByLabel("Atlassian 계정 메일").fill(JIRA_EMAIL);
  await card.getByLabel("Jira API 토큰").fill("wrong-token-123");
  await card.getByRole("button", { name: "Jira 연결" }).click();
  await expect(card.getByRole("alert")).toContainText("API 토큰");
  await card.getByLabel("Jira API 토큰").fill(JIRA_TOKEN);
  await card.getByRole("button", { name: "Jira 연결" }).click();
  await expect(card.getByRole("status")).toContainText("연결했습니다: ACME Acme 웹");
  await expect(card).toContainText("연결됨: ACME Acme 웹");
  await expect(page.locator("body")).not.toContainText(JIRA_TOKEN);
  await page.screenshot({ path: `${SHOT}/jira-card.png` });

  await page.getByRole("button", { name: "티켓", exact: true }).click();
  await page.getByRole("button", { name: "이슈 가져오기" }).click();
  const modal = page.getByRole("dialog", { name: "이슈 가져오기" });
  const seg = modal.getByRole("radiogroup", { name: "가져올 곳" });
  await expect(seg.getByRole("radio", { name: "GitLab 이슈" })).toHaveAttribute("aria-checked", "true");
  await expect(modal).toContainText("GitLab 쪽 이슈");
  await seg.getByRole("radio", { name: "Jira" }).click();
  await expect(modal).toContainText("Jira ACME Acme 웹");
  await expect(modal).toContainText("끝나지 않은 이슈 1개");
  const item = modal.getByRole("list", { name: "열린 이슈" }).getByRole("listitem");
  await expect(item).toHaveCount(1);
  await expect(item).toContainText("ACME-11");
  await expect(item).toContainText("우선순위 높음");
  await expect(item).toContainText("완료 조건 1");
  await page.screenshot({ path: `${SHOT}/jira-import.png` });

  await modal.getByLabel("ACME-11 주문 취소 사유 저장").check();
  await modal.getByRole("button", { name: "선택한 1개 가져오기" }).click();
  await expect(modal.getByRole("status")).toContainText("티켓 1개를 만들었습니다");
  await modal.getByRole("button", { name: `${key}-1` }).click();
  await modal.getByRole("button", { name: "닫기" }).click();
  const drawer = page.locator(".panel-wrap:not(.closing)");
  await expect(drawer.getByRole("heading", { level: 3 }).first()).toHaveText("주문 취소 사유 저장");
  await expect(drawer.locator(".ticket-desc")).toContainText("취소할 때 사유를 저장한다");
  await expect(drawer.locator(".ticket-desc")).toContainText("원본: Jira ACME-11");
  await expect(drawer.getByRole("list", { name: "완료 조건" }).getByRole("listitem")).toHaveText(["주문 목록에 보인다"]);
  await expect(drawer).toContainText("Jira 이슈에서 가져옴");
});
