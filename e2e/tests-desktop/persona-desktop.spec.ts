/**
 * 데스크톱(Electron) 페르소나 QA.
 * 실제 데스크톱 앱을 띄워 팀장 → 개발자 → 기획자 → 팀장 흐름을 따라가고,
 * 기획자 단계에서는 이 PC의 Claude Code로 "기획서 → 티켓 초안" 스킬을 실제로 실행한다.
 * 단계마다 화면을 e2e/desktop-qa/ 에 저장하고, 결과 요약을 desktop-qa/summary.json 에 남긴다.
 *
 * QA_SKIP_SKILL=1 이면 실제 스킬 실행을 건너뛰고 수동 양식으로 대신한다. (Claude 계정이 없는 CI 등)
 */
import { mkdirSync, mkdtempSync, readdirSync, rmSync, writeFileSync } from "node:fs";
import { createRequire } from "node:module";
import { tmpdir } from "node:os";
import { dirname, join, resolve } from "node:path";
import { fileURLToPath } from "node:url";
import { _electron as electron, type ElectronApplication, expect, type Page, test } from "@playwright/test";

test.describe.configure({ mode: "serial" });

const here = dirname(fileURLToPath(import.meta.url));
const repo = resolve(here, "..", "..");
const desktopDir = join(repo, "apps", "desktop");
const outDir = join(repo, "e2e", "desktop-qa");
mkdirSync(outDir, { recursive: true });
// 지난 실행의 화면이 섞이지 않게 비운다.
for (const f of readdirSync(outDir)) if (f.endsWith(".png") || f === "summary.json") rmSync(join(outDir, f));

const summary: { step: string; ok: boolean; note?: string; shot?: string }[] = [];
let app: ElectronApplication;
let page: Page;
let shotNo = 0;

async function record(step: string, fn: () => Promise<string | void>) {
  const shot = `${String(++shotNo).padStart(2, "0")}-${step.replace(/[^\p{L}\p{N}]+/gu, "-").slice(0, 40)}.png`;
  try {
    const note = (await fn()) ?? undefined;
    // 화면 저장은 기록용이다. Windows에서 창이 가려지면 캡처가 늦어질 수 있어, 실패해도 단계 결과로 치지 않는다.
    const saved = await page
      .screenshot({ path: join(outDir, shot), timeout: 15_000 })
      .then(() => true)
      .catch(() => false);
    summary.push({ step, ok: true, note: saved ? note : `${note ?? ""} (화면 저장 실패)`.trim(), shot: saved ? shot : undefined });
  } catch (e) {
    await page.screenshot({ path: join(outDir, shot), timeout: 15_000 }).catch(() => {});
    summary.push({ step, ok: false, note: (e as Error).message.split("\n").slice(0, 6).join(" "), shot });
    throw e;
  }
}

const article = (text: string) => page.locator("article", { hasText: text });
const column = (name: string) =>
  page.locator(".board section", { has: page.getByRole("heading", { name, exact: true }) });
async function actAs(label: "팀장 (팀장)" | "개발자 (개발자)" | "기획자 (기획자)") {
  await page.getByLabel("개발용 사용자 전환").selectOption({ label });
}
async function openTab(name: "티켓" | "기획서") {
  // 기획서는 창(dialog)으로 열린다: 티켓으로 돌아갈 때는 그 창을 닫는다
  const specs = page.getByRole("dialog", { name: "기획서" });
  if (name === "티켓") {
    if (await specs.isVisible()) await specs.getByRole("button", { name: "닫기" }).click();
    await expect(specs).toHaveCount(0);
  }
  if (!(await specs.isVisible())) await page.getByRole("button", { name, exact: true }).click();
}

test.beforeAll(async () => {
  const electronPath = createRequire(join(desktopDir, "package.json"))("electron") as unknown as string;
  app = await electron.launch({
    executablePath: electronPath,
    // 켜 둔 데스크톱 앱과 설정 폴더(userData)를 나누어 쓴다
    args: [`--user-data-dir=${mkdtempSync(join(tmpdir(), "cp-desktop-e2e-"))}`, desktopDir],
    env: {
      ...process.env,
      CP_WEB_URL: "http://localhost:5174",
      CP_API_URL: "http://localhost:4100",
    } as Record<string, string>,
  });
  page = await app.firstWindow();
  await page.setViewportSize({ width: 1400, height: 860 }).catch(() => {});
});

