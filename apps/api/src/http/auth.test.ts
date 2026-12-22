/**
 * 로그인(GitHub OAuth) QA. 가짜 GitHub 서버를 띄워 실제 흐름(시작 → GitHub → 콜백 → 세션)을 그대로 따라간다.
 * 웹·데스크톱 두 경로와, 공격·실수 시나리오(남의 state, 재사용, 다른 사이트로 돌려보내기, CSRF)를 확인한다.
 */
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
import { MOCK_CLIENT_ID, MOCK_CLIENT_SECRET, startMockGithub } from "../dev/mock-github.js";
import { buildAppModule, configureApp } from "./app.module.js";

const API = "http://api.test";
const WEB = "http://web.test";
let app: NestFastifyApplication;
let db: Db;
let gh: Awaited<ReturnType<typeof startMockGithub>>;
let P: string;

type Res = { status: number; json: any; headers: Record<string, string | string[] | undefined> };
async function call(method: string, url: string, opts: { cookie?: string; body?: unknown; csrf?: boolean; headers?: Record<string, string> } = {}): Promise<Res> {
  const res = await app
    .getHttpAdapter()
    .getInstance()
    .inject({
      method: method as "GET",
      url,
      headers: {
        ...(opts.cookie ? { cookie: opts.cookie } : {}),
        ...(opts.body !== undefined ? { "content-type": "application/json" } : {}),
        ...(opts.csrf === false ? {} : { "x-cp-csrf": "1" }),
        ...opts.headers,
      },
      payload: opts.body !== undefined ? JSON.stringify(opts.body) : undefined,
    });
  let json: any;
  try {
    json = res.json();
  } catch {
    json = res.body;
  }
  return { status: res.statusCode, json, headers: res.headers as Res["headers"] };
}

const setCookies = (r: Res) => ([] as string[]).concat(r.headers["set-cookie"] ?? []);
const cookieValue = (r: Res, name: string) => setCookies(r).find((c) => c.startsWith(`${name}=`))?.split(";")[0];

/** 웹 로그인 전체 흐름. 세션 쿠키("cp_session=...")와 마지막 이동 주소를 돌려준다. */
async function webLogin(login: string, redirect = `${WEB}/board`) {
  const start = await call("GET", `/auth/github/start?redirect=${encodeURIComponent(redirect)}&login=${login}`);
  expect(start.status).toBe(302);
  const stateCookie = cookieValue(start, "cp_oauth_state")!;
  const atGithub = await fetch(start.headers.location as string, { redirect: "manual" });
  const callback = new URL(atGithub.headers.get("location")!);
  expect(callback.origin).toBe(API);
  const done = await call("GET", callback.pathname + callback.search, { cookie: stateCookie });
  return { done, session: cookieValue(done, "cp_session"), location: done.headers.location as string };
}

beforeAll(async () => {
  gh = await startMockGithub();
  const d = drizzle(new PGlite(), { schema });
  await migrate(d, { migrationsFolder: fileURLToPath(new URL("../../drizzle", import.meta.url)) });
  db = d as unknown as Db;
  P = (await seedDemo(db)).project.id;
  const cfg = readAuthConfig({
    AUTH_MODE: "github",
    GITHUB_CLIENT_ID: MOCK_CLIENT_ID,
    GITHUB_CLIENT_SECRET: MOCK_CLIENT_SECRET,
    GITHUB_OAUTH_BASE: gh.url,
    GITHUB_API_BASE: gh.url,
    API_PUBLIC_URL: API,
    CORS_ORIGINS: WEB,
  });
  app = await NestFactory.create<NestFastifyApplication>(buildAppModule(db, cfg), new FastifyAdapter(), { logger: false });
  configureApp(app);
  await app.init();
  await app.getHttpAdapter().getInstance().ready();
});

afterAll(async () => {
  await app?.close();
  await gh?.close();
});

describe("설정", () => {
  it("운영에서는 개발용 인증을 켤 수 없다", () => {
    expect(() => readAuthConfig({ NODE_ENV: "production" })).toThrow("운영");
    expect(() => readAuthConfig({ AUTH_MODE: "github" })).toThrow("GITHUB_CLIENT_ID");
  });
  it("화면은 /auth/config로 로그인 방식을 안다", async () => {
    expect((await call("GET", "/auth/config")).json).toEqual({ mode: "github", webUrl: WEB });
  });
  it("github 모드에서는 개발용 헤더와 사용자 전환 목록이 통하지 않는다", async () => {
    const [u] = await db.select().from(schema.users).limit(1);
    expect((await call("GET", `/projects/${P}/tickets`, { headers: { "x-user-id": u!.id } })).status).toBe(401);
    expect((await call("GET", "/dev/projects")).status).toBe(404);
  });
});

