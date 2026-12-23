/** 프로젝트 만들기·이름 바꾸기: 팀장만, 같은 조직, 만든 사람이 팀장, 템플릿 복사, 키 중복·형식, 새 프로젝트에서 티켓 번호가 새 키로 */
import "reflect-metadata";
import { fileURLToPath } from "node:url";
import { PGlite } from "@electric-sql/pglite";
import { NestFactory } from "@nestjs/core";
import { FastifyAdapter, type NestFastifyApplication } from "@nestjs/platform-fastify";
import { drizzle } from "drizzle-orm/pglite";
import { migrate } from "drizzle-orm/pglite/migrator";
import { eq } from "drizzle-orm";
import { afterAll, beforeAll, describe, expect, it } from "vitest";
import { readAuthConfig } from "../auth/config.js";
import type { Db } from "../db/client.js";
import { seedDemo } from "../db/demo-data.js";
import * as schema from "../db/schema.js";
import { BODY_LIMIT, buildAppModule, configureApp } from "./app.module.js";

let app: NestFastifyApplication;
let db: Db;
let P: string, LEAD: string, DEV: string;

async function call(user: string, method: string, url: string, body?: unknown) {
  const res = await app
    .getHttpAdapter()
    .getInstance()
    .inject({ method: method as "GET", url, headers: { "x-user-id": user, ...(body !== undefined ? { "content-type": "application/json" } : {}) }, payload: body === undefined ? undefined : JSON.stringify(body) });
  return { status: res.statusCode, json: res.json() as any };
}

beforeAll(async () => {
  process.env.CP_REPORT_SCHEDULE = "off";
  process.env.CP_NOTION_SYNC = "off";
  const d = drizzle(new PGlite(), { schema });
  await migrate(d, { migrationsFolder: fileURLToPath(new URL("../../drizzle", import.meta.url)) });
  db = d as unknown as Db;
  const seeded = await seedDemo(db);
  P = seeded.project.id;
  [LEAD, DEV] = seeded.people.map((p) => p.id) as [string, string];
  app = await NestFactory.create<NestFastifyApplication>(buildAppModule(db, readAuthConfig({ CORS_ORIGINS: "http://web.test" }), null), new FastifyAdapter({ bodyLimit: BODY_LIMIT }), { logger: false });
  configureApp(app);
  await app.init();
  await app.getHttpAdapter().getInstance().ready();
});
afterAll(async () => {
  await app?.close();
  delete process.env.CP_REPORT_SCHEDULE;
  delete process.env.CP_NOTION_SYNC;
});

