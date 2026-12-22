/**
 * 페르소나 UI QA: 팀장 → 개발자 → 기획자 → 팀장 순으로 실제 클릭 흐름을 따라간다.
 * 각 단계는 앞 단계의 결과(티켓·기획서)를 이어 쓰므로 serial로 실행한다.
 */
import { expect, type Page, test } from "@playwright/test";

test.describe.configure({ mode: "serial" });

let page: Page;
const serverErrors: string[] = [];

const article = (text: string) => page.locator("article", { hasText: text });
const column = (name: string) => page.locator(".board section", { has: page.getByRole("heading", { name, exact: true }) });

async function actAs(label: "팀장 (팀장)" | "개발자 (개발자)" | "기획자 (기획자)") {
  await page.getByLabel("개발용 사용자 전환").selectOption({ label });
}
/** "기획서"는 탭이 아니라 티켓 화면 도구줄의 단추로 여는 창이다. 다른 탭으로 가려면 창을 먼저 닫는다 */
async function openTab(name: "티켓" | "기획서") {
  const specs = page.getByRole("dialog", { name: "기획서" });
  if (name === "기획서") {
    if (!(await specs.isVisible())) await page.getByRole("button", { name: "기획서", exact: true }).click();
    await expect(specs).toBeVisible();
    return;
  }
  if (await specs.isVisible()) await specs.getByRole("button", { name: "닫기" }).click();
  await page.getByRole("button", { name, exact: true }).click();
}

const DRAFT = {
  ticket: {
    title: "환불 사유 선택형",
    background: "문의 증가",
    acceptanceCriteria: ["5종 선택"],
    topics: ["결제>환불"],
    impact: ["front"],
    priority: "medium",
    children: [
      {
        title: "사유 선택 UI",
        background: "사본",
        acceptanceCriteria: ["표시"],
        topics: ["결제>환불"],
        impact: ["front"],
        priority: "low",
      },
    ],
  },
  questions: [],
};

test.beforeAll(async ({ browser }) => {
  page = await browser.newPage();
  // 5xx와 화면 오류는 어떤 단계에서 나도 실패로 본다. (일부러 보내는 4xx는 제외)
  page.on("response", (r) => r.status() >= 500 && serverErrors.push(`${r.status()} ${r.url()}`));
  page.on("pageerror", (e) => serverErrors.push(`pageerror: ${e.message}`));
  await page.goto("/");
  await expect(column("백로그")).toBeVisible();
});

test.afterAll(async () => {
  expect(serverErrors, "서버 오류나 화면 오류가 없어야 한다").toEqual([]);
  await page?.close();
});

test("팀장: 토픽을 골라 티켓을 만든다", async () => {
  await actAs("팀장 (팀장)");
  await page.getByLabel("토픽 필터").selectOption("결제");
  await page.getByPlaceholder("새 티켓 제목 (팀장)").fill("결제 화면 개편");
  await page.getByRole("button", { name: "추가" }).click();
  await expect(article("결제 화면 개편")).toContainText("결제");
  await page.getByLabel("토픽 필터").selectOption("");
});

