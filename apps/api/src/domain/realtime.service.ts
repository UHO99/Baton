import { EventEmitter } from "node:events";
import { and, desc, eq, gt, inArray, isNull, sql } from "drizzle-orm";
import type { Db } from "../db/client.js";
import { deploymentApprovals, memberships, notifications, specNotices, specs, submissions, ticketEvents, tickets, users } from "../db/schema.js";
import type { Actor } from "./access.js";

/** 화면에 밀어 주는 것 */
export type RealtimeMessage =
  | { kind: "change"; projectId: string; ticketId: string; type: string }
  | { kind: "notification"; projectId: string; userId: string; notification: NotificationView };

export interface NotificationView {
  id: string;
  type: string;
  /** 기획서 알림이면 비어 있고 specId 가 있다 */
  ticketId: string;
  specId?: string;
  ticketKey: string;
  ticketTitle: string;
  actorName: string | null;
  payload: Record<string, unknown>;
  createdAt: string;
  readAt: string | null;
}

/** 이 이력이 생기면 누구에게 알릴지. 한 사람이 한 일은 그 사람에게는 알리지 않는다. */
const TO_ASSIGNEE = new Set([
  "status_changed",
  "pushed",
  "pr_draft_opened",
  "pr_opened",
  "pr_merged",
  "pr_closed",
  "main_merged",
  "deployed",
  "agent_blocked",
  "agent_done",
  // 팀장이 내 티켓의 내용을 고치거나 기획서를 이으면 담당자가 알아야 한다 (자기가 고친 것은 알리지 않는다)
  "edited",
  "spec_linked",
]);

/**
 * 티켓 이력을 1초마다 살펴 (1) 그 프로젝트를 보고 있는 화면에 "바뀜"을 알리고 (2) 알림을 만든다.
 * 이력을 쓰는 곳(티켓·제출·GitHub 웹훅)을 하나하나 고치지 않고, 커밋된 것만 보도록 DB를 기준으로 한다.
 * 같은 이력을 두 번 보더라도 알림은 (이력, 사람)마다 한 줄뿐이다.
 */
export class RealtimeService {
  private readonly bus = new EventEmitter();
  private readonly seen = new Map<string, number>();
  private timer: NodeJS.Timeout | undefined;
  private running = false;

  constructor(
    private readonly db: Db,
    private readonly intervalMs = 1000,
  ) {
    this.bus.setMaxListeners(0);
  }

  start() {
    if (this.timer) return;
    this.timer = setInterval(() => void this.tick(), this.intervalMs);
    this.timer.unref();
  }

  stop() {
    clearInterval(this.timer);
    this.timer = undefined;
  }

  subscribe(fn: (m: RealtimeMessage) => void): () => void {
    this.bus.on("m", fn);
    return () => this.bus.off("m", fn);
  }

  /** 테스트·즉시 반영용: 지금 바로 한 번 살핀다 */
  async tick(): Promise<void> {
    if (this.running) return;
    this.running = true;
    try {
      const rows = await this.db
        .select({
          id: ticketEvents.id,
          orgId: ticketEvents.orgId,
          ticketId: ticketEvents.ticketId,
          type: ticketEvents.type,
          actorId: ticketEvents.actorId,
          payload: ticketEvents.payload,
          projectId: tickets.projectId,
          assigneeId: tickets.assigneeId,
        })
        .from(ticketEvents)
        .innerJoin(tickets, eq(tickets.id, ticketEvents.ticketId))
        .where(gt(ticketEvents.createdAt, sql`now() - interval '20 seconds'`))
        .orderBy(ticketEvents.createdAt);
      const now = Date.now();
      for (const r of rows) {
        if (this.seen.has(r.id)) continue;
        this.seen.set(r.id, now);
        this.bus.emit("m", { kind: "change", projectId: r.projectId, ticketId: r.ticketId, type: r.type } satisfies RealtimeMessage);
        const to = (await this.recipients(r)).filter((u) => u && u !== r.actorId);
        if (!to.length) continue;
        const made = await this.db
          .insert(notifications)
          .values([...new Set(to)].map((userId) => ({ orgId: r.orgId, projectId: r.projectId, userId, eventId: r.id })))
          .onConflictDoNothing()
          .returning({ id: notifications.id, userId: notifications.userId });
        for (const n of made) {
          const [view] = await this.views(eq(notifications.id, n.id));
          if (view) this.bus.emit("m", { kind: "notification", projectId: r.projectId, userId: n.userId, notification: view } satisfies RealtimeMessage);
        }
      }
      // 기획서 알림 (초안이 올라옴·결정됨): 기획서 목록을 다시 불러오게 하고 받는 사람에게 밀어 준다
      const sn = await this.db
        .select({ id: specNotices.id, projectId: specNotices.projectId, userId: specNotices.userId })
        .from(specNotices)
        .where(gt(specNotices.createdAt, sql`now() - interval '20 seconds'`));
      for (const n of sn) {
        const k = `spec:${n.id}`;
        if (this.seen.has(k)) continue;
        this.seen.set(k, now);
        this.bus.emit("m", { kind: "change", projectId: n.projectId, ticketId: "", type: "spec" } satisfies RealtimeMessage);
        const [view] = await this.specViews(eq(specNotices.id, n.id));
        if (view) this.bus.emit("m", { kind: "notification", projectId: n.projectId, userId: n.userId, notification: view } satisfies RealtimeMessage);
      }
      // 배포 승인 요청·결정도 화면에 알린다 (티켓 이력이 아니므로 따로 본다)
      const ap = await this.db
        .select({ id: deploymentApprovals.id, projectId: deploymentApprovals.projectId, status: deploymentApprovals.status })
        .from(deploymentApprovals)
        .where(sql`coalesce(${deploymentApprovals.decidedAt}, ${deploymentApprovals.createdAt}) > now() - interval '20 seconds'`);
      for (const a of ap) {
        const k = `approval:${a.id}:${a.status}`;
        if (this.seen.has(k)) continue;
        this.seen.set(k, now);
        this.bus.emit("m", { kind: "change", projectId: a.projectId, ticketId: "", type: `approval_${a.status}` } satisfies RealtimeMessage);
      }
      for (const [id, at] of this.seen) if (now - at > 60_000) this.seen.delete(id);
    } catch {
      // DB가 잠깐 바쁘거나 닫히는 중이면 다음 차례에 다시 본다
    } finally {
      this.running = false;
    }
  }

