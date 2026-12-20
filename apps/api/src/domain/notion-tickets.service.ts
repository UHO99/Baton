/**
 * 티켓을 Notion 데이터베이스에 기록한다 (티켓 하나 = Notion 페이지 하나).
 *
 * 연결 두 가지
 *  - 상위 페이지를 주면 우리 형식(제목·키·상태·우선순위·담당자·토픽·상위 티켓·PR·브랜치·만든 날)의 데이터베이스를 새로 만든다.
 *  - 이미 있는 데이터베이스를 주면 속성 이름·종류로 우리 칸을 맞춘다. 못 맞춘 칸은 페이지 본문에만 적는다.
 * 페이지 본문 = 설명 · 완료 조건(체크 목록) · 하위 티켓 · 제출 · 기록(최근 이력).
 * 같은 내용이면 다시 보내지 않는다(hash). 자동 기록을 켜 두면 1분마다 바뀐 티켓만 보낸다.
 *
 * 권한: 연결·전체 기록 = report.manage(팀장), 티켓 하나 기록 = ticket.export(팀장·개발자), 상태 보기 = 멤버 모두.
 * 시험에서는 NOTION_API_BASE 로 가짜 서버를 쓴다.
 */
import { createHash } from "node:crypto";
import { and, asc, desc, eq, inArray } from "drizzle-orm";
import { z } from "zod";
import type { Db } from "../db/client.js";
import { notionTicketSync, submissions, ticketEvents, ticketNotionPages, tickets, users } from "../db/schema.js";
import { open, seal } from "../deploy/secrets.js";
import { type Fetch, notionPageId, SendError } from "../reports/senders.js";
import { type Actor, require } from "./access.js";
import { assertId, invalid, notFound } from "./errors.js";

export const ConnectNotion = z
  .object({
    token: z.string().trim().min(1, "통합 토큰이 필요합니다").max(500),
    /** 이미 있는 데이터베이스 주소·ID */
    database: z.string().trim().max(500).optional(),
    /** 새 데이터베이스를 만들 상위 페이지 주소·ID */
    parentPage: z.string().trim().max(500).optional(),
    autoSync: z.boolean().default(true),
  })
  .refine((v) => !!v.database !== !!v.parentPage, "기존 데이터베이스나 새로 만들 상위 페이지 중 하나만 주세요");
export const UpdateNotion = z.object({ autoSync: z.boolean() });

const STATUS: Record<string, string> = { backlog: "대기", assigned: "할당됨", in_progress: "진행 중", review: "리뷰", done: "완료", on_hold: "보류", cancelled: "취소" };
const STATUS_COLOR: Record<string, string> = { 대기: "gray", 할당됨: "blue", "진행 중": "purple", 리뷰: "yellow", 완료: "green", 보류: "orange", 취소: "red" };
const PRIORITY: Record<string, string> = { low: "낮음", medium: "보통", high: "높음", urgent: "긴급" };
const PRIORITY_COLOR: Record<string, string> = { 낮음: "gray", 보통: "default", 높음: "orange", 긴급: "red" };
const SUB = { pending: "검토 대기", accepted: "반영됨", rejected: "반려", superseded: "대체됨" } as const;
const EVENT: Record<string, string> = {
  created: "생성",
  assigned: "할당",
  claimed: "가져감",
  status_changed: "상태 변경",
  branch_created: "브랜치 생성",
  main_merged: "main 변경 합침",
  deployed: "배포됨",
  pushed: "첫 푸시",
  pr_draft_opened: "초안 PR 열림",
  pr_opened: "PR 열림",
  pr_merged: "PR 머지",
  pr_closed: "PR 닫힘",
  submitted: "제출",
  submission_accepted: "제출 수락",
  submission_rejected: "제출 반려",
  log_attached: "로그 첨부",
  agent_blocked: "AI가 입력을 기다림",
  agent_done: "AI 작업 끝남",
  moved: "옮김",
};

