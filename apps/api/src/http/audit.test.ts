/** 감사 로그: 상태를 바꾸는 요청이 성공·거부 모두 남고, 팀장만 보며, 고치거나 지울 수 없다 */
import "reflect-metadata";
import { fileURLToPath } from "node:url";
import { PGlite } from "@electric-sql/pglite";
import { NestFactory } from "@nestjs/core";
import { FastifyAdapter, type NestFastifyApplication } from "@nestjs/platform-fastify";
import { drizzle } from "drizzle-orm/pglite";
import { migrate } from "drizzle-orm/pglite/migrator";
import { sql } from "drizzle-orm";
import { afterAll, beforeAll, describe, expect, it } from "vitest";
import { readAuthConfig } from "../auth/config.js";
import type { Db } from "../db/client.js";
import { seedDemo } from "../db/demo-data.js";
import * as schema from "../db/schema.js";
import { BODY_LIMIT, buildAppModule, configureApp } from "./app.module.js";

let app: NestFastifyApplication;
let db: Db;
let P: string, LEAD: string, DEV: string, PLANNER: string;

async function call(user: string | null, method: string, url: string, body?: unknown, headers: Record<string, string> = {}) {
  const res = await app
    .getHttpAdapter()
    .getInstance()
    .inject({
      method: method as "GET",
      url,
      headers: {
        ...(user ? { "x-user-id": user } : {}),
        "x-cp-csrf": "1",
        "user-agent": "audit-test",
        ...(body !== undefined ? { "content-type": "application/json" } : {}),
        ...headers,
      },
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
const audit = async (q = "") => (await call(LEAD, "GET", `/projects/${P}/audit${q}`)).json;
const settle = () => new Promise((r) => setTimeout(r, 50)); // onResponse 기록이 끝나길 잠깐

beforeAll(async () => {
  const d = drizzle(new PGlite(), { schema });
  await migrate(d, { migrationsFolder: fileURLToPath(new URL("../../drizzle", import.meta.url)) });
  db = d as unknown as Db;
  const seeded = await seedDemo(db);
  P = seeded.project.id;
  [LEAD, DEV, PLANNER] = seeded.people.map((p) => p.id) as [string, string, string];
  app = await NestFactory.create<NestFastifyApplication>(
    buildAppModule(db, readAuthConfig({ CORS_ORIGINS: "http://web.test" }), null),
    new FastifyAdapter({ bodyLimit: BODY_LIMIT }),
    { logger: false },
  );
  configureApp(app);
  await app.init();
  await app.getHttpAdapter().getInstance().ready();
});
afterAll(async () => {
  await app?.close();
});

describe("감사 로그", () => {
  it("티켓 만들기·할당·상태 변경이 누가, 무엇을, 결과와 함께 남는다", async () => {
    const t = (await call(LEAD, "POST", `/projects/${P}/tickets`, { title: "감사 QA" })).json;
    await call(LEAD, "POST", `/projects/${P}/tickets/${t.id}/assign`, { assigneeId: PLANNER });
    await call(PLANNER, "PATCH", `/projects/${P}/tickets/${t.id}/status`, { status: "in_progress", version: t.version + 1 });
    await settle();
    const { items } = await audit("?action=ticket");
    const mine = items.filter((i: any) => i.detail.ticket === t.key || i.detail.title === "감사 QA");
    expect(mine.map((i: any) => i.action)).toEqual(["ticket.status", "ticket.assign", "ticket.create"]);
    expect(mine[2]).toMatchObject({ actorId: LEAD, status: 201, detail: { title: "감사 QA" }, userAgent: "audit-test" });
    expect(mine[1].detail).toMatchObject({ ticket: t.key, assigneeId: PLANNER });
    expect(mine[0]).toMatchObject({ actorId: PLANNER, detail: { ticket: t.key, status: "in_progress" } });
    expect(mine[0].actorName).toBeTruthy();
  });

  it("권한 없어 거부된 시도도 남고, '실패만'으로 걸러 볼 수 있다", async () => {
    const r = await call(PLANNER, "POST", `/projects/${P}/tickets`, { title: "기획자가 몰래" });
    expect(r.status).toBe(403);
    await settle();
    const { items } = await audit("?result=failed");
    expect(items[0]).toMatchObject({ action: "ticket.create", status: 403, actorId: PLANNER, detail: { title: "기획자가 몰래" } });
    expect(items.every((i: any) => i.status >= 400)).toBe(true);
  });

  it("허용한 칸만 남긴다: 제출 파일 내용·토큰은 남지 않는다", async () => {
    const t = (await call(LEAD, "POST", `/projects/${P}/tickets`, { title: "내용 안 남김" })).json;
    // GitHub이 설정 안 된 서버라 실패하지만 기록은 남는다
    await call(PLANNER, "POST", `/projects/${P}/tickets/${t.id}/submissions`, {
      baseSha: "a".repeat(40),
      message: "제출 설명",
      changes: [{ path: "secret.md", action: "add", contentBase64: Buffer.from("비밀 내용").toString("base64") }],
    });
    await call(null, "POST", "/auth/dev/token", { login: "demo-planner", name: "cli" });
    await settle();
    const all = JSON.stringify((await audit("?limit=200")).items);
    expect(all).toContain("제출 설명");
    expect(all).not.toContain(Buffer.from("비밀 내용").toString("base64"));
    expect(all).not.toContain("secret.md");
    expect(all).not.toContain("cpat_");
    const tok = (await audit("?action=auth")).items[0];
    expect(tok).toMatchObject({ action: "auth.dev_token", actorId: PLANNER, detail: { login: "demo-planner", name: "cli" } });
  });

  it("읽기 요청과 알림 읽음 같은 사소한 것은 남기지 않는다", async () => {
    const before = (await audit("?limit=200")).items.length;
    await call(PLANNER, "GET", `/projects/${P}/tickets`);
    await call(PLANNER, "POST", `/projects/${P}/notifications/read`, {});
    await settle();
    expect((await audit("?limit=200")).items.length).toBe(before);
  });

  it("팀장만 볼 수 있다", async () => {
    expect((await call(DEV, "GET", `/projects/${P}/audit`)).status).toBe(403);
    expect((await call(PLANNER, "GET", `/projects/${P}/audit`)).status).toBe(403);
    expect((await call(LEAD, "GET", `/projects/${P}/audit?action=DROP TABLE`)).status).toBe(400);
  });

  it("쪽 넘기기: next로 이어서 본다", async () => {
    const first = await audit("?limit=2");
    expect(first.items).toHaveLength(2);
    expect(first.next).toBeTruthy();
    const second = await audit(`?limit=2&before=${encodeURIComponent(first.next)}`);
    expect(second.items[0].at < first.items[1].at || second.items[0].id !== first.items[1].id).toBe(true);
  });

  it("DB에서도 고치거나 지울 수 없다 (추가만)", async () => {
    const why = async (p: Promise<unknown>) => {
      try {
        await p;
        return "통과됨";
      } catch (e) {
        return String((e as { cause?: Error }).cause?.message ?? (e as Error).message);
      }
    };
    expect(await why(db.execute(sql`update audit_logs set action = 'x'`))).toMatch(/추가만/);
    expect(await why(db.execute(sql`delete from audit_logs`))).toMatch(/추가만/);
  });
});
