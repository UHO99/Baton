import { and, asc, desc, eq, inArray, isNull, sql } from "drizzle-orm";
import { can, type Priority, type TicketStatus } from "@cp/shared";
import type { Db } from "../db/client.js";
import { memberships, projects, specs, ticketEvents, tickets, users } from "../db/schema.js";
import { type Actor, require } from "./access.js";
import { assertId, conflict, forbidden, invalid, notFound } from "./errors.js";

export type Ticket = typeof tickets.$inferSelect;
export type TicketSpec =
  | { id: string; hidden: true }
  | { id: string; hidden: false; title: string; body: string; author: string; createdAt: string };

export interface NewTicketInput {
  title: string;
  description?: string;
  acceptanceCriteria?: string[];
  topics?: string[];
  priority?: Priority;
  poolGroup?: string | null;
  parentId?: string | null;
  sourceSpecId?: string | null;
  /** 어디서 들어왔는지 (생성 기록에 남긴다) */
  via?: "notion" | "github" | "gitlab" | "azure" | "jira";
}

export interface TicketFilter {
  status?: TicketStatus;
  assigneeId?: string;
  topic?: string;
  parentId?: string | null;
}

export class TicketsService {
  constructor(private readonly db: Db) {}

  async list(actor: Actor, filter: TicketFilter = {}): Promise<Ticket[]> {
    const conds = [eq(tickets.projectId, actor.projectId)];
    if (filter.status) conds.push(eq(tickets.status, filter.status));
    if (filter.assigneeId) conds.push(eq(tickets.assigneeId, filter.assigneeId));
    if (filter.parentId === null) conds.push(isNull(tickets.parentId));
    else if (filter.parentId) conds.push(eq(tickets.parentId, filter.parentId));
    if (filter.topic) {
      // 상위 토픽으로 거르면 하위 토픽도 포함한다: "결제" → "결제", "결제>환불"
      const prefix = `${filter.topic}>`;
      conds.push(
        sql`exists (select 1 from jsonb_array_elements_text(${tickets.topics}) as tp(v) where tp.v = ${filter.topic} or starts_with(tp.v, ${prefix}))`,
      );
    }
    return this.db.select().from(tickets).where(and(...conds)).orderBy(asc(tickets.createdAt));
  }

  async get(actor: Actor, id: string): Promise<Ticket> {
    assertId(id, "티켓");
    const [t] = await this.db
      .select()
      .from(tickets)
      .where(and(eq(tickets.id, id), eq(tickets.projectId, actor.projectId)));
    if (!t) throw notFound("티켓이 없습니다");
    return t;
  }

  /**
   * 티켓을 만든 기획서 원문. 기획자는 본인 기획서만 볼 수 있지만, 그 티켓을 맡은 사람이면 본다 (일하려면 원문이 필요하다).
   * 하위 티켓도 상위와 같은 기획서를 가리킨다.
   */
  async sourceSpec(actor: Actor, t: Ticket): Promise<TicketSpec | null> {
    // 예전에 «하위 추가»로 만든 하위 티켓은 연결이 비어 있다: 상위 티켓의 기획서를 따른다
    let specId = t.sourceSpecId;
    if (!specId && t.parentId) {
      const [p] = await this.db.select({ s: tickets.sourceSpecId }).from(tickets).where(eq(tickets.id, t.parentId));
      specId = p?.s ?? null;
    }
    if (!specId) return null;
    const [s] = await this.db
      .select({ id: specs.id, title: specs.title, body: specs.body, authorId: specs.authorId, author: users.name, createdAt: specs.createdAt })
      .from(specs)
      .innerJoin(users, eq(users.id, specs.authorId))
      .where(and(eq(specs.id, specId), eq(specs.projectId, actor.projectId)));
    if (!s) return null;
    const visible = actor.role !== "planner" || s.authorId === actor.userId || t.assigneeId === actor.userId;
    if (!visible) return { id: s.id, hidden: true };
    return { id: s.id, hidden: false, title: s.title, body: s.body, author: s.author, createdAt: s.createdAt.toISOString() };
  }

  /** 팀장의 직접 생성. 기획서 승인 경로는 SpecsService가 createInternal을 쓴다. */
  async create(actor: Actor, input: NewTicketInput): Promise<Ticket> {
    require(actor, "ticket.create");
    return this.createInternal(this.db, actor, input);
  }

