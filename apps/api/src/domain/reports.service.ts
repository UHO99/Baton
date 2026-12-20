/**
 * 일일·주간 보고서: 티켓 이력·배포·AI 상태에서 한 기간의 일을 모아 마크다운으로 만들고, Slack·Notion 으로 보낸다.
 *
 * 권한: 보기 = 프로젝트 멤버 모두, 만들기·저장 = report.create (팀장·개발자), 보낼 곳 연결·보내기·지우기 = report.manage (팀장).
 * 웹훅 주소·Notion 토큰은 봉투 암호화로만 두고 화면에는 돌려주지 않는다.
 * 시간대: CP_REPORT_UTC_OFFSET(분, 기본 540 = 한국). 자동 보내기 시각: CP_REPORT_HOUR(기본 18시), 주간은 금요일.
 */
import { and, desc, eq, gte, inArray, lt } from "drizzle-orm";
import { z } from "zod";
import type { Db } from "../db/client.js";
import { deployments, deployTargets, projects, reportChannels, reports, submissions, ticketAgents, ticketEvents, tickets, users } from "../db/schema.js";
import { open, seal } from "../deploy/secrets.js";
import { checkWebhook, type Fetch, notionPageId, SendError, sendNotion, sendSlack } from "../reports/senders.js";
import { type Actor, require } from "./access.js";
import { assertId, invalid, notFound } from "./errors.js";

const DATE = z
  .string()
  .regex(/^\d{4}-\d{2}-\d{2}$/, "날짜는 YYYY-MM-DD 형식입니다")
  .optional();
export const ReportRequest = z.object({ kind: z.enum(["daily", "weekly"], { message: "보고서 종류는 일일 또는 주간입니다" }), date: DATE });
export const SaveReport = ReportRequest.extend({
  /** 미리보기를 고친 본문. 없으면 다시 만든다 */
  body: z.string().max(60_000).optional(),
});
export const PublishReport = z.object({ channelIds: z.array(z.string()).min(1, "보낼 곳을 하나 이상 고르세요").max(10) });

const Label = z.string().trim().min(1, "이름이 필요합니다").max(60);
export const NewChannel = z.discriminatedUnion("provider", [
  z.object({ provider: z.literal("slack"), label: Label, webhookUrl: z.string().trim().min(1, "웹훅 주소가 필요합니다").max(500), autoDaily: z.boolean().default(false), autoWeekly: z.boolean().default(false) }),
  z.object({
    provider: z.literal("notion"),
    label: Label,
    token: z.string().trim().min(1, "통합 토큰이 필요합니다").max(500),
    parentPage: z.string().trim().min(1, "상위 페이지 주소나 ID 가 필요합니다").max(500),
    autoDaily: z.boolean().default(false),
    autoWeekly: z.boolean().default(false),
  }),
]);
export const UpdateChannel = z.object({
  label: Label.optional(),
  autoDaily: z.boolean().optional(),
  autoWeekly: z.boolean().optional(),
  /** Slack 웹훅 주소 또는 Notion 토큰을 바꾼다 */
  secret: z.string().trim().min(1).max(500).optional(),
  parentPage: z.string().trim().min(1).max(500).optional(),
});

const STATUS: Record<string, string> = { backlog: "대기", assigned: "할당됨", in_progress: "진행 중", review: "리뷰", done: "완료", on_hold: "보류", cancelled: "취소" };
const WEEKDAY = ["일", "월", "화", "수", "목", "금", "토"];

/** 이 지역 시각 기준의 날짜·요일·시 */
export function offsetMin(env: NodeJS.ProcessEnv = process.env) {
  const n = Number(env.CP_REPORT_UTC_OFFSET ?? 540);
  return Number.isFinite(n) ? n : 540;
}
function local(d: Date, off: number) {
  const x = new Date(d.getTime() + off * 60_000);
  return { y: x.getUTCFullYear(), m: x.getUTCMonth(), d: x.getUTCDate(), wd: x.getUTCDay(), h: x.getUTCHours(), ymd: x.toISOString().slice(0, 10) };
}
const fromLocal = (y: number, m: number, d: number, off: number) => new Date(Date.UTC(y, m, d) - off * 60_000);

