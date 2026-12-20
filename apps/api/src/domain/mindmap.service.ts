/**
 * 마인드맵 (9단계, 1차 보기 전용): 토픽 → 상위 티켓 → 하위 티켓 → 제출·PR.
 * 그림은 웹에서 그린다. 여기서는 한 번에 필요한 것만 모아 준다 (티켓마다 따로 부르지 않게).
 */
import { and, eq, inArray } from "drizzle-orm";
import type { Db } from "../db/client.js";
import { memberships, submissions, tickets, users } from "../db/schema.js";
import type { Actor } from "./access.js";

export class MindmapService {
  constructor(private readonly db: Db) {}

  async get(actor: Actor) {
    const rows = await this.db
      .select({
        id: tickets.id,
        key: tickets.key,
        title: tickets.title,
        status: tickets.status,
        priority: tickets.priority,
        topics: tickets.topics,
        parentId: tickets.parentId,
        assigneeId: tickets.assigneeId,
        prNumber: tickets.prNumber,
        prUrl: tickets.prUrl,
        branch: tickets.branch,
        version: tickets.version,
        createdAt: tickets.createdAt,
      })
      .from(tickets)
      .where(eq(tickets.projectId, actor.projectId));
    const people = await this.db
      .select({ id: users.id, login: users.githubLogin, name: users.name, role: memberships.role })
      .from(memberships)
      .innerJoin(users, eq(users.id, memberships.userId))
      .where(eq(memberships.projectId, actor.projectId));
    const byId = new Map(people.map((p) => [p.id, p]));
    const ids = rows.map((r) => r.id);
    const subs = ids.length
      ? await this.db
          .select({ ticketId: submissions.ticketId, number: submissions.number, status: submissions.status })
          .from(submissions)
          .where(and(eq(submissions.projectId, actor.projectId), inArray(submissions.ticketId, ids)))
      : [];
    const subsBy = new Map<string, { number: number; status: string }[]>();
    for (const s of subs) subsBy.set(s.ticketId, [...(subsBy.get(s.ticketId) ?? []), { number: s.number, status: s.status }]);
    return {
      tickets: rows
        .sort((a, b) => a.createdAt.getTime() - b.createdAt.getTime())
        .map(({ createdAt: _c, assigneeId, ...t }) => {
          const a = assigneeId ? byId.get(assigneeId) : undefined;
          return {
            ...t,
            assignee: a ? { id: a.id, login: a.login, name: a.name, role: a.role } : null,
            submissions: (subsBy.get(t.id) ?? []).sort((x, y) => x.number - y.number),
          };
        }),
    };
  }
}
