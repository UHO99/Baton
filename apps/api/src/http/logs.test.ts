/**
 * 9단계 로그 뷰어: 저장 없이 중계, 마스킹, 역할별 접근(dev: 팀장·개발자, prod: 팀장), 레벨·찾기, 티켓에 dev 로그 붙이기,
 * Render·Vercel 모양 응답, 감사 로그.
 */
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
import { maskLog } from "../deploy/logs.js";
import { setMasterKeyForTest } from "../deploy/secrets.js";
import { startMockDeploy } from "../dev/mock-deploy.js";
import { BODY_LIMIT, buildAppModule, configureApp } from "./app.module.js";

const TOKEN = "render-key-xyz789";
let app: NestFastifyApplication;
let db: Db;
let fake: Awaited<ReturnType<typeof startMockDeploy>>;
let P: string, LEAD: string, DEV: string, PLANNER: string;
let DEVT: string, PRODT: string, RENDERT: string, VERCELT: string;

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
const since = () => new Date(Date.now() - 60_000).toISOString();

beforeAll(async () => {
  setMasterKeyForTest(randomBytes(32));
  fake = await startMockDeploy(0, { token: TOKEN });
  const d = drizzle(new PGlite(), { schema });
  await migrate(d, { migrationsFolder: fileURLToPath(new URL("../../drizzle", import.meta.url)) });
  db = d as unknown as Db;
  const seeded = await seedDemo(db);
  P = seeded.project.id;
  [LEAD, DEV, PLANNER] = seeded.people.map((p) => p.id) as [string, string, string];
  app = await NestFactory.create<NestFastifyApplication>(
    buildAppModule(db, readAuthConfig({ CORS_ORIGINS: "http://web.test" }), null, { vercel: fake.url, render: fake.url, fake: fake.url }),
    new FastifyAdapter({ bodyLimit: BODY_LIMIT }),
    { logger: false },
  );
  configureApp(app);
  await app.init();
  await app.getHttpAdapter().getInstance().ready();
  const add = async (b: Record<string, unknown>) => {
    const r = await call(LEAD, "POST", `/projects/${P}/deploy/targets`, b);
    expect(r.status).toBe(201);
    return r.json.id as string;
  };
  await fake.deploy({ target: "shop-dev", commitSha: "a".repeat(40) });
  await fake.deploy({ target: "shop-prod", commitSha: "b".repeat(40) });
  await fake.deploy({ target: "srv-api", commitSha: "c".repeat(40), result: "error" });
  await fake.deploy({ target: "prj_web", commitSha: "d".repeat(40) });
  DEVT = await add({ name: "web", environment: "dev", provider: "fake", externalId: "shop-dev" });
  PRODT = await add({ name: "web", environment: "prod", provider: "fake", externalId: "shop-prod" });
  // 팀 ID 없이: 서비스 정보에서 워크스페이스 ID를 찾는다
  RENDERT = await add({ name: "api", environment: "dev", provider: "render", externalId: "srv-api", token: TOKEN });
  VERCELT = await add({ name: "site", environment: "dev", provider: "vercel", externalId: "prj_web", token: TOKEN });
});
afterAll(async () => {
  await app?.close();
  await fake?.close();
  setMasterKeyForTest(undefined);
});

describe("마스킹", () => {
  it("이메일·전화·카드·토큰·JWT·키=값 비밀·DB 비밀번호를 가린다", () => {
    const m = maskLog(
      "user=hong@example.com tel 010-1234-5678 card 4111 1111 1111 1111 sk_live_abcdef123456 Bearer abcdefghijk password=hunter2 " +
        '"api_key": "AKIA123" postgres://app:s3cret@db:5432/app eyJhbGciOiJIUzI1NiJ9.eyJzdWIiOiIxMjMifQ.sig12345 order 1234',
    );
    for (const raw of ["hong@example.com", "1234-5678", "4111 1111", "sk_live_abcdef123456", "abcdefghijk", "hunter2", "AKIA123", "s3cret", "eyJhbGci"]) expect(m).not.toContain(raw);
    expect(m).toContain("order 1234");
    expect(m).toContain("postgres://app:[가림]@db");
    expect(maskLog("a@b.co")).toBe(maskLog("a@b.co"));
    expect(maskLog("\u001b[34m==> \u001b[0mCloning from https://github.com/o/r")).toBe("==> Cloning from https://github.com/o/r");
  });
});