/** 보고 기간 [start, end). 일일 = 그날 0시부터, 주간 = 그 주 월요일 0시부터 7일. 미래로는 넘기지 않는다 */
export function period(kind: "daily" | "weekly", date: string | undefined, now: Date, off: number) {
  const base = date ? (() => {
    const [y, m, d] = date.split("-").map(Number) as [number, number, number];
    return local(fromLocal(y, m - 1, d, off), off);
  })() : local(now, off);
  let start = fromLocal(base.y, base.m, base.d, off);
  if (kind === "weekly") start = new Date(start.getTime() - ((base.wd + 6) % 7) * 86_400_000);
  const end = new Date(start.getTime() + (kind === "daily" ? 1 : 7) * 86_400_000);
  if (start > now) throw invalid("앞으로 올 날의 보고서는 만들 수 없습니다");
  return { start, end, startYmd: local(start, off).ymd, endYmd: local(new Date(end.getTime() - 1), off).ymd };
}

type Built = { title: string; body: string; stats: Record<string, number>; periodStart: Date; periodEnd: Date };

export class ReportsService {
  private timer?: NodeJS.Timeout;

  constructor(
    private readonly db: Db,
    private readonly fetcher: Fetch = fetch,
    private readonly env: NodeJS.ProcessEnv = process.env,
    private readonly now: () => Date = () => new Date(),
  ) {}

  // ───────────── 보고서 만들기 ─────────────

