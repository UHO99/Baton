import { z } from "zod";

export const TICKET_STATUSES = [
  "backlog",
  "assigned",
  "in_progress",
  "review",
  "done",
  "on_hold",
  "cancelled",
] as const;
export const TicketStatus = z.enum(TICKET_STATUSES);
export type TicketStatus = z.infer<typeof TicketStatus>;

export const Priority = z.enum(["low", "medium", "high", "urgent"]);
export type Priority = z.infer<typeof Priority>;

export const ImpactArea = z.enum(["front", "back", "db"]);

/**
 * 팀장이 프로젝트별로 관리하는 티켓 템플릿.
 * 이 템플릿 하나로 (1) 서버 검증 (2) 수동 입력 폼 (3) Claude 스킬의 출력 스키마를 만든다.
 */
export const TicketTemplate = z.object({
  version: z.number().int().positive(),
  topics: z.array(z.string().min(1)).min(1),
  maxChildren: z.number().int().min(0).max(20).default(10),
  requireAcceptanceCriteria: z.boolean().default(true),
});
export type TicketTemplate = z.infer<typeof TicketTemplate>;

/** 팀장이 템플릿을 고칠 때 보내는 값. version은 서버가 올린다. */
export const TicketTemplateInput = z.object({
  topics: z.array(z.string().trim().min(1).max(60)).min(1).max(100),
  maxChildren: z.number().int().min(0).max(20),
  requireAcceptanceCriteria: z.boolean(),
});
export type TicketTemplateInput = z.infer<typeof TicketTemplateInput>;

/**
 * 토픽 목록 점검. 중복과, 상위 토픽 없이 하위 토픽만 있는 경우를 찾는다.
 * ("결제>환불"이 있으면 "결제"도 있어야 상위 토픽 필터가 하위까지 묶어 보여 줄 수 있다)
 */
export function topicProblems(topics: string[]): string[] {
  const problems: string[] = [];
  const set = new Set<string>();
  for (const t of topics) {
    if (set.has(t)) problems.push(`중복된 토픽: ${t}`);
    set.add(t);
    if (t.split(">").some((part) => !part.trim())) problems.push(`'>' 앞뒤가 비어 있는 토픽: ${t}`);
  }
  for (const t of set) {
    const parts = t.split(">");
    for (let i = 1; i < parts.length; i++) {
      const parent = parts.slice(0, i).join(">");
      if (!set.has(parent)) problems.push(`'${t}'의 상위 토픽 '${parent}'이(가) 목록에 없습니다`);
    }
  }
  return [...new Set(problems)];
}

/** 스킬(또는 수동 폼)이 만들어 업로드하는 티켓 초안 */
export function draftSchemaFor(template: TicketTemplate) {
  const topic = z.enum(template.topics as [string, ...string[]]);
  const criteria = template.requireAcceptanceCriteria
    ? z.array(z.string().min(1)).min(1)
    : z.array(z.string().min(1));

  const childTicket = z.object({
    title: z.string().min(1).max(120),
    background: z.string().min(1),
    acceptanceCriteria: criteria,
    topics: z.array(topic).min(1),
    impact: z.array(ImpactArea).min(1),
    priority: Priority,
  });

  const rootTicket = childTicket.extend({
    children: z.array(childTicket).max(template.maxChildren).default([]),
  });

  return z.object({
    ticket: rootTicket,
    /** 기획서에서 빠진 정보. 팀장 검토 화면에 표시한다. */
    questions: z.array(z.string()).default([]),
  });
}
export type TicketDraft = z.infer<ReturnType<typeof draftSchemaFor>>;

/**
 * Claude Code `--json-schema`에 넘길 JSON Schema.
 * Claude Code의 검증기는 draft-07 기준이라 2020-12 표시($schema)가 붙으면 스키마 자체를 거부한다.
 * 그래서 draft-07로 만들고 $schema 표시는 뺀다. (Claude Code 2.1.288에서 실제로 거부된 문제)
 */
export function draftJsonSchemaFor(template: TicketTemplate): Record<string, unknown> {
  const schema = z.toJSONSchema(draftSchemaFor(template), { io: "input", target: "draft-7" }) as Record<string, unknown>;
  delete schema.$schema;
  return schema;
}

/**
 * 초안의 questions에 기획서 작성자가 단 답변. 다음 스킬 실행 때 기획서와 함께 넘겨
 * 답이 나온 내용은 초안에 반영하고 같은 질문은 다시 묻지 않게 한다.
 */
export const DraftAnswer = z.object({
  question: z.string().min(1),
  answer: z.string().trim().max(2000),
});
export type DraftAnswer = z.infer<typeof DraftAnswer>;
export const DraftAnswers = z.array(DraftAnswer).max(30);

export type DraftValidation =
  | { ok: true; draft: TicketDraft }
  | { ok: false; errors: { path: string; message: string }[] };

/** 서버는 Claude를 부르지 않고 업로드된 JSON을 이 함수로 검증만 한다. */
export function validateDraft(template: TicketTemplate, input: unknown): DraftValidation {
  const result = draftSchemaFor(template).safeParse(input);
  if (result.success) return { ok: true, draft: result.data };
  return {
    ok: false,
    errors: result.error.issues.map((i) => ({
      path: i.path.join("."),
      message: i.message,
    })),
  };
}

/** 브랜치명 규칙: draft/<티켓키>-<기획자> (예: draft/PRJ-124-kim) */
export function draftBranchName(ticketKey: string, plannerHandle: string): string {
  const safe = plannerHandle.toLowerCase().replace(/[^a-z0-9-]/g, "-").replace(/-+/g, "-");
  return `draft/${ticketKey}-${safe}`.replace(/-$/, "");
}
