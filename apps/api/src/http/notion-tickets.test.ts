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
import { mapProperties } from "../domain/notion-tickets.service.js";
import { BODY_LIMIT, buildAppModule, configureApp } from "./app.module.js";

let app: NestFastifyApplication;
let db: Db;
let P: string, LEAD: string, DEV: string, PLANNER: string;
let fake: Server;

/** 가짜 Notion: 데이터베이스·페이지·블록을 메모리에 둔다 */
const N = {
  dbs: new Map<string, { properties: Record<string, { type: string }>; title: string }>(),
  pages: new Map<string, { parent: string; properties: Record<string, any>; children: any[] }>(),
  calls: [] as { method: string; path: string; auth?: string }[],
};
let seq = 0;
const nid = () => `${String(++seq).padStart(8, "0")}-0000-4000-8000-000000000000`;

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
        N.dbs.set(id, { title: body.title[0].text.content, properties: Object.fromEntries(Object.entries(body.properties).map(([k, v]) => [k, { type: Object.keys(v as object)[0]! }])) });
        return send(200, { id, url: `https://www.notion.so/${id}`, title: [{ plain_text: body.title[0].text.content }], properties: N.dbs.get(id)!.properties });
      }
      if (req.method === "GET" && (m = path.match(/^\/v1\/databases\/(.+)$/))) {
        const d = N.dbs.get(m[1]!);
        return d ? send(200, { id: m[1], url: `https://www.notion.so/${m[1]}`, title: [{ plain_text: d.title }], properties: d.properties }) : send(404, { message: "not found" });
      }
      if (req.method === "POST" && path === "/v1/pages") {
        const id = nid();
        N.pages.set(id, { parent: body.parent.database_id, properties: body.properties, children: body.children ?? [] });
        return send(200, { id, url: `https://www.notion.so/page-${id}` });
      }
      if (req.method === "PATCH" && (m = path.match(/^\/v1\/pages\/(.+)$/))) {
        const p = N.pages.get(m[1]!);
        if (!p) return send(404, { message: "not found" });
        p.properties = body.properties;
        return send(200, { id: m[1] });
      }
      if (req.method === "GET" && (m = path.match(/^\/v1\/blocks\/(.+)\/children$/))) {
        const p = N.pages.get(m[1]!)!;
        return send(200, { results: p.children.map((_, i) => ({ id: `${m![1]}:${i}` })), has_more: false, next_cursor: null });
      }
      if (req.method === "DELETE" && (m = path.match(/^\/v1\/blocks\/(.+):(\d+)$/))) {
        const p = N.pages.get(m[1]!)!;
        p.children[Number(m[2])] = null;
        return send(200, {});
      }
      if (req.method === "PATCH" && (m = path.match(/^\/v1\/blocks\/(.+)\/children$/))) {
        const p = N.pages.get(m[1]!)!;
        p.children = [...p.children.filter(Boolean), ...body.children];
        return send(200, {});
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
    expect(page.properties["상태"]).toEqual({ select: { name: "대기" } });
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
    expect(page.properties["상태"]).toEqual({ select: { name: "진행 중" } });
    expect(JSON.stringify(page.children)).toContain("진행 중");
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
    expect(page.properties.Status).toEqual({ status: { name: "진행 중" } });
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
});