test.afterAll(async () => {
  writeFileSync(join(outDir, "summary.json"), JSON.stringify({ at: new Date().toISOString(), summary }, null, 2));
  await app?.close();
});

test("앱 시작: 보드가 뜨고 데스크톱 기능(로컬 에이전트)이 연결된다", async () => {
  await record("앱 시작", async () => {
    await expect(column("백로그")).toBeVisible({ timeout: 30_000 });
    expect(await page.evaluate(() => !!(window as unknown as { cp?: unknown }).cp)).toBe(true);
    // 환경 점검 배너: git·claude가 없으면 빨간 오류, docker만 문제면 노란 안내
    await page.waitForTimeout(1500);
    const banner = page.locator('[role="status"]');
    return (await banner.count()) ? `환경 안내: ${(await banner.innerText()).replace(/\n/g, " / ")}` : "환경 점검 이상 없음";
  });
});

test("팀장: 토픽을 골라 티켓을 만든다", async () => {
  await record("팀장 티켓 생성", async () => {
    await actAs("팀장 (팀장)");
    await page.getByLabel("토픽 필터").selectOption("결제");
    await page.getByLabel("새 티켓 제목", { exact: true }).fill("결제 화면 개편");
    await page.getByRole("button", { name: "추가" }).click();
    await expect(article("결제 화면 개편")).toContainText("결제");
    await page.getByLabel("토픽 필터").selectOption("");
  });
});

test("개발자: 가져오고, 하위 티켓을 만들어 기획자에게 위임한다", async () => {
  await record("개발자 수집과 위임", async () => {
    await actAs("개발자 (개발자)");
    await article("결제 화면 개편").getByRole("button", { name: "가져오기" }).click();
    await expect(column("할당됨").locator("article", { hasText: "결제 화면 개편" })).toBeVisible();
    await page.getByRole("button", { name: "결제 화면 개편" }).click();
    const panel = page.getByRole("complementary", { name: "티켓 상세" });
    await panel.getByPlaceholder("하위 티켓 제목").fill("결제 완료 화면 프로토타입");
    await panel.getByRole("button", { name: "하위 추가" }).click();
    await expect(panel.locator(".children li")).toHaveCount(1);
    await panel.getByLabel(/위임$/).selectOption({ label: "기획자" });
    await expect(article("결제 완료 화면 프로토타입")).toContainText("기획자");
  });
  await page.getByRole("complementary", { name: "티켓 상세" }).getByRole("button", { name: "닫기" }).click();
});

test("기획자: 위임받은 티켓을 리뷰까지 올린다", async () => {
  await record("기획자 진행과 리뷰", async () => {
    await actAs("기획자 (기획자)");
    await page.getByLabel("내 티켓만").check();
    const mine = article("결제 완료 화면 프로토타입");
    await mine.getByRole("button", { name: "→ 진행 중" }).click();
    await expect(column("진행 중").locator("article")).toHaveCount(1);
    await mine.getByRole("button", { name: "→ 리뷰" }).click();
    await expect(column("리뷰").locator("article")).toHaveCount(1);
    await expect(mine.getByRole("button", { name: "→ 완료" })).toHaveCount(0);
  });
  await page.getByLabel("내 티켓만").uncheck();
});

const SPEC_TITLE = "환불 사유 선택형 개편";
const SPEC_BODY = [
  "현재 환불 요청 시 사유를 자유 입력으로 받고 있어 고객센터가 사유별 통계를 내기 어렵다.",
  "환불 화면에서 사유를 '단순 변심, 상품 불량, 배송 지연, 오배송, 기타' 5가지 중에서 고르게 바꾼다.",
  "'기타'를 고르면 100자 이내로 직접 입력할 수 있다.",
  "관리자 화면에서는 기간별로 사유 비율을 볼 수 있어야 한다.",
  "디자인 시안은 기획자가 사본 환경에서 프로토타입으로 먼저 만든다.",
].join("\n");

