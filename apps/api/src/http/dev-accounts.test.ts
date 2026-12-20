/** 8단계 개발 계정: 역할별 열람, 운영 계정 거부, 비밀값은 보기·복사 때만 + 감사, 퇴사·권한 변경 때 교체 필요 */
import "reflect-metadata";
import { randomBytes } from "node:crypto";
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
const base = () => `/projects/${P}/dev-accounts`;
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

let devAdmin: string, copyUser: string;

describe("개발 계정", () => {
  it("팀장·개발자만 등록하고, 운영(prod) 계정은 받지 않는다", async () => {
    const a = { label: "관리자", environment: "dev", service: "web 관리자 화면", loginUrl: "https://dev.shop.test/admin", username: "admin@test", secret: "dev-Pa55!" };
    expect((await call(PLANNER, "POST", base(), a)).status).toBe(403);
    expect((await call(LEAD, "POST", base(), { ...a, environment: "prod" })).status).toBe(400);
    expect((await call(LEAD, "POST", base(), { ...a, loginUrl: "https://prod.shop.test/admin" })).status).toBe(400);
    expect((await call(LEAD, "POST", base(), { ...a, loginUrl: "javascript:alert(1)" })).status).toBe(400);
    expect((await call(LEAD, "POST", base(), { ...a, secret: "" })).status).toBe(400);
    const r = await call(LEAD, "POST", base(), a);
    expect(r.status).toBe(201);
    expect(JSON.stringify(r.json)).not.toContain("dev-Pa55!");
    expect(r.json).not.toHaveProperty("secretSealed");
    devAdmin = r.json.id;
    // "운영자" 같은 dev 계정 이름은 막지 않는다
    const c = await call(DEV, "POST", base(), { label: "운영자 역할 사용자", environment: "local-copy", service: "사본", username: "op@test", secret: "copy-1" });
    expect(c.status).toBe(201);
    copyUser = c.json.id;
  });

  it("기획자는 local-copy 계정만 보이고 열 수 있다", async () => {
    const lead = (await call(LEAD, "GET", base())).json.map((x: any) => x.label);
    expect(lead).toEqual(["관리자", "운영자 역할 사용자"]);
    const planner = (await call(PLANNER, "GET", base())).json;
    expect(planner.map((x: any) => x.label)).toEqual(["운영자 역할 사용자"]);
    expect((await call(PLANNER, "POST", `${base()}/${devAdmin}/reveal`, { purpose: "view" })).status).toBe(404);
    expect((await call(PLANNER, "POST", `${base()}/${copyUser}/reveal`, { purpose: "copy" })).json).toEqual({ secret: "copy-1" });
  });

  it("비밀값은 목록에 없고, DB에도 평문이 없으며, 보기·복사는 감사 로그에 남는다", async () => {
    const rows = await db.select().from(schema.devAccounts);
    expect(rows.every((r) => r.secretSealed.startsWith("v1.") && !r.secretSealed.includes("dev-Pa55!"))).toBe(true);
    expect(JSON.stringify((await call(LEAD, "GET", base())).json)).not.toContain("Pa55");
    expect((await call(DEV, "POST", `${base()}/${devAdmin}/reveal`, { purpose: "view" })).json.secret).toBe("dev-Pa55!");
    await settle();
    const log = (await call(LEAD, "GET", `/projects/${P}/audit?action=devaccount`)).json.items;
    expect(log[0]).toMatchObject({ action: "devaccount.reveal", actorId: DEV, detail: { account: "관리자", environment: "dev", purpose: "view" } });
    expect(log.some((l: any) => l.action === "devaccount.reveal" && l.actorId === PLANNER && l.detail.purpose === "copy")).toBe(true);
    // 거부된 시도도 남는다
    expect(log.some((l: any) => l.action === "devaccount.reveal" && l.status === 404 && l.actorId === PLANNER)).toBe(true);
    expect(JSON.stringify(log)).not.toContain("Pa55");
    // 누가 봤는지
    const viewers = (await call(LEAD, "GET", `${base()}/${devAdmin}/viewers`)).json.map((v: any) => v.userId);
    expect(viewers).toEqual([DEV]);
    expect((await call(PLANNER, "GET", `${base()}/${copyUser}/viewers`)).status).toBe(403);
  });

  it("본 사람의 역할이 줄거나 나가면 '교체 필요'가 붙고, 비밀값을 바꾸면 지워진다", async () => {
    // 개발자 → 기획자: dev 계정은 더 못 보는데 전에 봤다 → 관리자 계정 교체 필요
    const r = await call(LEAD, "PATCH", `/projects/${P}/members/${DEV}`, { role: "planner" });
    expect(r.json.devAccountsToRotate).toBe(1);
    let list = (await call(LEAD, "GET", base())).json;
    expect(list.find((x: any) => x.id === devAdmin).needsRotation).toContain("역할이 바뀌어");
    expect(list.find((x: any) => x.id === copyUser).needsRotation).toBeNull(); // 기획자도 local-copy는 볼 수 있다

    // 비밀값 교체 → 표시가 지워지고 본 사람 기록도 초기화
    const u = await call(LEAD, "PATCH", `${base()}/${devAdmin}`, { secret: "new-Pa55!" });
    expect(u.status).toBe(200);
    expect(u.json.needsRotation).toBeNull();
    expect((await call(LEAD, "GET", `${base()}/${devAdmin}/viewers`)).json).toEqual([]);
    expect((await call(LEAD, "POST", `${base()}/${devAdmin}/reveal`, {})).json.secret).toBe("new-Pa55!");
    await settle();
    expect((await call(LEAD, "GET", `/projects/${P}/audit?action=devaccount.update`)).json.items[0].detail).toMatchObject({ account: "관리자", secretChanged: true });

    // 기획자가 본 local-copy 계정: 기획자가 나가면 교체 필요
    await call(LEAD, "PATCH", `/projects/${P}/members/${DEV}`, { role: "developer" });
    const out = await call(LEAD, "DELETE", `/projects/${P}/members/${PLANNER}`);
    expect(out.status).toBe(200);
    expect(out.json.devAccountsToRotate).toBe(1);
    list = (await call(LEAD, "GET", base())).json;
    expect(list.find((x: any) => x.id === copyUser).needsRotation).toContain("나갔지만");
  });

  it("지우면 감사 로그에 어느 계정인지 남는다", async () => {
    expect((await call(LEAD, "DELETE", `${base()}/${copyUser}`)).status).toBe(200);
    await settle();
    const l = (await call(LEAD, "GET", `/projects/${P}/audit?action=devaccount.remove`)).json.items[0];
    expect(l.detail).toMatchObject({ account: "운영자 역할 사용자", environment: "local-copy" });
  });
});