describe("웹 로그인", () => {
  it("GitHub으로 로그인하면 세션 쿠키를 받고 원래 화면으로 돌아간다", async () => {
    const { session, location, done } = await webLogin("demo-lead");
    expect(location).toBe(`${WEB}/board`);
    const sc = setCookies(done).find((c) => c.startsWith("cp_session="))!;
    expect(sc).toContain("HttpOnly");
    expect(sc).toContain("SameSite=Lax");
    const me = await call("GET", "/me", { cookie: session });
    expect(me.status).toBe(200);
    expect(me.json.user).toMatchObject({ login: "demo-lead", name: "김팀장" }); // GitHub 이름으로 갱신
    expect(me.json.projects[0]).toMatchObject({ key: "PRJ", role: "lead" });
  });

  it("세션 토큰 원문은 DB에 남지 않는다", async () => {
    const { session } = await webLogin("demo-dev");
    const token = decodeURIComponent(session!.split("=")[1]!);
    const rows = await db.execute(sql`select token_hash from sessions`);
    const hashes = (rows as unknown as { rows: { token_hash: string }[] }).rows.map((r) => r.token_hash);
    expect(hashes).not.toContain(token);
    expect(hashes.every((h) => /^[0-9a-f]{64}$/.test(h))).toBe(true);
  });

  it("로그인한 사용자 권한으로 API를 쓴다 (개발자는 팀장 전용 기능 불가)", async () => {
    const { session } = await webLogin("demo-dev");
    expect((await call("GET", `/projects/${P}/tickets`, { cookie: session })).status).toBe(200);
    expect((await call("POST", `/projects/${P}/tickets`, { cookie: session, body: { title: "x" } })).status).toBe(403);
  });

  it("허용되지 않은 사이트로는 돌려보내지 않는다 (열린 리다이렉트 방지)", async () => {
    const r = await call("GET", `/auth/github/start?redirect=${encodeURIComponent("https://evil.example/steal")}`);
    expect(r.status).toBe(400);
  });

  it("state는 한 번만 쓸 수 있고, 다른 브라우저(쿠키 없음)에서 온 콜백은 거부한다", async () => {
    const start = await call("GET", `/auth/github/start?redirect=${encodeURIComponent(WEB)}`);
    const atGithub = await fetch(start.headers.location as string, { redirect: "manual" });
    const cb = new URL(atGithub.headers.get("location")!);
    const noCookie = await call("GET", cb.pathname + cb.search);
    expect(noCookie.status).toBe(400);
    expect(noCookie.json).toContain("같은 브라우저");
    // 위 시도로 state가 소비되었으므로, 쿠키를 갖고 다시 와도 거부된다
    const reuse = await call("GET", cb.pathname + cb.search, { cookie: cookieValue(start, "cp_oauth_state") });
    expect(reuse.status).toBe(400);
    expect(reuse.json).toContain("이미 사용");
  });

  it("GitHub에서 거부하면 웹 화면으로 돌아가 이유를 알려 준다", async () => {
    const { location, session } = await webLogin("deny", `${WEB}/`);
    expect(session).toBeUndefined();
    expect(new URL(location).searchParams.get("login_error")).toContain("거부");
  });

  it("로그아웃하면 그 세션은 더 이상 쓸 수 없다", async () => {
    const { session } = await webLogin("demo-planner");
    expect((await call("POST", "/auth/logout", { cookie: session })).status).toBe(200);
    expect((await call("GET", "/me", { cookie: session })).status).toBe(401);
  });

  it("만료된 세션은 거부한다", async () => {
    const { session } = await webLogin("demo-planner");
    await db.update(schema.sessions).set({ expiresAt: new Date(Date.now() - 1000) });
    expect((await call("GET", "/me", { cookie: session })).status).toBe(401);
  });

  it("상태를 바꾸는 요청은 CSRF 헤더가 없으면 거부한다 (읽기는 통과)", async () => {
    const { session } = await webLogin("demo-lead");
    expect((await call("POST", `/projects/${P}/tickets`, { cookie: session, body: { title: "x" }, csrf: false })).status).toBe(403);
    expect((await call("GET", `/projects/${P}/tickets`, { cookie: session, csrf: false })).status).toBe(200);
    expect((await call("POST", `/projects/${P}/tickets`, { cookie: session, body: { title: "CSRF 통과" } })).status).toBe(201);
  });

  it("CORS는 허용된 웹 출처에만 쿠키 포함 호출을 허락한다", async () => {
    const ok = await call("OPTIONS", "/me", {
      csrf: false,
      headers: { origin: WEB, "access-control-request-method": "POST", "access-control-request-headers": "x-cp-csrf,content-type" },
    });
    expect(ok.headers["access-control-allow-origin"]).toBe(WEB);
    expect(ok.headers["access-control-allow-credentials"]).toBe("true");
    const bad = await call("OPTIONS", "/me", { csrf: false, headers: { origin: "https://evil.example", "access-control-request-method": "POST" } });
    expect(bad.headers["access-control-allow-origin"]).toBeUndefined();
  });
});