test("개발자: 백로그에서 가져오고, 하위 티켓을 만들어 기획자에게 위임한다", async () => {
  await actAs("개발자 (개발자)");
  await article("결제 화면 개편").getByRole("button", { name: "가져오기" }).click();
  await expect(column("할당됨").locator("article", { hasText: "결제 화면 개편" })).toBeVisible();

  await page.getByRole("button", { name: "결제 화면 개편" }).click();
  const panel = page.getByRole("complementary", { name: "티켓 상세" });
  await panel.getByPlaceholder("하위 티켓 제목").fill("결제 완료 화면 프로토타입");
  await panel.getByRole("button", { name: "하위 추가" }).click();
  await expect(panel.locator(".children li")).toHaveCount(1);

  const delegate = panel.getByLabel(/위임$/);
  // 개발자는 기획자에게만 위임할 수 있다
  await expect(delegate.locator("option")).toHaveText(["위임할 기획자 선택", "기획자"]);
  await delegate.selectOption({ label: "기획자" });
  await expect(article("결제 완료 화면 프로토타입")).toContainText("기획자");
  await panel.getByRole("button", { name: "닫기" }).click();

  // 저장소가 연결되지 않은 프로젝트에서는 브랜치 버튼 대신 안내가 보인다
  await page.getByRole("button", { name: "결제 화면 개편" }).click();
  const p2 = page.getByRole("complementary", { name: "티켓 상세" });
  await expect(p2).toContainText("저장소(GitHub·GitLab·Azure DevOps·Bitbucket)가 연결되지 않았습니다");
  await expect(p2.getByRole("button", { name: "draft 브랜치 만들기" })).toHaveCount(0);
  await p2.getByRole("button", { name: "닫기" }).click();

  // 하위 티켓은 공용 백로그 수집 대상이 아니다
  await expect(article("결제 완료 화면 프로토타입").getByRole("button", { name: "가져오기" })).toHaveCount(0);
});

test("기획자: 위임받은 티켓을 진행해 리뷰로 넘기고, 완료는 할 수 없다", async () => {
  await actAs("기획자 (기획자)");
  await page.getByLabel("내 티켓만").check();
  await expect(page.locator("article")).toHaveCount(1);
  const mine = article("결제 완료 화면 프로토타입");
  await mine.getByRole("button", { name: "→ 진행 중" }).click();
  await expect(column("진행 중").locator("article")).toHaveCount(1);
  await mine.getByRole("button", { name: "→ 리뷰" }).click();
  await expect(column("리뷰").locator("article")).toHaveCount(1);
  await expect(mine.getByRole("button", { name: "→ 완료" })).toHaveCount(0);
  await expect(page.getByPlaceholder("새 티켓 제목 (팀장)")).toHaveCount(0);
});

test("기획자: 기획서를 내고, 잘못된 초안은 이유를 보고 고쳐서 올린다", async () => {
  await openTab("기획서");
  await page.getByLabel("제목", { exact: true }).fill("환불 사유 개편");
  await page.getByLabel("기획 내용", { exact: true }).fill("환불 사유를 선택형으로 바꾼다");
  await page.getByRole("button", { name: "제출", exact: true }).click();
  const spec = page.locator(".card", { hasText: "환불 사유 개편" });
  await expect(spec).toContainText("제출됨");

  await spec.getByText("수동 양식으로 티켓 초안 올리기").click();
  const json = spec.locator("details textarea");
  const error = page.locator("p.error");

  await json.fill('{"ticket": ');
  await spec.getByRole("button", { name: "초안 업로드" }).click();
  await expect(error).toContainText("JSON 형식이 올바르지 않습니다");
  await error.click();

  await json.fill(JSON.stringify({ ...DRAFT, ticket: { ...DRAFT.ticket, topics: ["배송"] } }));
  await spec.getByRole("button", { name: "초안 업로드" }).click();
  // 어디가 틀렸는지 한국어로: 위치와 쓸 수 있는 토픽
  await expect(error).toContainText("상위 티켓 · 토픽: «배송»은(는) 이 프로젝트에 없는 토픽입니다");
  await error.click();

  await json.fill(JSON.stringify(DRAFT));
  await spec.getByRole("button", { name: "초안 업로드" }).click();
  await expect(spec).toContainText("초안 검토 대기");
  await expect(spec.getByRole("button", { name: "승인 → 티켓 생성" })).toHaveCount(0);
});

