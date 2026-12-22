/**
 * 업종이 다른 프로젝트(병원 예약): 만들 때 토픽을 정하고, 수동 초안 예시·오류도 그 토픽으로 안내하며,
 * 기획서 원문의 표·코드 블록·번호 목록이 그대로 보인다
 */
import { expect, test } from "@playwright/test";

const API = "http://localhost:4100";
const SHOT = process.env.SHOT_DIR ?? "test-results";

test("병원 예약 프로젝트: 토픽 정하기 → 수동 초안 → 승인 → 기획서 원문", async ({ page, request }) => {
  await page.setViewportSize({ width: 1400, height: 900 });
  await page.goto("/");
  const sw = page.getByLabel("개발용 사용자 전환");
  const id = async (role: string) => (await sw.locator("option", { hasText: `(${role})` }).first().getAttribute("value"))!;
  const [lead, dev, planner] = [await id("팀장"), await id("개발자"), await id("기획자")];
  const h = (u: string) => ({ "x-user-id": u, "x-cp-csrf": "1" });
  await sw.selectOption(lead);

  // 1) 새 프로젝트 창: 처음엔 지금 프로젝트 토픽이 들어 있고, 업종 토픽으로 바꾼다
  await page.getByRole("button", { name: "새로 만들기" }).click();
  const dlg = page.getByRole("dialog", { name: "새 프로젝트" });
  await expect(dlg.getByLabel("토픽")).not.toHaveValue("");
  // Z 로 시작해야 다른 시험이 여는 첫 프로젝트(PRJ)보다 뒤에 놓인다
  await dlg.getByLabel("프로젝트 키").fill(`ZH${Date.now().toString(36).toUpperCase().slice(-5)}`);
  await dlg.getByLabel("프로젝트 이름").fill("병원 예약");
  await dlg.getByLabel("토픽").fill("진료>예약, 진료>문진, 수납");
  await dlg.getByRole("button", { name: "만들기" }).click();
  await expect(dlg).toHaveCount(0);
  const P = await page.getByLabel("프로젝트").inputValue();
  // 새 프로젝트는 «시작하기»가 먼저 열린다
  await page.getByRole("button", { name: "티켓", exact: true }).click();
  await expect(page.getByLabel("토픽 필터").locator("option")).toHaveText(["모든 토픽", "진료", "진료>예약", "진료>문진", "수납"]);
  for (const [login, role] of [["demo-dev", "developer"], ["demo-planner", "planner"]])
    expect((await request.post(`${API}/projects/${P}/members`, { headers: h(lead), data: { login, role } })).status()).toBeLessThan(300);
  const title = `야간 진료 대기열 ${Date.now()}`;
  const body = [
    "## 시간대별 정원",
    "| 시간대 | 최대 인원 |",
    "|---|:---:|",
    "| 18-20시 | 12 |",
    "| 20-22시 | 8 |",
    "",
    "## 순서",
    "1. 예약하면 순번을 보인다",
    "2. 앞에 3명 남으면 알린다",
    "",
    "```ts",
    "const left = queue.indexOf(me);",
    "```",
  ].join("\n");
  expect((await request.post(`${API}/projects/${P}/specs`, { headers: h(planner), data: { title, body } })).status()).toBe(201);
  await page.reload();
  await page.getByRole("button", { name: "티켓", exact: true }).click();

  // 2) 기획자: 수동 양식 예시는 이 프로젝트 토픽을 쓰고, 틀리면 한국어로 어디가 틀렸는지 알려 준다
  await sw.selectOption(planner);
  await page.getByRole("button", { name: "기획서", exact: true }).click();
  const specs = page.getByRole("dialog", { name: "기획서" });
  const card = specs.locator(".card", { hasText: title });
  await card.getByText("수동 양식으로 티켓 초안 올리기").click();
  const ta = card.locator("details textarea");
  await expect(ta).toHaveValue(/"진료"/);
  const draft = {
    ticket: {
      title: "야간 진료 대기 순번",
      background: "야간 예약이 몰린다",
      acceptanceCriteria: ["순번이 보인다"],
      topics: ["진료>예약"],
      impact: ["front"],
      priority: "medium",
      children: [{ title: "순번 알림", acceptanceCriteria: ["한 번만"], topics: ["결제"], impact: ["back"], priority: "high" }],
    },
    questions: [],
  };
  await ta.fill(JSON.stringify(draft));
  await card.getByRole("button", { name: "초안 업로드" }).click();
  const err = specs.locator(".error, [role=alert]").first();
  await expect(err).toContainText("아래 항목을 고쳐 다시 올리세요");
  await expect(err).toContainText("하위 티켓 1 · 배경: 빠졌습니다");
  await expect(err).toContainText("«결제»은(는) 이 프로젝트에 없는 토픽입니다. 쓸 수 있는 토픽: 진료, 진료>예약, 진료>문진, 수납");
  await expect(err).not.toContainText("스킬을 다시 실행");
  await page.screenshot({ path: `${SHOT}/domain-manual-error.png` });
  draft.ticket.children[0] = { ...draft.ticket.children[0]!, topics: ["진료>예약"], background: "알림" } as (typeof draft.ticket.children)[0];
  await ta.fill(JSON.stringify(draft));
  await card.getByRole("button", { name: "초안 업로드" }).click();
  await expect(card).toContainText("초안 검토 대기");
  await specs.getByRole("button", { name: "닫기" }).click();

  // 3) 팀장 승인 → 개발자가 맡은 티켓에서 기획서 원문의 표·번호 목록·코드를 본다
  await sw.selectOption(lead);
  await page.getByRole("button", { name: "기획서", exact: true }).click();
  await specs.locator(".card", { hasText: title }).getByRole("button", { name: "승인 → 티켓 생성" }).click();
  await expect(specs.locator(".card", { hasText: title })).toContainText("승인됨");
  await specs.getByRole("button", { name: "닫기" }).click();
  const tickets = (await (await request.get(`${API}/projects/${P}/tickets`, { headers: h(lead) })).json()) as { id: string; title: string; topics: string[] }[];
  const root = tickets.find((t) => t.title === "야간 진료 대기 순번")!;
  expect(root.topics).toEqual(["진료>예약"]);
  expect((await request.post(`${API}/projects/${P}/tickets/${root.id}/assign`, { headers: h(lead), data: { assigneeId: dev } })).status()).toBeLessThan(300);
  await sw.selectOption(dev);
  await page.getByRole("button", { name: "야간 진료 대기 순번", exact: true }).click();
  const src = page.getByRole("complementary", { name: "티켓 상세" }).getByRole("region", { name: "출처 기획서" });
  const table = src.getByRole("table");
  await expect(table.getByRole("columnheader")).toHaveText(["시간대", "최대 인원"]);
  await expect(table.getByRole("row")).toHaveCount(3);
  await expect(src.locator("ol > li")).toHaveText(["예약하면 순번을 보인다", "앞에 3명 남으면 알린다"]);
  await expect(src.locator("pre code")).toHaveText("const left = queue.indexOf(me);");
  await expect(src).not.toContainText("|---|");
  await src.scrollIntoViewIfNeeded();
  await page.screenshot({ path: `${SHOT}/domain-spec-render.png` });
});
