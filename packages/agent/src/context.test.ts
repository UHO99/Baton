/** AI 에게 주는 티켓 맥락: 기획서 원문·규칙이 들어가고, 없거나 볼 수 없을 때도 알맞게 */
import { describe, expect, it } from "vitest";
import { SPEC_CONTEXT_LIMIT, ticketContext, type Ticket } from "./index";

const t = { key: "PRJ-3", title: "환불 화면", status: "assigned", topics: [], branch: null, description: "", acceptanceCriteria: ["부분 환불 버튼"], parentId: null } as unknown as Ticket & { acceptanceCriteria: string[] };
const spec = { id: "s", hidden: false as const, title: "환불 개선 기획", body: "# 환불\n부분 환불을 지원한다", author: "기획자", createdAt: "2026-12-21T00:00:00Z" };

describe("ticketContext", () => {
  it("기획서 원문과 '원문이 기준' 규칙을 넣는다", () => {
    const c = ticketContext(t, { spec });
    expect(c).toContain("- 출처 기획서: 환불 개선 기획 (기획자)");
    expect(c).toContain("<spec>\n# 환불\n부분 환불을 지원한다\n</spec>");
    expect(c).toContain("기획서 원문이 기준이다");
    expect(c).not.toContain("하위 티켓입니다");
    expect(c).not.toMatch(/\n\n\n/);
    // 목록 사이에 빈 줄이 끼지 않는다
    expect(c).toMatch(/- 상태: 할당됨\n- 출처 기획서/);
  });

  it("하위 티켓이면 범위를 알려 주고, 너무 긴 원문은 자른다", () => {
    const c = ticketContext({ ...t, parentId: "p" } as typeof t, { spec: { ...spec, body: "가".repeat(SPEC_CONTEXT_LIMIT + 50) } });
    expect(c).toContain("이 티켓의 범위만");
    expect(c).toContain("길어서 여기까지");
    expect(c.length).toBeLessThan(SPEC_CONTEXT_LIMIT + 2000);
  });

  it("기획서가 없으면 예전과 같고, 볼 수 없으면 팀장에게 요청하라고 한다", () => {
    const plain = ticketContext(t);
    expect(plain).not.toContain("기획서");
    expect(ticketContext(t, { spec: { id: "s", hidden: true } })).toContain("볼 권한이 없습니다");
  });
});