test("기획자: 초안의 질문에 답하고, 팀장은 답을 보고, 다시 올리면 예전 초안은 대체된다", async () => {
  const spec = page.locator(".card", { hasText: "환불 사유 개편" });
  const Q1 = "부분 환불도 범위에 포함되나요?";
  const Q2 = "관리자 통계의 기간 단위는 무엇인가요?";
  await spec.locator("details textarea").fill(JSON.stringify({ ...DRAFT, questions: [Q1, Q2] }));
  await spec.getByRole("button", { name: "초안 업로드" }).click();
  await expect(spec.locator(".questions li")).toHaveCount(2);

  // 브라우저에는 스킬 실행이 없으니 '다시 만들기' 버튼도 없다
  await expect(spec.getByRole("button", { name: /다시 만들기/ })).toHaveCount(0);
  await spec.getByLabel("질문 1 답변").fill("포함하지 않는다");
  await spec.getByRole("button", { name: "답변 저장" }).click();
  await expect(spec.locator(".questions")).toContainText("저장됨");

  await actAs("팀장 (팀장)");
  await expect(spec.locator(".questions li").nth(0)).toContainText("포함하지 않는다");
  await expect(spec.locator(".questions li").nth(1)).toContainText("답변 없음");
  await expect(spec.getByLabel("질문 1 답변")).toHaveCount(0); // 팀장은 읽기만

  await actAs("기획자 (기획자)");
  await expect(spec.getByLabel("질문 1 답변")).toHaveValue("포함하지 않는다"); // 저장된 답이 다시 채워진다
  await spec.getByText("수동 양식으로 티켓 초안 올리기").click(); // 사용자를 바꾸면 접힌다
  await spec.locator("details textarea").fill(JSON.stringify(DRAFT));
  await spec.getByRole("button", { name: "초안 업로드" }).click();
  await expect(spec.locator(".draft")).toContainText("답변 반영본");
  await expect(spec.locator(".draft")).toContainText("이전 초안 2개: 새 초안으로 대체, 새 초안으로 대체");
  // 앞선 초안에서 받은 답은 새 초안 아래에서도 볼 수 있다
  await spec.getByText("앞선 초안에서 받은 답변 1개").click();
  await expect(spec.locator(".earlier-answers")).toContainText("부분 환불도 범위에 포함되나요? → 포함하지 않는다");
});

test("팀장: 사유를 적어 수정 요청하고, 기획자는 사유를 보고 다시 올린다", async () => {
  await actAs("팀장 (팀장)");
  const spec = page.locator(".card", { hasText: "환불 사유 개편" });
  await spec.getByRole("button", { name: "수정 요청" }).click();
  const send = spec.getByRole("button", { name: "수정 요청 보내기" });
  await expect(send).toBeDisabled(); // 사유 없이는 보낼 수 없다
  await spec.getByLabel("수정 요청 내용").fill("완료 조건에 관리자 통계 확인을 넣어 주세요");
  await send.click();
  await expect(spec.locator(".decision-note-view")).toContainText("관리자 통계 확인");

  await actAs("기획자 (기획자)");
  await expect(spec.locator(".decision-note-view")).toContainText("관리자 통계 확인");
  await spec.getByText("수동 양식으로 티켓 초안 올리기").click();
  await spec.locator("details textarea").fill(JSON.stringify(DRAFT));
  await spec.getByRole("button", { name: "초안 업로드" }).click();
  await expect(spec).toContainText("초안 검토 대기");
  await expect(spec.locator(".decision-note-view")).toHaveCount(0); // 새 초안은 아직 결정 전
});