  /** 개발자가 자기 티켓 아래에 하위 티켓을 만든다. */
  async createChild(actor: Actor, parentId: string, input: NewTicketInput): Promise<Ticket> {
    require(actor, "ticket.createChild");
    const parent = await this.get(actor, parentId);
    if (actor.role !== "lead" && parent.assigneeId !== actor.userId) {
      throw forbidden("본인에게 할당된 티켓에만 하위 티켓을 만들 수 있습니다");
    }
    if (parent.parentId) throw invalid("하위 티켓 아래에는 다시 하위 티켓을 만들 수 없습니다");
    if (parent.status === "done" || parent.status === "cancelled") {
      throw conflict("완료되거나 취소된 티켓에는 하위 티켓을 만들 수 없습니다");
    }
    // 하위 티켓은 상위 티켓의 기획서를 물려받는다 (서랍에서 원문을 같이 본다)
    return this.createInternal(this.db, actor, { ...input, parentId, sourceSpecId: parent.sourceSpecId });
  }

  /**
   * 티켓 내용 고치기. 제목·설명·완료 조건은 팀장과 그 티켓의 담당자, 기획서 연결은 팀장만.
   * 보드에서 제목만으로 만든 티켓이나 다른 곳에서 가져온 티켓에 기획서 내용을 채우는 길이다.
   */
  async edit(
    actor: Actor,
    id: string,
    input: { title?: string; description?: string; acceptanceCriteria?: string[]; sourceSpecId?: string | null; version: number },
  ): Promise<Ticket> {
    const t = await this.get(actor, id);
    const lead = actor.role === "lead";
    const touchesContent = input.title !== undefined || input.description !== undefined || input.acceptanceCriteria !== undefined;
    if (touchesContent && !lead && t.assigneeId !== actor.userId) throw forbidden("티켓 내용은 팀장이나 그 티켓의 담당자만 고칠 수 있습니다");
    if (input.sourceSpecId !== undefined && !lead) throw forbidden("기획서 연결은 팀장만 할 수 있습니다");
    const title = input.title?.trim();
    if (input.title !== undefined && !title) throw invalid("제목이 비어 있습니다");
    const criteria = input.acceptanceCriteria?.map((c) => c.trim()).filter(Boolean);
    let spec: { id: string; title: string } | null | undefined;
    if (input.sourceSpecId) {
      assertId(input.sourceSpecId, "기획서");
      const [s] = await this.db
        .select({ id: specs.id, title: specs.title })
        .from(specs)
        .where(and(eq(specs.id, input.sourceSpecId), eq(specs.projectId, actor.projectId)));
      if (!s) throw notFound("이 프로젝트에 그 기획서가 없습니다");
      spec = s;
    } else if (input.sourceSpecId === null) spec = null;

    const set: Partial<typeof tickets.$inferInsert> = {};
    const fields: string[] = [];
    if (title !== undefined && title !== t.title) (set.title = title), fields.push("title");
    if (input.description !== undefined && input.description !== t.description) (set.description = input.description), fields.push("description");
    if (criteria !== undefined && JSON.stringify(criteria) !== JSON.stringify(t.acceptanceCriteria)) (set.acceptanceCriteria = criteria), fields.push("acceptanceCriteria");
    const specChanged = spec !== undefined && (spec?.id ?? null) !== t.sourceSpecId;
    if (specChanged) set.sourceSpecId = spec?.id ?? null;
    if (!fields.length && !specChanged) return t;

    const [updated] = await this.db
      .update(tickets)
      .set({ ...set, version: sql`${tickets.version} + 1` })
      .where(and(eq(tickets.id, id), eq(tickets.version, input.version)))
      .returning();
    if (!updated) throw conflict("다른 사람이 먼저 수정했습니다. 새로고침 후 다시 시도하세요");
    // 이력에는 무엇을 고쳤는지만 남긴다 (설명 원문은 남기지 않는다)
    if (fields.length) await this.event(actor, id, "edited", { fields });
    if (specChanged) await this.event(actor, id, "spec_linked", spec ? { specId: spec.id, title: spec.title } : { specId: null });
    return updated;
  }

