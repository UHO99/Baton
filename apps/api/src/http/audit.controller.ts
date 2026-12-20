/** 감사 로그 보기 (팀장) */
import { Controller, Get, Inject, Param, Query, Req } from "@nestjs/common";
import type { FastifyRequest } from "fastify";
import { and, desc, eq, inArray, isNull, like, lt, or, sql } from "drizzle-orm";
import { z } from "zod";
import type { Db } from "../db/client.js";
import { auditLogs, memberships, users } from "../db/schema.js";
import { require, resolveActor } from "../domain/access.js";
import { DomainError } from "../domain/errors.js";
import { currentUserId, DB_TOKEN } from "./auth.controller.js";

const Q = z.object({
  /** 이 시각보다 앞의 것 (다음 쪽) */
  before: z.iso.datetime().optional(),
  /** 동작 앞부분: ticket, submission, github, member, auth … */
  action: z.string().regex(/^[a-z_.]{1,40}$/).optional(),
  actor: z.uuid().optional(),
  /** failed: 2xx·3xx가 아닌 것만 */
  result: z.enum(["all", "failed"]).default("all"),
  limit: z.coerce.number().int().min(1).max(200).default(50),
});

@Controller("projects/:projectId/audit")
export class AuditController {
  constructor(@Inject(DB_TOKEN) private readonly db: Db) {}

  @Get()
  async list(@Req() req: FastifyRequest, @Param("projectId") projectId: string, @Query() query: Record<string, string>) {
    const uid = currentUserId(req);
    if (!uid) throw new DomainError("unauthorized", "로그인이 필요합니다");
    const actor = await resolveActor(this.db, uid, projectId);
    require(actor, "audit.view");
    const r = Q.safeParse(query);
    if (!r.success) throw new DomainError("invalid", "검색 조건이 올바르지 않습니다");
    const q = r.data;
    // 이 프로젝트의 기록 + 프로젝트와 상관없는 기록(로그인·토큰) 중 이 프로젝트 멤버가 한 것
    const members = this.db.select({ id: memberships.userId }).from(memberships).where(eq(memberships.projectId, projectId));
    const rows = await this.db
      .select({
        id: auditLogs.id,
        at: auditLogs.createdAt,
        action: auditLogs.action,
        status: auditLogs.status,
        detail: auditLogs.detail,
        ip: auditLogs.ip,
        userAgent: auditLogs.userAgent,
        actorId: auditLogs.actorId,
        actorName: users.name,
        actorLogin: users.githubLogin,
      })
      .from(auditLogs)
      .leftJoin(users, eq(users.id, auditLogs.actorId))
      .where(
        and(
          or(eq(auditLogs.projectId, projectId), and(isNull(auditLogs.projectId), inArray(auditLogs.actorId, members))),
          q.before ? lt(auditLogs.createdAt, new Date(q.before)) : undefined,
          q.action ? or(eq(auditLogs.action, q.action), like(auditLogs.action, `${q.action}.%`)) : undefined,
          q.actor ? eq(auditLogs.actorId, q.actor) : undefined,
          q.result === "failed" ? sql`${auditLogs.status} >= 400` : undefined,
        ),
      )
      .orderBy(desc(auditLogs.createdAt))
      .limit(q.limit + 1);
    const more = rows.length > q.limit;
    const items = rows.slice(0, q.limit).map((x) => ({ ...x, at: x.at.toISOString() }));
    return { items, next: more ? items[items.length - 1]!.at : null };
  }
}