test("팀장: 초안을 고쳐서 승인하면 티켓이 생기고 상위 토픽 필터에 함께 나온다", async () => {
  await actAs("팀장 (팀장)");
  const spec = page.locator(".card", { hasText: "환불 사유 개편" });
  await spec.getByRole("button", { name: "고쳐서 승인" }).click();
  const editor = spec.getByRole("form", { name: "초안 고치기" });
  await editor.getByLabel("상위 제목").fill("환불 사유 선택형 (팀장 수정)");
  // 실제 키 입력으로: 끝으로 가서 Enter, 다음 줄 입력 (입력 중에 빈 줄이 지워지면 안 된다)
  const ac = editor.getByLabel("상위 완료 조건");
  await ac.click();
  await ac.press("ControlOrMeta+End");
  await ac.press("Enter");
  await ac.pressSequentially("관리자 통계 확인 ");
  await expect(ac).toHaveValue("5종 선택\n관리자 통계 확인 ");
  await editor.getByRole("group", { name: "하위 1 영향 범위" }).getByLabel("서버").check();
  await editor.getByRole("button", { name: "고친 내용으로 승인" }).click();
  await expect(spec).toContainText("승인됨");
  await expect(spec).toContainText("팀장이 고쳐서 승인");

  await openTab("티켓");
  await page.getByLabel("토픽 필터").selectOption("결제");
  await expect(article("환불 사유 선택형")).toBeVisible(); // 결제>환불
  await expect(article("결제 화면 개편")).toBeVisible(); // 결제
  // 승인으로 생긴 하위 티켓에는 '가져오기'가 보이면 안 된다
  await expect(article("사유 선택 UI").getByRole("button", { name: "가져오기" })).toHaveCount(0);
  // 팀장이 고친 완료 조건이 티켓에 들어가고, 줄 끝 공백은 정리된다
  await page.getByRole("button", { name: "환불 사유 선택형 (팀장 수정)" }).click();
  const panel = page.getByRole("complementary", { name: "티켓 상세" });
  // 완료 조건 목록에서만 찾는다 (타임라인에도 같은 글이 나올 수 있다)
  await expect(panel.getByRole("list", { name: "완료 조건" }).locator("li", { hasText: "관리자 통계 확인" })).toHaveText("관리자 통계 확인");
  await panel.getByRole("button", { name: "닫기" }).click();
  await page.getByLabel("토픽 필터").selectOption("");
});

test("팀장: 진행 중인 티켓의 담당자를 바꿔도 상태가 유지된다", async () => {
  await page.getByRole("button", { name: "결제 화면 개편" }).click();
  const panel = page.getByRole("complementary", { name: "티켓 상세" });
  await panel.getByLabel("상태 변경").selectOption("in_progress");
  await expect(panel.locator(".panel-head")).toContainText("진행 중");
  await panel.getByLabel("담당자 지정").selectOption({ label: "팀장" });
  await expect(panel.locator(".events")).toContainText("→ 팀장");
  await expect(panel.locator(".panel-head")).toContainText("진행 중");
});

test("팀장: 설정에서 토픽을 추가하고, 쓰는 토픽은 지울 수 없다", async () => {
  await page.getByRole("button", { name: "설정", exact: true }).click();
  const card = page.getByRole("region", { name: "티켓 템플릿" });
  await expect(card).toContainText("버전 1");
  // 하위 토픽만 넣어도 상위 토픽이 함께 들어간다
  await card.getByLabel("새 토픽").fill("배송 > 반품");
  await card.getByRole("button", { name: "토픽 추가" }).click();
  await expect(card.locator(".topic-list")).toContainText("배송");
  await card.getByRole("button", { name: "템플릿 저장" }).click();
  await expect(card).toContainText("버전 2");

  // 티켓이 쓰는 '결제>환불'을 지우면 서버가 거부하고 몇 개가 쓰는지 알려 준다
  await card.getByRole("button", { name: "결제>환불 지우기" }).click();
  await card.getByRole("button", { name: "템플릿 저장" }).click();
  await expect(card.locator("p.error")).toContainText("결제>환불: 티켓");
  await card.getByRole("button", { name: "되돌리기" }).click();
  await expect(card.getByRole("button", { name: "템플릿 저장" })).toBeDisabled();

  // 보드 필터에 새 토픽이 보인다
  await openTab("티켓");
  await expect(page.getByLabel("토픽 필터").locator("option", { hasText: "배송>반품" })).toHaveCount(1);
});

test("개발자·기획자에게는 설정 탭이 없다", async () => {
  await actAs("개발자 (개발자)");
  await expect(page.getByRole("button", { name: "설정", exact: true })).toHaveCount(0);
  await actAs("기획자 (기획자)");
  await expect(page.getByRole("button", { name: "설정", exact: true })).toHaveCount(0);
});