  async createInternal(db: Db, actor: Actor, input: NewTicketInput): Promise<Ticket> {
    if (!input.title.trim()) throw invalid("제목이 비어 있습니다");
    return db.transaction(async (tx) => {
      // 프로젝트별 순번을 원자적으로 증가시켜 티켓 키(PRJ-1, PRJ-2 …)를 만든다.
      const [p] = await tx
        .update(projects)
        .set({ ticketSeq: sql`${projects.ticketSeq} + 1` })
        .where(eq(projects.id, actor.projectId))
        .returning({ key: projects.key, seq: projects.ticketSeq, template: projects.ticketTemplate });
      if (!p) throw notFound("프로젝트가 없습니다");
      const unknown = (input.topics ?? []).filter((tp) => !p.template.topics.includes(tp));
      if (unknown.length) throw invalid(`템플릿에 없는 토픽입니다: ${unknown.join(", ")}`);
      const [t] = await tx
        .insert(tickets)
        .values({
          orgId: actor.orgId,
          projectId: actor.projectId,
          key: `${p.key}-${p.seq}`,
          title: input.title.trim(),
          description: input.description ?? "",
          acceptanceCriteria: input.acceptanceCriteria ?? [],
          topics: input.topics ?? [],
          priority: input.priority ?? "medium",
          poolGroup: input.poolGroup ?? null,
          parentId: input.parentId ?? null,
          sourceSpecId: input.sourceSpecId ?? null,
        })
        .returning();
      await tx.insert(ticketEvents).values({
        orgId: actor.orgId,
        ticketId: t!.id,
        type: "created",
        // 바깥에서 들어온 티켓은 사람 대신 그곳(Notion)이 만든 것으로 남긴다
        actorId: input.via ? null : actor.userId,
        payload: { parentId: input.parentId ?? null, sourceSpecId: input.sourceSpecId ?? null, ...(input.via ? { via: input.via } : {}) },
      });
      return t!;
    });
  }

  /**
   * 할당. 팀장은 누구에게나, 개발자는 자기 하위 티켓을 기획자에게만.
   */
  async assign(actor: Actor, id: string, assigneeId: string): Promise<Ticket> {
    const t = await this.get(actor, id);
    const [target] = await this.db
      .select({ role: memberships.role })
      .from(memberships)
      .where(and(eq(memberships.userId, assigneeId), eq(memberships.projectId, actor.projectId)));
    if (!target) throw invalid("프로젝트 멤버에게만 할당할 수 있습니다");

    if (actor.role !== "lead") {
      require(actor, "ticket.assignChildToPlanner");
      if (!t.parentId) throw forbidden("개발자는 하위 티켓만 위임할 수 있습니다");
      const parent = await this.get(actor, t.parentId);
      if (parent.assigneeId !== actor.userId) throw forbidden("본인 티켓의 하위 티켓만 위임할 수 있습니다");
      if (target.role !== "planner") throw forbidden("개발자는 기획자에게만 위임할 수 있습니다");
    }

    const [updated] = await this.db
      .update(tickets)
      // 백로그였을 때만 '할당됨'으로 바꾸고, 진행 중인 티켓은 상태를 유지한 채 담당자만 바꾼다.
      .set({ assigneeId, status: t.status === "backlog" ? "assigned" : t.status, version: sql`${tickets.version} + 1` })
      .where(eq(tickets.id, t.id))
      .returning();
    await this.event(actor, t.id, "assigned", { assigneeId });
    return updated!;
  }

  /**
   * 풀에서 가져오기(수집). 동시에 여러 명이 눌러도 한 명만 성공하도록
   * "담당자 없음 + backlog" 조건을 UPDATE 한 문장에 넣어 원자적으로 처리한다.
   */
  async claim(actor: Actor, id: string): Promise<Ticket> {
    require(actor, "ticket.claim");
    await this.get(actor, id);
    const [updated] = await this.db
      .update(tickets)
      .set({ assigneeId: actor.userId, status: "assigned", version: sql`${tickets.version} + 1` })
      // 하위 티켓은 상위 담당 개발자가 위임하는 것이므로 풀 수집 대상이 아니다.
      .where(and(eq(tickets.id, id), isNull(tickets.assigneeId), isNull(tickets.parentId), eq(tickets.status, "backlog")))
      .returning();
    if (!updated) throw conflict("이미 다른 사람이 가져갔거나 수집할 수 없는 상태입니다");
    await this.event(actor, id, "claimed", {});
    return updated;
  }

  async updateStatus(actor: Actor, id: string, status: TicketStatus, expectedVersion: number): Promise<Ticket> {
    const t = await this.get(actor, id);
    if (actor.role !== "lead" && t.assigneeId !== actor.userId) {
      // 개발자는 자기 하위 티켓 상태도 바꿀 수 있다.
      const parent = t.parentId ? await this.get(actor, t.parentId) : null;
      if (!(actor.role === "developer" && parent?.assigneeId === actor.userId)) {
        throw forbidden("본인 티켓의 상태만 바꿀 수 있습니다");
      }
    }
    // 기획자는 리뷰까지만 올린다. 완료·취소·백로그 반납은 개발자나 팀장이 판단한다.
    if (actor.role === "planner" && (status === "done" || status === "cancelled" || status === "backlog")) {
      throw forbidden("기획자는 완료·취소·백로그로 바꿀 수 없습니다");
    }
    const [updated] = await this.db
      .update(tickets)
      // 백로그로 되돌리면 담당자를 비워 다시 수집할 수 있게 한다.
      .set({
        status,
        ...(status === "backlog" ? { assigneeId: null } : {}),
        version: sql`${tickets.version} + 1`,
      })
      .where(and(eq(tickets.id, id), eq(tickets.version, expectedVersion)))
      .returning();
    if (!updated) throw conflict("다른 사람이 먼저 수정했습니다. 새로고침 후 다시 시도하세요");
    await this.event(actor, id, "status_changed", { from: t.status, to: status });
    return updated;
  }

