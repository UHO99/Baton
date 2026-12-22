/** 티켓 → Notion: 데이터베이스 만들기·기존 데이터베이스 맞추기, 페이지 만들기·고치기, 같은 내용은 건너뛰기, 권한, 토큰 숨김 (가짜 Notion) */
import "reflect-metadata";
import { randomBytes } from "node:crypto";
import { createServer, type Server } from "node:http";
import type { AddressInfo } from "node:net";
import { fileURLToPath } from "node:url";
import { PGlite } from "@electric-sql/pglite";
import { NestFactory } from "@nestjs/core";
import { FastifyAdapter, type NestFastifyApplication } from "@nestjs/platform-fastify";
import { drizzle } from "drizzle-orm/pglite";
import { migrate } from "drizzle-orm/pglite/migrator";
import { afterAll, beforeAll, describe, expect, it } from "vitest";
import { readAuthConfig } from "../auth/config.js";
import type { Db } from "../db/client.js";
import { seedDemo } from "../db/demo-data.js";
import * as schema from "../db/schema.js";
import { setMasterKeyForTest } from "../deploy/secrets.js";
import { joinMarkdown, parseStatus, priorityOption, statusOption, toMarkdown } from "../domain/notion-read.js";
import { mapProperties, NotionTicketsService } from "../domain/notion-tickets.service.js";
import { BODY_LIMIT, buildAppModule, configureApp } from "./app.module.js";

let app: NestFastifyApplication;
let db: Db;
let P: string, LEAD: string, DEV: string, PLANNER: string;
let fake: Server;

/** 가짜 Notion: 데이터베이스·페이지·블록·댓글을 메모리에 둔다. 시각은 진짜처럼 분 단위로 자른다 */
type FakePage = { parent: string; properties: Record<string, any>; children: any[]; created_time: string; last_edited_time: string; url: string; archived?: boolean };
const N = {
  dbs: new Map<string, { properties: Record<string, any>; title: string }>(),
  pages: new Map<string, FakePage>(),
  comments: [] as { page: string; text: string }[],
  calls: [] as { method: string; path: string; auth?: string }[],
};
const minute = (t = Date.now()) => new Date(Math.floor(t / 60_000) * 60_000).toISOString();
let seq = 0;
const nid = () => `${String(++seq).padStart(8, "0")}-0000-4000-8000-000000000000`;

/** 진짜 Notion 의 응답 모양: 글에 plain_text, 속성 값에 type */
function rich(v: any): any {
  if (Array.isArray(v)) return v.map(rich);
  if (v && typeof v === "object") {
    const o: any = {};
    for (const [k, x] of Object.entries(v)) o[k] = rich(x);
    if (o.text?.content !== undefined && o.plain_text === undefined) o.plain_text = o.text.content;
    return o;
  }
  return v;
}
function dbOut(id: string) {
  const d = N.dbs.get(id)!;
  return { id, url: `https://www.notion.so/${id.replace(/-/g, "")}`, title: [{ plain_text: d.title }], properties: d.properties };
}
function pageOut(id: string, p: FakePage) {
  const defs = N.dbs.get(p.parent)?.properties ?? {};
  const properties = Object.fromEntries(Object.entries(p.properties).map(([k, v]) => [k, { type: defs[k]?.type ?? Object.keys(v)[0], ...rich(v) }]));
  return { id, url: p.url, created_time: p.created_time, last_edited_time: p.last_edited_time, archived: !!p.archived, properties };
}
/** 질의 거르기: 고친 시각, 속성 값 같음, and */
function match(p: FakePage, f: any): boolean {
  if (!f) return true;
  if (f.and) return f.and.every((x: any) => match(p, x));
  if (f.timestamp === "last_edited_time") return p.last_edited_time >= new Date(f.last_edited_time.on_or_after).toISOString();
  if (f.property) {
    const v = p.properties[f.property];
    const kind = Object.keys(f).find((k) => k !== "property")!;
    return (v?.[kind]?.name ?? null) === f[kind].equals;
  }
  return true;
}
const T = (s: string) => [{ type: "text", text: { content: s } }];
const blk = (type: string, s: string, extra: Record<string, unknown> = {}) => ({ object: "block", type, [type]: { rich_text: T(s), ...extra } });
/** Notion 에서 사람이 만든 행 */
function userPage(parent: string, properties: Record<string, any>, children: any[], editedAgoMs = 10 * 60_000) {
  const id = nid();
  const t = minute(Date.now() - editedAgoMs);
  N.pages.set(id, { parent, properties, children, created_time: t, last_edited_time: t, url: `https://www.notion.so/user-${id}` });
  return id;
}
/** Notion 에서 사람이 속성을 고친다 */
function userEdit(id: string, props: Record<string, any>, editedAgoMs = 0) {
  const p = N.pages.get(id)!;
  p.properties = { ...p.properties, ...props };
  p.last_edited_time = minute(Date.now() - editedAgoMs);
}

