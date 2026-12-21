/** 8단계 DB 사본: 마스킹 규칙, 구조만 받는 스냅샷, 드리프트 */
import "reflect-metadata";
import { randomBytes } from "node:crypto";
import { mkdtempSync, rmSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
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
import { BODY_LIMIT, buildAppModule, configureApp } from "./app.module.js";

let app: NestFastifyApplication;
let db: Db;
let P: string, LEAD: string, DEV: string, PLANNER: string;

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
const base = () => `/projects/${P}/db`;
import { PGlite as Lite } from "@electric-sql/pglite";
import { connect, readSchema } from "@cp/agent/db";
import { createTwoFilesPatch } from "diff";
const settle = () => new Promise((r) => setTimeout(r, 50));

beforeAll(async () => {
  setMasterKeyForTest(randomBytes(32));
  const d = drizzle(new PGlite(), { schema });
  await migrate(d, { migrationsFolder: fileURLToPath(new URL("../../drizzle", import.meta.url)) });
  db = d as unknown as Db;
  const seeded = await seedDemo(db);
  P = seeded.project.id;
  [LEAD, DEV, PLANNER] = seeded.people.map((p) => p.id) as [string, string, string];
  app = await NestFactory.create<NestFastifyApplication>(buildAppModule(db, readAuthConfig({ CORS_ORIGINS: "http://web.test" }), null), new FastifyAdapter({ bodyLimit: BODY_LIMIT }), {
    logger: false,
  });
  configureApp(app);
  await app.init();
  await app.getHttpAdapter().getInstance().ready();
});
afterAll(async () => {
  await app?.close();
  setMasterKeyForTest(undefined);
});


async function snapOf(sqlText: string) {
  const p = new Lite();
  await p.exec(sqlText);
  return readSchema({ query: (t, params) => p.query(t, params as any[]) as any });
}
const V1 = `CREATE TABLE members (id SERIAL PRIMARY KEY, email TEXT NOT NULL UNIQUE, name TEXT NOT NULL);
  CREATE TABLE orders (id SERIAL PRIMARY KEY, member_id INT NOT NULL REFERENCES members(id), amount INT NOT NULL);`;
const V2 = `${V1} ALTER TABLE members ADD COLUMN grade TEXT; CREATE TABLE coupons (code TEXT PRIMARY KEY);`;

describe("DB 사본", () => {
  it("마스킹 규칙: 팀장만 바꾸고, 개발자는 읽는다. 기획자는 못 본다. 틀린 전략은 거절", async () => {
    const rules = { "members.email": "email", "*.memo": "redact", "members.password_hash": "fixed:$2b$10$copy" };
    expect((await call(DEV, "PUT", `${base()}/rules`, { rules })).status).toBe(403);
    expect((await call(LEAD, "PUT", `${base()}/rules`, { rules: { "members.email": "explode" } })).status).toBe(400);
    expect((await call(LEAD, "PUT", `${base()}/rules`, { rules: { "bad key": "keep" } })).status).toBe(400);
    expect((await call(LEAD, "PUT", `${base()}/rules`, { rules })).status).toBe(200);
    const r = await call(DEV, "GET", `${base()}/rules`);
    expect(r.json.rules).toEqual(rules);
    expect((await call(PLANNER, "GET", `${base()}/rules`)).status).toBe(403);
  });

  it("스냅샷은 구조만 받는다: 데이터 행이나 모르는 필드가 섞이면 거절", async () => {
    const s = await snapOf(V1);
    expect((await call(LEAD, "POST", `${base()}/snapshots`, { source: "dev", snapshot: { ...s, rows: [{ email: "a@b.c" }] } })).status).toBe(400);
    const t0 = s.tables[0]!;
    const sneaky = { ...s, tables: [{ ...t0, sample: ["hong@example.com"] }, ...s.tables.slice(1)] };
    expect((await call(LEAD, "POST", `${base()}/snapshots`, { source: "dev", snapshot: sneaky })).status).toBe(400);
    // dev 구조는 팀장만, 사본은 개발자도. 기획자는 올리지 않는다
    expect((await call(DEV, "POST", `${base()}/snapshots`, { source: "dev", snapshot: s })).status).toBe(403);
    expect((await call(PLANNER, "POST", `${base()}/snapshots`, { source: "copy", snapshot: s })).status).toBe(403);
    const a = await call(LEAD, "POST", `${base()}/snapshots`, { source: "dev", label: "customer-pg", snapshot: s });
    expect(a.status).toBe(201);
    expect(a.json.unchanged).toBe(false);
    // 같은 구조를 다시 올리면 새로 쌓지 않는다
    const b = await call(LEAD, "POST", `${base()}/snapshots`, { source: "dev", label: "customer-pg", snapshot: s });
    expect(b.json).toEqual({ id: a.json.id, unchanged: true });
  });

  it("드리프트: dev가 바뀌면 지난번과의 차이, 각 사본과 dev의 차이를 보여 준다", async () => {
    // 개발자 사본은 옛 구조(V1)
    expect((await call(DEV, "POST", `${base()}/snapshots`, { source: "copy", label: "내 사본", snapshot: await snapOf(V1) })).status).toBe(201);
    let d = await call(PLANNER, "GET", `${base()}/drift`);
    expect(d.status).toBe(200);
    expect(d.json.devChanges).toBeNull();
    expect(d.json.copies).toHaveLength(1);
    expect(d.json.copies[0].changes).toEqual([]);
    // dev가 V2로 바뀜
    await call(LEAD, "POST", `${base()}/snapshots`, { source: "dev", label: "customer-pg", snapshot: await snapOf(V2) });
    d = await call(DEV, "GET", `${base()}/drift`);
    const texts = d.json.devChanges.changes.map((c: any) => c.text);
    expect(texts).toEqual(expect.arrayContaining(["테이블 추가: coupons", "칸 추가: members.grade (text)"]));
    expect(d.json.copies[0]).toMatchObject({ user: expect.any(String), mine: true, label: "내 사본" });
    expect(d.json.copies[0].changes.map((c: any) => c.text)).toEqual(texts);
    // 사본을 맞추면 차이가 없다
    await call(DEV, "POST", `${base()}/snapshots`, { source: "copy", label: "내 사본", snapshot: await snapOf(V2) });
    d = await call(LEAD, "GET", `${base()}/drift`);
    expect(d.json.copies[0].changes).toEqual([]);
    expect(d.json.copies[0].mine).toBe(false);
  });

  it("최신 dev 구조는 기획자도 본다 (ERD용)", async () => {
    const s = await call(PLANNER, "GET", `${base()}/schema`);
    expect(s.status).toBe(200);
    expect(s.json.snapshot.tables.map((t: any) => t.name).sort()).toEqual(["coupons", "members", "orders"]);
  });

  it("스냅샷 이력과 하나 꺼내기 (ERD 버전 비교용), 다른 프로젝트 id는 404", async () => {
    const l = await call(PLANNER, "GET", `${base()}/snapshots?source=dev`);
    expect(l.status).toBe(200);
    expect(l.json.map((x: any) => x.tables)).toEqual([3, 2]);
    const one = await call(PLANNER, "GET", `${base()}/snapshots/${l.json[1].id}`);
    expect(one.json.snapshot.tables).toHaveLength(2);
    expect((await call(PLANNER, "GET", `${base()}/snapshots/00000000-0000-0000-0000-000000000000`)).status).toBe(404);
    expect((await call(PLANNER, "GET", `${base()}/snapshots?source=prod`)).status).toBe(400);
  });

  it("제출물의 마이그레이션을 최신 dev 구조에 실행해 본 스키마 변경 (실제 DB는 건드리지 않는다)", async () => {
    const t = (await call(LEAD, "POST", `/projects/${P}/tickets`, { title: "쿠폰 만료일" })).json;
    const [proj] = await db.select().from(schema.projects);
    const patch = (path: string, text: string) => createTwoFilesPatch("/dev/null", `b/${path}`, "", text);
    const sub = async (n: number, files: { path: string; action: "add" | "modify" | "delete"; text: string }[]) => {
      const [r] = await db
        .insert(schema.submissions)
        .values({
          orgId: proj!.orgId,
          projectId: P,
          ticketId: t.id,
          number: n,
          authorId: DEV,
          branch: "draft/x",
          baseSha: "a".repeat(40),
          message: "m",
          files: files.map((f) => ({ path: f.path, action: f.action, additions: 1, deletions: 0, binary: false, patch: patch(f.path, f.text) })),
        })
        .returning();
      return r!.id;
    };
    const ok = await sub(1, [
      { path: "drizzle/0002_coupon_expiry.sql", action: "add", text: 'ALTER TABLE "coupons" ADD COLUMN "expires_at" timestamptz;\n--> statement-breakpoint\nCREATE INDEX coupons_exp ON coupons (expires_at);' },
      { path: "drizzle/0001_drop_grade.sql", action: "add", text: "ALTER TABLE members DROP COLUMN grade;" },
      { path: "src/coupon.ts", action: "add", text: "export {}" },
    ]);
    const r = await call(PLANNER, "GET", `${base()}/submissions/${ok}/schema-preview`);
    expect(r.status).toBe(200);
    expect(r.json).toMatchObject({ hasMigrations: true, error: null, ticket: { key: t.key } });
    expect(r.json.files.map((f: any) => f.path)).toEqual(["drizzle/0001_drop_grade.sql", "drizzle/0002_coupon_expiry.sql"]);
    expect(r.json.changes.map((c: any) => c.text)).toEqual(
      expect.arrayContaining(["칸 추가: coupons.expires_at (timestamp with time zone)", "칸 없음: members.grade", "인덱스 추가: coupons coupons_exp"]),
    );
    expect(r.json.after.tables.find((x: any) => x.name === "coupons").columns.map((c: any) => c.name)).toContain("expires_at");
    // 실제 dev 스냅샷은 그대로
    const devNow = (await call(LEAD, "GET", `${base()}/schema`)).json.snapshot;
    expect(devNow.tables.find((x: any) => x.name === "coupons").columns.map((c: any) => c.name)).not.toContain("expires_at");

    const bad = await sub(2, [{ path: "migrations/003.sql", action: "add", text: "ALTER TABLE nope ADD COLUMN x int;" }]);
    const b = await call(DEV, "GET", `${base()}/submissions/${bad}/schema-preview`);
    expect(b.json.error).toContain("migrations/003.sql");
    const none = await sub(3, [{ path: "README.md", action: "add", text: "x" }]);
    expect((await call(DEV, "GET", `${base()}/submissions/${none}/schema-preview`)).json.hasMigrations).toBe(false);
    expect((await call(DEV, "GET", `${base()}/submissions/00000000-0000-0000-0000-000000000000/schema-preview`)).status).toBe(404);
  });

  it("MySQL dev 구조도 받아 ERD 로 보여 주고, 마이그레이션 미리 보기는 Postgres 만이라고 알린다", async () => {
    const mysqlSnap = {
      version: 1,
      dialect: "mysql",
      schema: "shop",
      enums: [],
      sequences: [],
      tables: [
        {
          name: "users",
          columns: [
            { name: "id", type: "int", nullable: false, default: "auto_increment" },
            { name: "status", type: "enum('active','blocked')", nullable: false, default: "'active'" },
          ],
          primaryKey: ["id"],
          uniques: [],
          foreignKeys: [],
          indexes: [{ name: "users_status", def: "CREATE INDEX `users_status` ON `users` (`status`)" }],
        },
      ],
    };
    expect((await call(LEAD, "POST", `${base()}/snapshots`, { source: "dev", label: "customer-mysql", snapshot: { ...mysqlSnap, dialect: "oracle" } })).status).toBe(400);
    expect((await call(LEAD, "POST", `${base()}/snapshots`, { source: "dev", label: "customer-mysql", snapshot: mysqlSnap })).status).toBe(201);
    expect((await call(PLANNER, "GET", `${base()}/schema`)).json.snapshot).toMatchObject({ dialect: "mysql", tables: [{ name: "users" }] });

    const t = (await call(LEAD, "POST", `/projects/${P}/tickets`, { title: "MySQL 칸 추가" })).json;
    const [proj] = await db.select().from(schema.projects);
    const [sub] = await db
      .insert(schema.submissions)
      .values({
        orgId: proj!.orgId,
        projectId: P,
        ticketId: t.id,
        number: 1,
        authorId: DEV,
        branch: "draft/y",
        baseSha: "a".repeat(40),
        message: "m",
        files: [{ path: "db/migrate/001.sql", action: "add", additions: 1, deletions: 0, binary: false, patch: createTwoFilesPatch("/dev/null", "b/db/migrate/001.sql", "", "ALTER TABLE users ADD COLUMN age INT;") }],
      })
      .returning();
    const r = (await call(DEV, "GET", `${base()}/submissions/${sub!.id}/schema-preview`)).json;
    expect(r).toMatchObject({ hasMigrations: true });
    expect(r.error).toContain("MySQL 마이그레이션은 아직 미리 보지 못합니다");

    // SQLite: 실제 파일에서 읽은 구조 (형 없는 칸 포함)를 받는다
    const dir = mkdtempSync(join(tmpdir(), "cp-api-sqlite-"));
    try {
      const lite = await connect(`sqlite:${join(dir, "app.db").replace(/\\/g, "/")}`);
      await lite.query("CREATE TABLE users (id INTEGER PRIMARY KEY AUTOINCREMENT, email TEXT NOT NULL UNIQUE, memo)");
      await lite.query("CREATE TABLE orders (id INTEGER PRIMARY KEY, user_id INTEGER REFERENCES users)");
      const snap = await readSchema(lite);
      await lite.close();
      expect((await call(LEAD, "POST", `${base()}/snapshots`, { source: "dev", label: "sqlite:app.db", snapshot: snap })).status).toBe(201);
      expect((await call(PLANNER, "GET", `${base()}/schema`)).json.snapshot).toMatchObject({
        dialect: "sqlite",
        tables: [{ name: "orders", foreignKeys: [{ refTable: "users", refColumns: ["id"] }] }, { name: "users", columns: expect.arrayContaining([{ name: "memo", type: "", nullable: true, default: null }]) }],
      });
      expect((await call(DEV, "GET", `${base()}/submissions/${sub!.id}/schema-preview`)).json.error).toContain("SQLite 마이그레이션은 아직 미리 보지 못합니다");
    } finally {
      rmSync(dir, { recursive: true, force: true });
    }

    // SQL Server: IDENTITY·계산 칸·INCLUDE 인덱스가 든 구조도 받는다 (형·기본값 글 그대로)
    const ms = {
      version: 1,
      dialect: "mssql",
      schema: "dbo",
      enums: [],
      sequences: [],
      tables: [
        {
          name: "users",
          columns: [
            { name: "id", type: "int", nullable: false, default: "identity(1,1)" },
            { name: "email", type: "nvarchar(200)", nullable: false, default: null },
            { name: "shout", type: "nvarchar(51)", nullable: true, default: "computed as ([name]+N'!')" },
          ],
          primaryKey: ["id"],
          uniques: [{ name: "users_email_key", columns: ["email"] }],
          foreignKeys: [],
          indexes: [{ name: "users_email", def: "CREATE NONCLUSTERED INDEX [users_email] ON [users] ([email]) INCLUDE ([shout])" }],
        },
      ],
    };
    expect((await call(LEAD, "POST", `${base()}/snapshots`, { source: "dev", label: "mssql:app", snapshot: ms })).status).toBe(201);
    expect((await call(PLANNER, "GET", `${base()}/schema`)).json.snapshot).toMatchObject({ dialect: "mssql", tables: [{ name: "users", columns: expect.arrayContaining([expect.objectContaining({ default: "identity(1,1)" })]) }] });
    expect((await call(DEV, "GET", `${base()}/submissions/${sub!.id}/schema-preview`)).json.error).toContain("SQL Server 마이그레이션은 아직 미리 보지 못합니다");
  });

  it("규칙 변경·스냅샷 업로드는 감사 로그에 남는다", async () => {
    await settle();
    const a = await call(LEAD, "GET", `/projects/${P}/audit?limit=50`);
    const actions = (a.json.items ?? a.json).map((x: any) => x.action);
    expect(actions).toEqual(expect.arrayContaining(["db.rules_update", "db.snapshot"]));
  });
});
