/**
 * 로그 뷰어 (9단계). 기본은 저장하지 않는 실시간 중계: 요청마다 플랫폼에서 읽어 마스킹해 넘긴다.
 * 권한: dev 로그는 팀장·개발자, 운영(prod) 로그는 팀장만 (서버에서 막는다).
 * 티켓에 붙이는 것은 dev 로그만, 마스킹을 다시 거쳐 최대 50줄을 티켓 이력에 남긴다.
 */
import { and, eq } from "drizzle-orm";
import { canViewLogs } from "@cp/shared";
import { z } from "zod";
import type { Db } from "../db/client.js";
import { deployTargets, ticketEvents, tickets } from "../db/schema.js";
import { type Actor } from "../domain/access.js";
import { assertId, forbidden, invalid, notFound } from "../domain/errors.js";
import { open } from "./secrets.js";
import { type DeployBases, DeployError } from "./adapters.js";
import { fetchLogs, type LogLine, maskLog } from "./logs.js";

/** 로그를 읽어 올 수 있는 플랫폼 */
export const LOG_PROVIDERS = ["vercel", "render", "fake"] as const;

export const LogsQuery = z.object({
  since: z.iso.datetime({ offset: true }).optional(),
  until: z.iso.datetime({ offset: true }).optional(),
  level: z.enum(["debug", "info", "warn", "error"]).optional(),
  q: z.string().max(200).optional(),
  limit: z.coerce.number().int().min(1).max(500).default(200),
  deployment: z.string().max(100).optional(),
  follow: z.enum(["0", "1"]).optional(),
});

export const AttachBody = z.object({
  targetId: z.uuid(),
  note: z.string().trim().max(500).default(""),
  lines: z
    .array(z.object({ at: z.string().max(40), level: z.enum(["debug", "info", "warn", "error"]), message: z.string().max(4000) }))
    .min(1, "붙일 로그 줄을 고르세요")
    .max(50, "한 번에 50줄까지 붙일 수 있습니다"),
});

const RANK = { debug: 0, info: 1, warn: 2, error: 3 } as const;

export class LogsService {
  constructor(
    private readonly db: Db,
    private readonly bases: DeployBases,
  ) {}

  private async target(actor: Actor, id: string) {
    assertId(id, "배포 대상");
    const [t] = await this.db.select().from(deployTargets).where(and(eq(deployTargets.id, id), eq(deployTargets.projectId, actor.projectId)));
    if (!t) throw notFound("배포 대상이 없습니다");
    if (!canViewLogs(actor.role, t.environment))
      throw forbidden(t.environment === "prod" ? "운영(prod) 로그는 팀장만 볼 수 있습니다" : "로그를 볼 권한이 없습니다");
    return t;
  }

  /** 볼 수 있는 배포 대상 (로그 화면의 선택지) */
  async targets(actor: Actor) {
    const rows = await this.db.select().from(deployTargets).where(eq(deployTargets.projectId, actor.projectId));
    return rows
      // 로그를 읽을 수 있는 플랫폼만 (Netlify·GitHub Actions 는 배포 기록만)
      .filter((t) => canViewLogs(actor.role, t.environment) && (LOG_PROVIDERS as readonly string[]).includes(t.provider))
      .map((t) => ({ id: t.id, name: t.name, environment: t.environment, provider: t.provider }));
  }

  async read(actor: Actor, targetId: string, q: z.infer<typeof LogsQuery>) {
    const t = await this.target(actor, targetId);
    const until = q.until ? new Date(q.until) : new Date();
    const since = q.since ? new Date(q.since) : new Date(until.getTime() - 60 * 60 * 1000);
    if (since > until) throw invalid("시작 시각이 끝 시각보다 늦습니다");
    if (until.getTime() - since.getTime() > 7 * 24 * 3600 * 1000) throw invalid("한 번에 7일까지 볼 수 있습니다");
    let lines: LogLine[];
    try {
      lines = await fetchLogs(this.bases, t, t.tokenSealed ? open(t.tokenSealed) : null, { since, until, limit: q.limit, deployment: q.deployment });
    } catch (e) {
      if (e instanceof DeployError) throw invalid(e.message);
      throw e;
    }
    const needle = q.q?.toLowerCase();
    const out = lines
      .map((l) => ({ ...l, message: maskLog(l.message) }))
      .filter((l) => !q.level || RANK[l.level] >= RANK[q.level])
      // 찾기는 가린 뒤의 글에서 한다 (가린 값으로 원래 값을 알아낼 수 없게)
      .filter((l) => !needle || l.message.toLowerCase().includes(needle))
      .sort((a, b) => a.at.localeCompare(b.at))
      .slice(-q.limit);
    return {
      target: { id: t.id, name: t.name, environment: t.environment, provider: t.provider },
      since: since.toISOString(),
      until: until.toISOString(),
      lines: out,
      stored: false,
    };
  }

  /** 오류 로그 몇 줄을 티켓에 붙인다 (dev만, 다시 마스킹) */
  async attach(actor: Actor, ticketId: string, body: z.infer<typeof AttachBody>) {
    const t = await this.target(actor, body.targetId);
    if (t.environment !== "dev") throw forbidden("티켓에는 dev 로그만 붙일 수 있습니다 (운영 로그는 팀장만 보는 정보라 티켓에 남기지 않습니다)");
    assertId(ticketId, "티켓");
    const [tk] = await this.db.select({ id: tickets.id }).from(tickets).where(and(eq(tickets.id, ticketId), eq(tickets.projectId, actor.projectId)));
    if (!tk) throw notFound("티켓이 없습니다");
    const lines = body.lines.map((l) => ({ ...l, message: maskLog(l.message).slice(0, 1000) }));
    const [e] = await this.db
      .insert(ticketEvents)
      .values({
        orgId: actor.orgId,
        ticketId,
        type: "log_attached",
        actorId: actor.userId,
        payload: { target: t.name, environment: t.environment, note: maskLog(body.note), lines },
      })
      .returning({ id: ticketEvents.id });
    return { id: e!.id, lines: lines.length };
  }
}