let draftTitle = "";
/** 6단계에서 답한 질문. 7단계에서 다시 나오면 안 된다. */
let answeredQuestion = "";

test("기획자: 기획서를 내고 Claude 스킬로 티켓 초안을 만든다", async () => {
  await record("기획자 스킬 변환", async () => {
    await openTab("기획서");
    await page.getByLabel("제목", { exact: true }).fill(SPEC_TITLE);
    await page.getByLabel("기획 내용", { exact: true }).fill(SPEC_BODY);
    await page.getByRole("button", { name: "제출", exact: true }).click();
    const spec = page.locator(".card", { hasText: SPEC_TITLE });
    await expect(spec).toContainText("제출됨");

    if (process.env.QA_SKIP_SKILL === "1") {
      await spec.getByText("수동 양식으로 티켓 초안 올리기").click();
      await spec.locator("details textarea").fill(
        JSON.stringify({
          ticket: {
            title: "환불 사유를 선택형으로 변경",
            background: "사유별 통계 필요",
            acceptanceCriteria: ["사유 5종 선택"],
            topics: ["결제>환불"],
            impact: ["front", "back"],
            priority: "medium",
            children: [],
          },
          questions: [],
        }),
      );
      await spec.getByRole("button", { name: "초안 업로드" }).click();
    } else {
      const started = Date.now();
      await spec.getByRole("button", { name: "Claude 스킬로 티켓 초안 만들기" }).click();
      await expect(spec.getByRole("button", { name: "Claude 스킬 실행 중…" })).toBeVisible();
      // 성공(초안 검토 대기) 또는 실패(오류 배너) 중 먼저 오는 쪽을 기다린다.
      await page.waitForFunction(
        (title) => {
          const card = [...document.querySelectorAll(".card")].find((c) => c.textContent?.includes(title));
          return card?.textContent?.includes("초안 검토 대기") || document.querySelector("p.error");
        },
        SPEC_TITLE,
        { timeout: 240_000 },
      );
      const error = page.locator("p.error");
      if (await error.count()) throw new Error(`스킬 실행 실패: ${await error.innerText()}`);
      const secs = Math.round((Date.now() - started) / 1000);
      await expect(spec).toContainText("초안 검토 대기");
      draftTitle = (await spec.locator(".draft").innerText()).split("\n")[0]!.replace(/^초안:\s*/, "");
      return `스킬 변환 ${secs}초. ${(await spec.locator(".draft").innerText()).replace(/\n/g, " / ")}`;
    }
    await expect(spec).toContainText("초안 검토 대기");
    draftTitle = "환불 사유를 선택형으로 변경";
    return "수동 양식으로 대체 (QA_SKIP_SKILL=1)";
  });
});

/** 지금 기획서 카드에 표시된 "이전 초안 N개"의 N (없으면 0) */
async function olderDraftCount(): Promise<number> {
  const text = await page.locator(".card", { hasText: SPEC_TITLE }).innerText();
  return Number(/이전 초안 (\d+)개/.exec(text)?.[1] ?? 0);
}

/**
 * 스킬로 다시 만들기가 끝날 때까지 기다린다. 새 초안이 올라오면 "이전 초안 N개"가 하나 는다.
 * (화면 글자가 바뀌었는지로 판단하면 답변 저장 같은 중간 변화에 속는다)
 */
async function waitForSkill(olderBefore: number) {
  await page.waitForFunction(
    ([title, want]) => {
      const card = [...document.querySelectorAll(".card")].find((c) => c.textContent?.includes(title as string));
      const text = card?.textContent ?? "";
      return text.includes(`이전 초안 ${want}개`) || document.querySelector("p.error");
    },
    [SPEC_TITLE, olderBefore + 1] as const,
    { timeout: 240_000 },
  );
  const error = page.locator("p.error");
  if (await error.count()) throw new Error(`스킬 실행 실패: ${await error.innerText()}`);
}