  async build(projectId: string, kind: "daily" | "weekly", date?: string): Promise<Built> {
    const off = offsetMin(this.env);
    const now = this.now();
    const p = period(kind, date, now, off);
    const until = p.end < now ? p.end : now;
    const [proj] = await this.db.select({ key: projects.key, name: projects.name }).from(projects).where(eq(projects.id, projectId));
    if (!proj) throw notFound("프로젝트가 없습니다");

    const all = await this.db
      .select({ id: tickets.id, key: tickets.key, title: tickets.title, status: tickets.status, priority: tickets.priority, assigneeId: tickets.assigneeId, parentId: tickets.parentId, createdAt: tickets.createdAt })
      .from(tickets)
      .where(eq(tickets.projectId, projectId));
    const byId = new Map(all.map((t) => [t.id, t]));
    const ids = all.map((t) => t.id);
    const events = ids.length
      ? await this.db
          .select({ ticketId: ticketEvents.ticketId, type: ticketEvents.type, actorId: ticketEvents.actorId, payload: ticketEvents.payload, at: ticketEvents.createdAt })
          .from(ticketEvents)
          .where(and(inArray(ticketEvents.ticketId, ids), gte(ticketEvents.createdAt, p.start), lt(ticketEvents.createdAt, p.end)))
      : [];
    const people = new Map((await this.db.select({ id: users.id, name: users.name }).from(users)).map((u) => [u.id, u.name]));
    const who = (id: string | null | undefined) => (id ? (people.get(id) ?? "알 수 없음") : "미할당");
    const line = (t: { key: string; title: string; assigneeId: string | null }) => `- **${t.key}** ${t.title} · ${who(t.assigneeId)}`;

    const toOf = (e: (typeof events)[number]) => (e.payload as { to?: string }).to;
    const doneIds = [...new Set(events.filter((e) => toOf(e) === "done").map((e) => e.ticketId))].filter((id) => byId.get(id)?.status === "done");
    const createdIds = [...new Set(events.filter((e) => e.type === "created").map((e) => e.ticketId))];
    const merged = events.filter((e) => e.type === "pr_merged");
    const subs = await this.db
      .select({ ticketId: submissions.ticketId, number: submissions.number, status: submissions.status, authorId: submissions.authorId, at: submissions.createdAt })
      .from(submissions)
      .where(and(eq(submissions.projectId, projectId), gte(submissions.createdAt, p.start), lt(submissions.createdAt, p.end)));
    const pendingSubs = await this.db.select({ ticketId: submissions.ticketId, number: submissions.number }).from(submissions).where(and(eq(submissions.projectId, projectId), eq(submissions.status, "pending")));
    const deploys = await this.db
      .select({ name: deployTargets.name, env: deployTargets.environment, status: deployments.status, sha: deployments.commitSha, url: deployments.url, at: deployments.startedAt })
      .from(deployments)
      .innerJoin(deployTargets, eq(deployments.targetId, deployTargets.id))
      .where(and(eq(deployTargets.projectId, projectId), gte(deployments.startedAt, p.start), lt(deployments.startedAt, p.end)))
      .orderBy(desc(deployments.startedAt));
    const agents = await this.db.select({ ticketId: ticketAgents.ticketId, state: ticketAgents.state, userId: ticketAgents.userId }).from(ticketAgents).where(eq(ticketAgents.projectId, projectId));

    const openT = all.filter((t) => t.status !== "done" && t.status !== "cancelled");
    const inProgress = openT.filter((t) => t.status === "in_progress");
    const review = openT.filter((t) => t.status === "review");
    const onHold = openT.filter((t) => t.status === "on_hold");
    const blocked = agents.filter((a) => a.state === "blocked" && byId.has(a.ticketId));
    const urgent = openT.filter((t) => t.priority === "urgent" && t.status !== "in_progress");
    const okDeploys = deploys.filter((d) => d.status === "ready");
    const badDeploys = deploys.filter((d) => d.status === "error");
    const hhmm = (d: Date) => local(d, off).ymd.slice(5).replace("-", "/") + " " + new Date(d.getTime() + off * 60_000).toISOString().slice(11, 16);

    const stats = {
      done: doneIds.length,
      created: createdIds.length,
      inProgress: inProgress.length,
      review: review.length,
      merged: merged.length,
      deploys: okDeploys.length,
      deployFailures: badDeploys.length,
      blocked: blocked.length,
      open: openT.length,
    };

    const day = local(p.start, off);
    const title =
      kind === "daily"
        ? `${proj.key} 일일 보고 · ${p.startYmd} (${WEEKDAY[day.wd]})`
        : `${proj.key} 주간 보고 · ${p.startYmd} ~ ${p.endYmd}`;
    const md: string[] = [`# ${title}`, ""];
    md.push("## 요약");
    md.push(`- 완료 **${stats.done}** · 새 티켓 **${stats.created}** · 진행 중 **${stats.inProgress}** · 리뷰 대기 **${stats.review}**`);
    md.push(`- PR 머지 **${stats.merged}** · 배포 **${stats.deploys}**${stats.deployFailures ? ` (실패 ${stats.deployFailures})` : ""} · 남은 티켓 **${stats.open}**`);
    if (until < p.end) md.push(`- ${hhmm(until)} 까지의 기록입니다`);
    md.push("");

    const section = (head: string, rows: string[], empty?: string) => {
      if (!rows.length && !empty) return;
      md.push(`## ${head}`, ...(rows.length ? rows : [`- ${empty}`]), "");
    };
    section("완료한 일", doneIds.map((id) => line(byId.get(id)!)), "완료한 티켓이 없습니다");
    section("진행 중", inProgress.map(line), "진행 중인 티켓이 없습니다");
    section("리뷰 대기", [
      ...review.map(line),
      ...pendingSubs.filter((s) => byId.has(s.ticketId) && byId.get(s.ticketId)!.status !== "review").map((s) => `- **${byId.get(s.ticketId)!.key}** 제출 #${s.number} 검토 대기`),
    ]);
    section(
      "막힌 일",
      [
        ...blocked.map((a) => `- **${byId.get(a.ticketId)!.key}** ${byId.get(a.ticketId)!.title} · AI가 입력을 기다립니다 (${who(a.userId)})`),
        ...onHold.map((t) => `- **${t.key}** ${t.title} · 보류`),
        ...badDeploys.map((d) => `- 배포 실패: ${d.name} (${d.env}) · ${hhmm(d.at)}`),
        ...urgent.map((t) => `- **${t.key}** ${t.title} · 긴급인데 시작 전입니다 (${STATUS[t.status]})`),
      ],
    );
    section("새로 만든 티켓", createdIds.map((id) => byId.get(id)).filter((t) => !!t).map((t) => `${line(t)} · ${STATUS[t.status]}`));
    section("PR·제출", [
      ...merged.map((e) => `- **${byId.get(e.ticketId)?.key ?? "?"}** PR #${(e.payload as { number?: number }).number ?? "?"} 머지`),
      ...subs.map((s) => `- **${byId.get(s.ticketId)?.key ?? "?"}** 제출 #${s.number} · ${({ pending: "검토 대기", accepted: "반영됨", rejected: "반려", superseded: "대체됨" } as const)[s.status]} · ${who(s.authorId)}`),
    ]);
    section("배포", deploys.map((d) => `- ${d.name} (${d.env}) · ${d.status === "ready" ? "성공" : d.status === "error" ? "실패" : d.status} · ${hhmm(d.at)}${d.sha ? ` · \`${d.sha.slice(0, 7)}\`` : ""}`));

    // 사람별: 이 기간에 이력을 남겼거나 진행 중인 티켓이 있는 사람
    const per = new Map<string, { done: number; doing: number; acts: number }>();
    const bump = (id: string | null, k: "done" | "doing" | "acts") => {
      if (!id) return;
      const r = per.get(id) ?? { done: 0, doing: 0, acts: 0 };
      r[k]++;
      per.set(id, r);
    };
    for (const id of doneIds) bump(byId.get(id)!.assigneeId, "done");
    for (const t of inProgress) bump(t.assigneeId, "doing");
    for (const e of events) bump(e.actorId, "acts");
    section(
      "사람별",
      [...per.entries()].sort((a, b) => b[1].done - a[1].done || b[1].acts - a[1].acts).map(([id, r]) => `- ${who(id)} · 완료 ${r.done} · 진행 ${r.doing} · 활동 ${r.acts}`),
    );
    return { title, body: md.join("\n").trimEnd() + "\n", stats, periodStart: p.start, periodEnd: p.end };
  }

  async preview(actor: Actor, kind: "daily" | "weekly", date?: string) {
    require(actor, "report.create");
    const b = await this.build(actor.projectId, kind, date);
    return { ...b, kind };
  }

  async list(actor: Actor) {
    return this.db.select().from(reports).where(eq(reports.projectId, actor.projectId)).orderBy(desc(reports.createdAt)).limit(60);
  }

  async save(actor: Actor, input: z.infer<typeof SaveReport>) {
    require(actor, "report.create");
    const b = await this.build(actor.projectId, input.kind, input.date);
    const body = input.body?.trim() ? input.body : b.body;
    const title = body.match(/^# (.+)$/m)?.[1]?.trim() || b.title;
    const [r] = await this.db
      .insert(reports)
      .values({ orgId: actor.orgId, projectId: actor.projectId, kind: input.kind, periodStart: b.periodStart, periodEnd: b.periodEnd, title, body, stats: b.stats, createdBy: actor.userId })
      .returning();
    return r!;
  }

  private async getReport(projectId: string, id: string) {
    assertId(id, "보고서");
    const [r] = await this.db.select().from(reports).where(and(eq(reports.id, id), eq(reports.projectId, projectId)));
    if (!r) throw notFound("보고서가 없습니다");
    return r;
  }

  async remove(actor: Actor, id: string) {
    require(actor, "report.manage");
    await this.getReport(actor.projectId, id);
    await this.db.delete(reports).where(eq(reports.id, id));
    return { ok: true };
  }

  // ───────────── 보낼 곳 ─────────────

  private view(c: typeof reportChannels.$inferSelect) {
    const { secretSealed: _s, orgId: _o, ...rest } = c;
    return rest;
  }

  async channels(actor: Actor) {
    const rows = await this.db.select().from(reportChannels).where(eq(reportChannels.projectId, actor.projectId)).orderBy(reportChannels.createdAt);
    return rows.map((c) => this.view(c));
  }

  async addChannel(actor: Actor, input: z.infer<typeof NewChannel>) {
    require(actor, "report.manage");
    let secret: string;
    let parent: string | null = null;
    if (input.provider === "slack") {
      const bad = checkWebhook(input.webhookUrl, this.env);
      if (bad) throw invalid(bad);
      secret = input.webhookUrl;
    } else {
      parent = notionPageId(input.parentPage);
      if (!parent) throw invalid("Notion 페이지 주소나 32자리 페이지 ID 가 필요합니다");
      secret = input.token;
    }
    const [c] = await this.db
      .insert(reportChannels)
      .values({ orgId: actor.orgId, projectId: actor.projectId, provider: input.provider, label: input.label, secretSealed: seal(secret), notionParent: parent, autoDaily: input.autoDaily, autoWeekly: input.autoWeekly, createdBy: actor.userId })
      .returning();
    return this.view(c!);
  }

  private async getChannel(projectId: string, id: string) {
    assertId(id, "보낼 곳");
    const [c] = await this.db.select().from(reportChannels).where(and(eq(reportChannels.id, id), eq(reportChannels.projectId, projectId)));
    if (!c) throw notFound("보낼 곳이 없습니다");
    return c;
  }

  async updateChannel(actor: Actor, id: string, input: z.infer<typeof UpdateChannel>) {
    require(actor, "report.manage");
    const c = await this.getChannel(actor.projectId, id);
    const set: Partial<typeof reportChannels.$inferInsert> = {};
    if (input.label !== undefined) set.label = input.label;
    if (input.autoDaily !== undefined) set.autoDaily = input.autoDaily;
    if (input.autoWeekly !== undefined) set.autoWeekly = input.autoWeekly;
    if (input.secret !== undefined) {
      if (c.provider === "slack") {
        const bad = checkWebhook(input.secret, this.env);
        if (bad) throw invalid(bad);
      }
      set.secretSealed = seal(input.secret);
    }
    if (input.parentPage !== undefined) {
      if (c.provider !== "notion") throw invalid("상위 페이지는 Notion 에만 있습니다");
      const parent = notionPageId(input.parentPage);
      if (!parent) throw invalid("Notion 페이지 주소나 32자리 페이지 ID 가 필요합니다");
      set.notionParent = parent;
    }
    if (!Object.keys(set).length) return this.view(c);
    const [u] = await this.db.update(reportChannels).set(set).where(eq(reportChannels.id, id)).returning();
    return this.view(u!);
  }

  async removeChannel(actor: Actor, id: string) {
    require(actor, "report.manage");
    await this.getChannel(actor.projectId, id);
    await this.db.delete(reportChannels).where(eq(reportChannels.id, id));
    return { ok: true };
  }

  private async deliver(c: typeof reportChannels.$inferSelect, body: string) {
    const secret = open(c.secretSealed);
    const link = this.env.WEB_URL ? `${this.env.WEB_URL.replace(/\/$/, "")}/` : undefined;
    return c.provider === "slack" ? sendSlack(this.fetcher, secret, body, link) : sendNotion(this.fetcher, secret, c.notionParent ?? "", body, this.env);
  }

  /** 시험 보내기: 짧은 확인 글 하나 */
  async testChannel(actor: Actor, id: string) {
    require(actor, "report.manage");
    const c = await this.getChannel(actor.projectId, id);
    try {
      const r = await this.deliver(c, `# Control Plane 연결 확인\n\n## 확인\n- «${c.label}» 로 보고서를 보낼 수 있습니다\n`);
      return { ok: true, url: r.url };
    } catch (e) {
      return { ok: false, error: e instanceof SendError ? e.message : `보내지 못했습니다: ${(e as Error).message}` };
    }
  }

