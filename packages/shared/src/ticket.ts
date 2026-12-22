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
  | { ok: false; errors: { path: string; message: string; where: string }[] };

/** 서버는 Claude를 부르지 않고 업로드된 JSON을 이 함수로 검증만 한다. */
export function validateDraft(template: TicketTemplate, input: unknown): DraftValidation {
  const result = draftSchemaFor(template).safeParse(input);
  if (result.success) return { ok: true, draft: result.data };
  return {
    ok: false,
    errors: result.error.issues.map((i) => ({
      path: i.path.join("."),
      where: draftWhere(i.path),
      message: draftIssueText(template, i, valueAt(input, i.path)),
    })),
  };
}

const DRAFT_FIELD: Record<string, string> = {
  title: "제목",
  background: "배경",
  acceptanceCriteria: "완료 조건",
  topics: "토픽",
  impact: "영향 범위",
  priority: "우선순위",
  children: "하위 티켓",
  questions: "질문",
};

/** ["ticket","children",1,"topics",0] → "하위 티켓 2 · 토픽" (사람이 읽는 위치) */
export function draftWhere(path: PropertyKey[]): string {
  const out: string[] = [];
  for (let i = 0; i < path.length; i++) {
    const k = path[i];
    if (k === "ticket") out.push("상위 티켓");
    else if (k === "children" && typeof path[i + 1] === "number") {
      out.splice(0, out.length, `하위 티켓 ${(path[i + 1] as number) + 1}`);
      i++;
    } else if (typeof k === "string") out.push(DRAFT_FIELD[k] ?? k);
  }
  return out.join(" · ") || "초안";
}

function valueAt(input: unknown, path: PropertyKey[]): unknown {
  let v: unknown = input;
  for (const k of path) v = v && typeof v === "object" ? (v as Record<PropertyKey, unknown>)[k] : undefined;
  return v;
}

/** zod 오류를 한국어로. 토픽이 틀리면 이 프로젝트에서 쓸 수 있는 토픽을 함께 알려 준다 */
function draftIssueText(template: TicketTemplate, issue: z.core.$ZodIssue, value: unknown): string {
  const field = [...issue.path].reverse().find((k): k is string => typeof k === "string");
  if (issue.code === "invalid_value") {
    if (field === "topics") return `«${String(value)}»은(는) 이 프로젝트에 없는 토픽입니다. 쓸 수 있는 토픽: ${template.topics.join(", ")}`;
    if (field === "impact") return `영향 범위는 ${ImpactArea.options.join("·")} 중에서 고릅니다 (받은 값: ${String(value)})`;
    if (field === "priority") return `우선순위는 ${Priority.options.join("·")} 중 하나입니다 (받은 값: ${String(value)})`;
    return `허용되지 않는 값입니다: ${String(value)}`;
  }
  if (issue.code === "invalid_type") return value === undefined ? "빠졌습니다" : "형식이 맞지 않습니다";
  if (issue.code === "too_small") {
    if (field === "topics" || field === "impact") return "하나 이상 고르세요";
    if (field === "acceptanceCriteria") return "하나 이상 적으세요 (이 프로젝트는 완료 조건이 필수입니다)";
    return "비어 있습니다";
  }
  if (issue.code === "too_big") {
    if (field === "children") return `하위 티켓은 최대 ${template.maxChildren}개입니다`;
    if (field === "title") return "120자까지입니다";
    return "너무 깁니다";
  }
  if (issue.code === "unrecognized_keys") return `모르는 항목: ${issue.keys.join(", ")}`;
  return issue.message;
}

/** 토픽 목록을 다듬는다: 앞뒤 공백·« > » 주변 공백을 지우고, 빠진 상위 토픽을 채우고, 중복을 뺀다 */
export function withParentTopics(topics: string[]): string[] {
  const out: string[] = [];
  for (const raw of topics) {
    const parts = raw.split(">").map((p) => p.trim());
    if (parts.some((p) => !p)) {
      out.push(raw.trim());
      continue;
    }
    for (let i = 1; i <= parts.length; i++) out.push(parts.slice(0, i).join(">"));
  }
  return [...new Set(out)];
}

/** 브랜치명 규칙: draft/<티켓키>-<기획자> (예: draft/PRJ-124-kim) */
export function draftBranchName(ticketKey: string, plannerHandle: string): string {
  const safe = plannerHandle.toLowerCase().replace(/[^a-z0-9-]/g, "-").replace(/-+/g, "-");
  return `draft/${ticketKey}-${safe}`.replace(/-$/, "");
}