test("기획자: 질문에 답하고 답변을 반영해 초안을 다시 만든다", async () => {
  await record("기획자 답변 반영 재생성", async () => {
    const spec = page.locator(".card", { hasText: SPEC_TITLE });
    const draft = spec.locator(".draft");
    const ANSWER1 = "이번 범위에서는 하지 않는다. 다음 단계에서 따로 기획한다.";

    if (process.env.QA_SKIP_SKILL === "1") {
      // 스킬 없이: 질문이 있는 초안을 수동으로 올리고, 답한 뒤 다시 올린다.
      const base = JSON.parse(await spec.locator("details textarea").inputValue()) as Record<string, unknown>;
      await spec.locator("details textarea").fill(JSON.stringify({ ...base, questions: ["부분 환불도 포함되나요?"] }));
      await spec.getByRole("button", { name: "초안 업로드" }).click();
      await spec.getByLabel("질문 1 답변").fill(ANSWER1);
      await spec.getByRole("button", { name: "답변 저장" }).click();
      await expect(spec.locator(".questions")).toContainText("저장됨");
      await spec.locator("details textarea").fill(JSON.stringify({ ...base, questions: [] }));
      await spec.getByRole("button", { name: "초안 업로드" }).click();
      await expect(draft).toContainText("답변 반영본");
      return "수동 양식으로 대체 (QA_SKIP_SKILL=1)";
    }

    const items = spec.locator(".questions li");
    const n = await items.count();
    if (n === 0) return "스킬 초안에 질문이 없어 재생성 단계를 건너뜀";
    const olderBefore = await olderDraftCount();
    const allBefore = (await spec.locator(".questions li span").allInnerTexts()).map((t) => t.trim());
    const q1 = (await items.nth(0).locator("span").innerText()).trim();
    answeredQuestion = q1;
    await spec.getByLabel("질문 1 답변").fill(ANSWER1);
    let q2 = "";
    if (n > 1) {
      // '미정' 답은 질문이 다시 남아야 한다 (SKILL.md 규칙 9)
      q2 = (await items.nth(1).locator("span").innerText()).trim();
      await spec.getByLabel("질문 2 답변").fill("미정");
    }
    const started = Date.now();
    await spec.getByRole("button", { name: /반영해서 초안 다시 만들기/ }).click();
    await expect(spec.getByRole("button", { name: "답변 반영해서 다시 만드는 중…" })).toBeVisible();
    await waitForSkill(olderBefore);
    const secs = Math.round((Date.now() - started) / 1000);
    await expect(draft).toContainText("답변 반영본");
    await expect(draft).toContainText("이전 초안 1개: 새 초안으로 대체");
    draftTitle = (await draft.innerText()).split("\n")[0]!.replace(/^초안:\s*/, "");

    const newQs = (await spec.locator(".questions li span").allInnerTexts()).map((t) => t.trim());
    return [
      `재생성 ${secs}초. 질문 ${n}개 → ${newQs.length}개`,
      `답한 질문 재등장: ${newQs.includes(q1) ? "예(확인 필요)" : "아니요"}`,
      q2 ? `'미정' 질문 유지: ${newQs.some((q) => q === q2) ? "그대로" : "문구 변경 또는 제외(확인 필요)"}` : "",
      allBefore.length > 2 ? `답 안 한 질문 ${allBefore.length - 2}개 중 문구 그대로 남은 것 ${allBefore.slice(2).filter((q) => newQs.includes(q)).length}개` : "",
      `새 초안: ${draftTitle}`,
      `새 질문: ${newQs.join(" / ") || "없음"}`,
    ]
      .filter(Boolean)
      .join(" · ");
  });
});