async function call(user: string, method: string, url: string, body?: unknown) {
  const res = await app
    .getHttpAdapter()
    .getInstance()
    .inject({
      method: method as "GET",
      url,
      headers: { "x-user-id": user, ...(body !== undefined ? { "content-type": "application/json" } : {}) },
      payload: body === undefined ? undefined : JSON.stringify(body),
    });
  let json: any;
  try {
    json = res.json();
  } catch {
    json = res.body;
  }
  return { status: res.statusCode, json };
}

beforeAll(async () => {
  setMasterKeyForTest(randomBytes(32));
  // 이미 있는 데이터베이스 (영어 속성 이름, 상태는 status 종류)
  N.dbs.set("aaaaaaaa-aaaa-4aaa-8aaa-aaaaaaaaaaaa", {
    title: "Team tasks",
    properties: { Name: { type: "title" }, Status: { type: "status" }, Key: { type: "rich_text" }, Tags: { type: "multi_select" }, Notes: { type: "rich_text" } },
  });
  // 기획서 데이터베이스
  N.dbs.set("bbbbbbbb-bbbb-4bbb-8bbb-bbbbbbbbbbbb", {
    title: "기획",
    properties: {
      이름: { type: "title" },
      상태: { type: "select", select: { options: [{ name: "작성 중" }, { name: "제출" }, { name: "승인" }] } },
      작성자: { type: "people" },
    },
  });
  fake = createServer((req, res) => {
    let raw = "";
    req.on("data", (c) => (raw += c));
    req.on("end", () => {
      const body = raw ? JSON.parse(raw) : {};
      const path = (req.url ?? "").split("?")[0]!;
      N.calls.push({ method: req.method!, path, auth: req.headers.authorization });
      const send = (code: number, j: unknown) => res.writeHead(code, { "content-type": "application/json" }).end(JSON.stringify(j));
      if (req.headers.authorization !== "Bearer ntn_good") return send(401, { message: "API token is invalid." });
      let m: RegExpMatchArray | null;
      if (req.method === "POST" && path === "/v1/databases") {
        const id = nid();
        N.dbs.set(id, { title: body.title[0].text.content, properties: Object.fromEntries(Object.entries(body.properties).map(([k, v]) => [k, { type: Object.keys(v as object)[0]!, ...(v as object) }])) });
        return send(200, dbOut(id));
      }
      if (req.method === "POST" && (m = path.match(/^\/v1\/databases\/(.+)\/query$/))) {
        const dbId = m[1]!;
        if (!N.dbs.has(dbId)) return send(404, { message: "not found" });
        const list = [...N.pages.entries()].filter(([, p]) => p.parent === dbId && match(p, body.filter)).sort((x, y) => x[1].last_edited_time.localeCompare(y[1].last_edited_time));
        return send(200, { results: list.map(([id, p]) => pageOut(id, p)), has_more: false, next_cursor: null });
      }
      if (req.method === "GET" && (m = path.match(/^\/v1\/databases\/(.+)$/))) {
        return N.dbs.has(m[1]!) ? send(200, dbOut(m[1]!)) : send(404, { message: "not found" });
      }
      if (req.method === "POST" && path === "/v1/pages") {
        const id = nid();
        N.pages.set(id, { parent: body.parent.database_id, properties: body.properties, children: body.children ?? [], created_time: minute(), last_edited_time: minute(), url: `https://www.notion.so/page-${id}` });
        return send(200, { id, url: `https://www.notion.so/page-${id}` });
      }
      if (req.method === "GET" && (m = path.match(/^\/v1\/pages\/(.+)$/))) {
        const p = N.pages.get(m[1]!);
        return p ? send(200, pageOut(m[1]!, p)) : send(404, { message: "not found" });
      }
      if (req.method === "PATCH" && (m = path.match(/^\/v1\/pages\/(.+)$/))) {
        const p = N.pages.get(m[1]!);
        if (!p) return send(404, { message: "not found" });
        // 진짜 Notion 처럼 준 속성만 고친다
        p.properties = { ...p.properties, ...body.properties };
        p.last_edited_time = minute();
        return send(200, { id: m[1] });
      }
      if (req.method === "GET" && (m = path.match(/^\/v1\/blocks\/(.+)\/children$/))) {
        const [pageId, ...idx] = m[1]!.split(":");
        let list: any[] = N.pages.get(pageId!)?.children ?? [];
        for (const i of idx) list = list[Number(i)]?.[list[Number(i)].type]?.children ?? [];
        return send(200, {
          results: list.map((b, i) => (b ? { id: `${m![1]}:${i}`, ...rich(b), has_children: !!b[b.type]?.children?.length } : null)).filter(Boolean),
          has_more: false,
          next_cursor: null,
        });
      }
      if (req.method === "DELETE" && (m = path.match(/^\/v1\/blocks\/([^:]+):(\d+)$/))) {
        const p = N.pages.get(m[1]!)!;
        p.children[Number(m[2])] = null;
        return send(200, {});
      }
      if (req.method === "PATCH" && (m = path.match(/^\/v1\/blocks\/(.+)\/children$/))) {
        const p = N.pages.get(m[1]!)!;
        p.children = [...p.children.filter(Boolean), ...body.children];
        return send(200, {});
      }
      if (req.method === "POST" && path === "/v1/comments") {
        N.comments.push({ page: body.parent.page_id, text: body.rich_text.map((r: any) => r.text.content).join("") });
        return send(200, { id: nid() });
      }
      send(404, { message: "no route" });
    });
  });
  await new Promise<void>((r) => fake.listen(0, "127.0.0.1", r));
  process.env.NOTION_API_BASE = `http://127.0.0.1:${(fake.address() as AddressInfo).port}`;
  process.env.CP_NOTION_SYNC = "off";
  process.env.CP_REPORT_SCHEDULE = "off";

  const d = drizzle(new PGlite(), { schema });
  await migrate(d, { migrationsFolder: fileURLToPath(new URL("../../drizzle", import.meta.url)) });
  db = d as unknown as Db;
  const seeded = await seedDemo(db);
  P = seeded.project.id;
  [LEAD, DEV, PLANNER] = seeded.people.map((p) => p.id) as [string, string, string];
  app = await NestFactory.create<NestFastifyApplication>(buildAppModule(db, readAuthConfig({ CORS_ORIGINS: "http://web.test" }), null), new FastifyAdapter({ bodyLimit: BODY_LIMIT }), { logger: false });
  configureApp(app);
  await app.init();
  await app.getHttpAdapter().getInstance().ready();
});
afterAll(async () => {
  await app?.close();
  fake?.close();
  setMasterKeyForTest(undefined);
  delete process.env.NOTION_API_BASE;
  delete process.env.CP_NOTION_SYNC;
  delete process.env.CP_REPORT_SCHEDULE;
});

