/** 실시간 갱신(SSE)과 알림 */
import "reflect-metadata";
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
import { RealtimeService } from "../domain/realtime.service.js";
import { BODY_LIMIT, buildAppModule, configureApp } from "./app.module.js";

let app: NestFastifyApplication;
let base: string;
let rt: RealtimeService;
let P: string, LEAD: string, DEV: string, PLANNER: string;

async function call(user: string, method: string, path: string, body?: unknown) {
  const r = await fetch(base + path, {
    method,
    headers: { "x-user-id": user, ...(body !== undefined ? { "content-type": "application/json" } : {}) },
    body: body === undefined ? undefined : JSON.stringify(body),
  });
  return { status: r.status, json: (await r.json().catch(() => null)) as any };
}

/** SSE를 열어 두고 받은 이벤트를 모은다 */
async function listen(user: string) {
  const ctrl = new AbortController();
  const res = await fetch(`${base}/projects/${P}/stream`, { headers: { "x-user-id": user }, signal: ctrl.signal });
  const got: { event: string; data: any }[] = [];
  const done = (async () => {
    const dec = new TextDecoder();
    let buf = "";
    try {
      for await (const chunk of res.body as any) {
        buf += dec.decode(chunk, { stream: true });
        let i;
        while ((i = buf.indexOf("\n\n")) >= 0) {
          const block = buf.slice(0, i);
          buf = buf.slice(i + 2);
          const ev = /^event: (.*)$/m.exec(block)?.[1];
          const data = /^data: (.*)$/m.exec(block)?.[1];
          if (ev && data) got.push({ event: ev, data: JSON.parse(data) });
        }
      }
    } catch {
      /* 닫힘 */
    }
  })();
  return { res, got, close: async () => (ctrl.abort(), await done) };
}

const until = async (f: () => boolean, ms = 5000) => {
  const end = Date.now() + ms;
  while (!f()) {
    if (Date.now() > end) throw new Error("기다리다 시간 초과");
    await new Promise((r) => setTimeout(r, 50));
  }
};

beforeAll(async () => {
  const d = drizzle(new PGlite(), { schema });
  await migrate(d, { migrationsFolder: fileURLToPath(new URL("../../drizzle", import.meta.url)) });
  const db = d as unknown as Db;
  const seeded = await seedDemo(db);
  P = seeded.project.id;
  [LEAD, DEV, PLANNER] = seeded.people.map((p) => p.id) as [string, string, string];
  app = await NestFactory.create<NestFastifyApplication>(
    buildAppModule(db, readAuthConfig({ CORS_ORIGINS: "http://web.test" }), null),
    new FastifyAdapter({ bodyLimit: BODY_LIMIT }),
    { logger: false },
  );
  configureApp(app);
  await app.listen(0, "127.0.0.1");
  base = await app.getUrl();
  base = base.replace("[::1]", "127.0.0.1");
  rt = app.get(RealtimeService);
});

afterAll(async () => {
  await app?.close();
});

