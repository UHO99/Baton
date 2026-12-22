import { and, desc, eq, isNull, ne, sql } from "drizzle-orm";
import {
  type DraftAnswer,
  draftJsonSchemaFor,
  topicProblems,
  type TicketDraft,
  type TicketTemplate,
  type TicketTemplateInput,
  validateDraft,
} from "@cp/shared";
import type { Db } from "../db/client.js";
import { memberships, projects, specDrafts, specNotices, specs, tickets } from "../db/schema.js";
import { type Actor, require } from "./access.js";
import { assertId, conflict, forbidden, invalid, notFound } from "./errors.js";
import type { Ticket, TicketsService } from "./tickets.service.js";

export type Spec = typeof specs.$inferSelect;
export type SpecDraft = typeof specDrafts.$inferSelect;

/**
 * 기획서 → 티켓 초안 → 팀장 승인 흐름.
 * 서버는 Claude를 호출하지 않는다. 초안은 제출자 PC의 Claude Code 스킬(또는 수동 폼)이 만들고,
 * 서버는 프로젝트 템플릿으로 검증만 한다.
 */
export class SpecsService {
  constructor(
    private readonly db: Db,
    private readonly ticketsService: TicketsService,
  ) {}

  async template(actor: Actor): Promise<{ template: TicketTemplate; jsonSchema: Record<string, unknown> }> {
    const [p] = await this.db
      .select({ template: projects.ticketTemplate })
      .from(projects)
      .where(eq(projects.id, actor.projectId));
    if (!p) throw notFound("프로젝트가 없습니다");
    return { template: p.template, jsonSchema: draftJsonSchemaFor(p.template) };
  }

  /**
   * 팀장이 티켓 템플릿(토픽, 하위 티켓 최대 수, 완료 조건 필수 여부)을 고친다. 저장할 때마다 version이 1 오른다.
   * 티켓이 쓰고 있는 토픽은 지울 수 없다. (지우면 필터와 보드에서 그 티켓을 찾을 길이 없어진다)
   */
  async updateTemplate(actor: Actor, input: TicketTemplateInput & { version: number }): Promise<TicketTemplate> {
    require(actor, "topic.manage");
    const problems = topicProblems(input.topics);
    if (problems.length) throw invalid("토픽 목록을 확인하세요", problems.map((m) => ({ path: "topics", message: m })));
    const { template: current } = await this.template(actor);
    if (current.version !== input.version) throw conflict("다른 사람이 먼저 템플릿을 고쳤습니다. 새로 불러온 뒤 다시 저장하세요");

    const removed = current.topics.filter((t) => !input.topics.includes(t));
    if (removed.length) {
      const inUse = await this.db
        .select({ topic: sql<string>`tp.v`, n: sql<number>`count(*)::int` })
        .from(sql`${tickets}, jsonb_array_elements_text(${tickets.topics}) as tp(v)`)
        .where(and(eq(tickets.projectId, actor.projectId), sql`tp.v in ${removed}`))
        .groupBy(sql`tp.v`);
      if (inUse.length) {
        throw conflict(
          "티켓이 쓰고 있는 토픽은 지울 수 없습니다",
          inUse.map((r) => ({ path: "topics", message: `${r.topic}: 티켓 ${r.n}개가 사용 중` })),
        );
      }
    }

    const next: TicketTemplate = { ...input, version: current.version + 1 };
    const [saved] = await this.db
      .update(projects)
      .set({ ticketTemplate: next })
      // 동시에 두 사람이 저장해도 한 사람만 성공한다.
      .where(and(eq(projects.id, actor.projectId), sql`(${projects.ticketTemplate}->>'version')::int = ${current.version}`))
      .returning({ template: projects.ticketTemplate });
    if (!saved) throw conflict("다른 사람이 먼저 템플릿을 고쳤습니다. 새로 불러온 뒤 다시 저장하세요");
    return saved.template;
  }

  async submit(actor: Actor, input: { title: string; body: string }): Promise<Spec> {
    require(actor, "spec.submit");
    if (!input.title.trim() || !input.body.trim()) throw invalid("제목과 본문이 필요합니다");
    const [s] = await this.db
      .insert(specs)
      .values({ orgId: actor.orgId, projectId: actor.projectId, authorId: actor.userId, ...input })
      .returning();
    return s!;
  }

  async list(actor: Actor): Promise<Spec[]> {
    const conds = [eq(specs.projectId, actor.projectId)];
    // 기획자는 본인 기획서만 본다.
    if (actor.role === "planner") conds.push(eq(specs.authorId, actor.userId));
    return this.db.select().from(specs).where(and(...conds)).orderBy(desc(specs.createdAt));
  }

  async get(actor: Actor, id: string): Promise<Spec> {
    assertId(id, "기획서");
    const [s] = await this.db
      .select()
      .from(specs)
      .where(and(eq(specs.id, id), eq(specs.projectId, actor.projectId)));
    if (!s) throw notFound("기획서가 없습니다");
    if (actor.role === "planner" && s.authorId !== actor.userId) throw forbidden("본인 기획서만 볼 수 있습니다");
    return s;
  }