  async publish(actor: Actor, id: string, input: z.infer<typeof PublishReport>) {
    require(actor, "report.manage");
    const r = await this.getReport(actor.projectId, id);
    const chans = await Promise.all([...new Set(input.channelIds)].map((c) => this.getChannel(actor.projectId, c)));
    return this.publishTo(r, chans);
  }

  private async publishTo(r: typeof reports.$inferSelect, chans: (typeof reportChannels.$inferSelect)[]) {
    const results: (typeof reports.$inferSelect)["deliveries"] = [];
    for (const c of chans) {
      const at = this.now().toISOString();
      try {
        const out = await this.deliver(c, r.body);
        results.push({ channelId: c.id, provider: c.provider, label: c.label, at, ok: true, ...(out.url ? { url: out.url } : {}) });
      } catch (e) {
        results.push({ channelId: c.id, provider: c.provider, label: c.label, at, ok: false, error: e instanceof SendError ? e.message : `보내지 못했습니다: ${(e as Error).message}` });
      }
    }
    // 동시에 다른 요청이 보낸 기록을 덮지 않도록 지금 값에 붙인다
    const [cur] = await this.db.select({ d: reports.deliveries }).from(reports).where(eq(reports.id, r.id));
    const [u] = await this.db.update(reports).set({ deliveries: [...(cur?.d ?? []), ...results] }).where(eq(reports.id, r.id)).returning();
    return { report: u!, results };
  }