/** 우리 칸: 새로 만들 때의 이름·종류와, 기존 데이터베이스에서 맞출 때 받아 주는 이름·종류 */
const FIELDS = {
  title: { name: "제목", type: "title", aliases: [], accept: ["title"] },
  key: { name: "키", type: "rich_text", aliases: ["key", "티켓", "티켓 키", "id"], accept: ["rich_text"] },
  status: { name: "상태", type: "select", aliases: ["status", "진행 상태"], accept: ["select", "status"] },
  priority: { name: "우선순위", type: "select", aliases: ["priority", "중요도"], accept: ["select"] },
  assignee: { name: "담당자", type: "rich_text", aliases: ["assignee", "담당"], accept: ["rich_text"] },
  topics: { name: "토픽", type: "multi_select", aliases: ["topics", "topic", "태그", "tags"], accept: ["multi_select"] },
  parent: { name: "상위 티켓", type: "rich_text", aliases: ["parent", "상위"], accept: ["rich_text"] },
  pr: { name: "PR", type: "url", aliases: ["pull request", "pr 주소"], accept: ["url"] },
  branch: { name: "브랜치", type: "rich_text", aliases: ["branch"], accept: ["rich_text"] },
  created: { name: "만든 날", type: "date", aliases: ["created", "생성일", "만든 날짜"], accept: ["date"] },
} as const;
type Field = keyof typeof FIELDS;

const cut = (s: string, n = 1900) => (s.length > n ? `${s.slice(0, n - 1)}…` : s);
const txt = (s: string) => [{ type: "text", text: { content: cut(s) } }];
/** Notion 선택지 이름에는 쉼표를 쓸 수 없다 */
const opt = (s: string) => cut(s.replace(/,/g, " "), 100);

/** 기존 데이터베이스 속성 → 우리 칸 연결 */
export function mapProperties(schema: Record<string, { type: string }>): Record<string, string> {
  const out: Record<string, string> = {};
  const entries = Object.entries(schema);
  for (const [f, def] of Object.entries(FIELDS) as [Field, (typeof FIELDS)[Field]][]) {
    const names = [def.name, ...def.aliases].map((n) => n.toLowerCase());
    const hit =
      f === "title"
        ? entries.find(([, p]) => p.type === "title")
        : entries.find(([n, p]) => names.includes(n.trim().toLowerCase()) && (def.accept as readonly string[]).includes(p.type));
    if (hit) out[f] = hit[0];
  }
  return out;
}

export interface TicketDoc {
  id: string;
  key: string;
  title: string;
  description: string;
  acceptanceCriteria: string[];
  status: string;
  priority: string;
  topics: string[];
  branch: string | null;
  prUrl: string | null;
  prNumber: number | null;
  createdAt: Date;
  assignee: string | null;
  parent: string | null;
  children: { key: string; title: string; status: string }[];
  submissions: { number: number; status: keyof typeof SUB; author: string }[];
  events: { type: string; at: Date; actor: string | null; payload: Record<string, unknown> }[];
}

/** 속성 값 (그 데이터베이스의 속성 종류에 맞춰) */
export function properties(d: TicketDoc, mapping: Record<string, string>, types: Record<string, string>) {
  const val: Record<Field, unknown> = {
    title: d.title,
    key: d.key,
    status: STATUS[d.status] ?? d.status,
    priority: PRIORITY[d.priority] ?? d.priority,
    assignee: d.assignee ?? "",
    topics: d.topics,
    parent: d.parent ?? "",
    pr: d.prUrl,
    branch: d.branch ?? "",
    created: d.createdAt.toISOString(),
  };
  const props: Record<string, unknown> = {};
  for (const [f, prop] of Object.entries(mapping) as [Field, string][]) {
    const v = val[f];
    switch (types[prop]) {
      case "title":
        props[prop] = { title: txt(String(v)) };
        break;
      case "rich_text":
        props[prop] = { rich_text: v ? txt(String(v)) : [] };
        break;
      case "select":
        props[prop] = { select: v ? { name: opt(String(v)) } : null };
        break;
      case "status":
        props[prop] = { status: { name: opt(String(v)) } };
        break;
      case "multi_select":
        props[prop] = { multi_select: (v as string[]).map((n) => ({ name: opt(n.replace(/>/g, " › ")) })) };
        break;
      case "url":
        props[prop] = { url: (v as string | null) || null };
        break;
      case "date":
        props[prop] = { date: { start: String(v) } };
        break;
    }
  }
  return props;
}

const h2 = (s: string) => ({ object: "block", type: "heading_2", heading_2: { rich_text: txt(s) } });
const para = (s: string) => ({ object: "block", type: "paragraph", paragraph: { rich_text: txt(s) } });
const bullet = (s: string) => ({ object: "block", type: "bulleted_list_item", bulleted_list_item: { rich_text: txt(s) } });
const todo = (s: string, checked: boolean) => ({ object: "block", type: "to_do", to_do: { rich_text: txt(s), checked } });