  /** 스킬 결과(또는 수동 입력)를 올린다. 작성자 본인만 가능. */
  async uploadDraft(
    actor: Actor,
    specId: string,
    input: { output: unknown; generatedBy: "skill" | "manual"; skillVersion?: string; basedOnDraftId?: string },
  ): Promise<SpecDraft> {
    const spec = await this.get(actor, specId);
    if (spec.authorId !== actor.userId) throw forbidden("기획서 작성자만 초안을 올릴 수 있습니다");
    if (spec.status === "approved") throw conflict("이미 승인된 기획서입니다");
    const { template } = await this.template(actor);
    const result = validateDraft(template, input.output);
    if (!result.ok)
      throw invalid(
        input.generatedBy === "manual" ? "초안이 티켓 양식에 맞지 않습니다. 아래 항목을 고쳐 다시 올리세요" : "스킬이 만든 초안이 티켓 양식에 맞지 않습니다. 스킬을 다시 실행하세요",
        result.errors,
      );
    if (input.basedOnDraftId) {
      assertId(input.basedOnDraftId, "초안");
      const [base] = await this.db
        .select({ id: specDrafts.id })
        .from(specDrafts)
        .where(and(eq(specDrafts.id, input.basedOnDraftId), eq(specDrafts.specId, specId)));
      if (!base) throw invalid("기준 초안이 이 기획서의 초안이 아닙니다");
    }

    return this.db.transaction(async (tx) => {
      const [d] = await tx
        .insert(specDrafts)
        .values({
          orgId: actor.orgId,
          specId,
          templateVersion: template.version,
          skillVersion: input.skillVersion ?? null,
          generatedBy: input.generatedBy,
          outputJson: result.draft,
          basedOnDraftId: input.basedOnDraftId ?? null,
        })
        .returning();
      // 아직 결정되지 않은 예전 초안은 '대체됨'으로 닫는다. 팀장은 항상 최신 초안만 결정한다.
      await tx
        .update(specDrafts)
        .set({ decision: "superseded" })
        .where(and(eq(specDrafts.specId, specId), isNull(specDrafts.decision), ne(specDrafts.id, d!.id)));
      await tx.update(specs).set({ status: "drafted" }).where(eq(specs.id, specId));
      // 결정할 사람(팀장)에게 알린다. 올린 사람이 팀장이면 그 사람은 빼고
      const leads = await tx
        .select({ userId: memberships.userId })
        .from(memberships)
        .where(and(eq(memberships.projectId, actor.projectId), eq(memberships.role, "lead"), ne(memberships.userId, actor.userId)));
      if (leads.length) {
        await tx.insert(specNotices).values(
          leads.map((l) => ({ orgId: actor.orgId, projectId: actor.projectId, userId: l.userId, specId, draftId: d!.id, type: "draft_ready" as const, actorId: actor.userId })),
        );
      }
      return d!;
    });
  }

  /**
   * 초안의 질문에 답한다. 기획서 작성자만, 승인 전이고 대체·반려되지 않은 초안에만 가능.
   * 저장한 답변은 다음 스킬 실행 때 기획서와 함께 넘어가고, 팀장 검토 화면에도 보인다.
   */
  async answer(actor: Actor, draftId: string, answers: DraftAnswer[]): Promise<SpecDraft> {
    assertId(draftId, "초안");
    const [d] = await this.db
      .select()
      .from(specDrafts)
      .where(and(eq(specDrafts.id, draftId), eq(specDrafts.orgId, actor.orgId)));
    if (!d) throw notFound("초안이 없습니다");
    const spec = await this.get(actor, d.specId);
    if (spec.authorId !== actor.userId) throw forbidden("기획서 작성자만 질문에 답할 수 있습니다");
    if (spec.status === "approved") throw conflict("이미 승인된 기획서입니다");
    if (d.decision && d.decision !== "changes_requested") {
      throw conflict(d.decision === "superseded" ? "새 초안으로 대체된 초안입니다. 최신 초안의 질문에 답하세요" : "이미 처리된 초안입니다");
    }
    const questions = new Set((d.outputJson as TicketDraft).questions);
    const byQuestion = new Map<string, string>();
    for (const a of answers) {
      if (!questions.has(a.question)) throw invalid("초안에 없는 질문입니다", [{ path: "answers", message: a.question }]);
      if (a.answer) byQuestion.set(a.question, a.answer);
    }
    // 초안의 질문 순서대로 저장한다. 비운 답변은 저장하지 않는다.
    const ordered = [...questions].filter((q) => byQuestion.has(q)).map((q) => ({ question: q, answer: byQuestion.get(q)! }));
    const [updated] = await this.db
      .update(specDrafts)
      .set({ answers: ordered })
      .where(eq(specDrafts.id, draftId))
      .returning();
    return updated!;
  }