  /**
   * 마인드맵 편집 (9단계 2차): 티켓을 다른 상위 티켓 아래로 옮기거나(하위 ↔ 상위), 상위 티켓의 토픽을 바꾼다.
   * - 팀장: 무엇이든 (mindmap.edit)
   * - 개발자: 자기에게 맡겨진 상위 티켓들 사이에서만 하위 티켓을 옮긴다 ("하위 편집")
   * - 기획자: 보기만
   * 구조 규칙은 하위 티켓 만들기와 같다: 두 단계까지만, 완료·취소된 티켓 아래로는 못 옮긴다.
   */
  async move(actor: Actor, id: string, input: { parentId?: string | null; topic?: string | null; version: number }): Promise<Ticket> {
    const t = await this.get(actor, id);
    const changingParent = input.parentId !== undefined && input.parentId !== t.parentId;
    const changingTopic = input.topic !== undefined && (input.topic ?? null) !== (t.topics[0] ?? null);
    if (!changingParent && !changingTopic) return t;
    const lead = can(actor.role, "mindmap.edit");
    let newParent: Ticket | null = null;
    if (changingParent && input.parentId) {
      newParent = await this.get(actor, input.parentId);
      if (newParent.id === t.id) throw invalid("자기 자신 아래로 옮길 수 없습니다");
      if (newParent.parentId) throw invalid("하위 티켓 아래에는 다시 하위 티켓을 둘 수 없습니다");
      if (newParent.status === "done" || newParent.status === "cancelled") throw conflict("완료되거나 취소된 티켓 아래로는 옮길 수 없습니다");
      const [kid] = await this.db.select({ id: tickets.id }).from(tickets).where(eq(tickets.parentId, t.id)).limit(1);
      if (kid) throw invalid("하위 티켓이 있는 티켓은 다른 티켓 아래로 옮길 수 없습니다 (두 단계까지만)");
    }
    if (!lead) {
      // 개발자: 하위 티켓을 자기 상위 티켓들 사이에서만
      const oldParent = t.parentId ? await this.get(actor, t.parentId) : null;
      const ok =
        actor.role === "developer" &&
        changingParent &&
        !changingTopic &&
        oldParent?.assigneeId === actor.userId &&
        newParent?.assigneeId === actor.userId;
      if (!ok) throw forbidden("마인드맵 편집은 팀장만 할 수 있습니다 (개발자는 자기 상위 티켓들 사이에서 하위 티켓만 옮길 수 있습니다)");
    }
    let topics = t.topics;
    if (changingTopic) {
      if (t.parentId && !changingParent) throw invalid("하위 티켓은 상위 티켓의 토픽을 따릅니다. 상위 티켓의 토픽을 바꾸세요");
      if (input.topic) {
        const [p] = await this.db.select({ template: projects.ticketTemplate }).from(projects).where(eq(projects.id, actor.projectId));
        if (!p?.template.topics.includes(input.topic)) throw invalid(`템플릿에 없는 토픽입니다: ${input.topic}`);
        topics = [input.topic, ...t.topics.filter((x) => x !== input.topic)];
      } else topics = [];
    }
    const [updated] = await this.db
      .update(tickets)
      .set({ parentId: changingParent ? (input.parentId ?? null) : t.parentId, topics, version: sql`${tickets.version} + 1` })
      .where(and(eq(tickets.id, id), eq(tickets.version, input.version)))
      .returning();
    if (!updated) throw conflict("다른 사람이 먼저 수정했습니다. 새로고침 후 다시 시도하세요");
    await this.event(actor, id, "moved", {
      ...(changingParent ? { fromParent: t.parentId, toParent: input.parentId ?? null, toParentKey: newParent?.key ?? null } : {}),
      ...(changingTopic ? { fromTopic: t.topics[0] ?? null, toTopic: input.topic ?? null } : {}),
    });
    return updated;
  }