describe("로그 뷰어", () => {
  it("dev 로그는 팀장·개발자, prod는 팀장만, 기획자는 못 본다. 내용은 가려지고 저장하지 않는다", async () => {
    const d = await call(DEV, "GET", `/projects/${P}/deploy/targets/${DEVT}/logs?since=${encodeURIComponent(since())}`);
    expect(d.status).toBe(200);
    expect(d.json.stored).toBe(false);
    const text = d.json.lines.map((l: any) => l.message).join("\n");
    expect(text).toContain("Server listening");
    expect(text).not.toMatch(/hong@example\.com|010-1234-5678|4111-1111|sk_live_|eyJhbGci/);
    expect((await call(DEV, "GET", `/projects/${P}/deploy/targets/${PRODT}/logs`)).json.message).toContain("운영(prod) 로그는 팀장만");
    expect((await call(DEV, "GET", `/projects/${P}/deploy/targets/${PRODT}/logs`)).status).toBe(403);
    expect((await call(LEAD, "GET", `/projects/${P}/deploy/targets/${PRODT}/logs?since=${encodeURIComponent(since())}`)).status).toBe(200);
    expect((await call(PLANNER, "GET", `/projects/${P}/deploy/targets/${DEVT}/logs`)).status).toBe(403);
    // 선택지도 역할별
    expect((await call(DEV, "GET", `/projects/${P}/logs/targets`)).json.map((t: any) => t.environment)).not.toContain("prod");
    expect((await call(LEAD, "GET", `/projects/${P}/logs/targets`)).json.map((t: any) => t.environment)).toContain("prod");
    expect((await call(PLANNER, "GET", `/projects/${P}/logs/targets`)).json).toEqual([]);
  });

  it("레벨·찾기 (찾기는 가린 뒤의 글에서: 원래 이메일로는 찾을 수 없다)", async () => {
    const base = `/projects/${P}/deploy/targets/${DEVT}/logs?since=${encodeURIComponent(since())}`;
    const w = (await call(DEV, "GET", `${base}&level=warn`)).json.lines;
    expect(w.length).toBe(2);
    expect(w.every((l: any) => ["warn", "error"].includes(l.level))).toBe(true);
    expect((await call(DEV, "GET", `${base}&q=listening`)).json.lines).toHaveLength(1);
    expect((await call(DEV, "GET", `${base}&q=hong@example.com`)).json.lines).toHaveLength(0);
    expect((await call(DEV, "GET", `${base}&since=bad`)).status).toBe(400);
    expect((await call(DEV, "GET", `/projects/${P}/deploy/targets/${DEVT}/logs?since=2026-01-01T00:00:00Z&until=2026-02-01T00:00:00Z`)).status).toBe(400);
  });

  it("Render·Vercel 모양 응답을 읽는다 (Render: 워크스페이스 ID 필요, Vercel: 최근 배포 빌드 로그)", async () => {
    const r = await call(DEV, "GET", `/projects/${P}/deploy/targets/${RENDERT}/logs?since=${encodeURIComponent(since())}`);
    expect(r.status).toBe(200);
    expect(r.json.lines.at(-1)).toMatchObject({ level: "error", source: "build", message: expect.stringContaining("Build failed") });
    const v = await call(DEV, "GET", `/projects/${P}/deploy/targets/${VERCELT}/logs?since=${encodeURIComponent(since())}`);
    expect(v.status).toBe(200);
    expect(v.json.lines.map((l: any) => l.message)).toEqual(expect.arrayContaining([expect.stringContaining("Build completed")]));
    expect(v.json.lines.every((l: any) => l.source === "build")).toBe(true);
    // Vercel CLI는 정보도 stderr로 쓴다: 글에 오류가 없으면 정보
    expect(v.json.lines.filter((l: any) => l.level === "error")).toEqual([]);
  });

  it("dev 로그 몇 줄을 티켓에 붙이면 다시 가려서 이력에 남는다. prod 로그·기획자는 못 붙인다", async () => {
    const t = (await call(LEAD, "POST", `/projects/${P}/tickets`, { title: "결제 실패 조사" })).json;
    const lines = [{ at: new Date().toISOString(), level: "error", message: "payment failed for kim@example.com token=abc123" }];
    const a = await call(DEV, "POST", `/projects/${P}/tickets/${t.id}/logs`, { targetId: DEVT, note: "재현 로그", lines });
    expect(a.status).toBe(201);
    const tl = (await call(PLANNER, "GET", `/projects/${P}/tickets/${t.id}/timeline`)).json.items;
    const e = tl.find((i: any) => i.type === "log_attached");
    expect(e.payload).toMatchObject({ target: "web", environment: "dev", note: "재현 로그" });
    expect(JSON.stringify(e.payload)).not.toMatch(/kim@example\.com|abc123/);
    expect((await call(LEAD, "POST", `/projects/${P}/tickets/${t.id}/logs`, { targetId: PRODT, lines })).status).toBe(403);
    expect((await call(PLANNER, "POST", `/projects/${P}/tickets/${t.id}/logs`, { targetId: DEVT, lines })).status).toBe(403);
    expect((await call(DEV, "POST", `/projects/${P}/tickets/${t.id}/logs`, { targetId: DEVT, lines: [] })).status).toBe(400);
  });

  it("누가 어떤 로그를 봤는지 감사 로그에 남는다 (따라가기 새로 고침은 빼고)", async () => {
    await call(LEAD, "GET", `/projects/${P}/deploy/targets/${PRODT}/logs?follow=1`);
    await new Promise((r) => setTimeout(r, 50));
    const rows = (await call(LEAD, "GET", `/projects/${P}/audit?limit=200`)).json;
    const items = rows.items ?? rows;
    const views = items.filter((x: any) => x.action === "logs.view");
    expect(views.length).toBeGreaterThan(3);
    expect(views.some((x: any) => x.status === 403)).toBe(true);
    expect(items.some((x: any) => x.action === "logs.attach")).toBe(true);
    const before = views.length;
    await call(LEAD, "GET", `/projects/${P}/deploy/targets/${PRODT}/logs?follow=1`);
    await new Promise((r) => setTimeout(r, 50));
    const after = ((await call(LEAD, "GET", `/projects/${P}/audit?limit=200`)).json.items ?? []).filter((x: any) => x.action === "logs.view").length;
    expect(after).toBe(before);
  });
});