test("팀장: 사유를 적어 수정 요청하고, 기획자는 그 의견을 반영해 다시 만든다", async () => {
  await record("팀장 수정 요청 반영 재생성", async () => {
    const NOTE = "하위 티켓에 '관리자 통계 화면' 작업이 따로 있어야 합니다. 완료 조건에 기간 선택을 넣어 주세요.";
    await actAs("팀장 (팀장)");
    const spec = page.locator(".card", { hasText: SPEC_TITLE });
    await spec.getByRole("button", { name: "수정 요청" }).click();
    await spec.getByLabel("수정 요청 내용").fill(NOTE);
    await spec.getByRole("button", { name: "수정 요청 보내기" }).click();
    await expect(spec.locator(".decision-note-view")).toContainText("관리자 통계 화면");

    await actAs("기획자 (기획자)");
    const draft = spec.locator(".draft");
    await expect(draft.locator(".decision-note-view")).toContainText("관리자 통계 화면");
    if (process.env.QA_SKIP_SKILL === "1") {
      // 사용자를 바꾸면 수동 양식이 접힌다
      await spec.getByText("수동 양식으로 티켓 초안 올리기").click();
      // 사용자를 바꾸면 화면이 새로 그려져 양식 칸이 예시로 돌아가므로 내용을 직접 넣는다.
      await spec.locator("details textarea").fill(
        JSON.stringify({
          ticket: {
            title: "환불 사유를 선택형으로 변경",
            background: "사유별 통계 필요",
            acceptanceCriteria: ["사유 5종 선택", "관리자 화면에서 기간 선택"],
            topics: ["결제>환불"],
            impact: ["front", "back"],
            priority: "medium",
            children: [],
          },
          questions: [],
        }),
      );
      await spec.getByRole("button", { name: "초안 업로드" }).click();
      await expect(draft).toContainText("답변 반영본");
      return "수정 요청 사유 표시 확인, 수동 양식으로 다시 올림 (QA_SKIP_SKILL=1)";
    }

    const olderBefore = await olderDraftCount();
    const started = Date.now();
    await spec.getByRole("button", { name: /팀장 의견 반영해서 초안 다시 만들기/ }).click();
    await waitForSkill(olderBefore);
    const secs = Math.round((Date.now() - started) / 1000);
    await expect(draft).toContainText("답변 반영본");
    draftTitle = (await draft.innerText()).split("\n")[0]!.replace(/^초안:\s*/, "");
    const qs = (await spec.locator(".questions li span").allInnerTexts()).map((t) => t.trim());
    const again = answeredQuestion && qs.includes(answeredQuestion);
    expect(again, `6단계에서 답한 질문이 다시 나왔다: ${answeredQuestion}`).toBeFalsy();
    return `재생성 ${secs}초 · 6단계에서 답한 질문 재등장: 아니요 · 질문 ${qs.length}개 · 새 초안: ${draftTitle}`;
  });
});

test("팀장: 초안을 승인하면 상위·하위 티켓이 생성된다", async () => {
  await record("팀장 승인", async () => {
    await actAs("팀장 (팀장)");
    const spec = page.locator(".card", { hasText: SPEC_TITLE });
    await spec.getByRole("button", { name: "승인 → 티켓 생성" }).click();
    await expect(spec).toContainText("승인됨");
    await openTab("티켓");
    const root = draftTitle.replace(/\s*\(하위 \d+개.*$/, "").trim();
    await expect(page.locator("article", { hasText: root }).first()).toBeVisible();
    // 승인으로 생긴 하위 티켓에는 '가져오기'가 보이면 안 된다 (Windows QA에서 발견된 문제)
    await expect(page.locator("article", { hasText: "· 하위" }).getByRole("button", { name: "가져오기" })).toHaveCount(0);
    const created = await page.locator("article").allInnerTexts();
    return `보드의 티켓 ${created.length}개: ${created.map((t) => t.split("\n").slice(0, 2).join(" ")).join(" | ")}`;
  });
});

test("팀장: 설정 화면에서 티켓 템플릿을 본다", async () => {
  await record("팀장 템플릿 설정", async () => {
    await page.getByRole("button", { name: "설정", exact: true }).click();
    await page.getByRole("tab", { name: "일반" }).click();
    const card = page.getByRole("region", { name: "티켓 템플릿" });
    await expect(card).toContainText("버전");
    const topics = await card.locator(".topic-list li").count();
    return `토픽 ${topics}개`;
  });
});