/** 페이지 본문 */
export function blocks(d: TicketDoc, off = 540) {
  const when = (t: Date) => new Date(t.getTime() + off * 60_000).toISOString().slice(5, 16).replace("-", "/").replace("T", " ");
  const out: Record<string, unknown>[] = [];
  out.push(h2("설명"));
  const desc = d.description.trim();
  out.push(...(desc ? desc.split(/\n{2,}/).map((p) => para(p)) : [para("설명이 없습니다.")]));
  if (d.acceptanceCriteria.length) out.push(h2("완료 조건"), ...d.acceptanceCriteria.map((c) => todo(c, d.status === "done")));
  if (d.children.length) out.push(h2("하위 티켓"), ...d.children.map((c) => bullet(`${c.key} ${c.title} · ${STATUS[c.status] ?? c.status}`)));
  if (d.prNumber || d.submissions.length)
    out.push(h2("PR·제출"), ...(d.prNumber ? [bullet(`PR #${d.prNumber}${d.prUrl ? ` · ${d.prUrl}` : ""}`)] : []), ...d.submissions.map((s) => bullet(`제출 #${s.number} · ${SUB[s.status]} · ${s.author}`)));
  if (d.events.length)
    out.push(
      h2("기록"),
      ...d.events.slice(-30).map((e) => {
        const to = (e.payload as { to?: string }).to;
        return bullet(`${when(e.at)} · ${EVENT[e.type] ?? e.type}${to ? ` → ${STATUS[to] ?? to}` : ""} · ${e.actor ?? "시스템"}`);
      }),
    );
  return out;
}

/** 새로 만들 데이터베이스의 속성 */
function schemaForNew() {
  const p: Record<string, unknown> = {};
  for (const def of Object.values(FIELDS)) {
    if (def.type === "select" && def.name === "상태") p[def.name] = { select: { options: Object.entries(STATUS_COLOR).map(([name, color]) => ({ name, color })) } };
    else if (def.type === "select") p[def.name] = { select: { options: Object.entries(PRIORITY_COLOR).map(([name, color]) => ({ name, color })) } };
    else p[def.name] = { [def.type]: {} };
  }
  return p;
}

export class NotionTicketsService {
  private timer?: NodeJS.Timeout;
  private running = false;

  constructor(
    private readonly db: Db,
    private readonly fetcher: Fetch = fetch,
    private readonly env: NodeJS.ProcessEnv = process.env,
  ) {}

  // ───────────── Notion 호출 ─────────────

  private async call<T>(token: string, method: string, path: string, body?: unknown): Promise<T> {
    const base = (this.env.NOTION_API_BASE ?? "https://api.notion.com").replace(/\/$/, "");
    for (let attempt = 0; ; attempt++) {
      const res = await this.fetcher(`${base}${path}`, {
        method,
        headers: { authorization: `Bearer ${token}`, "notion-version": "2022-06-28", "content-type": "application/json" },
        body: body === undefined ? undefined : JSON.stringify(body),
        signal: AbortSignal.timeout(20_000),
      });
      // 초당 3번 제한: 기다렸다가 두 번까지 다시
      if (res.status === 429 && attempt < 2) {
        await new Promise((r) => setTimeout(r, Number(res.headers.get("retry-after") ?? 1) * 1000));
        continue;
      }
      if (res.ok) return (await res.json()) as T;
      const t = await res.text().catch(() => "");
      let msg = t;
      try {
        msg = (JSON.parse(t) as { message?: string }).message ?? t;
      } catch {
        /* 문자 그대로 */
      }
      if (res.status === 401) throw new SendError("Notion 이 토큰을 받지 않았습니다. 통합 토큰을 다시 넣으세요");
      if (res.status === 404) throw new SendError("Notion 에서 찾지 못했습니다. 그 페이지·데이터베이스의 «연결»에 이 통합을 추가했는지 확인하세요");
      throw new SendError(`Notion 이 받지 않았습니다: ${cut(msg || `HTTP ${res.status}`, 200)}`);
    }
  }

  // ───────────── 연결 ─────────────

  private async config(projectId: string) {
    const [c] = await this.db.select().from(notionTicketSync).where(eq(notionTicketSync.projectId, projectId));
    return c;
  }