const base = () => `/projects/${P}/notion-tickets`;

describe("속성 맞추기", () => {
  it("이름·종류로 우리 칸을 찾고, 제목은 이름과 상관없이 title 종류", () => {
    expect(mapProperties({ Name: { type: "title" }, Status: { type: "status" }, 키: { type: "rich_text" }, 토픽: { type: "select" }, PR: { type: "url" } })).toEqual({
      title: "Name",
      status: "Status",
      key: "키",
      pr: "PR",
    });
  });
});

describe("티켓 → Notion", () => {
  let ticketId: string;
  let dbId: string;

  it("팀장만 연결하고, 상위 페이지를 주면 우리 형식의 데이터베이스를 만든다", async () => {
    const t = (await call(LEAD, "POST", `/projects/${P}/tickets`, { title: "결제 오류 고치기", topics: ["결제>환불"] })).json;
    ticketId = t.id;
    expect((await call(DEV, "POST", base(), { token: "ntn_good", parentPage: "1a2b3c4d5e6f7a8b9c0d1e2f3a4b5c6d" })).status).toBe(403);
    expect((await call(LEAD, "POST", base(), { token: "ntn_good" })).status).toBe(400);
    expect((await call(LEAD, "POST", base(), { token: "ntn_bad", parentPage: "1a2b3c4d5e6f7a8b9c0d1e2f3a4b5c6d" })).json.message).toMatch(/토큰/);
    const r = await call(LEAD, "POST", base(), { token: "ntn_good", parentPage: "https://www.notion.so/x/Work-1a2b3c4d5e6f7a8b9c0d1e2f3a4b5c6d", autoSync: false });
    expect(r.status).toBe(201);
    expect(r.json).toMatchObject({ connected: true, databaseTitle: "티켓", unmapped: [], autoSync: false, synced: 0 });
    dbId = [...N.dbs.keys()].at(-1)!;
    expect(Object.keys(N.dbs.get(dbId)!.properties)).toEqual(["제목", "키", "상태", "우선순위", "담당자", "토픽", "상위 티켓", "PR", "브랜치", "만든 날"]);
    expect(JSON.stringify((await call(PLANNER, "GET", base())).json)).not.toMatch(/ntn_good|tokenSealed/);
  });

  it("전체 기록: 티켓마다 페이지를 만들고, 바뀐 것만 다시 보낸다", async () => {
    expect((await call(DEV, "POST", `${base()}/sync`)).status).toBe(403);
    const first = await call(LEAD, "POST", `${base()}/sync`);
    expect(first.json.failed).toBe(0);
    expect(first.json.created).toBeGreaterThanOrEqual(1);
    const page = [...N.pages.values()].find((p) => p.properties["키"].rich_text[0].text.content.length && p.properties["제목"].title[0].text.content === "결제 오류 고치기")!;
    expect(page.parent).toBe(dbId);
    expect(page.properties["상태"]).toEqual({ select: { name: "백로그" } });
    expect(page.properties["토픽"]).toEqual({ multi_select: [{ name: "결제 › 환불" }] });
    expect(page.children.map((b: any) => b.type)).toContain("heading_2");
    expect(JSON.stringify(page.children)).toContain("생성");
    const again = await call(LEAD, "POST", `${base()}/sync`);
    expect(again.json).toMatchObject({ created: 0, updated: 0, failed: 0 });
    expect(again.json.unchanged).toBe(first.json.created);

    // 상태를 바꾸면 그 티켓만 고친다
    const cur = (await call(DEV, "GET", `/projects/${P}/tickets/${ticketId}`)).json.ticket;
    await call(LEAD, "PATCH", `/projects/${P}/tickets/${ticketId}/status`, { status: "in_progress", version: cur.version });
    const third = await call(LEAD, "POST", `${base()}/sync`);
    expect(third.json).toMatchObject({ created: 0, updated: 1, failed: 0 });
    expect(page.properties["상태"]).toEqual({ select: { name: "진행" } });
    expect(JSON.stringify(page.children)).toContain("진행");
    expect(page.children.filter(Boolean).filter((b: any) => b.type === "heading_2").length).toBeGreaterThan(0);
  });

  it("개발자는 티켓 하나를 기록할 수 있고, 기획자는 못 한다. 상세에는 페이지 주소가 보인다", async () => {
    expect((await call(PLANNER, "POST", `/projects/${P}/tickets/${ticketId}/notion`)).status).toBe(403);
    const one = await call(DEV, "POST", `/projects/${P}/tickets/${ticketId}/notion`);
    expect(one.status).toBe(201);
    expect(one.json).toMatchObject({ result: "updated", connected: true, url: expect.stringContaining("notion.so/page-"), error: null });
    expect((await call(PLANNER, "GET", `/projects/${P}/tickets/${ticketId}/notion`)).json.url).toBe(one.json.url);
  });

  it("기존 데이터베이스에 맞추면 없는 칸은 빼고 보낸다", async () => {
    const r = await call(LEAD, "POST", base(), { token: "ntn_good", database: "aaaaaaaaaaaa4aaa8aaaaaaaaaaaaaaa" });
    expect(r.status).toBe(201);
    expect(r.json.mapping).toEqual({ title: "Name", key: "Key", status: "Status", topics: "Tags" });
    expect(r.json.unmapped).toEqual(["우선순위", "담당자", "상위 티켓", "PR", "브랜치", "만든 날"]);
    const s = await call(LEAD, "POST", `${base()}/sync`);
    expect(s.json.failed).toBe(0);
    const page = [...N.pages.values()].find((p) => p.parent === "aaaaaaaa-aaaa-4aaa-8aaa-aaaaaaaaaaaa" && p.properties.Name.title[0].text.content === "결제 오류 고치기")!;
    expect(page.properties.Status).toEqual({ status: { name: "진행" } });
    expect(Object.keys(page.properties).sort()).toEqual(["Key", "Name", "Status", "Tags"]);
  });

  it("연결을 끊으면 상태가 비고 감사 로그에 남는다", async () => {
    expect((await call(LEAD, "DELETE", base())).status).toBeLessThan(300);
    expect((await call(LEAD, "GET", base())).json).toEqual({ connected: false });
    await new Promise((r) => setTimeout(r, 50));
    const log = (await call(LEAD, "GET", `/projects/${P}/audit?action=notion_tickets`)).json.items.map((l: any) => l.action);
    expect(log).toEqual(expect.arrayContaining(["notion_tickets.connect", "notion_tickets.sync", "notion_tickets.disconnect"]));
    expect(JSON.stringify(log)).not.toContain("ntn_");
  });

  it("끊었다가 같은 데이터베이스에 다시 이으면, 키·제목이 같은 예전 페이지에 다시 이어 페이지를 또 만들지 않는다", async () => {
    const before = [...N.pages.values()].filter((p) => p.parent === dbId).length;
    expect(before).toBeGreaterThan(0);
    const r = await call(LEAD, "POST", base(), { token: "ntn_good", database: dbId.replace(/-/g, ""), autoSync: false });
    expect(r.status).toBe(201);
    const s = await call(LEAD, "POST", `${base()}/sync`);
    expect(s.json).toMatchObject({ created: 0, failed: 0 });
    expect([...N.pages.values()].filter((p) => p.parent === dbId)).toHaveLength(before);
    expect((await call(DEV, "GET", `/projects/${P}/tickets/${ticketId}/notion`)).json.url).toContain("notion.so/page-");
    expect((await call(LEAD, "DELETE", base())).status).toBeLessThan(300);
  });
});