describe("데스크톱 로그인 (시스템 브라우저 + 루프백)", () => {
  const LOOP = "http://127.0.0.1:53111/callback";

  it("일회용 코드를 앱의 루프백 주소로 넘기고, 앱은 그 코드를 한 번만 세션으로 바꾼다", async () => {
    const start = await call("GET", `/auth/github/start?desktop=1&redirect=${encodeURIComponent(LOOP)}&login=demo-planner`);
    expect(start.status).toBe(302);
    expect(cookieValue(start, "cp_oauth_state")).toBeUndefined();
    const atGithub = await fetch(start.headers.location as string, { redirect: "manual" });
    const cb = new URL(atGithub.headers.get("location")!);
    const done = await call("GET", cb.pathname + cb.search);
    const back = new URL(done.headers.location as string);
    expect(back.origin + back.pathname).toBe(LOOP);
    expect(cookieValue(done, "cp_session")).toBeUndefined(); // 브라우저에는 세션을 주지 않는다
    const code = back.searchParams.get("code")!;

    const ex = await call("POST", "/auth/desktop/exchange", { body: { code } });
    expect(ex.status).toBe(201);
    expect((await call("GET", "/me", { cookie: `cp_session=${ex.json.token}` })).json.user.login).toBe("demo-planner");
    expect((await call("POST", "/auth/desktop/exchange", { body: { code } })).status).toBe(400); // 재사용 불가
  });

  it("루프백이 아닌 주소나 다른 경로로는 코드를 보내지 않는다", async () => {
    for (const r of ["http://evil.example/callback", "http://127.0.0.1/callback", "http://127.0.0.1:5000/other", "https://127.0.0.1:5000/callback"]) {
      expect((await call("GET", `/auth/github/start?desktop=1&redirect=${encodeURIComponent(r)}`)).status, r).toBe(400);
    }
  });

  it("만료된 코드는 쓸 수 없다", async () => {
    const start = await call("GET", `/auth/github/start?desktop=1&redirect=${encodeURIComponent(LOOP)}`);
    const atGithub = await fetch(start.headers.location as string, { redirect: "manual" });
    const cb = new URL(atGithub.headers.get("location")!);
    const code = new URL((await call("GET", cb.pathname + cb.search)).headers.location as string).searchParams.get("code")!;
    await db.update(schema.loginCodes).set({ expiresAt: new Date(Date.now() - 1000) });
    expect((await call("POST", "/auth/desktop/exchange", { body: { code } })).status).toBe(400);
  });
});

