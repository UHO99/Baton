/**
 * 티켓 통합 타임라인 (9단계): 티켓 이력(ticket_events)에 원본 기획서·AI 초안·하위 티켓·배포 승인을 더해 시간순으로 묶는다.
 * 기획서 본문·초안은 기획서를 볼 수 있는 사람(작성자, spec.viewAll)에게만 제목과 결정을 보여 준다.
 */
import { and, asc, eq, sql } from "drizzle-orm";
import { can } from "@cp/shared";
import type { Db } from "../db/client.js";
import { deploymentApprovals, specDrafts, specs, ticketEvents, tickets, users } from "../db/schema.js";
import type { Actor } from "./access.js";
import { assertId, notFound } from "./errors.js";

export type TimelineItem = {
  at: Date;
  /** 묶음: plan(기획) · work(작업·코드) · deploy(배포) */
  group: "plan" | "work" | "deploy";
  /** event면 ticket_events.type, 그 밖은 spec·draft·child·approval_requested·approval_decided */
  type: string;
  actor: { id: string; login: string; name: string } | null;
  payload: Record<string, unknown>;
};

const GROUP: Record<string, TimelineItem["group"]> = {
  created: "plan",
  assigned: "plan",
  claimed: "plan",
  status_changed: "plan",
  edited: "plan",
  spec_linked: "plan",
  deployed: "deploy",
};

export class TimelineService {
  constructor(private readonly db: Db) {}

  async get(actor: Actor, ticketId: string) {
    assertId(ticketId, "티켓");
    const [t] = await this.db.select().from(tickets).where(and(eq(tickets.id, ticketId), eq(tickets.projectId, actor.projectId)));
    if (!t) throw notFound("티켓이 없습니다");
    const people = new Map<string, { id: string; login: string; name: string }>();
    const who = async (id: string | null | undefined) => {
      if (!id) return null;
      if (!people.has(id)) {
        const [u] = await this.db.select({ id: users.id, login: users.githubLogin, name: users.name }).from(users).where(eq(users.id, id));
        if (u) people.set(id, u);
      }
      return people.get(id) ?? null;
    };
    const items: TimelineItem[] = [];

    // 1) 원본 기획서와 초안
    if (t.sourceSpecId) {
      const [spec] = await this.db.select().from(specs).where(eq(specs.id, t.sourceSpecId));
      if (spec) {
        const visible = spec.authorId === actor.userId || can(actor.role, "spec.viewAll");
        items.push({
          at: spec.createdAt,
          group: "plan",
          type: "spec",
          actor: await who(spec.authorId),
          payload: visible ? { specId: spec.id, title: spec.title, status: spec.status } : { hidden: true },
        });
        if (visible) {
          const drafts = await this.db.select().from(specDrafts).where(eq(specDrafts.specId, spec.id)).orderBy(asc(specDrafts.createdAt));
          drafts.forEach((d, i) =>
            items.push({
              at: d.createdAt,
              group: "plan",
              type: "draft",
              actor: null,
              payload: { n: i + 1, generatedBy: d.generatedBy, skillVersion: d.skillVersion, decision: d.decision, note: d.decisionNote },
            }),
          );
          for (const d of drafts)
            if (d.decision && d.decision !== "superseded" && d.decidedBy)
              items.push({
                at: d.createdAt,
                group: "plan",
                type: "draft_decided",
                actor: await who(d.decidedBy),
                payload: { n: drafts.indexOf(d) + 1, decision: d.decision, note: d.decisionNote },
              });
        }
      }
    }

    // 2) 티켓 이력
    const events = await this.db.select().from(ticketEvents).where(eq(ticketEvents.ticketId, t.id)).orderBy(asc(ticketEvents.createdAt));
    for (const e of events)
      items.push({
        at: e.createdAt,
        group: GROUP[e.type] ?? "work",
        type: e.type,
        actor: await who(e.actorId),
        payload: (e.payload ?? {}) as Record<string, unknown>,
      });

    // 3) 하위 티켓
    const kids = await this.db
      .select({ id: tickets.id, key: tickets.key, title: tickets.title, status: tickets.status, createdAt: tickets.createdAt })
      .from(tickets)
      .where(eq(tickets.parentId, t.id));
    for (const k of kids) items.push({ at: k.createdAt, group: "plan", type: "child", actor: null, payload: { id: k.id, key: k.key, title: k.title, status: k.status } });

    // 4) 이 티켓이 든 배포 승인 요청
    const approvals = await this.db
      .select()
      .from(deploymentApprovals)
      .where(and(eq(deploymentApprovals.projectId, actor.projectId), sql`${deploymentApprovals.tickets} @> ${JSON.stringify([{ id: t.id }])}::jsonb`));
    for (const a of approvals) {
      items.push({
        at: a.createdAt,
        group: "deploy",
        type: "approval_requested",
        actor: null,
        payload: { environment: a.environment, requestedBy: a.requestedBy, sha: a.sha },
      });
      if (a.decidedAt)
        items.push({
          at: a.decidedAt,
          group: "deploy",
          type: "approval_decided",
          actor: await who(a.decidedBy),
          payload: { environment: a.environment, status: a.status, comment: a.comment },
        });
    }

    items.sort((x, y) => x.at.getTime() - y.at.getTime());
    return { ticket: { id: t.id, key: t.key, title: t.title, description: t.description }, items };
  }
}