describe("프로젝트", () => {
  let NEW: string;
  it("팀장만 만들고, 키는 형식·중복을 본다", async () => {
    expect((await call(DEV, "POST", `/projects/${P}/new-project`, { key: "SHOP", name: "쇼핑몰" })).status).toBe(403);
    expect((await call(LEAD, "POST", `/projects/${P}/new-project`, { key: "1X", name: "a" })).status).toBe(400);
    expect((await call(LEAD, "POST", `/projects/${P}/new-project`, { key: "SHOP", name: " " })).status).toBe(400);
    const [src] = await db.select().from(schema.projects).where(eq(schema.projects.id, P));
    expect((await call(LEAD, "POST", `/projects/${P}/new-project`, { key: src!.key.toLowerCase(), name: "같은 키" })).status).toBe(409);
    const r = await call(LEAD, "POST", `/projects/${P}/new-project`, { key: "shop", name: "쇼핑몰" });
    expect(r.status).toBe(201);
    expect(r.json).toMatchObject({ key: "SHOP", name: "쇼핑몰" });
    NEW = r.json.id;
    const [p] = await db.select().from(schema.projects).where(eq(schema.projects.id, NEW));
    expect(p!.orgId).toBe(src!.orgId);
    expect(p!.ticketTemplate).toEqual(src!.ticketTemplate);
  });

  it("만든 사람만 팀장으로 들어가고, 티켓 번호는 새 키로 1부터", async () => {
    const members = (await call(LEAD, "GET", `/projects/${NEW}/members`)).json;
    expect((Array.isArray(members) ? members : members.items).map((m: any) => [m.userId, m.role])).toEqual([[LEAD, "lead"]]);
    expect((await call(DEV, "GET", `/projects/${NEW}/tickets`)).status).toBe(403);
    const t = (await call(LEAD, "POST", `/projects/${NEW}/tickets`, { title: "첫 티켓", topics: [] })).json;
    expect(t.key).toBe("SHOP-1");
  });

  it("업종이 다르면 만들 때 토픽을 새로 정한다: 상위 토픽은 저절로, 잘못된 토픽은 거부", async () => {
    const bad = await call(LEAD, "POST", `/projects/${P}/new-project`, { key: "HOSB", name: "병원", topics: ["진료>", "수납"] });
    expect(bad.status).toBe(400);
    expect(bad.json.details[0]).toMatchObject({ where: "토픽", message: "'>' 앞뒤가 비어 있는 토픽: 진료>" });
    const r = await call(LEAD, "POST", `/projects/${P}/new-project`, { key: "HOS", name: "병원 예약", topics: ["진료 > 예약", "진료>문진", "수납"] });
    expect(r.status).toBe(201);
    const tpl = (await call(LEAD, "GET", `/projects/${r.json.id}/ticket-template`)).json.template;
    expect(tpl.topics).toEqual(["진료", "진료>예약", "진료>문진", "수납"]);
    const [src] = await db.select().from(schema.projects).where(eq(schema.projects.id, P));
    expect(tpl.maxChildren).toBe(src!.ticketTemplate.maxChildren);
    expect((await call(LEAD, "POST", `/projects/${r.json.id}/tickets`, { title: "야간 예약", topics: ["진료>예약"] })).status).toBe(201);
  });

  it("이름 바꾸기: 팀장만, 키는 그대로, 감사 로그", async () => {
    expect((await call(DEV, "PATCH", `/projects/${P}`, { name: "x" })).status).toBe(403);
    const r = await call(LEAD, "PATCH", `/projects/${NEW}`, { name: "쇼핑몰 2" });
    expect(r.json).toMatchObject({ key: "SHOP", name: "쇼핑몰 2" });
    await new Promise((res) => setTimeout(res, 50));
    expect(JSON.stringify((await call(LEAD, "GET", `/projects/${P}/audit?action=project`)).json)).toContain("project.create");
    expect(JSON.stringify((await call(LEAD, "GET", `/projects/${NEW}/audit?action=project`)).json)).toContain("project.rename");
  });

  it("키 바꾸기: 티켓을 만들기 전에만, 형식·중복을 보고, 화면에 고정 여부를 알린다", async () => {
    const made = await call(LEAD, "POST", `/projects/${P}/new-project`, { key: "TMP", name: "임시" });
    const id = made.json.id;
    const mine = async () => (await call(LEAD, "GET", `/dev/projects`)).json.find((x: any) => x.id === id);
    expect((await mine()).keyFixed).toBe(false);
    expect((await call(DEV, "PATCH", `/projects/${id}`, { name: "임시", key: "ABC" })).status).toBe(403);
    expect((await call(LEAD, "PATCH", `/projects/${id}`, { name: "임시", key: "1A" })).status).toBe(400);
    expect((await call(LEAD, "PATCH", `/projects/${id}`, { name: "임시", key: "shop" })).status).toBe(409);
    const r = await call(LEAD, "PATCH", `/projects/${id}`, { name: "회원 앱", key: "member" });
    expect(r.status).toBe(200);
    expect(r.json).toMatchObject({ key: "MEMBER", name: "회원 앱", keyFixed: false });
    // 첫 티켓은 새 키로, 그 뒤에는 키가 고정된다
    expect((await call(LEAD, "POST", `/projects/${id}/tickets`, { title: "첫 티켓", topics: [] })).json.key).toBe("MEMBER-1");
    expect((await mine()).keyFixed).toBe(true);
    const fixed = await call(LEAD, "PATCH", `/projects/${id}`, { name: "회원 앱", key: "OTHER" });
    expect(fixed.status).toBe(409);
    expect(fixed.json.message).toContain("티켓을 만든 뒤에는 키를 바꿀 수 없습니다");
    // 이름만 바꾸는 것은 언제나 되고, 같은 키를 다시 보내도 된다
    expect((await call(LEAD, "PATCH", `/projects/${id}`, { name: "회원 앱 2", key: "MEMBER" })).json).toMatchObject({ key: "MEMBER", name: "회원 앱 2", keyFixed: true });
  });
});