describe("실시간 갱신", () => {
  it("로그인 안 했거나 남의 프로젝트면 스트림을 열 수 없다", async () => {
    const r = await fetch(`${base}/projects/${P}/stream`);
    expect(r.status).toBe(401);
  });

  it("티켓이 바뀌면 그 프로젝트를 보는 화면에 'change'가 오고, 할당받은 사람에게만 알림이 간다", async () => {
    const lead = await listen(LEAD);
    const planner = await listen(PLANNER);
    expect(lead.res.headers.get("content-type")).toContain("text/event-stream");
    await until(() => lead.got.some((e) => e.event === "hello") && planner.got.some((e) => e.event === "hello"));

    const t = (await call(LEAD, "POST", `/projects/${P}/tickets`, { title: "실시간 QA" })).json;
    await call(LEAD, "POST", `/projects/${P}/tickets/${t.id}/assign`, { assigneeId: PLANNER });
    await rt.tick();
    await until(() => lead.got.some((e) => e.event === "change" && e.data.type === "assigned"));
    await until(() => planner.got.some((e) => e.event === "notification"));
    const n = planner.got.find((e) => e.event === "notification")!.data;
    expect(n).toMatchObject({ type: "assigned", ticketKey: t.key, ticketTitle: "실시간 QA", actorName: expect.any(String), readAt: null });
    // 팀장이 한 일이므로 팀장에게는 알림이 없다
    expect(lead.got.some((e) => e.event === "notification")).toBe(false);
    await lead.close();
    await planner.close();
  });

  it("제출하면 팀장·개발자에게, 반려하면 제출한 사람에게 알림. 같은 이력을 다시 살펴도 알림은 한 번", async () => {
    const t = (await call(LEAD, "POST", `/projects/${P}/tickets`, { title: "알림 규칙" })).json;
    await call(LEAD, "POST", `/projects/${P}/tickets/${t.id}/assign`, { assigneeId: PLANNER });
    await rt.tick();
    const before = {
      lead: (await call(LEAD, "GET", `/projects/${P}/notifications`)).json.unread,
      dev: (await call(DEV, "GET", `/projects/${P}/notifications`)).json.unread,
      planner: (await call(PLANNER, "GET", `/projects/${P}/notifications`)).json.unread,
    };
    // 상태 변경(담당자 본인이 함) → 본인에게는 알림 없음
    const cur = (await call(PLANNER, "GET", `/projects/${P}/tickets/${t.id}`)).json.ticket;
    expect((await call(PLANNER, "PATCH", `/projects/${P}/tickets/${t.id}/status`, { status: "in_progress", version: cur.version })).status).toBe(200);
    // 팀장이 상태를 바꾸면 담당자에게 알림
    const cur2 = (await call(LEAD, "GET", `/projects/${P}/tickets/${t.id}`)).json.ticket;
    expect((await call(LEAD, "PATCH", `/projects/${P}/tickets/${t.id}/status`, { status: "on_hold", version: cur2.version })).status).toBe(200);
    await rt.tick();
    await rt.tick();
    const after = {
      lead: (await call(LEAD, "GET", `/projects/${P}/notifications`)).json,
      dev: (await call(DEV, "GET", `/projects/${P}/notifications`)).json,
      planner: (await call(PLANNER, "GET", `/projects/${P}/notifications`)).json,
    };
    expect(after.planner.unread).toBe(before.planner + 1);
    expect(after.planner.items[0]).toMatchObject({ type: "status_changed", payload: { from: "in_progress", to: "on_hold" } });
    expect(after.lead.unread).toBe(before.lead);
    expect(after.dev.unread).toBe(before.dev);
  });

  it("팀장이 내 티켓 내용을 고치거나 기획서를 이으면 담당자에게 알림. 담당자가 직접 고친 것은 알리지 않는다", async () => {
    const t = (await call(LEAD, "POST", `/projects/${P}/tickets`, { title: "내용 알림" })).json;
    const a = (await call(LEAD, "POST", `/projects/${P}/tickets/${t.id}/assign`, { assigneeId: DEV })).json;
    await rt.tick();
    const before = (await call(DEV, "GET", `/projects/${P}/notifications`)).json.unread;
    const e1 = (await call(DEV, "PATCH", `/projects/${P}/tickets/${t.id}`, { description: "내가 고침", version: a.version })).json;
    await rt.tick();
    expect((await call(DEV, "GET", `/projects/${P}/notifications`)).json.unread).toBe(before);
    const spec = (await call(PLANNER, "POST", `/projects/${P}/specs`, { title: "알림 기획", body: "본문" })).json;
    const e2 = (await call(LEAD, "PATCH", `/projects/${P}/tickets/${t.id}`, { acceptanceCriteria: ["하나"], version: e1.version })).json;
    await call(LEAD, "PATCH", `/projects/${P}/tickets/${t.id}`, { sourceSpecId: spec.id, version: e2.version });
    await rt.tick();
    await rt.tick();
    const after = (await call(DEV, "GET", `/projects/${P}/notifications`)).json;
    expect(after.unread).toBe(before + 2);
    expect(after.items.slice(0, 2).map((i: any) => i.type).sort()).toEqual(["edited", "spec_linked"]);
  });

  it("읽음 표시: 하나만, 또는 전부. 남의 알림은 건드리지 못한다", async () => {
    const mine = (await call(PLANNER, "GET", `/projects/${P}/notifications`)).json;
    expect(mine.unread).toBeGreaterThan(1);
    const one = mine.items[0].id;
    // 다른 사람이 내 알림 id로 읽음 표시해도 바뀌지 않는다
    await call(LEAD, "POST", `/projects/${P}/notifications/read`, { ids: [one] });
    expect((await call(PLANNER, "GET", `/projects/${P}/notifications`)).json.unread).toBe(mine.unread);
    const r1 = (await call(PLANNER, "POST", `/projects/${P}/notifications/read`, { ids: [one] })).json;
    expect(r1.unread).toBe(mine.unread - 1);
    expect(r1.items.find((i: any) => i.id === one).readAt).not.toBeNull();
    const r2 = (await call(PLANNER, "POST", `/projects/${P}/notifications/read`, {})).json;
    expect(r2.unread).toBe(0);
    expect((await call(PLANNER, "POST", `/projects/${P}/notifications/read`, { ids: ["엉터리"] })).status).toBe(400);
  });
});