  // ───────────── 자동 보내기 ─────────────

  start(intervalMs = 5 * 60_000) {
    if (this.timer) return;
    this.timer = setInterval(() => void this.tick().catch(() => undefined), intervalMs);
    this.timer.unref();
  }

  stop() {
    clearInterval(this.timer);
    this.timer = undefined;
  }

  /** 정해진 시각이 지났고 오늘(이번 주) 아직 안 보낸 곳에 보낸다. 같은 프로젝트·기간 보고서는 하나만 만든다 */
  async tick() {
    const off = offsetMin(this.env);
    const hour = Number(this.env.CP_REPORT_HOUR ?? 18);
    const now = local(this.now(), off);
    if (now.h < hour) return { sent: 0 };
    const todo: { kind: "daily" | "weekly"; key: string }[] = [{ kind: "daily", key: now.ymd }];
    if (now.wd === 5) todo.push({ kind: "weekly", key: period("weekly", now.ymd, this.now(), off).startYmd });
    let sent = 0;
    for (const { kind, key } of todo) {
      const chans = (await this.db.select().from(reportChannels).where(eq(kind === "daily" ? reportChannels.autoDaily : reportChannels.autoWeekly, true))).filter((c) => c.lastAuto[kind] !== key);
      const byProject = new Map<string, typeof chans>();
      for (const c of chans) byProject.set(c.projectId, [...(byProject.get(c.projectId) ?? []), c]);
      for (const [projectId, list] of byProject) {
        const b = await this.build(projectId, kind, now.ymd);
        const [r] = await this.db
          .insert(reports)
          .values({ orgId: list[0]!.orgId, projectId, kind, periodStart: b.periodStart, periodEnd: b.periodEnd, title: b.title, body: b.body, stats: b.stats, createdBy: null })
          .returning();
        await this.publishTo(r!, list);
        for (const c of list) await this.db.update(reportChannels).set({ lastAuto: { ...c.lastAuto, [kind]: key } }).where(eq(reportChannels.id, c.id));
        sent += list.length;
      }
    }
    return { sent };
  }
}