  async drafts(actor: Actor, specId: string): Promise<SpecDraft[]> {
    await this.get(actor, specId);
    return this.db.select().from(specDrafts).where(eq(specDrafts.specId, specId)).orderBy(desc(specDrafts.createdAt));
  }

  /**
   * 팀장 결정. 승인 시에만 실제 티켓(상위 + 하위)이 생성된다.
   * edited가 있으면 팀장이 고친 내용으로 생성하며, 원본 AI 출력과 함께 보관한다.
   */
  async decide(
    actor: Actor,
    draftId: string,
    input: { decision: "approved" | "changes_requested" | "rejected"; edited?: unknown; note?: string },
  ): Promise<{ draft: SpecDraft; tickets: Ticket[] }> {
    require(actor, "draft.decide");
    assertId(draftId, "초안");
    const note = input.note?.trim() || null;
    if (input.decision !== "approved" && !note) {
      throw invalid(input.decision === "rejected" ? "반려 사유를 적어 주세요" : "무엇을 고쳐야 하는지 적어 주세요");
    }
    if (input.decision !== "approved" && input.edited !== undefined) throw invalid("수정한 내용은 승인할 때만 보낼 수 있습니다");
    const [d] = await this.db
      .select()
      .from(specDrafts)
      .where(and(eq(specDrafts.id, draftId), eq(specDrafts.orgId, actor.orgId)));
    if (!d) throw notFound("초안이 없습니다");
    if (d.decision === "superseded") throw conflict("새 초안으로 대체된 초안입니다. 최신 초안을 결정하세요");
    if (d.decision) throw conflict("이미 결정된 초안입니다");
    const spec = await this.get(actor, d.specId);
    if (spec.status === "approved") throw conflict("이미 승인된 기획서입니다. 예전 초안은 결정할 수 없습니다");

    // 승인할 때는 지금의 템플릿으로 다시 검증한다. 초안을 만든 뒤 토픽이 바뀌었을 수 있다.
    let finalDraft: TicketDraft | undefined;
    if (input.decision === "approved") {
      const { template } = await this.template(actor);
      const r = validateDraft(template, input.edited ?? d.outputJson);
      if (!r.ok) {
        throw invalid(
          input.edited !== undefined
            ? "수정한 내용이 티켓 양식에 맞지 않습니다"
            : "초안을 만든 뒤 티켓 템플릿이 바뀌어 양식에 맞지 않습니다. 고쳐서 승인하거나 수정 요청하세요",
          r.errors,
        );
      }
      finalDraft = r.draft;
    }

    const created: Ticket[] = [];
    const draft = await this.db.transaction(async (tx) => {
      // 결정되지 않은 초안만 갱신한다. 동시에 두 번 승인해도 한 번만 성공한다.
      const [updated] = await tx
        .update(specDrafts)
        .set({ decision: input.decision, decidedBy: actor.userId, editedJson: input.edited ?? null, decisionNote: note })
        .where(and(eq(specDrafts.id, draftId), isNull(specDrafts.decision)))
        .returning();
      if (!updated) throw conflict("이미 결정된 초안입니다");
      if (input.decision === "approved") {
        // 같은 기획서의 다른 초안이 먼저 승인되었는지 트랜잭션 안에서 다시 확인한다.
        const [locked] = await tx
          .update(specs)
          .set({ status: "approved" })
          .where(and(eq(specs.id, spec.id), sql`${specs.status} <> 'approved'`))
          .returning({ id: specs.id });
        if (!locked) throw conflict("이미 승인된 기획서입니다");
      }

      if (input.decision === "approved" && finalDraft) {
        const { children, acceptanceCriteria, background, ...root } = finalDraft.ticket;
        const parent = await this.ticketsService.createInternal(tx as unknown as Db, actor, {
          ...root,
          description: background,
          acceptanceCriteria,
          sourceSpecId: spec.id,
        });
        created.push(parent);
        for (const c of children) {
          created.push(
            await this.ticketsService.createInternal(tx as unknown as Db, actor, {
              title: c.title,
              description: c.background,
              acceptanceCriteria: c.acceptanceCriteria,
              topics: c.topics,
              priority: c.priority,
              parentId: parent.id,
              sourceSpecId: spec.id,
            }),
          );
        }
      }
      const nextStatus = input.decision === "approved" ? "approved" : input.decision === "rejected" ? "rejected" : "submitted";
      await tx.update(specs).set({ status: nextStatus }).where(eq(specs.id, spec.id));
      // 작성자에게 결정을 알린다 (사유·만든 티켓 수)
      if (spec.authorId !== actor.userId) {
        await tx.insert(specNotices).values({
          orgId: actor.orgId,
          projectId: spec.projectId,
          userId: spec.authorId,
          specId: spec.id,
          draftId,
          type: `draft_${input.decision}` as const,
          actorId: actor.userId,
          payload: input.decision === "approved" ? { tickets: created.length } : { note },
        });
      }
      return updated!;
    });
    return { draft, tickets: created };
  }
}