  private async recipients(r: {
    type: string;
    ticketId: string;
    projectId: string;
    assigneeId: string | null;
    payload: unknown;
  }): Promise<string[]> {
    const p = (r.payload ?? {}) as Record<string, unknown>;
    switch (r.type) {
      case "assigned":
        return typeof p.assigneeId === "string" ? [p.assigneeId] : [];
      case "submitted": {
        // 검토할 사람: 팀장·개발자
        const ms = await this.db
          .select({ userId: memberships.userId })
          .from(memberships)
          .where(and(eq(memberships.projectId, r.projectId), inArray(memberships.role, ["lead", "developer"])));
        return ms.map((m) => m.userId);
      }
      case "submission_accepted":
      case "submission_rejected": {
        const [s] = await this.db
          .select({ authorId: submissions.authorId })
          .from(submissions)
          .where(and(eq(submissions.ticketId, r.ticketId), eq(submissions.number, Number(p.number))));
        return s ? [s.authorId] : r.assigneeId ? [r.assigneeId] : [];
      }
      default:
        return TO_ASSIGNEE.has(r.type) && r.assigneeId ? [r.assigneeId] : [];
    }
  }

  private async views(where: ReturnType<typeof eq>, limit = 1): Promise<NotificationView[]> {
    const rows = await this.db
      .select({
        id: notifications.id,
        createdAt: notifications.createdAt,
        readAt: notifications.readAt,
        type: ticketEvents.type,
        payload: ticketEvents.payload,
        ticketId: tickets.id,
        ticketKey: tickets.key,
        ticketTitle: tickets.title,
        actorName: users.name,
      })
      .from(notifications)
      .innerJoin(ticketEvents, eq(ticketEvents.id, notifications.eventId))
      .innerJoin(tickets, eq(tickets.id, ticketEvents.ticketId))
      .leftJoin(users, eq(users.id, ticketEvents.actorId))
      .where(where)
      .orderBy(desc(notifications.createdAt))
      .limit(limit);
    return rows.map((x) => ({
      ...x,
      payload: (x.payload ?? {}) as Record<string, unknown>,
      createdAt: x.createdAt.toISOString(),
      readAt: x.readAt ? x.readAt.toISOString() : null,
    }));
  }

  private async specViews(where: ReturnType<typeof eq>, limit = 1): Promise<NotificationView[]> {
    const rows = await this.db
      .select({
        id: specNotices.id,
        createdAt: specNotices.createdAt,
        readAt: specNotices.readAt,
        type: specNotices.type,
        payload: specNotices.payload,
        specId: specNotices.specId,
        specTitle: specs.title,
        actorName: users.name,
      })
      .from(specNotices)
      .innerJoin(specs, eq(specs.id, specNotices.specId))
      .leftJoin(users, eq(users.id, specNotices.actorId))
      .where(where)
      .orderBy(desc(specNotices.createdAt))
      .limit(limit);
    return rows.map((x) => ({
      id: x.id,
      type: x.type,
      ticketId: "",
      specId: x.specId,
      ticketKey: "기획서",
      ticketTitle: x.specTitle,
      actorName: x.actorName,
      payload: x.payload ?? {},
      createdAt: x.createdAt.toISOString(),
      readAt: x.readAt ? x.readAt.toISOString() : null,
    }));
  }

  /** 내 알림 (티켓·기획서 합쳐 최근 50개)과 안 읽은 수 */
  async list(actor: Actor) {
    const mine = and(eq(notifications.userId, actor.userId), eq(notifications.projectId, actor.projectId));
    const mineSpec = and(eq(specNotices.userId, actor.userId), eq(specNotices.projectId, actor.projectId));
    const items = [...(await this.views(mine!, 50)), ...(await this.specViews(mineSpec!, 50))]
      .sort((a, b) => b.createdAt.localeCompare(a.createdAt))
      .slice(0, 50);
    const [c] = await this.db
      .select({ n: sql<number>`count(*)::int` })
      .from(notifications)
      .where(and(mine, isNull(notifications.readAt)));
    const [s] = await this.db
      .select({ n: sql<number>`count(*)::int` })
      .from(specNotices)
      .where(and(mineSpec, isNull(specNotices.readAt)));
    return { items, unread: (c?.n ?? 0) + (s?.n ?? 0) };
  }

  /** 읽음 표시. ids가 없으면 이 프로젝트의 내 알림 전부 */
  async markRead(actor: Actor, ids?: string[]) {
    const mine = and(eq(notifications.userId, actor.userId), eq(notifications.projectId, actor.projectId), isNull(notifications.readAt));
    await this.db
      .update(notifications)
      .set({ readAt: new Date() })
      .where(ids?.length ? and(mine, inArray(notifications.id, ids)) : mine);
    const mineSpec = and(eq(specNotices.userId, actor.userId), eq(specNotices.projectId, actor.projectId), isNull(specNotices.readAt));
    await this.db
      .update(specNotices)
      .set({ readAt: new Date() })
      .where(ids?.length ? and(mineSpec, inArray(specNotices.id, ids)) : mineSpec);
    return this.list(actor);
  }
}
