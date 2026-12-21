/** 9단계 마인드맵: 토픽·상위·하위 티켓과 담당자 역할, 제출 요약을 한 번에 */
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
import { RealtimeService } from "../domain/realtime.service.js";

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


describe("마인드맵", () => {
  it("모든 역할이 보고, 티켓마다 토픽·상위 티켓·담당자 역할·제출 요약이 온다", async () => {
    const parent = await call(LEAD, "POST", `/projects/${P}/tickets`, { title: "결제 개편", topics: ["결제>환불"] });
    expect(parent.status).toBe(201);
    const child = await call(LEAD, "POST", `/projects/${P}/tickets/${parent.json.id}/children`, { title: "환불 화면" });
    expect(child.status).toBe(201);
    expect((await call(LEAD, "POST", `/projects/${P}/tickets/${child.json.id}/assign`, { assigneeId: DEV })).status).toBeLessThan(300);
    for (const u of [LEAD, DEV, PLANNER]) expect((await call(u, "GET", `/projects/${P}/mindmap`)).status).toBe(200);
    const m = (await call(PLANNER, "GET", `/projects/${P}/mindmap`)).json;
    const p = m.tickets.find((t: any) => t.id === parent.json.id);
    const c = m.tickets.find((t: any) => t.id === child.json.id);
    expect(p).toMatchObject({ key: parent.json.key, topics: ["결제>환불"], parentId: null, submissions: [] });
    expect(c).toMatchObject({ parentId: parent.json.id, assignee: { id: DEV, role: "developer" } });
    expect(c.description).toBeUndefined();
  });

  it("편집: 팀장은 상위 바꾸기·토픽 바꾸기, 개발자는 자기 상위 티켓들 사이에서만, 기획자는 못 한다", async () => {
    const mk = async (title: string, topics?: string[]) => (await call(LEAD, "POST", `/projects/${P}/tickets`, { title, topics })).json;
    const A = await mk("A 결제", ["결제"]);
    const B = await mk("B 회원", ["회원"]);
    const c = (await call(LEAD, "POST", `/projects/${P}/tickets/${A.id}/children`, { title: "A의 하위" })).json;
    const ver = async (id: string) => (await call(LEAD, "GET", `/projects/${P}/tickets/${id}`)).json.ticket.version as number;
    const move = (u: string, id: string, b: object) => call(u, "PATCH", `/projects/${P}/tickets/${id}/structure`, b);

    // 기획자·개발자(맡지 않음)는 못 함
    expect((await move(PLANNER, c.id, { parentId: B.id, version: await ver(c.id) })).status).toBe(403);
    expect((await move(DEV, c.id, { parentId: B.id, version: await ver(c.id) })).status).toBe(403);
    // 팀장: 하위 → 다른 상위
    let r = await move(LEAD, c.id, { parentId: B.id, version: await ver(c.id) });
    expect(r.status).toBe(200);
    expect(r.json.parentId).toBe(B.id);
    // 오래된 version이면 충돌
    expect((await move(LEAD, c.id, { parentId: A.id, version: 1 })).status).toBe(409);
    // 하위가 있는 B는 A 아래로 못 감, 하위 아래로도 못 감, 자기 자신도 안 됨
    expect((await move(LEAD, B.id, { parentId: A.id, version: await ver(B.id) })).status).toBe(400);
    expect((await move(LEAD, A.id, { parentId: c.id, version: await ver(A.id) })).status).toBe(400);
    expect((await move(LEAD, A.id, { parentId: A.id, version: await ver(A.id) })).status).toBe(400);
    // 토픽 바꾸기 (상위만), 없는 토픽은 거부
    r = await move(LEAD, A.id, { topic: "결제>환불", version: await ver(A.id) });
    expect(r.json.topics[0]).toBe("결제>환불");
    expect((await move(LEAD, A.id, { topic: "없는토픽", version: await ver(A.id) })).status).toBe(400);
    expect((await move(LEAD, c.id, { topic: "회원", version: await ver(c.id) })).status).toBe(400);
    // 하위를 상위로 꺼내며 토픽 지정
    r = await move(LEAD, c.id, { parentId: null, topic: "회원", version: await ver(c.id) });
    expect(r.json).toMatchObject({ parentId: null, topics: ["회원"] });

    // 개발자: 둘 다 자기 티켓이면 하위를 옮길 수 있다 (토픽은 못 바꿈)
    await call(LEAD, "POST", `/projects/${P}/tickets/${A.id}/assign`, { assigneeId: DEV });
    await call(LEAD, "POST", `/projects/${P}/tickets/${B.id}/assign`, { assigneeId: DEV });
    expect((await move(LEAD, c.id, { parentId: A.id, version: await ver(c.id) })).status).toBe(200);
    expect((await move(DEV, c.id, { parentId: B.id, version: await ver(c.id) })).status).toBe(200);
    expect((await move(DEV, A.id, { topic: "회원", version: await ver(A.id) })).status).toBe(403);
    const ev = (await call(LEAD, "GET", `/projects/${P}/tickets/${c.id}`)).json.events.filter((e: any) => e.type === "moved");
    expect(ev.at(-1).payload).toMatchObject({ fromParent: A.id, toParent: B.id, toParentKey: B.key });
  });

  it("CI용 API 토큰을 새로 만들면 한 번만 받고, 그 토큰으로 내 권한 그대로 부를 수 있다", async () => {
    const r = await call(LEAD, "POST", `/auth/tokens`, { name: "ci-db", days: 30 });
    expect(r.status).toBe(201);
    expect(r.json.token).toMatch(/^cpat_/);
    const me = await app.getHttpAdapter().getInstance().inject({ method: "GET", url: "/me", headers: { authorization: `Bearer ${r.json.token}` } });
    expect(me.json().user.id).toBe(LEAD);
    const list = (await call(LEAD, "GET", `/auth/tokens`)).json;
    expect(JSON.stringify(list)).not.toContain(r.json.token);
    expect((await call(LEAD, "POST", `/auth/tokens`, { name: "", days: 30 })).status).toBe(400);
    expect((await call(LEAD, "POST", `/auth/tokens`, { name: "x", days: 999 })).status).toBe(400);
  });

  it("Herdr 에이전트 상태: 담당자가 알리고, 입력 대기·끝남은 이력과 담당자 알림으로 남는다", async () => {
    const t = (await call(LEAD, "POST", `/projects/${P}/tickets`, { title: "에이전트 상태" })).json;
    await call(LEAD, "POST", `/projects/${P}/tickets/${t.id}/assign`, { assigneeId: DEV });
    const rep = (u: string, state: string) => call(u, "POST", `/projects/${P}/tickets/${t.id}/agent`, { state });
    expect((await rep(PLANNER, "working")).status).toBe(403);
    expect((await rep(DEV, "nope")).status).toBe(400);
    expect((await rep(DEV, "working")).json).toMatchObject({ state: "working", changed: true });
    expect((await rep(DEV, "working")).json.changed).toBe(false);
    await rep(DEV, "blocked");
    await rep(DEV, "working");
    await rep(DEV, "done");
    const list = (await call(PLANNER, "GET", `/projects/${P}/agents`)).json;
    expect(list.find((a: any) => a.ticketId === t.id)).toMatchObject({ state: "done", tool: "herdr" });
    const ev = (await call(LEAD, "GET", `/projects/${P}/tickets/${t.id}`)).json.events.map((e: any) => e.type);
    expect(ev.filter((x: string) => x.startsWith("agent_"))).toEqual(["agent_blocked", "agent_done"]);
    await app.get(RealtimeService).tick();
    const n = (await call(DEV, "GET", `/projects/${P}/notifications`)).json;
    const items = (n.items ?? n) as any[];
    expect(items.map((x) => x.type)).toEqual(expect.arrayContaining(["agent_blocked", "agent_done"]));
  });

  it("시작하기 점검표: DB만 보고 빠진 필수 단계 수를 센다", async () => {
    const r = (await call(LEAD, "GET", `/projects/${P}/onboarding`)).json;
    const by = Object.fromEntries(r.items.map((i: any) => [i.id, i]));
    expect(by.github_app.done).toBe(false);
    expect(by.repo.done).toBe(false);
    expect(by.members.done).toBe(true);
    expect(by.first_ticket.done).toBe(true);
    expect(by.db_pipeline).toMatchObject({ optional: true, tab: "db", card: "DB 파이프라인 설치" });
    // 아직 아무 저장소도 없으면: GitHub App 은 GitHub 를 쓸 때만이라고 알리고, 저장소 연결은 네 곳을 모두 안내
    expect(by.github_app.detail).toContain("GitLab·Azure DevOps·Bitbucket 은 필요 없습니다");
    expect(by.repo.detail).toContain("GitLab·Azure DevOps·Bitbucket");
    expect(by.members.card).toBe("멤버");
    expect(r.remaining).toBe(3); // App·저장소·보호 규칙
  });

  it("시작하기는 역할마다 다르다: 기획자는 기획서→초안→결정, 개발자는 가져오기→브랜치→제출(직접 push 안 함)", async () => {
    const pl = (await call(PLANNER, "GET", `/projects/${P}/onboarding`)).json;
    expect(pl.items.map((i: any) => i.id)).toEqual(["first_spec", "first_draft", "decision", "delegated"]);
    expect(pl.items.find((i: any) => i.id === "first_spec")).toMatchObject({ tab: "specs", optional: false });
    expect(pl.items.find((i: any) => i.id === "delegated")).toMatchObject({ optional: true });
    expect(pl.items.find((i: any) => i.id === "delegated").detail).toMatch(/개발자가 하위 티켓을 맡기면|맡은 티켓/);
    const dv = (await call(DEV, "GET", `/projects/${P}/onboarding`)).json;
    expect(dv.items.map((i: any) => i.id)).toEqual(["claim", "branch", "submit", "review"]);
    const submit = dv.items.find((i: any) => i.id === "submit");
    if (!submit.done) expect(submit.detail).toContain("직접 commit·push 하지 않고");
    // 팀장 목록에는 기획자·개발자 단계가 없다
    const ld = (await call(LEAD, "GET", `/projects/${P}/onboarding`)).json;
    expect(ld.items.map((i: any) => i.id)).toContain("members");
    expect(ld.items.map((i: any) => i.id)).not.toContain("first_spec");
  });

  it("기획서 알림: 초안이 올라오면 팀장에게, 결정되면 작성자에게. 누르면 기획서로, 읽음도 함께", async () => {
    const rt = app.get(RealtimeService);
    const unread = async (u: string) => (await call(u, "GET", `/projects/${P}/notifications`)).json.unread as number;
    const leadBefore = await unread(LEAD);
    const topics = (await call(LEAD, "GET", `/projects/${P}/ticket-template`)).json.template.topics as string[];
    const t = { title: "알림 시험", background: "배경", acceptanceCriteria: ["조건"], topics: [topics[0]], impact: ["front"], priority: "low" };
    const s = (await call(PLANNER, "POST", `/projects/${P}/specs`, { title: "알림 시험 기획", body: "본문" })).json;
    const d = (await call(PLANNER, "POST", `/projects/${P}/specs/${s.id}/drafts`, { output: { ticket: { ...t, children: [] }, questions: [] }, generatedBy: "manual" })).json;
    expect(d.id).toBeTruthy();
    // 기획자 단계: 기획서·초안은 끝, 결정은 기다리는 중
    const pl = (await call(PLANNER, "GET", `/projects/${P}/onboarding`)).json;
    const by = Object.fromEntries(pl.items.map((i: any) => [i.id, i]));
    expect(by.first_spec.done && by.first_draft.done).toBe(true);
    expect(by.decision.detail).toContain("결정되면 알림이 옵니다");

    const pushed: any[] = [];
    const off = rt.subscribe((m) => pushed.push(m));
    await rt.tick();
    expect(await unread(LEAD)).toBe(leadBefore + 1);
    const ln = (await call(LEAD, "GET", `/projects/${P}/notifications`)).json.items[0];
    expect(ln).toMatchObject({ type: "draft_ready", specId: s.id, ticketId: "", ticketTitle: "알림 시험 기획", readAt: null });
    expect(pushed.some((m) => m.kind === "notification" && m.userId === LEAD && m.notification.specId === s.id)).toBe(true);
    expect(pushed.some((m) => m.kind === "change" && m.type === "spec")).toBe(true);
    // 올린 기획자 자신은 받지 않는다
    expect((await call(PLANNER, "GET", `/projects/${P}/notifications`)).json.items.some((n: any) => n.specId === s.id)).toBe(false);

    // 수정 요청 → 작성자에게 사유와 함께
    expect((await call(LEAD, "POST", `/projects/${P}/drafts/${d.id}/decision`, { decision: "changes_requested", note: "범위를 줄여 주세요" })).status).toBe(201);
    await rt.tick();
    const pn = (await call(PLANNER, "GET", `/projects/${P}/notifications`)).json.items.find((n: any) => n.specId === s.id);
    expect(pn).toMatchObject({ type: "draft_changes_requested", payload: { note: "범위를 줄여 주세요" } });
    expect((await call(PLANNER, "GET", `/projects/${P}/onboarding`)).json.items.find((i: any) => i.id === "decision").detail).toContain("수정 요청·반려");
    off();

    // 읽음: 하나만, 그리고 모두
    const before = await unread(PLANNER);
    expect((await call(PLANNER, "POST", `/projects/${P}/notifications/read`, { ids: [pn.id] })).json.unread).toBe(before - 1);
    expect((await call(LEAD, "POST", `/projects/${P}/notifications/read`, {})).json.unread).toBe(0);
  });

  it("다른 프로젝트 사람은 볼 수 없다", async () => {
    expect((await call("00000000-0000-0000-0000-000000000001", "GET", `/projects/${P}/mindmap`)).status).toBeGreaterThanOrEqual(401);
  });
});
