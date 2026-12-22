/** 시작하기 점검표: 역할마다 다른 단계, 남은 필수 단계 수, "가기"로 그 화면. 기획서 알림은 기획서 창을 연다 */
import { expect, test } from "@playwright/test";

test("시작하기 점검표", async ({ page }) => {
  await page.goto("/");
  const sw = page.getByLabel("개발용 사용자 전환");
  const opt = (r: string) => sw.locator("option", { hasText: `(${r})` }).first();
  // 개발자: 가져오기 → 브랜치 → 제출, 직접 push 하지 않는다고 알려 준다
  await sw.selectOption({ label: (await opt("개발자").textContent())! });
  await page.getByRole("button", { name: /^시작하기/ }).click();
  const devCard = page.getByRole("region", { name: "시작하기" });
  await expect(devCard).toContainText("직접 commit·push 하지 않습니다");
  await expect(devCard.getByRole("list", { name: "필수 단계" }).locator("li strong")).toHaveText(["티켓 가져오기", "draft 브랜치", "첫 제출"]);
  // 기획자: 기획서 → 초안 → 결정. "가기"는 기획서 창을 연다
  await sw.selectOption({ label: (await opt("기획자").textContent())! });
  await page.getByRole("button", { name: /^시작하기/ }).click();
  const plReq = page.getByRole("region", { name: "시작하기" }).getByRole("list", { name: "필수 단계" });
  await expect(plReq.locator("li strong")).toHaveText(["기획서 올리기", "AI 로 티켓 초안 만들기", "팀장 결정 받기"]);
  await page.screenshot({ path: process.env.SHOT_DIR ? `${process.env.SHOT_DIR}/onboarding-planner.png` : "test-results/onboarding-planner.png" });
  const go = plReq.locator("li", { hasText: "팀장 결정 받기" }).getByRole("button", { name: "가기 →" });
  if (await go.count()) {
    await go.click();
    await expect(page.getByRole("dialog", { name: "기획서" })).toBeVisible();
    await page.keyboard.press("Escape");
  }
  await sw.selectOption({ label: (await opt("팀장").textContent())! });
  await page.getByRole("button", { name: /^시작하기/ }).click();
  const card = page.getByRole("region", { name: "시작하기" });
  const req = card.getByRole("list", { name: "필수 단계" });
  await expect(req.locator("li", { hasText: "팀원 초대" })).toHaveClass(/ok/);
  await expect(req.locator("li", { hasText: "저장소 연결" })).not.toHaveClass(/ok/);
  await expect(card.getByRole("heading", { level: 3 })).toContainText("남음");
  // 다른 시험이 dev DB 구조를 올렸을 수도 있어 선택 단계는 보기만 한다
  await expect(card.getByRole("list", { name: "선택 단계" })).toContainText("DB 파이프라인");
  // 브라우저에서는 데스크톱 앱에 넣을 서버 주소를 알려 준다 (팀장만이 아니라 누구나 따라 할 수 있게)
  await expect(card.getByRole("list", { name: "선택 단계" }).locator("li", { hasText: "데스크톱 앱" })).toContainText(/서버 주소에 http:\/\/localhost:\d+ 를 넣으세요/);
  await req.locator("li", { hasText: "저장소 연결" }).getByRole("button", { name: "가기 →" }).click();
  await expect(page.getByRole("button", { name: "설정", exact: true })).toHaveClass(/on/);
  // "가기"는 탭만 바꾸지 않고 그 카드까지 내려가 잠깐 강조한다 (설정은 카드가 많아 아래쪽 카드로 시험)
  await page.getByRole("button", { name: /^시작하기/ }).click();
  await card.getByRole("list", { name: "선택 단계" }).locator("li", { hasText: "Claude 공통 키트" }).getByRole("button", { name: "가기 →" }).click();
  const kit = page.getByRole("region", { name: "Claude 공통 키트" });
  await expect(kit).toHaveClass(/card-flash/);
  // 설정은 탭 묶음이라 그 카드가 든 «저장소» 탭이 열린다
  await expect(page.getByRole("tab", { name: "저장소" })).toHaveAttribute("aria-selected", "true");
  // 카드가 화면 안에 오고, 위에 붙은 설정 탭 줄에 가리지 않는다 (탭 묶음이 짧으면 맨 아래까지만 내려간다)
  const tabsBottom = async () => { const b = (await page.getByRole("tablist", { name: "설정 묶음" }).boundingBox())!; return b.y + b.height; };
  await expect(kit).toBeInViewport();
  await page.waitForTimeout(1600);
  expect((await kit.boundingBox())!.y).toBeGreaterThanOrEqual(await tabsBottom());
  await expect(kit.getByRole("heading", { name: "Claude 공통 키트" })).toBeInViewport();
  await page.screenshot({ path: process.env.SHOT_DIR ? `${process.env.SHOT_DIR}/onboarding-go.png` : "test-results/onboarding-go.png" });
});

test("기획서 알림: 기획자가 초안을 올리면 팀장 알림에 뜨고, 누르면 기획서 창이 열린다", async ({ page, request }) => {
  const API = "http://localhost:4100";
  await page.goto("/");
  const sw = page.getByLabel("개발용 사용자 전환");
  const opt = (r: string) => sw.locator("option", { hasText: `(${r})` }).first();
  const lead = (await opt("팀장").getAttribute("value"))!;
  const planner = { "x-user-id": (await opt("기획자").getAttribute("value"))!, "x-cp-csrf": "1" };
  await sw.selectOption(lead);
  const P = await page.getByLabel("프로젝트").inputValue();
  const topics = (await (await request.get(`${API}/projects/${P}/ticket-template`, { headers: planner })).json()).template.topics as string[];
  const title = `알림 기획 ${Date.now()}`;
  const spec = await (await request.post(`${API}/projects/${P}/specs`, { headers: planner, data: { title, body: "본문" } })).json();
  const t = { title: "알림 티켓", background: "배경", acceptanceCriteria: ["조건"], topics: [topics[0]], impact: ["front"], priority: "low", children: [] };
  expect((await request.post(`${API}/projects/${P}/specs/${spec.id}/drafts`, { headers: planner, data: { output: { ticket: t, questions: [] }, generatedBy: "manual" } })).status()).toBe(201);
  // 실시간으로 잠깐 뜨는 알림(토스트)도, 알림 목록도
  await expect(page.locator(".toast:not(.leaving)")).toContainText(`기획서 "${title}"의 티켓 초안을 올렸습니다`);
  await page.getByRole("button", { name: /^알림 \d+개 안 읽음/ }).click();
  const item = page.getByRole("dialog", { name: "알림 목록" }).getByRole("button", { name: new RegExp(title) }).first();
  await expect(item).toContainText("결정해 주세요");
  await item.click();
  await expect(page.getByRole("dialog", { name: "기획서" })).toBeVisible();
  await expect(page.getByRole("dialog", { name: "기획서" })).toContainText(title);
  await page.screenshot({ path: process.env.SHOT_DIR ? `${process.env.SHOT_DIR}/spec-notice.png` : "test-results/spec-notice.png" });
});
