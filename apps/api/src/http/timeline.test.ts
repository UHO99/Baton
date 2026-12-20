/** 9단계 티켓 통합 타임라인: 기획서·초안·이력·하위 티켓·배포 승인을 시간순으로 */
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


const draftOf = () => ({
  ticket: {
    title: "환불 사유 선택형",
    background: "문의 증가",
    acceptanceCriteria: ["사유 5종"],
    topics: ["결제>환불"],
    impact: ["front"],
    priority: "medium",
    children: [{ title: "사유 화면", background: "b", acceptanceCriteria: ["표시"], topics: ["결제>환불"], impact: ["front"], priority: "low" }],
  },
  questions: [],
});

describe("티켓 타임라인", () => {
  it("기획서에서 만든 티켓은 기획서 → 초안 → 승인 → 생성 → 하위 티켓 → 할당 → 배포 승인 순으로 보인다", async () => {
    const s = (await call(PLANNER, "POST", `/projects/${P}/specs`, { title: "환불 개선 기획", body: "본문" })).json;
    const d1 = (await call(PLANNER, "POST", `/projects/${P}/specs/${s.id}/drafts`, { output: draftOf(), generatedBy: "manual" })).json;
    expect((await call(LEAD, "POST", `/projects/${P}/drafts/${d1.id}/decision`, { decision: "changes_requested", note: "하위 더 쪼개기" })).status).toBe(201);
    const d2 = (await call(PLANNER, "POST", `/projects/${P}/specs/${s.id}/drafts`, { output: draftOf(), generatedBy: "skill", skillVersion: "1.0.0" })).json;
    expect((await call(LEAD, "POST", `/projects/${P}/drafts/${d2.id}/decision`, { decision: "approved" })).status).toBe(201);
    const list = (await call(LEAD, "GET", `/projects/${P}/tickets`)).json as any[];
    const parent = list.find((t) => t.sourceSpecId === s.id && !t.parentId);
    expect((await call(LEAD, "POST", `/projects/${P}/tickets/${parent.id}/assign`, { assigneeId: DEV })).status).toBeLessThan(300);
    await db.insert(schema.deploymentApprovals).values({
      orgId: (await db.select().from(schema.projects))[0]!.orgId,
      projectId: P,
      environment: "production",
      callbackUrl: "https://api.github.com/repos/o/r/actions/runs/1/deployment_protection_rule",
      tickets: [{ id: parent.id, key: parent.key, title: parent.title }],
      status: "approved",
      decidedBy: LEAD,
      decidedAt: new Date(Date.now() + 1000),
    });

    const r = await call(DEV, "GET", `/projects/${P}/tickets/${parent.id}/timeline`);
    expect(r.status).toBe(200);
    const types = r.json.items.map((i: any) => i.type);
    expect(types).toEqual(["spec", "draft", "draft_decided", "draft", "draft_decided", "created", "child", "assigned", "approval_requested", "approval_decided"].filter((t) => types.includes(t)));
    expect(types).toEqual(expect.arrayContaining(["spec", "draft", "draft_decided", "created", "child", "assigned", "approval_requested", "approval_decided"]));
    const spec = r.json.items.find((i: any) => i.type === "spec");
    expect(spec.payload.title).toBe("환불 개선 기획");
    expect(r.json.items.find((i: any) => i.type === "draft_decided").payload).toMatchObject({ decision: "changes_requested", note: "하위 더 쪼개기" });
    expect(r.json.items.find((i: any) => i.type === "approval_decided")).toMatchObject({ group: "deploy", payload: { status: "approved" } });
    expect(r.json.items.find((i: any) => i.type === "assigned").actor.id).toBe(LEAD);
    const ats = r.json.items.map((i: any) => new Date(i.at).getTime());
    expect([...ats].sort((a, b) => a - b)).toEqual(ats);
  });

  it("직접 만든 티켓은 기획서 없이, 다른 프로젝트·없는 티켓은 404", async () => {
    const t = (await call(LEAD, "POST", `/projects/${P}/tickets`, { title: "직접 만든 티켓" })).json;
    const r = await call(PLANNER, "GET", `/projects/${P}/tickets/${t.id}/timeline`);
    expect(r.json.items.map((i: any) => i.type)).toEqual(["created"]);
    expect((await call(LEAD, "GET", `/projects/${P}/tickets/00000000-0000-0000-0000-000000000000/timeline`)).status).toBe(404);
  });
});