describe("개인 API 토큰 (CLI·VS Code·herdr)", () => {
  const LOOP = "http://127.0.0.1:53222/callback";
  async function cliLogin(login: string, name = "cplane on test-pc") {
    const start = await call("GET", `/auth/github/start?desktop=1&redirect=${encodeURIComponent(LOOP)}&login=${login}`);
    const atGithub = await fetch(start.headers.location as string, { redirect: "manual" });
    const cb = new URL(atGithub.headers.get("location")!);
    const code = new URL((await call("GET", cb.pathname + cb.search)).headers.location as string).searchParams.get("code")!;
    return call("POST", "/auth/cli/exchange", { body: { code, name } });
  }
  const bearer = (t: string) => ({ authorization: `Bearer ${t}` });

  it("CLI 로그인으로 받은 토큰(cpat_)으로 API를 쓰고, 쿠키가 아니므로 CSRF 헤더 없이도 된다", async () => {
    const r = await cliLogin("demo-lead");
    expect(r.status).toBe(201);
    expect(r.json.token).toMatch(/^cpat_/);
    expect((await call("GET", "/me", { headers: bearer(r.json.token), csrf: false })).json.user.login).toBe("demo-lead");
    const created = await call("POST", `/projects/${P}/tickets`, { headers: bearer(r.json.token), csrf: false, body: { title: "CLI로 만든 티켓" } });
    expect(created.status).toBe(201);
  });

  it("토큰 원문은 DB에 없고, 목록에는 이름·사용 시각만 보인다", async () => {
    const r = await cliLogin("demo-dev", "VS Code");
    const rows = (await db.execute(sql`select token_hash from api_tokens`)) as unknown as { rows: { token_hash: string }[] };
    expect(rows.rows.map((x) => x.token_hash)).not.toContain(r.json.token);
    const list = await call("GET", "/auth/tokens", { headers: bearer(r.json.token) });
    expect(list.json.find((t: any) => t.name === "VS Code")).toBeTruthy();
    expect(JSON.stringify(list.json)).not.toContain("cpat_");
  });

  it("로그아웃(자기 토큰 폐기) 뒤에는 401, 잘못된 토큰도 쿠키로 넘어가지 않고 401", async () => {
    const r = await cliLogin("demo-planner");
    expect((await call("POST", "/auth/tokens/revoke", { headers: bearer(r.json.token), body: {} })).status).toBe(201);
    const after = await call("GET", "/me", { headers: bearer(r.json.token) });
    expect(after.status).toBe(401);
    expect(after.json.message).toContain("다시 로그인");
    const { session } = await webLogin("demo-planner");
    expect((await call("GET", "/me", { cookie: session, headers: bearer("cpat_wrong") })).status).toBe(401);
  });

  it("남의 토큰은 폐기할 수 없고, 만료된 토큰은 거부한다", async () => {
    const a = await cliLogin("demo-dev", "A");
    const b = await cliLogin("demo-lead", "B");
    const bId = (await call("GET", "/auth/tokens", { headers: bearer(b.json.token) })).json.find((t: any) => t.name === "B").id;
    expect((await call("POST", "/auth/tokens/revoke", { headers: bearer(a.json.token), body: { id: bId } })).status).toBe(400);
    await db.update(schema.apiTokens).set({ expiresAt: new Date(Date.now() - 1000) });
    expect((await call("GET", "/me", { headers: bearer(b.json.token) })).status).toBe(401);
  });

  it("일회용 코드는 토큰으로 한 번만 바꿀 수 있고, 개발용 토큰 발급은 github 모드에서 막혀 있다", async () => {
    const start = await call("GET", `/auth/github/start?desktop=1&redirect=${encodeURIComponent(LOOP)}`);
    const atGithub = await fetch(start.headers.location as string, { redirect: "manual" });
    const cb = new URL(atGithub.headers.get("location")!);
    const code = new URL((await call("GET", cb.pathname + cb.search)).headers.location as string).searchParams.get("code")!;
    expect((await call("POST", "/auth/cli/exchange", { body: { code } })).status).toBe(201);
    expect((await call("POST", "/auth/cli/exchange", { body: { code } })).status).toBe(400);
    expect((await call("POST", "/auth/dev/token", { body: { login: "demo-lead" } })).status).toBe(404);
  });
});