describe("Notion 읽기 (순수 함수)", () => {
  it("우선순위는 그 데이터베이스의 선택지(P0~P3, High…)가 있으면 그 이름으로 쓴다", () => {
    expect(priorityOption("urgent", "긴급", ["P0", "P1", "P2"])).toBe("P0");
    expect(priorityOption("high", "높음", ["Low", "High"])).toBe("High");
    expect(priorityOption("medium", "보통", ["보통", "P2"])).toBe("보통");
    expect(priorityOption("low", "낮음", [])).toBe("낮음");
  });

  it("상태 이름은 한국어·영어·예전 이름을 모두 알아듣고, 쓸 때는 이미 있는 선택지를 쓴다", () => {
    expect(["백로그", "대기", "Not started", "To Do"].map(parseStatus)).toEqual(["backlog", "backlog", "backlog", "backlog"]);
    expect(["진행 중", "In progress", "진행"].map(parseStatus)).toEqual(["in_progress", "in_progress", "in_progress"]);
    expect(parseStatus("아무거나")).toBeNull();
    expect(statusOption("in_progress", ["대기", "진행 중"])).toBe("진행 중");
    expect(statusOption("in_progress", ["Backlog", "In progress"])).toBe("In progress");
    expect(statusOption("review", [])).toBe("리뷰");
  });

  it("블록 → 마크다운, 체크 목록은 완료 조건으로 따로", () => {
    const blocks = [
      { id: "1", type: "heading_1", heading_1: { rich_text: [{ plain_text: "환불" }] } },
      { id: "2", type: "paragraph", paragraph: { rich_text: [{ plain_text: "부분 환불을 " }, { plain_text: "지원", annotations: { bold: true } }] } },
      { id: "3", type: "bulleted_list_item", bulleted_list_item: { rich_text: [{ plain_text: "사유 5종" }] }, children: [{ id: "3a", type: "bulleted_list_item", bulleted_list_item: { rich_text: [{ plain_text: "기타 직접 입력" }] } }] },
      { id: "4", type: "heading_2", heading_2: { rich_text: [{ plain_text: "완료 조건" }] } },
      { id: "5", type: "to_do", to_do: { rich_text: [{ plain_text: "버튼이 보인다" }], checked: false } },
      { id: "6", type: "code", code: { rich_text: [{ plain_text: "a\nb" }], language: "sql" } },
    ];
    expect(joinMarkdown(toMarkdown(blocks))).toBe("# 환불\n부분 환불을 **지원**\n- 사유 5종\n  - 기타 직접 입력\n\n## 완료 조건\n- [ ] 버튼이 보인다\n```sql\na\nb\n```");
    const criteria: string[] = [];
    expect(joinMarkdown(toMarkdown(blocks, { criteria }))).not.toContain("완료 조건");
    expect(criteria).toEqual(["버튼이 보인다"]);
  });
});

