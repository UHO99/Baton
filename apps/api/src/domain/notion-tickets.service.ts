/**
 * 티켓을 Notion 데이터베이스에 기록한다 (티켓 하나 = Notion 페이지 하나).
 *
 * 연결 두 가지
 *  - 상위 페이지를 주면 우리 형식(제목·키·상태·우선순위·담당자·토픽·상위 티켓·PR·브랜치·만든 날)의 데이터베이스를 새로 만든다.
 *  - 이미 있는 데이터베이스를 주면 속성 이름·종류로 우리 칸을 맞춘다. 못 맞춘 칸은 페이지 본문에만 적는다.
 * 페이지 본문 = 설명 · 완료 조건(체크 목록) · 하위 티켓 · 제출 · 기록(최근 이력).
 * 같은 내용이면 다시 보내지 않는다(hash). 자동 기록을 켜 두면 1분마다 바뀐 티켓만 보낸다.
 *
 * Notion → Control Plane (1분마다, 보내기 전에 먼저 읽는다)
 *  - 상태: Notion 에서 바꾼 상태를 받는다. 양쪽이 다 바뀌었으면 나중에 바꾼 쪽. 규칙(할당·진행·리뷰는 담당자 필요)에 어긋나면
 *    받지 않고 Notion 페이지에 이유를 댓글로 남긴 뒤 Control Plane 상태로 되돌린다.
 *  - 새 행: Notion 에서 만든 행을 티켓으로 가져온다 (키 속성 필요). 제목·우선순위·토픽·본문은 Notion 이 갖고,
 *    키·상태·담당자·PR·브랜치만 Control Plane 이 쓴다. 쓰는 도중에 가져오지 않도록 2분 넘게 손대지 않은 행만.
 *  - 기획서: 기획서 데이터베이스에서 «제출» 상태가 된 페이지를 기획서로 가져온다. 승인되기 전에 고치면 따라 고친다.
 *    승인되면 그 페이지에 만들어진 티켓을 댓글로 알린다.
 *
 * 권한: 연결·전체 기록 = report.manage(팀장), 티켓 하나 기록 = ticket.export(팀장·개발자), 상태 보기 = 멤버 모두.
 * 시험에서는 NOTION_API_BASE 로 가짜 서버를 쓴다.
 */
import { createHash } from "node:crypto";
import type { Priority, TicketStatus } from "@cp/shared";
import { and, asc, desc, eq, inArray } from "drizzle-orm";
import { z } from "zod";
import type { Db } from "../db/client.js";
import { memberships, notionTicketSync, projects, specNotionPages, specs, submissions, ticketEvents, ticketNotionPages, tickets, users } from "../db/schema.js";
import { open, seal } from "../deploy/secrets.js";
import { type Fetch, notionPageId, SendError } from "../reports/senders.js";
import { type Actor, require } from "./access.js";
import { assertId, invalid, notFound } from "./errors.js";
import { joinMarkdown, matchTopics, type NBlock, type NProp, parsePriority, parseStatus, priorityOption, propList, propText, STATUS_COLOR, STATUS_NAME, statusOption, toMarkdown } from "./notion-read.js";
import { TicketsService } from "./tickets.service.js";

export const ConnectNotion = z
  .object({
    token: z.string().trim().min(1, "통합 토큰이 필요합니다").max(500),
    /** 이미 있는 데이터베이스 주소·ID */
    database: z.string().trim().max(500).optional(),
    /** 새 데이터베이스를 만들 상위 페이지 주소·ID */
    parentPage: z.string().trim().max(500).optional(),
    autoSync: z.boolean().default(true),
    /** Notion 에서 만든 행을 티켓으로 가져온다 */
    importTickets: z.boolean().default(true),
    /** 연결하기 전에 이미 있던 행도 가져온다 (기존 데이터베이스일 때) */
    importExisting: z.boolean().default(false),
  })
  .refine((v) => !!v.database !== !!v.parentPage, "기존 데이터베이스나 새로 만들 상위 페이지 중 하나만 주세요");
export const UpdateNotion = z
  .object({ autoSync: z.boolean().optional(), importTickets: z.boolean().optional() })
  .refine((v) => v.autoSync !== undefined || v.importTickets !== undefined, "바꿀 값이 없습니다");
export const ConnectSpecs = z.object({
  /** 기획서 데이터베이스 주소·ID */
  database: z.string().trim().min(1, "기획서 데이터베이스 주소가 필요합니다").max(500),
  /** 이 상태가 된 페이지만 가져온다. 비우면 «제출»과 비슷한 선택지를 찾아 쓴다 */
  submitStatus: z.string().trim().max(100).nullish(),
  /** 연결하기 전에 이미 그 상태였던 페이지도 가져온다 */
  importExisting: z.boolean().default(false),
});

