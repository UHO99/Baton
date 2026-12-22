import Ajv from "ajv";
import { describe, expect, it } from "vitest";
import {
  can,
  canViewLogs,
  draftBranchName,
  draftJsonSchemaFor,
  validateDraft,
  withParentTopics,
  type TicketTemplate,
} from "./index.js";

const template: TicketTemplate = {
  version: 1,
  topics: ["결제", "결제>환불", "회원"],
  maxChildren: 3,
  requireAcceptanceCriteria: true,
};

const valid = {
  ticket: {
    title: "환불 화면 개편",
    background: "환불 사유 입력이 불편하다는 문의 증가",
    acceptanceCriteria: ["사유를 선택형으로 입력할 수 있다"],
    topics: ["결제>환불"],
    impact: ["front", "back"],
    priority: "high",
    children: [
      {
        title: "환불 사유 선택 UI 프로토타입",
        background: "기획자 사본 작업",
        acceptanceCriteria: ["사유 5종 선택 가능"],
        topics: ["결제>환불"],
        impact: ["front"],
        priority: "medium",
      },
    ],
  },
  questions: ["부분 환불도 포함인가?"],
};

describe("권한", () => {
  it("운영 로그는 팀장만 볼 수 있다", () => {
    expect(canViewLogs("lead", "prod")).toBe(true);
    expect(canViewLogs("developer", "prod")).toBe(false);
    expect(canViewLogs("developer", "dev")).toBe(true);
    expect(canViewLogs("planner", "dev")).toBe(false);
  });
  it("기획자는 티켓을 만들거나 수집할 수 없다", () => {
    expect(can("planner", "ticket.create")).toBe(false);
    expect(can("planner", "ticket.claim")).toBe(false);
    expect(can("developer", "ticket.assignChildToPlanner")).toBe(true);
  });
});

describe("티켓 초안 검증", () => {
  it("양식에 맞는 초안은 통과한다", () => {
    const r = validateDraft(template, valid);
    expect(r.ok).toBe(true);
  });
  it("허용 목록 밖 토픽은 반려한다", () => {
    const bad = structuredClone(valid);
    bad.ticket.topics = ["배송"];
    const r = validateDraft(template, bad);
    expect(r.ok).toBe(false);
    if (!r.ok) {
      expect(r.errors[0]?.path).toBe("ticket.topics.0");
      // 사람이 읽는 위치와, 쓸 수 있는 토픽을 한국어로 알려 준다
      expect(r.errors[0]?.where).toBe("상위 티켓 · 토픽");
      expect(r.errors[0]?.message).toBe("«배송»은(는) 이 프로젝트에 없는 토픽입니다. 쓸 수 있는 토픽: 결제, 결제>환불, 회원");
    }
  });
  it("하위 티켓의 빠진 칸·잘못된 값도 어느 하위 티켓인지 한국어로 알려 준다", () => {
    const bad = structuredClone(valid) as any;
    bad.ticket.children = [{ ...valid.ticket, children: undefined }, { ...valid.ticket, background: undefined, impact: ["web"], priority: "p1" }];
    const r = validateDraft(template, bad);
    expect(r.ok).toBe(false);
    if (!r.ok) {
      const lines = r.errors.map((e) => `${e.where}: ${e.message}`);
      expect(lines).toContain("하위 티켓 2 · 배경: 빠졌습니다");
      expect(lines).toContain("하위 티켓 2 · 영향 범위: 영향 범위는 front·back·db 중에서 고릅니다 (받은 값: web)");
      expect(lines).toContain("하위 티켓 2 · 우선순위: 우선순위는 low·medium·high·urgent 중 하나입니다 (받은 값: p1)");
    }
    const many = structuredClone(valid) as any;
    many.ticket.children = Array.from({ length: 4 }, () => ({ ...valid.ticket, children: undefined }));
    const r2 = validateDraft(template, many);
    if (!r2.ok) expect(r2.errors.map((e) => `${e.where}: ${e.message}`)).toContain("상위 티켓 · 하위 티켓: 하위 티켓은 최대 3개입니다");
    else throw new Error("하위 티켓 수 초과가 통과함");
  });
  it("토픽 목록 다듬기: 공백을 지우고 빠진 상위 토픽을 채운다", () => {
    expect(withParentTopics([" 진료 > 예약 ", "진료>문진", "수납", "수납"])).toEqual(["진료", "진료>예약", "진료>문진", "수납"]);
  });
  it("수용 기준이 비어 있으면 반려한다", () => {
    const bad = structuredClone(valid);
    bad.ticket.acceptanceCriteria = [];
    expect(validateDraft(template, bad).ok).toBe(false);
  });
  it("하위 티켓 수 제한을 지킨다", () => {
    const bad = structuredClone(valid);
    bad.ticket.children = Array(4).fill(valid.ticket.children[0]);
    expect(validateDraft(template, bad).ok).toBe(false);
  });
  it("Claude Code 검증기(Ajv, draft-07 기본)가 스키마를 받아들이고 초안을 같은 기준으로 판정한다", () => {
    const ajv = new Ajv({ strict: false });
    const validate = ajv.compile(draftJsonSchemaFor(template));
    expect(validate(valid)).toBe(true);
    const bad = structuredClone(valid);
    bad.ticket.topics = ["배송"];
    expect(validate(bad)).toBe(false);
  });
  it("Claude --json-schema용 스키마에 토픽 목록이 들어간다", () => {
    const json = JSON.stringify(draftJsonSchemaFor(template));
    expect(json).toContain("결제>환불");
  });
});

describe("브랜치명", () => {
  it("티켓 키와 기획자명으로 만든다", () => {
    expect(draftBranchName("PRJ-124", "Kim_Min")).toBe("draft/PRJ-124-kim-min");
  });
});
