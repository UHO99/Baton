/**
 * DB 파이프라인 원클릭 설치 QA (가짜 GitHub): 변수·비밀(진짜 sealed box)·CI 토큰·워크플로 PR.
 * 권한이 모자란 App, 다시 누르기(멱등), 토큰 바꾸기, 비밀값이 응답·감사 로그·DB에 남지 않는지 본다.
 */
import "reflect-metadata";
import { generateKeyPairSync, randomBytes } from "node:crypto";
import { fileURLToPath } from "node:url";
import { PGlite } from "@electric-sql/pglite";
import { NestFactory } from "@nestjs/core";
import { FastifyAdapter, type NestFastifyApplication } from "@nestjs/platform-fastify";
import { drizzle } from "drizzle-orm/pglite";
import { migrate } from "drizzle-orm/pglite/migrator";
import { and, eq, isNull } from "drizzle-orm";
import { afterAll, beforeAll, describe, expect, it } from "vitest";
import { readAuthConfig } from "../auth/config.js";
import type { Db } from "../db/client.js";
import { seedDemo } from "../db/demo-data.js";
import * as schema from "../db/schema.js";
import { setMasterKeyForTest } from "../deploy/secrets.js";
import { MOCK_APP_CLIENT_ID, MOCK_APP_CLIENT_SECRET, MOCK_APP_SLUG, startMockGithub } from "../dev/mock-github.js";
import { readGithubAppConfig } from "../github/config.js";
import { BODY_LIMIT, buildAppModule, configureApp } from "./app.module.js";

const REPO = "demo-org/shop";
const DB_URL = "postgres://ro:pa55word@db.internal:5432/app";
let app: NestFastifyApplication;
let db: Db;
let gh: Awaited<ReturnType<typeof startMockGithub>>;
let P: string, LEAD: string, DEV: string;