  async status(actor: Actor) {
    const c = await this.config(actor.projectId);
    if (!c) return { connected: false as const };
    const pages = await this.db.select({ pageId: ticketNotionPages.pageId, error: ticketNotionPages.error, syncedAt: ticketNotionPages.syncedAt }).from(ticketNotionPages).where(eq(ticketNotionPages.projectId, actor.projectId));
    const total = (await this.db.select({ id: tickets.id }).from(tickets).where(eq(tickets.projectId, actor.projectId))).length;
    const last = pages.map((p) => p.syncedAt?.getTime() ?? 0).reduce((a, b) => Math.max(a, b), 0);
    return {
      connected: true as const,
      databaseTitle: c.databaseTitle,
      databaseUrl: c.databaseUrl,
      mapping: c.mapping,
      unmapped: (Object.keys(FIELDS) as Field[]).filter((f) => !c.mapping[f]).map((f) => FIELDS[f].name),
      autoSync: c.autoSync,
      total,
      synced: pages.filter((p) => p.pageId && !p.error).length,
      failed: pages.filter((p) => p.error).length,
      lastSyncedAt: last ? new Date(last).toISOString() : null,
    };
  }

  async connect(actor: Actor, input: z.infer<typeof ConnectNotion>) {
    require(actor, "report.manage");
    let db: { id: string; url?: string; title?: { plain_text?: string }[]; properties: Record<string, { type: string }> };
    if (input.parentPage) {
      const parent = notionPageId(input.parentPage);
      if (!parent) throw invalid("Notion 페이지 주소나 32자리 페이지 ID 가 필요합니다");
      db = await this.call<typeof db>(input.token, "POST", "/v1/databases", {
        parent: { type: "page_id", page_id: parent },
        title: txt("티켓"),
        properties: schemaForNew(),
      }).catch((e) => {
        throw e instanceof SendError ? invalid(e.message) : e;
      });
    } else {
      const id = notionPageId(input.database!);
      if (!id) throw invalid("Notion 데이터베이스 주소나 32자리 ID 가 필요합니다");
      db = await this.call<typeof db>(input.token, "GET", `/v1/databases/${id}`).catch((e) => {
        throw e instanceof SendError ? invalid(e.message) : e;
      });
    }
    const mapping = mapProperties(db.properties ?? {});
    if (!mapping.title) throw invalid("그 데이터베이스에 제목 속성이 없습니다");
    const row = {
      orgId: actor.orgId,
      tokenSealed: seal(input.token),
      databaseId: db.id,
      databaseTitle: (db.title ?? []).map((t) => t.plain_text ?? "").join("") || "티켓",
      databaseUrl: db.url ?? null,
      mapping,
      autoSync: input.autoSync,
      createdBy: actor.userId,
    };
    await this.db
      .insert(notionTicketSync)
      .values({ projectId: actor.projectId, ...row })
      .onConflictDoUpdate({ target: notionTicketSync.projectId, set: row });
    // 다른 데이터베이스로 바꿨으면 예전 페이지 기록은 버린다
    await this.db.delete(ticketNotionPages).where(eq(ticketNotionPages.projectId, actor.projectId));
    return this.status(actor);
  }

  async update(actor: Actor, input: z.infer<typeof UpdateNotion>) {
    require(actor, "report.manage");
    if (!(await this.config(actor.projectId))) throw notFound("Notion 연결이 없습니다");
    await this.db.update(notionTicketSync).set({ autoSync: input.autoSync }).where(eq(notionTicketSync.projectId, actor.projectId));
    return this.status(actor);
  }

  async disconnect(actor: Actor) {
    require(actor, "report.manage");
    await this.db.delete(ticketNotionPages).where(eq(ticketNotionPages.projectId, actor.projectId));
    await this.db.delete(notionTicketSync).where(eq(notionTicketSync.projectId, actor.projectId));
    return { ok: true };
  }

  // ───────────── 기록 ─────────────