describe("Notion → Control Plane", () => {
  let dbId: string;
  let ticketId: string;
  let pageId: string;
  const sync = () => call(LEAD, "POST", `${base()}/sync`);
  const ticket = async (id: string) => (await call(LEAD, "GET", `/projects/${P}/tickets/${id}`)).json;
  const notionComments = (page: string) => N.comments.filter((c) => c.page === page).map((c) => c.text);

  beforeAll(async () => {
    const r = await call(LEAD, "POST", base(), { token: "ntn_good", parentPage: "1a2b3c4d5e6f7a8b9c0d1e2f3a4b5c6d", autoSync: false });
    expect(r.json).toMatchObject({ importTickets: true, canImport: true, specs: null });
    dbId = [...N.dbs.keys()].at(-1)!;
    expect(N.dbs.get(dbId)!.properties["상태"].select.options.map((o: any) => o.name)).toEqual(["백로그", "할당", "진행", "리뷰", "완료", "보류", "취소"]);
    ticketId = (await call(LEAD, "POST", `/projects/${P}/tickets`, { title: "Notion 상태 시험" })).json.id;
    await sync();
    pageId = [...N.pages.entries()].find(([, p]) => p.parent === dbId && p.properties["제목"].title[0].text.content === "Notion 상태 시험")![0];
  });

  it("규칙에 어긋나는 상태(담당자 없이 진행)는 받지 않고, 이유를 댓글로 남긴 뒤 되돌린다", async () => {
    userEdit(pageId, { 상태: { select: { name: "진행" } } });
    const r = await sync();
    expect(r.json.pulled).toMatchObject({ statusApplied: 0, statusRejected: 1 });
    expect((await ticket(ticketId)).ticket.status).toBe("backlog");
    expect(N.pages.get(pageId)!.properties["상태"]).toEqual({ select: { name: "백로그" } });
    expect(notionComments(pageId).join()).toMatch(/담당자가 없는 티켓/);
    expect((await call(DEV, "GET", `/projects/${P}/tickets/${ticketId}/notion`)).json.note).toMatch(/받지 않았습니다/);
    // 연결 카드의 «받지 않은 상태 N건»은 받지 않은 것만 센다
    expect((await call(LEAD, "GET", base())).json.notes).toBe(1);
    // 한 번만 알린다
    await sync();
    expect(notionComments(pageId).filter((c) => /담당자가 없는/.test(c))).toHaveLength(1);
  });

  it("담당자가 있으면 Notion 에서 바꾼 상태를 받고, 기록에 Notion 으로 남는다", async () => {
    await call(LEAD, "POST", `/projects/${P}/tickets/${ticketId}/assign`, { assigneeId: DEV });
    userEdit(pageId, { 상태: { select: { name: "리뷰" } } });
    const r = await sync();
    expect(r.json.pulled).toMatchObject({ statusApplied: 1, statusRejected: 0 });
    const d = await ticket(ticketId);
    expect(d.ticket.status).toBe("review");
    expect(d.events.at(-1)).toMatchObject({ type: "status_changed", actorId: null, payload: { from: "assigned", to: "review", via: "notion" } });
    expect((await call(DEV, "GET", `/projects/${P}/tickets/${ticketId}/notion`)).json.note).toBeNull();
  });

  it("양쪽이 다 바뀌면 나중에 바꾼 쪽: Control Plane 이 나중이면 Notion 을 고친다", async () => {
    userEdit(pageId, { 상태: { select: { name: "완료" } } }, 4 * 60_000);
    const cur = (await ticket(ticketId)).ticket;
    await call(LEAD, "PATCH", `/projects/${P}/tickets/${ticketId}/status`, { status: "in_progress", version: cur.version });
    await sync();
    expect((await ticket(ticketId)).ticket.status).toBe("in_progress");
    expect(N.pages.get(pageId)!.properties["상태"]).toEqual({ select: { name: "진행" } });
  });

  it("Notion 에서 만든 행을 티켓으로 가져오고(완료 조건·토픽·우선순위·담당자), 본문은 그대로 두고 키를 적는다", async () => {
    const children = [blk("paragraph", "장바구니에서 쿠폰을 고른다"), blk("heading_2", "완료 조건"), blk("to_do", "쿠폰 목록이 보인다", { checked: false }), blk("to_do", "할인 금액이 맞다", { checked: false })];
    const id = userPage(dbId, { 제목: { title: T("쿠폰 적용") }, 상태: { select: { name: "진행" } }, 담당자: { rich_text: T("개발자") }, 토픽: { multi_select: [{ name: "결제 › 환불" }, { name: "모름" }] }, 우선순위: { select: { name: "높음" } } }, children, 0);
    const r = await sync();
    expect(r.json.pulled.imported).toBe(1);
    const list = (await call(LEAD, "GET", `/projects/${P}/tickets`)).json as any[];
    const t = list.find((x) => x.title === "쿠폰 적용");
    expect(t).toMatchObject({ status: "in_progress", assigneeId: DEV, priority: "high", topics: ["결제>환불"], acceptanceCriteria: ["쿠폰 목록이 보인다", "할인 금액이 맞다"], description: "장바구니에서 쿠폰을 고른다" });
    const page = N.pages.get(id)!;
    expect(page.properties["키"].rich_text[0].text.content).toBe(t.key);
    expect(page.properties["상태"]).toEqual({ select: { name: "진행" } });
    // Notion 이 주인인 칸·본문은 건드리지 않는다
    expect(page.properties["토픽"].multi_select).toHaveLength(2);
    expect(page.children).toEqual(children);
    expect(notionComments(id).join()).toContain(`티켓 ${t.key} 로 가져왔습니다`);
    expect((await call(DEV, "GET", `/projects/${P}/tickets/${t.id}/notion`)).json).toMatchObject({ imported: true, url: expect.stringContaining("user-") });
    expect((await ticket(t.id)).events[0]).toMatchObject({ type: "created", actorId: null, payload: { via: "notion" } });
    // 다시 동기화해도 두 번 가져오지 않는다
    expect((await sync()).json.pulled.imported).toBe(0);
    expect(((await call(LEAD, "GET", `/projects/${P}/tickets`)).json as any[]).filter((x) => x.title === "쿠폰 적용")).toHaveLength(1);
  });

  it("이 기능 전에 이은 연결(가져오기 시작 시각 없음)은 이미 있던 행을 한꺼번에 가져오지 않는다", async () => {
    userPage(dbId, { 제목: { title: T("예전부터 있던 행") } }, [], 30 * 60_000);
    await db.update(schema.notionTicketSync).set({ importSince: null, pulledAt: null });
    await sync();
    expect(((await call(LEAD, "GET", `/projects/${P}/tickets`)).json as any[]).some((x) => x.title === "예전부터 있던 행")).toBe(false);
    // 가져오기를 다시 켜면 그때부터 만든 행만 가져온다
    await call(LEAD, "PATCH", base(), { importTickets: true });
    const [row] = await db.select().from(schema.notionTicketSync);
    expect(row!.importSince).not.toBeNull();
    await sync();
    expect(((await call(LEAD, "GET", `/projects/${P}/tickets`)).json as any[]).some((x) => x.title === "예전부터 있던 행")).toBe(false);
  });

  it("자동 동기화는 손대는 중인 행(2분 안에 고친 행)을 기다렸다 가져오고, 가져오기를 끄면 안 가져온다", async () => {
    const svc = app.get(NotionTicketsService);
    const id = userPage(dbId, { 제목: { title: T("아직 쓰는 중") } }, [], 0);
    await svc.tick(); // autoSync 가 꺼져 있다
    await call(LEAD, "PATCH", base(), { autoSync: true });
    await svc.tick();
    const has = async () => ((await call(LEAD, "GET", `/projects/${P}/tickets`)).json as any[]).some((x) => x.title === "아직 쓰는 중");
    expect(await has()).toBe(false);
    N.pages.get(id)!.last_edited_time = minute(Date.now() - 4 * 60_000);
    await call(LEAD, "PATCH", base(), { importTickets: false });
    await svc.tick();
    expect(await has()).toBe(false);
    await call(LEAD, "PATCH", base(), { importTickets: true });
    await svc.tick();
    expect(await has()).toBe(true);
    await call(LEAD, "PATCH", base(), { autoSync: false });
  });

  describe("기획서 데이터베이스", () => {
    const SPEC_DB = "bbbbbbbbbbbb4bbb8bbbbbbbbbbbbbbb";
    let specPage: string;

    it("팀장만 연결하고, «제출»과 비슷한 선택지를 찾아 가져올 상태로 쓴다", async () => {
      expect((await call(DEV, "PUT", `${base()}/specs`, { database: SPEC_DB })).status).toBe(403);
      expect((await call(LEAD, "PUT", `${base()}/specs`, { database: SPEC_DB, submitStatus: "없는 상태" })).status).toBe(400);
      const r = await call(LEAD, "PUT", `${base()}/specs`, { database: SPEC_DB });
      expect(r.status).toBe(200);
      expect(r.json.specs).toMatchObject({ databaseTitle: "기획", statusProperty: "상태", authorProperty: "작성자", statusOptions: ["작성 중", "제출", "승인"], submitStatus: "제출", needsSubmitStatus: false, imported: 0 });
    });

    it("«제출»이 된 페이지만 기획서로 가져오고, 작성자는 이름으로 찾는다", async () => {
      const body = [blk("heading_1", "포인트 적립"), blk("paragraph", "결제 금액의 1%를 적립한다"), blk("bulleted_list_item", "취소 주문은 제외")];
      specPage = userPage("bbbbbbbb-bbbb-4bbb-8bbb-bbbbbbbbbbbb", { 이름: { title: T("포인트 적립 기획") }, 상태: { select: { name: "작성 중" } }, 작성자: { people: [{ object: "user", id: "u1", name: "기획자" }] } }, body, 0);
      expect((await sync()).json.pulled.specsImported).toBe(0);
      userEdit(specPage, { 상태: { select: { name: "제출" } } });
      expect((await sync()).json.pulled.specsImported).toBe(1);
      const mine = (await call(PLANNER, "GET", `/projects/${P}/specs`)).json as any[];
      const s = mine.find((x) => x.title === "포인트 적립 기획");
      expect(s).toMatchObject({ status: "submitted", authorId: PLANNER, body: "# 포인트 적립\n결제 금액의 1%를 적립한다\n- 취소 주문은 제외" });
      expect(notionComments(specPage).join()).toContain("기획서로 가져왔습니다");
      expect((await sync()).json.pulled.specsImported).toBe(0);
    });

    it("승인 전에 Notion 에서 고치면 따라 고치고, 승인되면 만든 티켓을 알리고 상태를 «승인»으로 옮긴다", async () => {
      N.pages.get(specPage)!.children.push(blk("bulleted_list_item", "쿠폰 할인분은 빼고 계산"));
      userEdit(specPage, {});
      expect((await sync()).json.pulled.specsUpdated).toBe(1);
      const s = ((await call(PLANNER, "GET", `/projects/${P}/specs`)).json as any[]).find((x) => x.title === "포인트 적립 기획");
      expect(s.body).toContain("쿠폰 할인분은 빼고 계산");

      const output = { ticket: { title: "포인트 적립", background: "재구매", acceptanceCriteria: ["1% 적립"], topics: ["결제>환불"], impact: ["back"], priority: "medium", children: [] }, questions: [] };
      const d = (await call(PLANNER, "POST", `/projects/${P}/specs/${s.id}/drafts`, { output, generatedBy: "manual" })).json;
      const made = (await call(LEAD, "POST", `/projects/${P}/drafts/${d.id}/decision`, { decision: "approved" })).json.tickets as { key: string }[];
      await sync();
      expect(notionComments(specPage).join()).toContain(`승인되어 티켓 ${made[0]!.key}`);
      expect(N.pages.get(specPage)!.properties["상태"]).toEqual({ select: { name: "승인" } });
      // 승인 뒤에 고쳐도 기획서는 그대로, 알림도 한 번
      N.pages.get(specPage)!.children.push(blk("paragraph", "승인 뒤 추가"));
      userEdit(specPage, { 상태: { select: { name: "제출" } } });
      await sync();
      expect(((await call(LEAD, "GET", `/projects/${P}/specs`)).json as any[]).find((x) => x.id === s.id).body).not.toContain("승인 뒤 추가");
      expect(notionComments(specPage).filter((c) => c.includes("승인되어"))).toHaveLength(1);
    });

    it("연결을 끊으면 상태에서 빠지고 감사 로그에 남는다", async () => {
      expect((await call(LEAD, "DELETE", `${base()}/specs`)).json.specs).toBeNull();
      await new Promise((r) => setTimeout(r, 50));
      const log = (await call(LEAD, "GET", `/projects/${P}/audit?action=notion_tickets`)).json.items.map((l: any) => l.action);
      expect(log).toEqual(expect.arrayContaining(["notion_tickets.specs_connect", "notion_tickets.specs_disconnect"]));
    });
  });
});