const STATUS: Record<string, string> = STATUS_NAME;
/** 2분 넘게 손대지 않은 행만 가져온다. Notion 의 고친 시각은 분 단위로 잘려서 3분으로 잡는다 */
const SETTLE_MS = 3 * 60_000;
/** 지난번에 읽은 때보다 이만큼 앞부터 다시 읽는다 (분 단위로 잘린 시각, 아직 손대는 중이던 행) */
const OVERLAP_MS = 5 * 60_000;
/** Notion 에서 가져온 행에 Control Plane 이 쓰는 칸 (나머지는 Notion 이 주인) */
const IMPORTED_OWN: readonly string[] = ["key", "status", "assignee", "pr", "branch", "parent"];
const SUBMIT_ALIASES = ["제출", "제출됨", "검토요청", "리뷰요청", "승인요청", "개발요청", "submitted", "ready", "readyfordev", "readyfordevelopment"];
const APPROVED_ALIASES = ["승인", "승인됨", "티켓생성", "approved"];
const nrm = (s: string) => s.toLowerCase().replace(/[\s_\-·.:/]/g, "");
const pid = (s: string) => s.replace(/-/g, "").toLowerCase();
/** Notion 에서 바꾼 상태를 받지 않았다는 알림의 머리 (가져오기 메모 같은 다른 알림과 가려 센다) */
const REJECT_NOTE = "Notion 에서 ";
const PRIORITY: Record<string, string> = { low: "낮음", medium: "보통", high: "높음", urgent: "긴급" };
const PRIORITY_COLOR: Record<string, string> = { 낮음: "gray", 보통: "default", 높음: "orange", 긴급: "red" };
const SUB = { pending: "검토 대기", accepted: "반영됨", rejected: "반려", superseded: "대체됨" } as const;
const EVENT: Record<string, string> = {
  created: "생성",
  assigned: "할당",
  claimed: "가져감",
  status_changed: "상태 변경",
  branch_created: "브랜치 생성",
  branch_linked: "기존 브랜치 연결",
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

/** 기획서 데이터베이스에서 찾는 칸 */
const SPEC_FIELDS = {
  title: { name: "제목", aliases: [], accept: ["title"] },
  status: { name: "상태", aliases: ["status", "진행 상태", "단계", "stage"], accept: ["select", "status"] },
  author: { name: "작성자", aliases: ["기획자", "author", "owner", "작성", "만든 사람", "created by", "담당자", "assignee"], accept: ["people", "rich_text", "created_by"] },
} as const;

type FieldDefs = Record<string, { name: string; aliases: readonly string[]; accept: readonly string[] }>;

/** 기존 데이터베이스 속성 → 우리 칸 연결 */
export function mapProperties(schema: Record<string, { type: string }>, fields: FieldDefs = FIELDS): Record<string, string> {
  const out: Record<string, string> = {};
  const entries = Object.entries(schema);
  for (const [f, def] of Object.entries(fields)) {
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
export function properties(d: TicketDoc, mapping: Record<string, string>, types: Record<string, string>, options: Record<string, string[]> = {}) {
  const val: Record<Field, unknown> = {
    title: d.title,
    key: d.key,
    status: mapping.status ? statusOption(d.status as TicketStatus, options[mapping.status] ?? []) : (STATUS[d.status] ?? d.status),
    priority: mapping.priority && PRIORITY[d.priority] ? priorityOption(d.priority as Priority, PRIORITY[d.priority]!, options[mapping.priority] ?? []) : (PRIORITY[d.priority] ?? d.priority),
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

type Sync = typeof notionTicketSync.$inferSelect;
type Link = typeof ticketNotionPages.$inferSelect;
interface NPage {
  id: string;
  url?: string;
  created_time: string;
  last_edited_time: string;
  archived?: boolean;
  in_trash?: boolean;
  properties: Record<string, NProp>;
}
interface NDatabase {
  id: string;
  url?: string;
  title?: { plain_text?: string }[];
  properties: Record<string, { type: string; select?: { options?: { name: string }[] }; status?: { options?: { name: string }[] } }>;
}
export interface PullResult {
  imported: number;
  statusApplied: number;
  statusRejected: number;
  specsImported: number;
  specsUpdated: number;
  errors: string[];
}
const emptyPull = (): PullResult => ({ imported: 0, statusApplied: 0, statusRejected: 0, specsImported: 0, specsUpdated: 0, errors: [] });

/** 데이터베이스 속성 종류와 선택지 */
function shape(db: NDatabase) {
  const types = Object.fromEntries(Object.entries(db.properties ?? {}).map(([k, v]) => [k, v.type]));
  const options = Object.fromEntries(Object.entries(db.properties ?? {}).map(([k, v]) => [k, (v.select?.options ?? v.status?.options ?? []).map((o) => o.name)]));
  return { types, options };
}

export class NotionTicketsService {
  private timer?: NodeJS.Timeout;
  private running = false;
  private readonly tickets: TicketsService;

  constructor(
    private readonly db: Db,
    private readonly fetcher: Fetch = fetch,
    private readonly env: NodeJS.ProcessEnv = process.env,
  ) {
    this.tickets = new TicketsService(db);
  }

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

  /** 데이터베이스 행 읽기 (고친 시각 순, 최대 max 개) */
  private async query(token: string, databaseId: string, filter: unknown, max = 500): Promise<NPage[]> {
    const out: NPage[] = [];
    let cursor: string | undefined;
    do {
      const r = await this.call<{ results: NPage[]; has_more: boolean; next_cursor: string | null }>(token, "POST", `/v1/databases/${databaseId}/query`, {
        ...(filter ? { filter } : {}),
        sorts: [{ timestamp: "last_edited_time", direction: "ascending" }],
        page_size: 100,
        ...(cursor ? { start_cursor: cursor } : {}),
      });
      out.push(...r.results);
      cursor = r.has_more ? (r.next_cursor ?? undefined) : undefined;
    } while (cursor && out.length < max);
    return out.filter((p) => !p.archived && !p.in_trash);
  }

  /** 페이지 본문 블록 (하위 블록은 세 단계까지, 모두 1500개까지) */
  private async readBlocks(token: string, id: string, depth = 0, budget = { n: 1500 }): Promise<NBlock[]> {
    const out: NBlock[] = [];
    let cursor: string | undefined;
    do {
      const r = await this.call<{ results: NBlock[]; has_more: boolean; next_cursor: string | null }>(token, "GET", `/v1/blocks/${id}/children?page_size=100${cursor ? `&start_cursor=${cursor}` : ""}`);
      out.push(...r.results);
      budget.n -= r.results.length;
      cursor = r.has_more && budget.n > 0 ? (r.next_cursor ?? undefined) : undefined;
    } while (cursor);
    if (depth < 3)
      for (const b of out)
        if (b.has_children && budget.n > 0 && b.type !== "child_page" && b.type !== "child_database") b.children = await this.readBlocks(token, b.id, depth + 1, budget);
    return out;
  }

  /** 페이지에 댓글. 통합에 «댓글 쓰기» 권한이 없으면 조용히 넘어간다 */
  private async comment(token: string, pageId: string, text: string) {
    await this.call(token, "POST", "/v1/comments", { parent: { page_id: pageId }, rich_text: txt(`Control Plane: ${text}`) }).catch(() => undefined);
  }

  // ───────────── 연결 ─────────────

  private async config(projectId: string) {
    const [c] = await this.db.select().from(notionTicketSync).where(eq(notionTicketSync.projectId, projectId));
    return c;
  }

  async status(actor: Actor) {
    const c = await this.config(actor.projectId);
    if (!c) return { connected: false as const };
    const pages = await this.db
      .select({ pageId: ticketNotionPages.pageId, error: ticketNotionPages.error, syncedAt: ticketNotionPages.syncedAt, bodyManaged: ticketNotionPages.bodyManaged, note: ticketNotionPages.note })
      .from(ticketNotionPages)
      .where(eq(ticketNotionPages.projectId, actor.projectId));
    const total = (await this.db.select({ id: tickets.id }).from(tickets).where(eq(tickets.projectId, actor.projectId))).length;
    const last = pages.map((p) => p.syncedAt?.getTime() ?? 0).reduce((a, b) => Math.max(a, b), 0);
    const specLinks = c.specDatabaseId ? (await this.db.select({ id: specNotionPages.specId }).from(specNotionPages).where(eq(specNotionPages.projectId, actor.projectId))).length : 0;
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
      /** Notion 에서 새로 만든 행을 가져오는지 */
      importTickets: c.importTickets,
      /** 키 속성이 있어야 새 행을 가져올 수 있다 (가져온 행에 키를 적어 두 번 가져오지 않는다) */
      canImport: !!c.mapping.key,
      imported: pages.filter((p) => !p.bodyManaged).length,
      notes: pages.filter((p) => p.note?.startsWith(REJECT_NOTE)).length,
      pulledAt: c.pulledAt?.toISOString() ?? null,
      pullError: c.pullError,
      specs: c.specDatabaseId
        ? {
            databaseId: c.specDatabaseId,
            databaseTitle: c.specDatabaseTitle ?? "",
            databaseUrl: c.specDatabaseUrl,
            statusProperty: c.specMapping.status ?? null,
            authorProperty: c.specMapping.author ?? null,
            statusOptions: c.specStatusOptions,
            submitStatus: c.specSubmitStatus,
            /** 상태 속성이 있는데 가져올 상태를 아직 안 골랐다 */
            needsSubmitStatus: !!c.specMapping.status && !c.specSubmitStatus,
            imported: specLinks,
            pulledAt: c.specPulledAt?.toISOString() ?? null,
          }
        : null,
    };
  }

  async connect(actor: Actor, input: z.infer<typeof ConnectNotion>) {
    require(actor, "report.manage");
    let db: NDatabase;
    if (input.parentPage) {
      const parent = notionPageId(input.parentPage);
      if (!parent) throw invalid("Notion 페이지 주소나 32자리 페이지 ID 가 필요합니다");
      db = await this.call<NDatabase>(input.token, "POST", "/v1/databases", {
        parent: { type: "page_id", page_id: parent },
        title: txt("티켓"),
        properties: schemaForNew(),
      }).catch((e) => {
        throw e instanceof SendError ? invalid(e.message) : e;
      });
    } else {
      const id = notionPageId(input.database!);
      if (!id) throw invalid("Notion 데이터베이스 주소나 32자리 ID 가 필요합니다");
      db = await this.call<NDatabase>(input.token, "GET", `/v1/databases/${id}`).catch((e) => {
        throw e instanceof SendError ? invalid(e.message) : e;
      });
    }
    const mapping = mapProperties(db.properties ?? {});
    if (!mapping.title) throw invalid("그 데이터베이스에 제목 속성이 없습니다");
    const now = new Date();
    const existing = input.importExisting && !input.parentPage;
    const row = {
      orgId: actor.orgId,
      tokenSealed: seal(input.token),
      databaseId: db.id,
      databaseTitle: (db.title ?? []).map((t) => t.plain_text ?? "").join("") || "티켓",
      databaseUrl: db.url ?? null,
      mapping,
      autoSync: input.autoSync,
      createdBy: actor.userId,
      importTickets: input.importTickets,
      importSince: existing ? new Date(0) : now,
      // 첫 읽기는 처음부터 한다: 끊었다가 같은 데이터베이스에 다시 이으면, 키가 적힌 예전 페이지에 다시 이어야
      // 보내기가 같은 티켓 페이지를 또 만들지 않는다. 새 행을 티켓으로 가져오는 것은 importSince 부터라 그대로다
      pulledAt: null,
      pullError: null,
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
    const c = await this.config(actor.projectId);
    if (!c) throw notFound("Notion 연결이 없습니다");
    // 이 기능 전에 이은 연결은 가져오기 시작 시각이 없다: 가져오기를 켠 지금부터 만든 행을 가져온다
    const since = input.importTickets && !c.importSince ? { importSince: new Date() } : {};
    await this.db
      .update(notionTicketSync)
      .set({ ...(input.autoSync !== undefined ? { autoSync: input.autoSync } : {}), ...(input.importTickets !== undefined ? { importTickets: input.importTickets } : {}), ...since })
      .where(eq(notionTicketSync.projectId, actor.projectId));
    return this.status(actor);
  }

  async disconnect(actor: Actor) {
    require(actor, "report.manage");
    await this.db.delete(ticketNotionPages).where(eq(ticketNotionPages.projectId, actor.projectId));
    await this.db.delete(notionTicketSync).where(eq(notionTicketSync.projectId, actor.projectId));
    return { ok: true };
  }

  /** 기획서 데이터베이스를 연결한다 (티켓 연결의 토큰을 같이 쓴다). 같은 데이터베이스로 다시 부르면 가져올 상태만 바꾼다 */
  async connectSpecs(actor: Actor, input: z.infer<typeof ConnectSpecs>) {
    require(actor, "report.manage");
    const c = await this.config(actor.projectId);
    if (!c) throw notFound("먼저 티켓 데이터베이스를 연결하세요. 같은 통합 토큰으로 기획서를 읽습니다");
    const id = notionPageId(input.database);
    if (!id) throw invalid("Notion 데이터베이스 주소나 32자리 ID 가 필요합니다");
    const db = await this.call<NDatabase>(open(c.tokenSealed), "GET", `/v1/databases/${id}`).catch((e) => {
      throw e instanceof SendError ? invalid(e.message) : e;
    });
    if (pid(db.id) === pid(c.databaseId)) throw invalid("티켓 데이터베이스와 다른 기획서 데이터베이스를 주세요");
    const mapping = mapProperties(db.properties ?? {}, SPEC_FIELDS);
    if (!mapping.title) throw invalid("그 데이터베이스에 제목 속성이 없습니다");
    const options = mapping.status ? (shape(db).options[mapping.status] ?? []) : [];
    let submit = input.submitStatus || null;
    if (submit && !options.includes(submit)) throw invalid(`«${mapping.status ?? "상태"}» 속성에 «${submit}» 선택지가 없습니다`);
    if (!submit && mapping.status) submit = options.find((o) => SUBMIT_ALIASES.includes(nrm(o))) ?? null;
    const same = !!c.specDatabaseId && pid(c.specDatabaseId) === pid(db.id);
    const now = new Date();
    await this.db
      .update(notionTicketSync)
      .set({
        specDatabaseId: db.id,
        specDatabaseTitle: (db.title ?? []).map((t) => t.plain_text ?? "").join("") || "기획서",
        specDatabaseUrl: db.url ?? null,
        specMapping: mapping,
        specStatusOptions: options,
        specSubmitStatus: mapping.status ? submit : null,
        ...(same && !input.importExisting ? {} : { specImportSince: input.importExisting ? new Date(0) : now, specPulledAt: input.importExisting ? null : now }),
      })
      .where(eq(notionTicketSync.projectId, actor.projectId));
    return this.status(actor);
  }

  async disconnectSpecs(actor: Actor) {
    require(actor, "report.manage");
    await this.db
      .update(notionTicketSync)
      .set({ specDatabaseId: null, specDatabaseTitle: null, specDatabaseUrl: null, specMapping: {}, specStatusOptions: [], specSubmitStatus: null, specImportSince: null, specPulledAt: null })
      .where(eq(notionTicketSync.projectId, actor.projectId));
    return this.status(actor);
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
      events: evs
        .filter((e) => e.ticketId === t.id)
        .map((e) => ({ type: e.type, at: e.createdAt, actor: e.actorId ? (names.get(e.actorId) ?? null) : (e.payload as { via?: string }).via === "notion" ? "Notion" : null, payload: e.payload as Record<string, unknown> })),
    }));
  }

  /** 티켓 하나를 보낸다. 같은 내용이면 건너뛴다. Notion 에서 가져온 페이지는 우리 칸만 고치고 본문은 그대로 둔다 */
  private async push(c: Sync, token: string, shp: ReturnType<typeof shape>, d: TicketDoc, force = false): Promise<"created" | "updated" | "unchanged"> {
    const [prev] = await this.db.select().from(ticketNotionPages).where(eq(ticketNotionPages.ticketId, d.id));
    const imported = prev?.bodyManaged === false;
    let mapping = c.mapping;
    if (imported) {
      mapping = Object.fromEntries(Object.entries(c.mapping).filter(([f]) => IMPORTED_OWN.includes(f)));
      // 담당자가 아직 없으면 Notion 에 적힌 이름을 지우지 않는다
      if (!d.assignee) delete mapping.assignee;
    }
    const props = properties(d, mapping, shp.types, shp.options);
    const body = imported ? [] : blocks(d);
    const hash = createHash("sha256").update(JSON.stringify({ props, body, db: c.databaseId })).digest("hex");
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
          if (!imported) {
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
          }
          await save({ hash, syncedAt: new Date(), error: null, notionStatus: d.status });
          return "updated";
        } catch (e) {
          // 페이지를 누가 지웠으면 새로 만든다
          if (!(e instanceof SendError && /찾지 못했습니다/.test(e.message))) throw e;
          if (imported) {
            // Notion 에서 가져온 행을 Notion 에서 지웠으면 다시 만들지 않고 연결만 끊는다
            await this.db.delete(ticketNotionPages).where(eq(ticketNotionPages.ticketId, d.id));
            return "unchanged";
          }
        }
      }
      const full = properties(d, c.mapping, shp.types, shp.options);
      const all = blocks(d);
      const page = await this.call<{ id: string; url?: string }>(token, "POST", "/v1/pages", { parent: { database_id: c.databaseId }, properties: full, children: all.slice(0, 100) });
      for (let i = 100; i < all.length; i += 100) await this.call(token, "PATCH", `/v1/blocks/${page.id}/children`, { children: all.slice(i, i + 100) });
      await save({ pageId: page.id, url: page.url ?? null, hash, syncedAt: new Date(), error: null, notionStatus: d.status, bodyManaged: true });
      return "created";
    } catch (e) {
      await save({ error: e instanceof SendError ? e.message : `보내지 못했습니다: ${(e as Error).message}` });
      throw e;
    }
  }

  /** 데이터베이스 속성 종류·선택지 (값 모양을 정할 때). 누가 속성 이름을 바꿨거나 지웠으면 다시 맞춘다 */
  private async shape(c: Sync, token: string) {
    const db = await this.call<NDatabase>(token, "GET", `/v1/databases/${c.databaseId}`);
    const mapping = mapProperties(db.properties);
    if (JSON.stringify(mapping) !== JSON.stringify(c.mapping)) {
      await this.db.update(notionTicketSync).set({ mapping }).where(eq(notionTicketSync.projectId, c.projectId));
      c.mapping = mapping;
    }
    return shape(db);
  }

  private async ready(projectId: string) {
    const c = await this.config(projectId);
    if (!c) throw notFound("Notion 연결이 없습니다. 설정에서 먼저 연결하세요");
    const token = open(c.tokenSealed);
    const shp = await this.shape(c, token).catch((e) => {
      throw e instanceof SendError ? invalid(e.message) : e;
    });
    return { c, token, shp };
  }

  /** 티켓 하나 기록 (티켓 상세의 「Notion에 기록」). 그 전에 Notion 에서 바뀐 상태를 먼저 받는다 */
  async syncOne(actor: Actor, ticketId: string) {
    require(actor, "ticket.export");
    assertId(ticketId, "티켓");
    const [t] = await this.db.select({ id: tickets.id }).from(tickets).where(and(eq(tickets.id, ticketId), eq(tickets.projectId, actor.projectId)));
    if (!t) throw notFound("티켓이 없습니다");
    const { c, token, shp } = await this.ready(actor.projectId);
    try {
      const [link] = await this.db.select().from(ticketNotionPages).where(eq(ticketNotionPages.ticketId, ticketId));
      if (link?.pageId && c.mapping.status) {
        const page = await this.call<NPage>(token, "GET", `/v1/pages/${link.pageId}`).catch(() => null);
        if (page && !page.archived && !page.in_trash) await this.pullStatus(c, token, page, link, emptyPull());
      }
      const [d] = await this.docs(actor.projectId, [ticketId]);
      const result = await this.push(c, token, shp, d!, true);
      return { result, ...(await this.pageOf(actor, ticketId)) };
    } catch (e) {
      if (e instanceof SendError) throw invalid(e.message);
      throw e;
    }
  }

  /** 지금 동기화: Notion 에서 먼저 읽고(손대는 중인지 기다리지 않고 바로 가져온다), 바뀐 티켓을 보낸다 */
  async syncAll(actor: Actor) {
    require(actor, "report.manage");
    const pulled = await this.pullProject(actor.projectId, true).catch((e) => {
      throw e instanceof SendError ? invalid(e.message) : e;
    });
    return { ...(await this.syncProject(actor.projectId)), pulled };
  }

  async syncProject(projectId: string, limit = 500) {
    const { c, token, shp } = await this.ready(projectId);
    const out = { created: 0, updated: 0, unchanged: 0, failed: 0, errors: [] as string[] };
    for (const d of (await this.docs(projectId)).slice(0, limit)) {
      try {
        out[await this.push(c, token, shp, d)]++;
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
    return { connected: !!c, url: p?.url ?? null, syncedAt: p?.syncedAt?.toISOString() ?? null, error: p?.error ?? null, imported: p ? !p.bodyManaged : false, note: p?.note ?? null };
  }

  // ───────────── Notion → Control Plane ─────────────

  /** 가져온 티켓·기획서를 만든 사람: 연결한 팀장 (없으면 프로젝트의 아무 팀장) */
  private async owner(c: Sync): Promise<Actor> {
    let userId = c.createdBy;
    if (!userId) {
      const [lead] = await this.db.select({ id: memberships.userId }).from(memberships).where(and(eq(memberships.projectId, c.projectId), eq(memberships.role, "lead"))).limit(1);
      userId = lead?.id ?? null;
    }
    if (!userId) throw invalid("프로젝트에 팀장이 없어 가져올 수 없습니다");
    return { userId, role: "lead", orgId: c.orgId, projectId: c.projectId };
  }

  /** 이름(또는 GitHub 아이디)으로 프로젝트 멤버 찾기: Notion 담당자·작성자 → 우리 사람 */
  private async memberByName(projectId: string, names: string[]) {
    if (!names.length) return null;
    const list = await this.db
      .select({ id: users.id, name: users.name, login: users.githubLogin })
      .from(memberships)
      .innerJoin(users, eq(users.id, memberships.userId))
      .where(eq(memberships.projectId, projectId));
    for (const n of names) {
      const k = nrm(n);
      const hit = list.find((m) => nrm(m.name) === k || nrm(m.login) === k);
      if (hit) return hit;
    }
    return null;
  }

  /** 프로젝트 하나: 티켓 데이터베이스(상태·새 행)와 기획서 데이터베이스를 읽는다 */
  async pullProject(projectId: string, manual = false): Promise<PullResult> {
    const c = await this.config(projectId);
    if (!c) throw notFound("Notion 연결이 없습니다");
    const token = open(c.tokenSealed);
    const out = emptyPull();
    const startedAt = new Date();
    try {
      await this.shape(c, token);
      await this.pullTickets(c, token, out, manual);
      await this.db.update(notionTicketSync).set({ pulledAt: startedAt, pullError: null }).where(eq(notionTicketSync.projectId, projectId));
    } catch (e) {
      await this.db.update(notionTicketSync).set({ pullError: (e as Error).message }).where(eq(notionTicketSync.projectId, projectId));
      throw e;
    }
    if (c.specDatabaseId) {
      try {
        await this.pullSpecs(c, token, out, manual);
        await this.db.update(notionTicketSync).set({ specPulledAt: startedAt }).where(eq(notionTicketSync.projectId, projectId));
      } catch (e) {
        out.errors.push(`기획서: ${(e as Error).message}`);
        await this.db.update(notionTicketSync).set({ pullError: `기획서: ${(e as Error).message}` }).where(eq(notionTicketSync.projectId, projectId));
      }
    }
    return out;
  }

  private since(at: Date | null) {
    return at ? { timestamp: "last_edited_time", last_edited_time: { on_or_after: new Date(at.getTime() - OVERLAP_MS).toISOString() } } : null;
  }

  private settled(page: NPage) {
    return Date.now() - Date.parse(page.last_edited_time) >= SETTLE_MS;
  }

  private async pullTickets(c: Sync, token: string, out: PullResult, manual: boolean) {
    const pages = await this.query(token, c.databaseId, this.since(c.pulledAt));
    if (!pages.length) return;
    const links = await this.db.select().from(ticketNotionPages).where(eq(ticketNotionPages.projectId, c.projectId));
    const byPage = new Map(links.filter((l) => l.pageId).map((l) => [pid(l.pageId!), l]));
    const linkedTickets = new Set(links.filter((l) => l.pageId).map((l) => l.ticketId));
    const all = await this.db.select({ id: tickets.id, key: tickets.key, title: tickets.title }).from(tickets).where(eq(tickets.projectId, c.projectId));
    const byKey = new Map(all.map((t) => [t.key.toUpperCase(), t]));
    for (const page of pages) {
      try {
        const link = byPage.get(pid(page.id));
        if (link) {
          await this.pullStatus(c, token, page, link, out);
          continue;
        }
        // 키가 적힌 행: 예전 연결에서 우리가 만든 페이지면 다시 잇는다. 모르는 키는 건드리지 않는다
        const key = c.mapping.key ? propText(page.properties[c.mapping.key]).trim().toUpperCase() : "";
        if (key) {
          const hit = byKey.get(key);
          // 키만 같은 남의 페이지(예: 다른 서버가 만든 PRJ-1)를 덮어쓰지 않게 제목도 같을 때만 잇는다
          const pageTitle = c.mapping.title ? propText(page.properties[c.mapping.title]).trim() : "";
          const tid = hit && pageTitle === hit.title.trim() ? hit.id : undefined;
          if (tid && !linkedTickets.has(tid)) {
            const ns = c.mapping.status ? parseStatus(propText(page.properties[c.mapping.status])) : null;
            await this.db
              .insert(ticketNotionPages)
              .values({ ticketId: tid, projectId: c.projectId, pageId: page.id, url: page.url ?? null, notionStatus: ns })
              .onConflictDoUpdate({ target: ticketNotionPages.ticketId, set: { pageId: page.id, url: page.url ?? null, notionStatus: ns, hash: null } });
            linkedTickets.add(tid);
          }
          continue;
        }
        if (!c.importTickets || !c.mapping.key) continue;
        // 연결한 뒤에 만든 행만 (만든 시각도 분 단위라 1분 넉넉히). 이 기능 전에 이은 연결은 시작 시각이 없어 가져오지 않는다
        if (!c.importSince || Date.parse(page.created_time) < c.importSince.getTime() - 60_000) continue;
        if (!manual && !this.settled(page)) continue;
        if (await this.importTicket(c, token, page)) out.imported++;
      } catch (e) {
        if (out.errors.length < 5) out.errors.push(`${propText(page.properties[c.mapping.title ?? ""]) || page.id}: ${(e as Error).message}`);
        if (e instanceof SendError && /토큰/.test(e.message)) throw e;
      }
    }
  }

  /**
   * 이어진 페이지의 상태를 본다. 우리가 마지막으로 알던 Notion 상태와 다르면 Notion 에서 바꾼 것.
   * 그 사이 Control Plane 에서도 바뀌었으면 나중에 바꾼 쪽을 따른다 (Notion 의 시각은 분 단위라 같은 분이면 Notion).
   */
  private async pullStatus(c: Sync, token: string, page: NPage, link: Link, out: PullResult) {
    if (!c.mapping.status) return;
    const raw = propText(page.properties[c.mapping.status]);
    const ns = parseStatus(raw);
    if (!ns || ns === link.notionStatus) return;
    const [t] = await this.db.select({ id: tickets.id, status: tickets.status }).from(tickets).where(eq(tickets.id, link.ticketId));
    if (!t) return;
    const setLink = async (v: Partial<Link>) => {
      await this.db.update(ticketNotionPages).set(v).where(eq(ticketNotionPages.ticketId, t.id));
    };
    if (ns === t.status) return setLink({ notionStatus: ns, note: null });
    if (link.notionStatus === null || t.status !== link.notionStatus) {
      const cpAt = await this.tickets.lastStatusChange(t.id);
      // Control Plane 쪽이 나중: 다음 보내기 때 Notion 을 고친다
      if (cpAt && cpAt.getTime() >= Date.parse(page.last_edited_time) + 60_000) return setLink({ hash: null });
    }
    const r = await this.tickets.setStatusFromOutside(c.projectId, t.id, ns, "notion");
    if (r.ok) {
      out.statusApplied++;
      return setLink({ notionStatus: ns, note: null });
    }
    if (r.retry) return;
    out.statusRejected++;
    const note = `${REJECT_NOTE}«${raw}»(으)로 바꾼 것을 받지 않았습니다: ${r.reason}`;
    // 같은 이유로 되풀이하지 않게 Notion 상태를 기억해 두고, 다음 보내기 때 우리 상태로 되돌린다
    await setLink({ notionStatus: ns, note, hash: null });
    await this.comment(token, page.id, `${note}. 상태를 «${STATUS_NAME[t.status as TicketStatus] ?? t.status}»(으)로 되돌립니다.`);
  }

  /** Notion 에서 만든 행 → 티켓 */
  private async importTicket(c: Sync, token: string, page: NPage): Promise<boolean> {
    const m = c.mapping;
    const title = propText(page.properties[m.title!]).trim();
    if (!title) return false;
    const criteria: string[] = [];
    const description = joinMarkdown(toMarkdown(await this.readBlocks(token, page.id), { criteria }));
    const [p] = await this.db.select({ template: projects.ticketTemplate }).from(projects).where(eq(projects.id, c.projectId));
    const ns = m.status ? parseStatus(propText(page.properties[m.status])) : null;
    const assignee = m.assignee ? await this.memberByName(c.projectId, propList(page.properties[m.assignee])) : null;
    const t = await this.tickets.createInternal(this.db, await this.owner(c), {
      title: cut(title, 300),
      description: cut(description, 20_000),
      acceptanceCriteria: criteria.slice(0, 30).map((x) => cut(x, 500)),
      topics: m.topics ? matchTopics(propList(page.properties[m.topics]), p?.template.topics ?? []) : [],
      priority: (m.priority && parsePriority(propText(page.properties[m.priority]))) || undefined,
      via: "notion",
    });
    let note: string | null = null;
    if (ns === "assigned" || ns === "in_progress" || ns === "review") {
      if (assignee) await this.tickets.assignFromOutside(c.projectId, t.id, assignee.id, ns, "notion");
      else note = "담당자를 Control Plane 멤버 이름으로 찾지 못해 백로그로 가져왔습니다";
    } else if (ns === "done" || ns === "on_hold" || ns === "cancelled") await this.tickets.setStatusFromOutside(c.projectId, t.id, ns, "notion");
    // 연결을 먼저 남긴다: 키를 Notion 에 쓰기 전에 실패해도 두 번 가져오지 않는다
    await this.db.insert(ticketNotionPages).values({ ticketId: t.id, projectId: c.projectId, pageId: page.id, url: page.url ?? null, notionStatus: ns, bodyManaged: false, note });
    await this.comment(token, page.id, `티켓 ${t.key} 로 가져왔습니다.${note ? ` ${note}.` : ""} 키·상태·담당자·PR 은 Control Plane 이 적습니다.`);
    return true;
  }

  private async pullSpecs(c: Sync, token: string, out: PullResult, manual: boolean) {
    const db = await this.call<NDatabase>(token, "GET", `/v1/databases/${c.specDatabaseId}`);
    const m = mapProperties(db.properties ?? {}, SPEC_FIELDS);
    const shp = shape(db);
    const opts = m.status ? (shp.options[m.status] ?? []) : [];
    if (JSON.stringify(m) !== JSON.stringify(c.specMapping) || JSON.stringify(opts) !== JSON.stringify(c.specStatusOptions))
      await this.db.update(notionTicketSync).set({ specMapping: m, specStatusOptions: opts }).where(eq(notionTicketSync.projectId, c.projectId));
    // 상태 속성이 있는데 가져올 상태를 안 골랐으면 아무것도 가져오지 않는다
    const importable = !m.status || !!c.specSubmitStatus;
    const conds: unknown[] = [];
    const since = this.since(c.specPulledAt);
    if (since) conds.push(since);
    if (m.status && c.specSubmitStatus) conds.push({ property: m.status, [shp.types[m.status]!]: { equals: c.specSubmitStatus } });
    const links = await this.db.select().from(specNotionPages).where(eq(specNotionPages.projectId, c.projectId));
    const byPage = new Map(links.map((l) => [pid(l.pageId), l]));
    if (importable) {
      const pages = await this.query(token, c.specDatabaseId!, conds.length > 1 ? { and: conds } : (conds[0] ?? null), 200);
      for (const page of pages) {
        try {
          if (!manual && !this.settled(page)) continue;
          const link = byPage.get(pid(page.id));
          if (link) {
            if (await this.refreshSpec(token, page, link, m)) out.specsUpdated++;
          } else if (await this.importSpec(c, token, page, m)) out.specsImported++;
        } catch (e) {
          if (out.errors.length < 5) out.errors.push(`기획서 ${propText(page.properties[m.title ?? ""]) || page.id}: ${(e as Error).message}`);
        }
      }
    }
    await this.notifySpecs(c, token, m, opts, m.status ? shp.types[m.status] : undefined);
  }

  private async specText(token: string, page: NPage, m: Record<string, string>) {
    const title = cut(propText(page.properties[m.title!]).trim(), 300);
    const body = cut(joinMarkdown(toMarkdown(await this.readBlocks(token, page.id))), 100_000);
    return { title, body, hash: createHash("sha256").update(JSON.stringify([title, body])).digest("hex") };
  }

  private async importSpec(c: Sync, token: string, page: NPage, m: Record<string, string>) {
    const { title, body, hash } = await this.specText(token, page, m);
    if (!title || !body) return false;
    const author = (m.author ? await this.memberByName(c.projectId, propList(page.properties[m.author])) : null)?.id ?? (await this.owner(c)).userId;
    const created = await this.db
      .transaction(async (tx) => {
        const [s] = await tx.insert(specs).values({ orgId: c.orgId, projectId: c.projectId, authorId: author, title, body }).returning();
        const [l] = await tx.insert(specNotionPages).values({ specId: s!.id, projectId: c.projectId, pageId: page.id, url: page.url ?? null, hash, syncedAt: new Date() }).onConflictDoNothing().returning();
        // 같은 때 다른 동기화가 먼저 가져갔으면 되돌린다
        if (!l) throw new Error("already");
        return s!;
      })
      .catch((e) => {
        if ((e as Error).message === "already") return null;
        throw e;
      });
    if (!created) return false;
    await this.comment(token, page.id, "기획서로 가져왔습니다. AI 초안과 팀장 승인을 거쳐 티켓이 만들어집니다. 승인 전에 이 페이지를 고치면 Control Plane 기획서도 따라 고쳐집니다.");
    return true;
  }

  /** 승인 전에 Notion 에서 고치면 기획서도 고친다 */
  private async refreshSpec(token: string, page: NPage, link: typeof specNotionPages.$inferSelect, m: Record<string, string>) {
    const [s] = await this.db.select({ status: specs.status }).from(specs).where(eq(specs.id, link.specId));
    if (!s || s.status === "approved") return false;
    const { title, body, hash } = await this.specText(token, page, m);
    if (!title || !body || hash === link.hash) return false;
    await this.db.update(specs).set({ title, body }).where(eq(specs.id, link.specId));
    await this.db.update(specNotionPages).set({ hash, syncedAt: new Date() }).where(eq(specNotionPages.specId, link.specId));
    return true;
  }

  /** 승인된 기획서: 만들어진 티켓을 Notion 페이지에 알리고, «승인» 같은 선택지가 있으면 상태도 옮긴다 */
  private async notifySpecs(c: Sync, token: string, m: Record<string, string>, options: string[], statusType?: string) {
    const due = (
      await this.db
        .select({ specId: specNotionPages.specId, pageId: specNotionPages.pageId, notifiedAt: specNotionPages.notifiedAt })
        .from(specNotionPages)
        .innerJoin(specs, eq(specs.id, specNotionPages.specId))
        .where(and(eq(specNotionPages.projectId, c.projectId), eq(specs.status, "approved")))
    ).filter((d) => !d.notifiedAt);
    const approvedOpt = options.find((o) => APPROVED_ALIASES.includes(nrm(o)));
    for (const d of due) {
      const made = await this.db.select({ key: tickets.key }).from(tickets).where(eq(tickets.sourceSpecId, d.specId)).orderBy(asc(tickets.createdAt));
      await this.comment(token, d.pageId, `승인되어 티켓 ${made.map((t) => t.key).join(", ") || "(없음)"} 이(가) 만들어졌습니다.`);
      if (m.status && approvedOpt && statusType) await this.call(token, "PATCH", `/v1/pages/${d.pageId}`, { properties: { [m.status]: { [statusType]: { name: approvedOpt } } } }).catch(() => undefined);
      await this.db.update(specNotionPages).set({ notifiedAt: new Date() }).where(eq(specNotionPages.specId, d.specId));
    }
  }

  // ───────────── 자동 동기화 ─────────────

  start(intervalMs = 60_000) {
    if (this.timer) return;
    this.timer = setInterval(() => void this.tick().catch(() => undefined), intervalMs);
    this.timer.unref();
  }

  stop() {
    clearInterval(this.timer);
    this.timer = undefined;
  }

  /** 자동 동기화를 켠 프로젝트마다: Notion 에서 먼저 읽고, 바뀐 티켓을 보낸다 (프로젝트당 50개까지) */
  async tick() {
    if (this.running) return;
    this.running = true;
    try {
      const list = await this.db.select({ projectId: notionTicketSync.projectId }).from(notionTicketSync).where(eq(notionTicketSync.autoSync, true)).orderBy(desc(notionTicketSync.createdAt));
      for (const { projectId } of list) {
        await this.pullProject(projectId).catch(() => undefined);
        await this.syncProject(projectId, 50).catch(() => undefined);
      }
    } finally {
      this.running = false;
    }
  }
}