async function call(user: string | null, method: string, url: string, body?: unknown) {
  const res = await app
    .getHttpAdapter()
    .getInstance()
    .inject({
      method: method as "GET",
      url,
      headers: { ...(user ? { "x-user-id": user } : {}), ...(body !== undefined ? { "content-type": "application/json" } : {}) },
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

beforeAll(async () => {
  setMasterKeyForTest(randomBytes(32));
  const { publicKey, privateKey } = generateKeyPairSync("rsa", { modulusLength: 2048 });
  gh = await startMockGithub(0, { appPublicKey: publicKey.export({ type: "spki", format: "pem" }).toString() });
  const d = drizzle(new PGlite(), { schema });
  await migrate(d, { migrationsFolder: fileURLToPath(new URL("../../drizzle", import.meta.url)) });
  db = d as unknown as Db;
  const seeded = await seedDemo(db);
  P = seeded.project.id;
  [LEAD, DEV] = seeded.people.map((p) => p.id) as [string, string];
  const env = {
    GITHUB_APP_ID: "12345",
    GITHUB_APP_SLUG: MOCK_APP_SLUG,
    GITHUB_APP_PRIVATE_KEY: privateKey.export({ type: "pkcs8", format: "pem" }).toString(),
    GITHUB_WEBHOOK_SECRET: "s",
    GITHUB_APP_CLIENT_ID: MOCK_APP_CLIENT_ID,
    GITHUB_APP_CLIENT_SECRET: MOCK_APP_CLIENT_SECRET,
    GITHUB_OAUTH_BASE: gh.url,
    GITHUB_API_BASE: gh.url,
  };
  app = await NestFactory.create<NestFastifyApplication>(
    buildAppModule(db, readAuthConfig({ CORS_ORIGINS: "http://web.test" }), readGithubAppConfig(env), { vercel: "http://x", render: "http://x", fake: "http://x" }),
    new FastifyAdapter({ bodyLimit: BODY_LIMIT }),
    { logger: false },
  );
  configureApp(app);
  await app.init();
  await app.getHttpAdapter().getInstance().ready();
});

afterAll(async () => {
  await app?.close();
  await gh?.close();
  setMasterKeyForTest(undefined);
});

describe("DB 파이프라인 원클릭 설치", () => {
  it("저장소가 연결돼 있어야 하고, 팀장만 할 수 있다", async () => {
    expect((await call(LEAD, "POST", `/projects/${P}/db/pipeline/install`, { apiUrl: "http://localhost:4310" })).json.message).toContain("저장소를 연결");
    const [p] = await db.select().from(schema.projects).where(eq(schema.projects.id, P));
    await db.insert(schema.githubInstallations).values({ installationId: 777, orgId: p!.orgId, accountLogin: "demo-org" });
    await db.insert(schema.repoLinks).values({ projectId: P, orgId: p!.orgId, installationId: 777, repoId: 9001, fullName: REPO, defaultBranch: "main" });
    expect((await call(DEV, "POST", `/projects/${P}/db/pipeline/install`, { apiUrl: "http://localhost:4310" })).status).toBe(403);
    expect((await call(LEAD, "POST", `/projects/${P}/db/pipeline/install`, { apiUrl: "not a url" })).status).toBe(400);
    expect((await call(LEAD, "POST", `/projects/${P}/db/pipeline/install`, { apiUrl: "http://x.test", devDbUrl: "redis://a" })).status).toBe(400);
    const lite = await call(LEAD, "POST", `/projects/${P}/db/pipeline/install`, { apiUrl: "http://x.test", devDbUrl: "sqlite:./dev.db" });
    expect(lite.status).toBe(400);
    expect(JSON.stringify(lite.json)).toContain("SQLite 파일은 CI(GitHub Actions·GitLab CI) 에서 닿지 않습니다");
  });

  it("App 권한이 모자라면 단계마다 무엇을 켤지 알려 주고, 만든 CI 토큰은 남기지 않는다", async () => {
    gh.state.granted = { metadata: "read", contents: "write", pull_requests: "write", administration: "write" };
    const r = (await call(LEAD, "POST", `/projects/${P}/db/pipeline/install`, { apiUrl: "http://localhost:4310", devDbUrl: DB_URL })).json;
    expect(r.ok).toBe(false);
    const by = Object.fromEntries(r.steps.map((s: any) => [s.step, s]));
    expect(by.variables).toMatchObject({ ok: false });
    expect(by.variables.detail).toContain("Variables");
    expect(by.dev_db_url.ok).toBe(false);
    expect(by.ci_token.ok).toBe(false);
    expect(by.workflow.ok).toBe(false); // workflows 권한 없음
    const live = await db.select().from(schema.apiTokens).where(and(eq(schema.apiTokens.userId, LEAD), isNull(schema.apiTokens.revokedAt)));
    expect(live.filter((t) => t.name.startsWith("ci-db"))).toHaveLength(0);
    gh.state.granted = undefined;
  });

  it("변수·비밀을 넣고 워크플로 PR을 연다. DB 주소는 응답·감사 로그·DB에 남지 않는다", async () => {
    const r = (await call(LEAD, "POST", `/projects/${P}/db/pipeline/install`, { apiUrl: "http://localhost:4310/", devDbUrl: DB_URL, runner: "self-hosted" })).json;
    expect(r.ok).toBe(true);
    expect(r.pull).toMatchObject({ number: expect.any(Number), url: expect.stringContaining(REPO) });
    expect(gh.state.variables[REPO]).toEqual({ CPLANE_API_URL: "http://localhost:4310", CPLANE_PROJECT: "PRJ", CP_RUNNER: "self-hosted" });
    expect(gh.state.secrets[REPO]!.DEV_DB_URL).toBe(DB_URL);
    const ci = gh.state.secrets[REPO]!.CPLANE_TOKEN!;
    expect(ci).toMatch(/^cpat_/);
    // CI 토큰은 팀장 권한으로 동작한다
    const me = await app.getHttpAdapter().getInstance().inject({ method: "GET", url: "/me", headers: { authorization: `Bearer ${ci}` } });
    expect(me.statusCode).toBe(200);
    // 워크플로 파일이 PR 브랜치에 들어갔고 main에는 아직 없다
    const branchHead = gh.state.refs[REPO]!["control-plane/db-pipeline"]!;
    const tree = gh.state.trees[gh.state.commits[branchHead]!.tree]!;
    const wf = Buffer.from(gh.state.blobs[tree[".github/workflows/control-plane-db.yml"]!]!, "base64").toString();
    expect(wf).toContain("CPLANE_PROJECT : 프로젝트 키 (예: PRJ)");
    expect(gh.state.pulls).toHaveLength(1);
    expect(JSON.stringify(r)).not.toContain("pa55word");
    await new Promise((res) => setTimeout(res, 50));
    const audit = JSON.stringify((await call(LEAD, "GET", `/projects/${P}/audit`)).json);
    expect(audit).toContain("db.pipeline_install");
    expect(audit).not.toContain("pa55word");
    expect(audit).not.toContain(ci);

    const st = (await call(LEAD, "GET", `/projects/${P}/db/pipeline`)).json;
    expect(st).toMatchObject({ repo: REPO, project: "PRJ", workflow: "missing", pull: { number: r.pull.number }, problems: [] });
    expect(st.secrets.sort()).toEqual(["CPLANE_TOKEN", "DEV_DB_URL"]);
    expect(st.ciToken).not.toBeNull();
  });

  it("다시 누르면 같은 PR, 토큰은 그대로. '토큰 새로 만들기'면 바꾸고 예전 것은 폐기. 러너를 비우면 변수를 지운다", async () => {
    const before = gh.state.secrets[REPO]!.CPLANE_TOKEN;
    const again = (await call(LEAD, "POST", `/projects/${P}/db/pipeline/install`, { apiUrl: "http://localhost:4310" })).json;
    expect(again.ok).toBe(true);
    expect(gh.state.pulls).toHaveLength(1);
    expect(gh.state.secrets[REPO]!.CPLANE_TOKEN).toBe(before);
    expect(gh.state.variables[REPO]!.CP_RUNNER).toBe("self-hosted");
    const rot = (await call(LEAD, "POST", `/projects/${P}/db/pipeline/install`, { apiUrl: "http://localhost:4310", rotateToken: true, runner: "" })).json;
    expect(rot.ok).toBe(true);
    expect(gh.state.secrets[REPO]!.CPLANE_TOKEN).not.toBe(before);
    expect(gh.state.variables[REPO]!.CP_RUNNER).toBeUndefined();
    const old = await app.getHttpAdapter().getInstance().inject({ method: "GET", url: "/me", headers: { authorization: `Bearer ${before}` } });
    expect(old.statusCode).toBe(401);
  });

  it("PR이 머지되어 main에 같은 워크플로가 있으면 설치됨", async () => {
    gh.state.refs[REPO]!.main = gh.state.refs[REPO]!["control-plane/db-pipeline"]!;
    gh.state.pulls[0]!.state = "closed";
    const st = (await call(LEAD, "GET", `/projects/${P}/db/pipeline`)).json;
    expect(st).toMatchObject({ workflow: "installed", pull: null });
    const r = (await call(LEAD, "POST", `/projects/${P}/db/pipeline/install`, { apiUrl: "http://localhost:4310" })).json;
    expect(r.steps.find((s: any) => s.step === "workflow").detail).toContain("이미");
    expect(gh.state.pulls).toHaveLength(1);
  });
});
