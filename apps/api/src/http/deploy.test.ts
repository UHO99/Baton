/**
 * 8단계 배포 어댑터 QA (가짜 GitHub + 가짜 배포 서버).
 * PR 머지 커밋이 들어간 첫 성공 배포에 티켓이 묶이고(Release Group), 담당자에게 "배포됨" 알림이 간다.
 * Vercel·Render 모양 응답과 토큰 거부, 실패·빌드 중 배포, 토큰 암호화 저장도 본다.
 */
import "reflect-metadata";
import { createHmac, generateKeyPairSync, randomBytes, randomUUID } from "node:crypto";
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
import { DeployService } from "../deploy/deploy.service.js";
import { setMasterKeyForTest } from "../deploy/secrets.js";
import { MOCK_APP_CLIENT_ID, MOCK_APP_CLIENT_SECRET, MOCK_APP_SLUG, startMockGithub } from "../dev/mock-github.js";
import { MOCK_VERCEL_CLIENT_ID, MOCK_VERCEL_CLIENT_SECRET, startMockDeploy } from "../dev/mock-deploy.js";
import { mkdtempSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { RealtimeService } from "../domain/realtime.service.js";
import { readGithubAppConfig } from "../github/config.js";
import { BODY_LIMIT, buildAppModule, configureApp } from "./app.module.js";

const SECRET = "webhook-secret";
const REPO = "demo-org/shop";
const TOKEN = "vercel-token-abc123";
let app: NestFastifyApplication;
let db: Db;
let gh: Awaited<ReturnType<typeof startMockGithub>>;
let fake: Awaited<ReturnType<typeof startMockDeploy>>;
let P: string, LEAD: string, DEV: string, PLANNER: string;

async function call(user: string | null, method: string, url: string, body?: unknown, headers: Record<string, string> = {}) {
  const res = await app
    .getHttpAdapter()
    .getInstance()
    .inject({
      method: method as "GET",
      url,
      headers: { ...(user ? { "x-user-id": user } : {}), ...(body !== undefined ? { "content-type": "application/json" } : {}), ...headers },
      payload: body === undefined ? undefined : typeof body === "string" ? body : JSON.stringify(body),
    });
  let json: any;
  try {
    json = res.json();
  } catch {
    json = res.body;
  }
  return { status: res.statusCode, json };
}
function hook(event: string, payload: unknown) {
  const raw = JSON.stringify(payload);
  const sig = `sha256=${createHmac("sha256", SECRET).update(raw).digest("hex")}`;
  return call(null, "POST", "/github/webhook", raw, { "x-github-event": event, "x-github-delivery": randomUUID(), "x-hub-signature-256": sig });
}
/** main에 커밋을 하나 얹는다 */
async function commitOnMain(file: string): Promise<string> {
  const head = gh.state.refs[REPO]!.main!;
  const r = await fetch(`${gh.url}/_mock/commit`, {
    method: "POST",
    headers: { "content-type": "application/json" },
    body: JSON.stringify({ fullName: REPO, files: { "README.md": "shop\n", [file]: "x\n" }, parents: [head], branch: "main" }),
  });
  return ((await r.json()) as { sha: string }).sha;
}
/** 티켓을 만들어 기획자에게 맡기고, PR이 main에 머지된 것처럼 웹훅을 보낸다 */
async function mergedTicket(title: string, file: string) {
  const t = (await call(LEAD, "POST", `/projects/${P}/tickets`, { title })).json;
  await call(LEAD, "POST", `/projects/${P}/tickets/${t.id}/assign`, { assigneeId: PLANNER });
  const sha = await commitOnMain(file);
  const pr = { number: Math.floor(Math.random() * 1000), html_url: "https://x", title, head: { ref: `draft/${t.key}-demo-planner` }, merged: true, merge_commit_sha: sha };
  expect((await hook("pull_request", { action: "closed", repository: { id: 9001, full_name: REPO }, pull_request: pr })).status).toBe(201);
  return { ...t, sha };
}
const svc = () => app.get(DeployService);

beforeAll(async () => {
  setMasterKeyForTest(randomBytes(32));
  const { publicKey, privateKey } = generateKeyPairSync("rsa", { modulusLength: 2048 });
  gh = await startMockGithub(0, { appPublicKey: publicKey.export({ type: "spki", format: "pem" }).toString(), setupUrl: "http://api.test/github/setup" });
  fake = await startMockDeploy(0, { token: TOKEN });
  process.env.VERCEL_WEB_BASE = fake.url;
  process.env.CP_SETUP_FILE = join(mkdtempSync(join(tmpdir(), "cp-vercel-")), "setup.json");
  const d = drizzle(new PGlite(), { schema });
  await migrate(d, { migrationsFolder: fileURLToPath(new URL("../../drizzle", import.meta.url)) });
  db = d as unknown as Db;
  const seeded = await seedDemo(db);
  P = seeded.project.id;
  [LEAD, DEV, PLANNER] = seeded.people.map((p) => p.id) as [string, string, string];
  const env = {
    GITHUB_APP_ID: "12345",
    GITHUB_APP_SLUG: MOCK_APP_SLUG,
    GITHUB_APP_PRIVATE_KEY: privateKey.export({ type: "pkcs8", format: "pem" }).toString(),
    GITHUB_WEBHOOK_SECRET: SECRET,
    GITHUB_APP_CLIENT_ID: MOCK_APP_CLIENT_ID,
    GITHUB_APP_CLIENT_SECRET: MOCK_APP_CLIENT_SECRET,
    GITHUB_OAUTH_BASE: gh.url,
    GITHUB_API_BASE: gh.url,
  };
  app = await NestFactory.create<NestFastifyApplication>(
    buildAppModule(db, readAuthConfig({ CORS_ORIGINS: "http://web.test" }), readGithubAppConfig(env), { vercel: fake.url, render: fake.url, fake: fake.url, netlify: fake.url }),
    new FastifyAdapter({ bodyLimit: BODY_LIMIT }),
    { logger: false },
  );
  configureApp(app);
  await app.init();
  await app.getHttpAdapter().getInstance().ready();
  // 저장소 연결 (설치·연결 흐름은 github.test에서 본다)
  const [p] = await db.select().from(schema.projects).where(eq(schema.projects.id, P));
  await db.insert(schema.githubInstallations).values({ installationId: 777, orgId: p!.orgId, accountLogin: "demo-org" });
  await db.insert(schema.repoLinks).values({ projectId: P, orgId: p!.orgId, installationId: 777, repoId: 9001, fullName: REPO, defaultBranch: "main" });
});

afterAll(async () => {
  await app?.close();
  await gh?.close();
  await fake?.close();
  setMasterKeyForTest(undefined);
});

describe("배포 대상", () => {
  it("팀장만 등록하고, Vercel·Render는 토큰이 필요하며, 토큰은 돌려주지 않고 암호화해 저장한다", async () => {
    const body = { name: "web", environment: "prod", provider: "vercel", externalId: "prj_web" };
    expect((await call(DEV, "POST", `/projects/${P}/deploy/targets`, { ...body, token: TOKEN })).status).toBe(403);
    expect((await call(LEAD, "POST", `/projects/${P}/deploy/targets`, body)).status).toBe(400);
    expect((await call(LEAD, "POST", `/projects/${P}/deploy/targets`, { ...body, name: "Web App!" })).status).toBe(400);
    const r = await call(LEAD, "POST", `/projects/${P}/deploy/targets`, { ...body, token: TOKEN });
    expect(r.status).toBe(201);
    expect(r.json).toMatchObject({ name: "web", environment: "prod", provider: "vercel", hasToken: true, lastError: null });
    expect(JSON.stringify(r.json)).not.toContain(TOKEN);
    const [row] = await db.select().from(schema.deployTargets).where(eq(schema.deployTargets.id, r.json.id));
    expect(row!.tokenSealed).toMatch(/^v1\./);
    expect(row!.tokenSealed).not.toContain(TOKEN);
    expect((await call(LEAD, "POST", `/projects/${P}/deploy/targets`, { ...body, token: TOKEN })).status).toBe(409);
    // 감사 로그에도 토큰은 남지 않는다
    await new Promise((res) => setTimeout(res, 50));
    expect(JSON.stringify((await call(LEAD, "GET", `/projects/${P}/audit?action=deploy`)).json)).not.toContain(TOKEN);
  });

  it("토큰이 틀리면 대상에 오류로 남는다 (Render 모양). 한글이 섞인 토큰은 받지 않는다", async () => {
    expect((await call(LEAD, "POST", `/projects/${P}/deploy/targets`, { name: "api", environment: "prod", provider: "render", externalId: "srv_api", token: "토큰" })).status).toBe(400);
    const r = await call(LEAD, "POST", `/projects/${P}/deploy/targets`, { name: "api", environment: "prod", provider: "render", externalId: "srv_api", token: "wrong-token" });
    expect(r.status).toBe(201);
    expect(r.json.lastError).toContain("토큰");
  });
});

describe("키만 넣으면 고르기 · 고치기", () => {
  it("Render 키로 서비스 목록, Vercel 토큰으로 팀·프로젝트 목록 (팀이 하나면 자동 선택), 틀린 키는 알아듣게", async () => {
    expect((await call(DEV, "POST", `/projects/${P}/deploy/discover`, { provider: "render", token: TOKEN })).status).toBe(403);
    expect((await call(LEAD, "POST", `/projects/${P}/deploy/discover`, { provider: "render" })).status).toBe(400);
    const r = (await call(LEAD, "POST", `/projects/${P}/deploy/discover`, { provider: "render", token: TOKEN })).json;
    expect(r.items).toEqual([
      expect.objectContaining({ id: "srv-mock-api", name: "Shop API", detail: "web_service", suggestedName: "shop-api", linked: false }),
      expect.objectContaining({ id: "srv-mock-worker", suggestedName: "worker" }),
    ]);
    const v = (await call(LEAD, "POST", `/projects/${P}/deploy/discover`, { provider: "vercel", token: TOKEN })).json;
    expect(v).toMatchObject({ team: "team_mock", teams: [{ id: "team_mock", slug: "mock-team" }], items: [{ id: "prj_mock_web", name: "shop-web", suggestedName: "shop-web" }] });
    const bad = await call(LEAD, "POST", `/projects/${P}/deploy/discover`, { provider: "render", token: "wrong" });
    expect(bad.status).toBe(400);
    expect(bad.json.message).toContain("Render");
    // 감사 로그에 토큰이 남지 않는다
    await new Promise((res) => setTimeout(res, 50));
    expect(JSON.stringify((await call(LEAD, "GET", `/projects/${P}/audit`)).json)).not.toContain(TOKEN);
  });

  it("고치기: 이름·ID를 바꾸고 토큰은 비우면 그대로, 고치는 중에는 저장된 토큰으로 목록을 불러온다", async () => {
    const t = (await call(LEAD, "POST", `/projects/${P}/deploy/targets`, { name: "api", environment: "dev", provider: "render", externalId: "srv-old", token: TOKEN })).json;
    expect((await call(DEV, "PATCH", `/projects/${P}/deploy/targets/${t.id}`, { name: "api2" })).status).toBe(403);
    const list = (await call(LEAD, "POST", `/projects/${P}/deploy/discover`, { provider: "render", targetId: t.id })).json;
    expect(list.items.length).toBe(2);
    expect((await call(LEAD, "POST", `/projects/${P}/deploy/discover`, { provider: "vercel", targetId: t.id })).status).toBe(400);
    const u = await call(LEAD, "PATCH", `/projects/${P}/deploy/targets/${t.id}`, { name: "shop-api", externalId: "srv-mock-api", token: "" });
    expect(u.status).toBe(200);
    expect(u.json).toMatchObject({ name: "shop-api", externalId: "srv-mock-api", hasToken: true, lastError: null });
    const again = (await call(LEAD, "POST", `/projects/${P}/deploy/discover`, { provider: "render", token: TOKEN })).json;
    expect(again.items.find((i: any) => i.id === "srv-mock-api").linked).toBe(true);
    // 이미 있는 이름·환경으로는 못 바꾼다
    await call(LEAD, "POST", `/projects/${P}/deploy/targets`, { name: "other", environment: "dev", provider: "fake", externalId: "x" });
    expect((await call(LEAD, "PATCH", `/projects/${P}/deploy/targets/${t.id}`, { name: "other" })).status).toBe(409);
    await call(LEAD, "DELETE", `/projects/${P}/deploy/targets/${t.id}`);
  });
});

describe("Vercel Integration 연결 (OAuth)", () => {
  /** 설치 화면을 따라가 Redirect URL로 온 주소를 API에 그대로 보낸다 */
  async function install(url: string, extra = "") {
    const r = await fetch(url + extra, { redirect: "manual" });
    const loc = new URL(r.headers.get("location")!);
    const res = await app.getHttpAdapter().getInstance().inject({ method: "GET", url: `${loc.pathname}${loc.search}` });
    return { status: res.statusCode, location: String(res.headers.location ?? "") };
  }

  it("Integration 정보를 저장하고(팀장), 연결하면 팀 범위 토큰이 봉인되어 배포 대상에서 토큰 없이 고를 수 있다", async () => {
    expect((await call(LEAD, "POST", `/projects/${P}/vercel/connect`)).json.message).toContain("Integration 정보");
    const body = { slug: "control-plane-mock", clientId: MOCK_VERCEL_CLIENT_ID, clientSecret: MOCK_VERCEL_CLIENT_SECRET };
    expect((await call(DEV, "PUT", `/projects/${P}/vercel/integration`, body)).status).toBe(403);
    expect((await call(LEAD, "PUT", `/projects/${P}/vercel/integration`, body)).status).toBe(200);
    const info = (await call(LEAD, "GET", `/projects/${P}/vercel`)).json;
    expect(info).toMatchObject({ configured: true, slug: "control-plane-mock", redirectUrl: expect.stringMatching(/\/vercel\/callback$/), connections: [] });
    expect(JSON.stringify(info)).not.toContain(MOCK_VERCEL_CLIENT_SECRET);

    const { url } = (await call(LEAD, "POST", `/projects/${P}/vercel/connect`)).json;
    const r = await install(url);
    expect(r.status).toBe(302);
    expect(r.location).toContain("vercel=connected");
    const conns = (await call(LEAD, "GET", `/projects/${P}/vercel`)).json.connections;
    expect(conns).toEqual([expect.objectContaining({ teamId: "team_mock", label: "Mock Team" })]);
    const [row] = await db.select().from(schema.platformConnections);
    expect(row!.tokenSealed).not.toContain(TOKEN);

    // 같은 state는 한 번만
    const again = await install(url);
    expect(again.location).toContain("vercel_error");

    // 연결로 프로젝트 목록 → 대상 만들기 (토큰 없이)
    const list = (await call(LEAD, "POST", `/projects/${P}/deploy/discover`, { provider: "vercel", connectionId: conns[0].id })).json;
    expect(list.items[0]).toMatchObject({ id: "prj_mock_web" });
    const t = await call(LEAD, "POST", `/projects/${P}/deploy/targets`, { name: "vc-web", environment: "dev", provider: "vercel", externalId: "prj_mock_web", connectionId: conns[0].id });
    expect(t.status).toBe(201);
    expect(t.json).toMatchObject({ hasToken: true, teamId: "team_mock", connectionId: conns[0].id, lastError: null });
    // 쓰는 대상이 있으면 연결을 못 지운다
    expect((await call(LEAD, "DELETE", `/projects/${P}/vercel/connections/${conns[0].id}`)).status).toBe(400);
    // 다시 연결하면 같은 연결의 토큰을 바꾼다 (새 줄 없음)
    const re = await install((await call(LEAD, "POST", `/projects/${P}/vercel/connect`)).json.url);
    expect(re.location).toContain("vercel=reconnected");
    expect((await call(LEAD, "GET", `/projects/${P}/vercel`)).json.connections).toHaveLength(1);
    // Vercel이 next를 주면 그리로 보내야 설치가 끝난다
    const withNext = await install((await call(LEAD, "POST", `/projects/${P}/vercel/connect`)).json.url, "&with_next=1");
    expect(withNext.location).toBe("https://vercel.com/dashboard/integrations");
    await call(LEAD, "DELETE", `/projects/${P}/deploy/targets/${t.json.id}`);
    expect((await call(LEAD, "DELETE", `/projects/${P}/vercel/connections/${conns[0].id}`)).status).toBe(200);
  });

  it("다른 프로젝트·틀린 연결 ID는 쓸 수 없다", async () => {
    expect((await call(LEAD, "POST", `/projects/${P}/deploy/discover`, { provider: "render", connectionId: randomUUID() })).status).toBe(400);
    expect((await call(LEAD, "POST", `/projects/${P}/deploy/discover`, { provider: "vercel", connectionId: randomUUID() })).status).toBe(404);
  });
});

describe("Release Group: 배포에 들어간 티켓 묶기", () => {
  let web: string;
  beforeAll(async () => {
    web = (await call(LEAD, "GET", `/projects/${P}/deploy/targets`)).json.find((t: any) => t.name === "web").id;
  });

  it("머지 커밋이 들어간 첫 성공 배포에 묶이고, 빌드 중·실패한 배포에는 묶이지 않는다", async () => {
    const a = await mergedTicket("배포 A", "a.md");
    const b = await mergedTicket("배포 B", "b.md");
    // b의 머지 커밋(= main 끝)으로 실패 배포, 빌드 중 배포
    await fake.deploy({ target: "prj_web", commitSha: b.sha, result: "error" });
    await fake.deploy({ target: "prj_web", commitSha: b.sha, buildMs: 60_000 });
    let s = (await call(LEAD, "POST", `/projects/${P}/deploy/targets/${web}/sync`)).json;
    expect(s).toMatchObject({ fetched: 2, linked: 0, error: null });
    expect((await call(PLANNER, "GET", `/projects/${P}/tickets/${a.id}/deployments`)).json.targets.find((t: any) => t.name === "web").deployedAt).toBeNull();

    // a만 들어간 커밋(= a의 머지 커밋)으로 성공 배포 → a만
    await fake.deploy({ target: "prj_web", commitSha: a.sha });
    s = (await call(LEAD, "POST", `/projects/${P}/deploy/targets/${web}/sync`)).json;
    expect(s.linked).toBe(1);
    // 그 뒤 b까지 든 커밋으로 성공 배포 → b만 새로 (a는 이미 나감)
    await fake.deploy({ target: "prj_web", commitSha: b.sha });
    s = (await call(LEAD, "POST", `/projects/${P}/deploy/targets/${web}/sync`)).json;
    expect(s.linked).toBe(1);

    const list = (await call(DEV, "GET", `/projects/${P}/deploy/deployments`)).json;
    const ready = list.filter((d: any) => d.status === "ready");
    expect(ready[0].tickets.map((t: any) => t.key)).toEqual([b.key]);
    expect(ready[1].tickets.map((t: any) => t.key)).toEqual([a.key]);
    expect(list.some((d: any) => d.status === "error" && d.tickets.length === 0)).toBe(true);
    expect(list.some((d: any) => d.status === "building")).toBe(true);
    expect(ready[0].target).toMatchObject({ name: "web", environment: "prod" });

    // 티켓 상세·보드·이력
    const fa = (await call(PLANNER, "GET", `/projects/${P}/tickets/${a.id}/deployments`)).json;
    expect(fa.merged).toBe(true);
    expect(fa.targets.find((t: any) => t.name === "web")).toMatchObject({ environment: "prod", url: expect.stringContaining("vercel.app") });
    expect((await call(PLANNER, "GET", `/projects/${P}/deploy/board`)).json[a.id]).toEqual([{ name: "web", environment: "prod" }]);
    const ev = (await call(PLANNER, "GET", `/projects/${P}/tickets/${a.id}`)).json.events;
    expect(ev.find((e: any) => e.type === "deployed")).toMatchObject({ actorId: null, payload: { target: "web", environment: "prod" } });

    // 같은 배포를 다시 읽어도 두 번 묶지 않는다
    expect((await call(LEAD, "POST", `/projects/${P}/deploy/targets/${web}/sync`)).json.linked).toBe(0);
  });

  it("배포되면 담당자에게 알림이 간다", async () => {
    const t = await mergedTicket("배포 알림", "c.md");
    await app.get(RealtimeService).tick();
    const before = (await call(PLANNER, "GET", `/projects/${P}/notifications`)).json.unread;
    await fake.deploy({ target: "prj_web", commitSha: t.sha });
    await svc().sync(web);
    await app.get(RealtimeService).tick();
    const n = (await call(PLANNER, "GET", `/projects/${P}/notifications`)).json;
    expect(n.unread).toBe(before + 1);
    expect(n.items[0]).toMatchObject({ type: "deployed", ticketKey: t.key, payload: { target: "web", environment: "prod" } });
  });

  it("dev·prod는 따로 센다: prod에 나갔어도 dev 대상에는 dev 배포가 있어야 묶인다 (가짜 서버 모양)", async () => {
    const r = await call(LEAD, "POST", `/projects/${P}/deploy/targets`, { name: "web", environment: "dev", provider: "fake", externalId: "web-dev" });
    expect(r.status).toBe(201);
    const head = gh.state.refs[REPO]!.main!;
    await fake.deploy({ target: "web-dev", commitSha: head });
    const s = (await call(LEAD, "POST", `/projects/${P}/deploy/targets/${r.json.id}/sync`)).json;
    expect(s.linked).toBeGreaterThanOrEqual(3); // 앞의 티켓들이 dev에도 한꺼번에
    const board = (await call(LEAD, "GET", `/projects/${P}/deploy/board`)).json;
    expect(Object.values(board).some((xs: any) => xs.length === 2)).toBe(true);
  });

  it("Netlify: 토큰으로 사이트를 고르고, prod 는 실제 사이트 배포(main)만 묶는다. 틀린 토큰은 Netlify 안내", async () => {
    expect((await call(LEAD, "POST", `/projects/${P}/deploy/discover`, { provider: "netlify" })).status).toBe(400);
    const found = (await call(LEAD, "POST", `/projects/${P}/deploy/discover`, { provider: "netlify", token: TOKEN })).json;
    expect(found.items).toEqual([
      expect.objectContaining({ id: "site-mock-web", name: "shop-web", suggestedName: "shop-web", linked: false }),
      expect.objectContaining({ id: "site-mock-docs", name: "shop-docs" }),
    ]);
    expect((await call(LEAD, "POST", `/projects/${P}/deploy/targets`, { name: "site", environment: "prod", provider: "netlify", externalId: "site-mock-web" })).status).toBe(400);
    const site = (await call(LEAD, "POST", `/projects/${P}/deploy/targets`, { name: "site", environment: "prod", provider: "netlify", externalId: "site-mock-web", token: TOKEN })).json;
    expect(site).toMatchObject({ provider: "netlify", hasToken: true, lastError: null });
    expect(JSON.stringify(site)).not.toContain(TOKEN);
    const t = await mergedTicket("Netlify 배포", "n.md");
    await fake.deploy({ target: "site-mock-web", commitSha: t.sha, branch: "feature/preview" });
    expect((await call(LEAD, "POST", `/projects/${P}/deploy/targets/${site.id}/sync`)).json).toMatchObject({ fetched: 0, linked: 0 });
    await fake.deploy({ target: "site-mock-web", commitSha: t.sha, result: "canceled" });
    await fake.deploy({ target: "site-mock-web", commitSha: t.sha });
    // 앞 시험에서 머지된 티켓들도 이 새 대상에는 처음 나간 것이라 함께 묶인다
    const ns = (await call(LEAD, "POST", `/projects/${P}/deploy/targets/${site.id}/sync`)).json;
    expect(ns).toMatchObject({ fetched: 2, error: null });
    expect(ns.linked).toBeGreaterThanOrEqual(1);
    const mine = (await call(DEV, "GET", `/projects/${P}/deploy/deployments`)).json.filter((d: any) => d.target.id === site.id);
    expect(mine.map((d: any) => d.status).sort()).toEqual(["canceled", "ready"]);
    expect(mine.find((d: any) => d.status === "ready")).toMatchObject({ url: expect.stringContaining(".netlify.app"), tickets: expect.arrayContaining([expect.objectContaining({ key: t.key })]) });
    const bad = (await call(LEAD, "POST", `/projects/${P}/deploy/targets`, { name: "site", environment: "dev", provider: "netlify", externalId: "site-mock-web", token: "wrong" })).json;
    expect(bad.lastError).toContain("Netlify: User settings");
    // 로그 화면 선택지에는 나오지 않는다 (배포 기록만)
    expect((await call(LEAD, "GET", `/projects/${P}/logs/targets`)).json.some((x: any) => x.provider === "netlify")).toBe(false);
  });

  it("GitHub Actions: 토큰 없이 저장소의 배포 워크플로를 고르고, 성공한 실행에 티켓이 묶인다 (Fly.io·AWS 등 워크플로 배포)", async () => {
    const run = (body: object) => fetch(`${gh.url}/_mock/workflow-run`, { method: "POST", headers: { "content-type": "application/json" }, body: JSON.stringify({ fullName: REPO, ...body }) });
    const t = await mergedTicket("Actions 배포", "gha.md");
    await run({ workflow: "ci.yml", sha: t.sha, conclusion: "success" });
    await run({ workflow: "deploy.yml", sha: t.sha, conclusion: "failure" });
    const found = (await call(LEAD, "POST", `/projects/${P}/deploy/discover`, { provider: "github" })).json;
    expect(found.items.map((i: any) => i.id)).toEqual(["deploy.yml", "ci.yml"]);
    const infra = (await call(LEAD, "POST", `/projects/${P}/deploy/targets`, { name: "infra", environment: "prod", provider: "github", externalId: "deploy.yml" })).json;
    expect(infra).toMatchObject({ provider: "github", hasToken: false, lastError: null });
    expect((await call(LEAD, "POST", `/projects/${P}/deploy/targets/${infra.id}/sync`)).json).toMatchObject({ fetched: 1, linked: 0 });
    await run({ workflow: "deploy.yml", sha: t.sha });
    expect((await call(LEAD, "POST", `/projects/${P}/deploy/targets/${infra.id}/sync`)).json.linked).toBe(0);
    await run({ workflow: "deploy.yml", sha: t.sha, conclusion: "success" });
    const gs = (await call(LEAD, "POST", `/projects/${P}/deploy/targets/${infra.id}/sync`)).json;
    expect(gs).toMatchObject({ fetched: 3, error: null });
    expect(gs.linked).toBeGreaterThanOrEqual(1);
    const done = (await call(DEV, "GET", `/projects/${P}/deploy/deployments`)).json.filter((d: any) => d.target.id === infra.id);
    expect(done.map((d: any) => d.status)).toEqual(expect.arrayContaining(["ready", "building", "error"]));
    expect(done.find((d: any) => d.status === "ready")).toMatchObject({ url: expect.stringContaining("/actions/runs/"), branch: "main", tickets: expect.arrayContaining([expect.objectContaining({ key: t.key })]) });
    // 브랜치 거르기(팀 ID 칸), 없는 워크플로는 알아듣게
    const rel = (await call(LEAD, "POST", `/projects/${P}/deploy/targets`, { name: "infra", environment: "dev", provider: "github", externalId: "deploy.yml", teamId: "release" })).json;
    expect((await call(LEAD, "POST", `/projects/${P}/deploy/targets/${rel.id}/sync`)).json.fetched).toBe(0);
    const nope = (await call(LEAD, "PATCH", `/projects/${P}/deploy/targets/${rel.id}`, { externalId: "nope.yml" })).json;
    expect(nope.lastError).toContain("워크플로 파일을 찾을 수 없습니다: nope.yml");
  });

  it("남의 프로젝트 대상은 건드릴 수 없고, 지우면 묶음도 함께 지운다", async () => {
    expect((await call(LEAD, "POST", `/projects/${P}/deploy/targets/${randomUUID()}/sync`)).status).toBe(404);
    const api = (await call(LEAD, "GET", `/projects/${P}/deploy/targets`)).json.find((t: any) => t.name === "api");
    expect((await call(DEV, "DELETE", `/projects/${P}/deploy/targets/${api.id}`)).status).toBe(403);
    expect((await call(LEAD, "DELETE", `/projects/${P}/deploy/targets/${api.id}`)).status).toBe(200);
    expect((await call(LEAD, "GET", `/projects/${P}/deploy/targets`)).json.some((t: any) => t.name === "api")).toBe(false);
  });
});