  /** 티켓들의 문서 내용 (한 번에 모아 읽는다) */
  private async docs(projectId: string, ids?: string[]): Promise<TicketDoc[]> {
    const all = await this.db.select().from(tickets).where(eq(tickets.projectId, projectId)).orderBy(asc(tickets.createdAt));
    const pick = ids ? all.filter((t) => ids.includes(t.id)) : all;
    if (!pick.length) return [];
    const byId = new Map(all.map((t) => [t.id, t]));
    const names = new Map((await this.db.select({ id: users.id, name: users.name }).from(users)).map((u) => [u.id, u.name]));
    const pickIds = pick.map((t) => t.id);
    const evs = await this.db.select().from(ticketEvents).where(inArray(ticketEvents.ticketId, pickIds)).orderBy(asc(ticketEvents.createdAt));
    const subs = await this.db.select({ ticketId: submissions.ticketId, number: submissions.number, status: submissions.status, authorId: submissions.authorId }).from(submissions).where(inArray(submissions.ticketId, pickIds)).orderBy(asc(submissions.number));
    return pick.map((t) => ({
      id: t.id,
      key: t.key,
      title: t.title,
      description: t.description,
      acceptanceCriteria: t.acceptanceCriteria,
      status: t.status,
      priority: t.priority,
      topics: t.topics,
      branch: t.branch,
      prUrl: t.prUrl,
      prNumber: t.prNumber,
      createdAt: t.createdAt,
      assignee: t.assigneeId ? (names.get(t.assigneeId) ?? null) : null,
      parent: t.parentId ? (byId.get(t.parentId)?.key ?? null) : null,
      children: all.filter((c) => c.parentId === t.id).map((c) => ({ key: c.key, title: c.title, status: c.status })),
      submissions: subs.filter((s) => s.ticketId === t.id).map((s) => ({ number: s.number, status: s.status, author: names.get(s.authorId) ?? "?" })),
      events: evs.filter((e) => e.ticketId === t.id).map((e) => ({ type: e.type, at: e.createdAt, actor: e.actorId ? (names.get(e.actorId) ?? null) : null, payload: e.payload as Record<string, unknown> })),
    }));
  }

  /** 티켓 하나를 보낸다. 같은 내용이면 건너뛴다 */
  private async push(c: typeof notionTicketSync.$inferSelect, token: string, types: Record<string, string>, d: TicketDoc, force = false): Promise<"created" | "updated" | "unchanged"> {
    const props = properties(d, c.mapping, types);
    const body = blocks(d);
    const hash = createHash("sha256").update(JSON.stringify({ props, body, db: c.databaseId })).digest("hex");
    const [prev] = await this.db.select().from(ticketNotionPages).where(eq(ticketNotionPages.ticketId, d.id));
    if (!force && prev?.pageId && prev.hash === hash && !prev.error) return "unchanged";
    const save = (v: Partial<typeof ticketNotionPages.$inferInsert>) =>
      this.db
        .insert(ticketNotionPages)
        .values({ ticketId: d.id, projectId: c.projectId, ...v })
        .onConflictDoUpdate({ target: ticketNotionPages.ticketId, set: v });
    try {
      if (prev?.pageId) {
        try {
          await this.call(token, "PATCH", `/v1/pages/${prev.pageId}`, { properties: props, archived: false });
          // 본문은 지우고 다시 쓴다 (블록 수가 적어 이쪽이 단순하다)
          let cursor: string | undefined;
          const old: string[] = [];
          do {
            const r = await this.call<{ results: { id: string }[]; has_more: boolean; next_cursor: string | null }>(token, "GET", `/v1/blocks/${prev.pageId}/children?page_size=100${cursor ? `&start_cursor=${cursor}` : ""}`);
            old.push(...r.results.map((b) => b.id));
            cursor = r.has_more ? (r.next_cursor ?? undefined) : undefined;
          } while (cursor);
          for (const id of old) await this.call(token, "DELETE", `/v1/blocks/${id}`);
          for (let i = 0; i < body.length; i += 100) await this.call(token, "PATCH", `/v1/blocks/${prev.pageId}/children`, { children: body.slice(i, i + 100) });
          await save({ hash, syncedAt: new Date(), error: null });
          return "updated";
        } catch (e) {
          // 페이지를 누가 지웠으면 새로 만든다
          if (!(e instanceof SendError && /찾지 못했습니다/.test(e.message))) throw e;
        }
      }
      const page = await this.call<{ id: string; url?: string }>(token, "POST", "/v1/pages", { parent: { database_id: c.databaseId }, properties: props, children: body.slice(0, 100) });
      for (let i = 100; i < body.length; i += 100) await this.call(token, "PATCH", `/v1/blocks/${page.id}/children`, { children: body.slice(i, i + 100) });
      await save({ pageId: page.id, url: page.url ?? null, hash, syncedAt: new Date(), error: null });
      return "created";
    } catch (e) {
      await save({ error: e instanceof SendError ? e.message : `보내지 못했습니다: ${(e as Error).message}` });
      throw e;
    }
  }

