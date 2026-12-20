/**
 * AI 에이전트 상태 (9단계 Herdr 연동).
 * 데스크톱 앱이 Herdr 탭 상태를 보고하면 마지막 상태를 저장하고, "입력 대기"와 "끝남"으로 바뀔 때만 티켓 이력을 남겨
 * 담당자에게 알림이 가게 한다 (작업 중·대기는 자주 바뀌어 이력에 넣지 않는다).
 */
import { and, eq } from "drizzle-orm";
import { z } from "zod";
import type { Db } from "../db/client.js";
import { ticketAgents, ticketEvents, tickets, users } from "../db/schema.js";
import type { Actor } from "./access.js";
import { assertId, forbidden, notFound } from "./errors.js";

export const AgentReport = z.object({
  state: z.enum(["working", "idle", "blocked", "done", "stopped", "unknown"]),
  tool: z.string().trim().min(1).max(30).default("herdr"),
});

export class AgentsService {
  constructor(private readonly db: Db) {}

  async report(actor: Actor, ticketId: string, input: z.infer<typeof AgentReport>) {
    assertId(ticketId, "티켓");
    const [t] = await this.db.select().from(tickets).where(and(eq(tickets.id, ticketId), eq(tickets.projectId, actor.projectId)));
    if (!t) throw notFound("티켓이 없습니다");
    // 자기 PC에서 그 티켓을 작업하는 사람(담당자)이나 팀장만
    if (t.assigneeId !== actor.userId && actor.role !== "lead") throw forbidden("담당한 티켓의 에이전트 상태만 알릴 수 있습니다");
    const [prev] = await this.db.select().from(ticketAgents).where(eq(ticketAgents.ticketId, ticketId));
    const now = new Date();
    await this.db
      .insert(ticketAgents)
      .values({ ticketId, projectId: actor.projectId, orgId: actor.orgId, userId: actor.userId, tool: input.tool, state: input.state, updatedAt: now })
      .onConflictDoUpdate({ target: ticketAgents.ticketId, set: { userId: actor.userId, tool: input.tool, state: input.state, updatedAt: now } });
    const changed = prev?.state !== input.state;
    if (changed && (input.state === "blocked" || input.state === "done")) {
      // 사람이 한 일이 아니라 에이전트가 한 일로 남긴다 (actorId 없음): 담당자 자신에게도 알림이 간다
      await this.db.insert(ticketEvents).values({
        orgId: actor.orgId,
        ticketId,
        type: input.state === "blocked" ? "agent_blocked" : "agent_done",
        actorId: null,
        payload: { tool: input.tool, by: actor.userId },
      });
    }
    return { ticketId, state: input.state, changed };
  }

  /** 프로젝트의 에이전트 상태 (보드 배지) */
  async list(actor: Actor) {
    return this.db
      .select({ ticketId: ticketAgents.ticketId, state: ticketAgents.state, tool: ticketAgents.tool, updatedAt: ticketAgents.updatedAt, user: users.name })
      .from(ticketAgents)
      .innerJoin(users, eq(users.id, ticketAgents.userId))
      .where(eq(ticketAgents.projectId, actor.projectId));
  }
}
