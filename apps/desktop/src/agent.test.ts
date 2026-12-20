import { describe, expect, it } from "vitest";
import { buildClaudeArgs, cleanCliError, extractDraft, failureReason, regenerationInput } from "./agent";

describe("Claude Code 결과 해석", () => {
  it("structured_output을 우선 사용한다", () => {
    const r = extractDraft(JSON.stringify({ structured_output: { ticket: { title: "a" } }, total_cost_usd: 0.01 }));
    expect(r.output).toEqual({ ticket: { title: "a" } });
  });
  it("없으면 result의 JSON 텍스트(코드 블록 포함)를 해석한다", () => {
    const r = extractDraft(JSON.stringify({ result: '```json\n{"ticket":{"title":"b"}}\n```' }));
    expect(r.output).toEqual({ ticket: { title: "b" } });
  });
  it("오류 결과는 예외로 던진다", () => {
    expect(() => extractDraft(JSON.stringify({ is_error: true, result: "limit" }))).toThrow("limit");
  });
});

describe("실행 인자", () => {
  it("JSON 스키마, 스킬 파일, 승인 거부 모드를 넘기고 bare 모드는 쓰지 않는다", () => {
    const args = buildClaudeArgs({ specTitle: "t", specBody: "b", jsonSchema: { type: "object" }, skillFile: "/s/SKILL.md" });
    expect(args).not.toContain("--bare"); // bare는 구독 로그인을 쓰지 않는다
    expect(args[args.indexOf("--json-schema") + 1]).toBe('{"type":"object"}');
    expect(args[args.indexOf("--append-system-prompt-file") + 1]).toBe("/s/SKILL.md");
    expect(args[args.indexOf("--permission-mode") + 1]).toBe("dontAsk");
  });
});

describe("질문 답변 반영", () => {
  const base = { specTitle: "t", specBody: "본문", jsonSchema: {}, skillFile: "/s" };
  it("답변이 있으면 기획서 아래 '질문과 답변' 절로 붙인다 (빈 답은 뺀다)", () => {
    const prompt = buildClaudeArgs({
      ...base,
      answers: [
        { question: "부분 환불 포함?", answer: " 포함하지 않는다 " },
        { question: "기간 단위?", answer: "  " },
      ],
    })[1]!;
    expect(prompt).toContain("## 질문과 답변");
    expect(prompt).toContain("- 질문: 부분 환불 포함?\n  답변: 포함하지 않는다");
    expect(prompt).not.toContain("기간 단위?");
    expect(prompt.indexOf("본문")).toBeLessThan(prompt.indexOf("## 질문과 답변"));
  });
  it("답하지 않은 질문도 함께 넘겨 근거 없이 사라지지 않게 한다", () => {
    const prompt = buildClaudeArgs({
      ...base,
      answers: [{ question: "A?", answer: "예" }],
      openQuestions: ["A?", "B?", "C?"],
    })[1]!;
    expect(prompt).toContain("## 아직 답하지 않은 질문");
    expect(prompt).toContain("- B?\n- C?");
    expect(prompt.split("A?").length - 1).toBe(1); // 답한 질문은 미답변 목록에 또 넣지 않는다
  });
  it("팀장 수정 요청이 있으면 기획서 다음에 붙인다", () => {
    const prompt = buildClaudeArgs({ ...base, leadNote: " 하위 티켓을 화면 단위로 나눠 주세요 " })[1]!;
    expect(prompt).toContain("## 팀장 수정 요청");
    expect(prompt).toContain("\n하위 티켓을 화면 단위로 나눠 주세요");
    expect(prompt.indexOf("본문")).toBeLessThan(prompt.indexOf("## 팀장 수정 요청"));
  });
  it("답변이 없으면 처음 실행과 같은 프롬프트다", () => {
    expect(buildClaudeArgs({ ...base, answers: [] })[1]).toBe(buildClaudeArgs(base)[1]);
    expect(buildClaudeArgs(base)[1]).not.toContain("질문과 답변");
  });
});