  /** 데이터베이스 속성 종류 (값 모양을 정할 때) */
  private async types(c: typeof notionTicketSync.$inferSelect, token: string) {
    const db = await this.call<{ properties: Record<string, { type: string }> }>(token, "GET", `/v1/databases/${c.databaseId}`);
    const types = Object.fromEntries(Object.entries(db.properties).map(([k, v]) => [k, v.type]));
    // 누가 속성 이름을 바꿨거나 지웠으면 다시 맞춘다
    const mapping = mapProperties(db.properties);
    if (JSON.stringify(mapping) !== JSON.stringify(c.mapping)) {
      await this.db.update(notionTicketSync).set({ mapping }).where(eq(notionTicketSync.projectId, c.projectId));
      c.mapping = mapping;
    }
    return types;
  }

  private async ready(projectId: string) {
    const c = await this.config(projectId);
    if (!c) throw notFound("Notion 연결이 없습니다. 설정에서 먼저 연결하세요");
    const token = open(c.tokenSealed);
    return { c, token, types: await this.types(c, token).catch((e) => { throw e instanceof SendError ? invalid(e.message) : e; }) };
  }

  /** 티켓 하나 기록 (티켓 상세의 「Notion에 기록」) */
  async syncOne(actor: Actor, ticketId: string) {
    require(actor, "ticket.export");
    assertId(ticketId, "티켓");
    const [d] = await this.docs(actor.projectId, [ticketId]);
    if (!d) throw notFound("티켓이 없습니다");
    const { c, token, types } = await this.ready(actor.projectId);
    try {
      const result = await this.push(c, token, types, d, true);
      return { result, ...(await this.pageOf(actor, ticketId)) };
    } catch (e) {
      if (e instanceof SendError) throw invalid(e.message);
      throw e;
    }
  }

  /** 바뀐 티켓 모두 기록 */
  async syncAll(actor: Actor) {
    require(actor, "report.manage");
    return this.syncProject(actor.projectId);
  }

  async syncProject(projectId: string, limit = 500) {
    const { c, token, types } = await this.ready(projectId);
    const out = { created: 0, updated: 0, unchanged: 0, failed: 0, errors: [] as string[] };
    for (const d of (await this.docs(projectId)).slice(0, limit)) {
      try {
        out[await this.push(c, token, types, d)]++;
      } catch (e) {
        out.failed++;
        if (out.errors.length < 5) out.errors.push(`${d.key}: ${(e as Error).message}`);
        // 토큰이 틀렸으면 더 해 봐야 소용없다
        if (e instanceof SendError && /토큰/.test(e.message)) break;
      }
    }
    return out;
  }

  /** 티켓 상세에 보여 줄 Notion 페이지 */
  async pageOf(actor: Actor, ticketId: string) {
    assertId(ticketId, "티켓");
    const c = await this.config(actor.projectId);
    const [p] = await this.db.select().from(ticketNotionPages).where(and(eq(ticketNotionPages.ticketId, ticketId), eq(ticketNotionPages.projectId, actor.projectId)));
    return { connected: !!c, url: p?.url ?? null, syncedAt: p?.syncedAt?.toISOString() ?? null, error: p?.error ?? null };
  }

  // ───────────── 자동 기록 ─────────────

  start(intervalMs = 60_000) {
    if (this.timer) return;
    this.timer = setInterval(() => void this.tick().catch(() => undefined), intervalMs);
    this.timer.unref();
  }

  stop() {
    clearInterval(this.timer);
    this.timer = undefined;
  }

  /** 자동 기록을 켠 프로젝트마다 바뀐 티켓을 보낸다 (한 번에 프로젝트당 50개까지) */
  async tick() {
    if (this.running) return;
    this.running = true;
    try {
      const list = await this.db.select({ projectId: notionTicketSync.projectId }).from(notionTicketSync).where(eq(notionTicketSync.autoSync, true)).orderBy(desc(notionTicketSync.createdAt));
      for (const { projectId } of list) await this.syncProject(projectId, 50).catch(() => undefined);
    } finally {
      this.running = false;
    }
  }
}