describe("초대와 멤버 관리", () => {
  let lead: string;
  beforeAll(async () => {
    lead = (await webLogin("demo-lead")).session!;
  });

  it("처음 로그인한 사람은 프로젝트가 없고, 팀장이 GitHub 아이디로 초대하면 보인다", async () => {
    const before = await webLogin("newbie");
    expect((await call("GET", "/me", { cookie: before.session })).json.projects).toEqual([]);
    expect((await call("GET", `/projects/${P}/tickets`, { cookie: before.session })).status).toBe(403);

    const add = await call("POST", `/projects/${P}/members`, { cookie: lead, body: { login: "@Newbie", role: "planner" } });
    expect(add.status).toBe(201);
    expect(add.json).toMatchObject({ login: "newbie", role: "planner", joined: true });
    expect((await call("GET", "/me", { cookie: before.session })).json.projects[0]).toMatchObject({ key: "PRJ", role: "planner" });
  });

  it("아직 로그인한 적 없는 사람도 초대해 두면, 첫 로그인 때 그 계정으로 이어진다", async () => {
    const add = await call("POST", `/projects/${P}/members`, { cookie: lead, body: { login: "future-dev", role: "developer" } });
    expect(add.json.joined).toBe(false);
    const { session } = await webLogin("future-dev");
    const me = (await call("GET", "/me", { cookie: session })).json;
    expect(me.user.id).toBe(add.json.userId);
    expect(me.projects[0].role).toBe("developer");
    const list = (await call("GET", `/projects/${P}/members`, { cookie: lead })).json;
    expect(list.find((m: any) => m.login === "future-dev").joined).toBe(true);
  });

  it("잘못된 아이디, 중복 초대는 거부한다", async () => {
    expect((await call("POST", `/projects/${P}/members`, { cookie: lead, body: { login: "-bad-", role: "planner" } })).status).toBe(400);
    expect((await call("POST", `/projects/${P}/members`, { cookie: lead, body: { login: "demo-dev", role: "planner" } })).status).toBe(409);
  });

  it("GitHub 에 없는 아이디(오타)는 초대하지 않고 이유를 알려 준다", async () => {
    const bad = await call("POST", `/projects/${P}/members`, { cookie: lead, body: { login: "no-such-user", role: "developer" } });
    expect(bad.status).toBe(400);
    expect(bad.json.message).toContain("GitHub 에 no-such-user 이라는 아이디가 없습니다");
    const list = (await call("GET", `/projects/${P}/members`, { cookie: lead })).json;
    expect(list.some((m: any) => m.login === "no-such-user")).toBe(false);
  });

  it("팀장만 멤버를 관리한다", async () => {
    const dev = (await webLogin("demo-dev")).session;
    expect((await call("POST", `/projects/${P}/members`, { cookie: dev, body: { login: "x-man", role: "planner" } })).status).toBe(403);
    expect((await call("GET", `/projects/${P}/members`, { cookie: dev })).status).toBe(200); // 목록은 볼 수 있다
  });

  it("마지막 팀장은 역할을 낮추거나 내보낼 수 없다", async () => {
    const me = (await call("GET", "/me", { cookie: lead })).json;
    expect((await call("PATCH", `/projects/${P}/members/${me.user.id}`, { cookie: lead, body: { role: "developer" } })).status).toBe(409);
    expect((await call("DELETE", `/projects/${P}/members/${me.user.id}`, { cookie: lead })).status).toBe(409);
  });

  it("담당 티켓이 남은 멤버는 내보낼 수 없고, 넘기면 내보낼 수 있다", async () => {
    const members = (await call("GET", `/projects/${P}/members`, { cookie: lead })).json;
    const newbie = members.find((m: any) => m.login === "newbie");
    const t = (await call("POST", `/projects/${P}/tickets`, { cookie: lead, body: { title: "신입 담당" } })).json;
    await call("POST", `/projects/${P}/tickets/${t.id}/assign`, { cookie: lead, body: { assigneeId: newbie.userId } });
    const blocked = await call("DELETE", `/projects/${P}/members/${newbie.userId}`, { cookie: lead });
    expect(blocked.status).toBe(409);
    expect(blocked.json.message).toContain("티켓 1개");
    const me = (await call("GET", "/me", { cookie: lead })).json;
    await call("POST", `/projects/${P}/tickets/${t.id}/assign`, { cookie: lead, body: { assigneeId: me.user.id } });
    expect((await call("DELETE", `/projects/${P}/members/${newbie.userId}`, { cookie: lead })).status).toBe(200);
    const nb = (await webLogin("newbie")).session;
    expect((await call("GET", "/me", { cookie: nb })).json.projects).toEqual([]);
  });

  it("역할을 바꾸면 바로 권한이 바뀐다", async () => {
    const members = (await call("GET", `/projects/${P}/members`, { cookie: lead })).json;
    const dev = members.find((m: any) => m.login === "demo-dev");
    await call("PATCH", `/projects/${P}/members/${dev.userId}`, { cookie: lead, body: { role: "lead" } });
    const devSession = (await webLogin("demo-dev")).session;
    expect((await call("POST", `/projects/${P}/tickets`, { cookie: devSession, body: { title: "이제 팀장" } })).status).toBe(201);
    // 팀장이 둘이 되었으니 원래 팀장은 역할을 바꿀 수 있다
    const me = (await call("GET", "/me", { cookie: lead })).json;
    expect((await call("PATCH", `/projects/${P}/members/${me.user.id}`, { cookie: lead, body: { role: "developer" } })).status).toBe(200);
  });
});