describe("환경 점검", () => {
  it("docker·git·claude 세 항목을 모두 돌려준다", async () => {
    const { checkEnvironment } = await import("./agent");
    const r = await checkEnvironment();
    expect(r.map((t) => t.name)).toEqual(["docker", "git", "claude"]);
    // docker는 없거나 꺼져 있어도 경고일 뿐 작업을 막지 않는다
    const docker = r[0]!;
    if (!docker.ok) expect(docker.severity).toBe("warning");
  });
});

describe("오류 문구 정리", () => {
  it("색상 코드와 stdin 경고를 걷어 낸다", () => {
    const raw =
      "\u001b[33mWarning: no stdin data received in 3s, proceeding without it.\u001b[39m\n" +
      "\u001b[31mError: --json-schema is not a valid JSON Schema\u001b[39m";
    expect(cleanCliError(raw)).toBe("Error: --json-schema is not a valid JSON Schema");
  });
});

describe("실패 원인", () => {
  it("종료 코드가 0이 아니면 stdout JSON의 result에서 원인을 꺼낸다", () => {
    const out = JSON.stringify({ type: "result", subtype: "success", is_error: true, result: "Rate limited", usage: {} });
    expect(failureReason(out, "")).toBe("Rate limited");
  });
  it("로그인 만료는 다시 로그인하라는 한글 안내로 바꾼다 (Windows PC에서 실제로 난 오류)", () => {
    const out = JSON.stringify({
      is_error: true,
      subtype: "success",
      result: "Failed to authenticate: OAuth session expired and could not be refreshed",
    });
    expect(failureReason(out, "")).toMatch(/^Claude Code 로그인이 만료되었거나.*\/login/);
  });
  it("JSON이 아니면 stderr를 쓴다", () => {
    expect(failureReason("", "boom")).toBe("boom");
  });
});

describe("다시 만들기 입력 모으기", () => {
  const d = (id: string, basedOn: string | null, questions: string[], answers: [string, string][] = [], decision: string | null = null, note: string | null = null) => ({
    id,
    basedOnDraftId: basedOn,
    outputJson: { questions },
    answers: answers.map(([question, answer]) => ({ question, answer })),
    decision,
    decisionNote: note,
  });

  it("앞선 초안에서 답한 내용도 함께 넘긴다 (여러 번 다시 만들어도 빠지지 않게)", () => {
    const drafts = [
      d("3", "2", ["B?", "C?", "A?"], [], "changes_requested", "통계 화면을 따로"),
      d("2", "1", ["B?", "C?"], [["B?", "미정"]], "superseded"),
      d("1", null, ["A?", "B?"], [["A?", "범위 밖"], ["B?", "옛 답"]], "superseded"),
    ];
    const r = regenerationInput(drafts, "3");
    expect(r.answers).toEqual([
      { question: "B?", answer: "미정" }, // 최근 답이 이긴다
      { question: "A?", answer: "범위 밖" },
    ]);
    expect(r.openQuestions).toEqual(["C?"]); // 앞서 답한 A?는 다시 묻지 않는다
    expect(r.leadNote).toBe("통계 화면을 따로");
  });

  it("팀장 의견은 수정 요청·반려된 기준 초안의 것만 쓴다", () => {
    expect(regenerationInput([d("1", null, [], [], "superseded", "x")], "1").leadNote).toBeUndefined();
  });

  it("빈 답은 답으로 치지 않고, 기준 초안이 없으면 오류", () => {
    expect(regenerationInput([d("1", null, ["A?"], [["A?", "  "]])], "1").openQuestions).toEqual(["A?"]);
    expect(() => regenerationInput([], "x")).toThrow("기준 초안");
  });

  it("초안 연결이 잘못 순환해도 멈춘다", () => {
    const r = regenerationInput([d("1", "2", [], [["A?", "a"]]), d("2", "1", [], [["B?", "b"]])], "1");
    expect(r.answers).toHaveLength(2);
  });
});