  async events(actor: Actor, id: string) {
    await this.get(actor, id);
    return this.db
      .select()
      .from(ticketEvents)
      .where(eq(ticketEvents.ticketId, id))
      .orderBy(asc(ticketEvents.createdAt));
  }

  /**
   * 바깥(Notion)에서 바꾼 상태를 받는다. 사람 권한 대신 Control Plane 의 상태 규칙만 본다:
   * 할당·진행·리뷰는 담당자가 있어야 하고, 백로그로 돌리면 담당자를 비운다. 어기면 이유를 돌려준다.
   */
  async setStatusFromOutside(projectId: string, id: string, status: TicketStatus, via: "notion"): Promise<{ ok: true; ticket: Ticket } | { ok: false; reason: string; retry?: true }> {
    const [t] = await this.db.select().from(tickets).where(and(eq(tickets.id, id), eq(tickets.projectId, projectId)));
    if (!t) return { ok: false, reason: "티켓이 없습니다" };
    if (t.status === status) return { ok: true, ticket: t };
    if ((status === "assigned" || status === "in_progress" || status === "review") && !t.assigneeId)
      return { ok: false, reason: "담당자가 없는 티켓은 할당·진행·리뷰로 옮길 수 없습니다. Control Plane 에서 먼저 담당자를 정하세요" };
    const [updated] = await this.db
      .update(tickets)
      .set({ status, ...(status === "backlog" ? { assigneeId: null } : {}), version: sql`${tickets.version} + 1` })
      .where(and(eq(tickets.id, id), eq(tickets.version, t.version)))
      .returning();
    if (!updated) return { ok: false, reason: "같은 때 Control Plane 에서도 바뀌었습니다", retry: true };
    await this.db.insert(ticketEvents).values({ orgId: t.orgId, ticketId: id, type: "status_changed", actorId: null, payload: { from: t.status, to: status, via } });
    return { ok: true, ticket: updated };
  }

  /** 바깥(Notion)에서 가져온 티켓에 담당자를 정한다. 상태는 할당·진행·리뷰 중 하나로 */
  async assignFromOutside(projectId: string, id: string, assigneeId: string, status: TicketStatus, via: NonNullable<NewTicketInput["via"]>, actorId: string | null = null) {
    const [t] = await this.db
      .update(tickets)
      .set({ assigneeId, status, version: sql`${tickets.version} + 1` })
      .where(and(eq(tickets.id, id), eq(tickets.projectId, projectId)))
      .returning();
    if (!t) return;
    await this.db.insert(ticketEvents).values({ orgId: t.orgId, ticketId: id, type: "assigned", actorId, payload: { assigneeId, via } });
    if (status !== "assigned") await this.db.insert(ticketEvents).values({ orgId: t.orgId, ticketId: id, type: "status_changed", actorId: null, payload: { from: "assigned", to: status, via } });
  }

  /** 프로젝트 티켓마다 상태가 마지막으로 바뀐 때 (lastStatusChange 를 한 번에). 보드의 정렬과 «최근 완료»에 쓴다 */
  async statusTimes(actor: Actor): Promise<Map<string, Date>> {
    const rows = await this.db
      // mapWith: 드라이버가 준 시각 글자를 createdAt 과 같은 방식으로 Date 로 바꾼다 (Postgres 의 "+09" 꼴도)
      .select({ id: ticketEvents.ticketId, at: sql<Date>`max(${ticketEvents.createdAt})`.mapWith(ticketEvents.createdAt) })
      .from(ticketEvents)
      .innerJoin(tickets, eq(tickets.id, ticketEvents.ticketId))
      .where(and(eq(tickets.projectId, actor.projectId), inArray(ticketEvents.type, ["created", "assigned", "claimed", "status_changed"])))
      .groupBy(ticketEvents.ticketId);
    return new Map(rows.map((r) => [r.id, r.at]));
  }

  /** 상태가 마지막으로 바뀐 때 (만들기·할당·가져가기·상태 변경) */
  async lastStatusChange(id: string): Promise<Date | null> {
    const [e] = await this.db
      .select({ at: ticketEvents.createdAt })
      .from(ticketEvents)
      .where(and(eq(ticketEvents.ticketId, id), inArray(ticketEvents.type, ["created", "assigned", "claimed", "status_changed"])))
      .orderBy(desc(ticketEvents.createdAt))
      .limit(1);
    return e?.at ?? null;
  }

  private async event(actor: Actor, ticketId: string, type: string, payload: Record<string, unknown>) {
    await this.db.insert(ticketEvents).values({ orgId: actor.orgId, ticketId, type, actorId: actor.userId, payload });
  }
}
