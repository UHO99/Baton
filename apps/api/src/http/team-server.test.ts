/**
 * 팀 서버 (docs/specs/team-server.md §4.1~4.4, §5, §6):
 * 개발용 로그인 거부 · 처음 설정 전에는 처음 설정만 열림(503 setup_required) · x-user-id 무시 · 웹 화면 내보내기(.. 막기) ·
 * /health 버전 · 처음 설정을 DB 에 저장(setup.json 옮기기, 평문 없음) · 사내망 주소는 웹훅 중계.
 */
import "reflect-metadata";
import { randomBytes } from "node:crypto";
import { existsSync, mkdirSync, mkdtempSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { fileURLToPath } from "node:url";
import { PGlite } from "@electric-sql/pglite";
import { NestFactory } from "@nestjs/core";
import { FastifyAdapter, type NestFastifyApplication } from "@nestjs/platform-fastify";
import { drizzle } from "drizzle-orm/pglite";
import { migrate } from "drizzle-orm/pglite/migrator";
import { afterAll, afterEach, beforeAll, describe, expect, it } from "vitest";
import { readAuthConfig } from "../auth/config.js";
import type { Db } from "../db/client.js";
import { seedDemo } from "../db/demo-data.js";
import * as schema from "../db/schema.js";
import { masterKey, open, setMasterKeyForTest } from "../deploy/secrets.js";
import { dataPath } from "../infra/data-dir.js";
import { unreachableFromInternet } from "../infra/reachable.js";
import { initSetupStore, readSetup, resetSetupStoreForTest, saveGithubApp, setupCode, writeSetup } from "../setup/store.js";
import { BODY_LIMIT, buildAppModule, configureApp } from "./app.module.js";
import { webFile } from "./web-files.js";

/** 환경 변수 되돌리기 (undefined 를 넣으면 문자열 "undefined" 가 된다) */
function restoreEnv(k: string, v: string | undefined) {
  if (v === undefined) delete process.env[k];
  else process.env[k] = v;
}

const MIGRATIONS = fileURLToPath(new URL("../../drizzle", import.meta.url));
async function freshDb() {
  const d = drizzle(new PGlite(), { schema });
  await migrate(d, { migrationsFolder: MIGRATIONS });
  return d as unknown as Db;
}

describe("인증 설정", () => {
  it("팀 서버에서는 개발용 로그인을 쓸 수 없다", () => {
    expect(() => readAuthConfig({ CP_TEAM_SERVER: "1", AUTH_MODE: "dev" })).toThrow("팀 서버에서는 개발용 로그인을 쓸 수 없습니다");
  });
  it("GitHub 이 없으면 처음 설정 상태, 웹 출처 기본값은 서버 주소", () => {
    const c = readAuthConfig({ CP_TEAM_SERVER: "1", API_PUBLIC_URL: "http://192.168.0.10:4320/" });
    expect(c).toMatchObject({ mode: "setup", teamServer: true, webOrigins: ["http://192.168.0.10:4320"], cookieSecure: false });
    const g = readAuthConfig({ CP_TEAM_SERVER: "1", API_PUBLIC_URL: "https://cp.example.com", GITHUB_CLIENT_ID: "a", GITHUB_CLIENT_SECRET: "b" });
    expect(g).toMatchObject({ mode: "github", webOrigins: ["https://cp.example.com"], cookieSecure: true });
  });
  it("팀 서버가 아니면 지금 그대로", () => {
    expect(readAuthConfig({})).toMatchObject({ mode: "dev", teamServer: false, webOrigins: ["http://localhost:5173"] });
    expect(() => readAuthConfig({ AUTH_MODE: "setup" })).toThrow("AUTH_MODE");
  });
});

describe("GitHub 이 닿을 수 없는 주소", () => {
  it.each([
    ["http://localhost:4310", true],
    ["http://127.0.0.1:4310", true],
    ["http://[::1]:4310", true],
    ["http://10.1.2.3:4320", true],
    ["http://172.16.0.5:4320", true],
    ["http://172.31.255.1", true],
    ["http://192.168.0.10:4320", true],
    ["http://100.101.102.103:4320", true],
    ["http://office-pc:4320", true],
    ["http://office-pc.local:4320", true],
    ["http://172.32.0.1", false],
    ["http://8.8.8.8", false],
    ["https://cp.example.com", false],
    ["https://team.onrender.com", false],
  ])("%s → %s", (url, want) => expect(unreachableFromInternet(url)).toBe(want));
});

describe("웹 파일 경로", () => {
  const root = mkdtempSync(join(tmpdir(), "cp-web-"));
  mkdirSync(join(root, "assets"));
  writeFileSync(join(root, "index.html"), "<html>hi</html>");
  writeFileSync(join(root, "assets", "a.js"), "1");
  writeFileSync(join(root, "..", "cp-secret.txt"), "secret");
  it("root 안의 파일만", () => {
    expect(webFile(root, "/index.html")).toBe(join(root, "index.html"));
    expect(webFile(root, "/assets/a.js?v=1")).toBe(join(root, "assets", "a.js"));
    expect(webFile(root, "/assets/../../cp-secret.txt")).toBeNull();
    expect(webFile(root, "/assets/%2e%2e/%2e%2e/cp-secret.txt")).toBeNull();
    expect(webFile(root, "/assets")).toBeNull();
    expect(webFile(root, "/assets/nope.js")).toBeNull();
    expect(webFile(root, "/%E0%A4%A")).toBeNull();
  });
});

describe("처음 설정 저장 (DB)", () => {
  const saved = { file: process.env.CP_SETUP_FILE, dir: process.env.CP_DATA_DIR };
  beforeAll(() => setMasterKeyForTest(randomBytes(32)));
  afterEach(() => {
    resetSetupStoreForTest();
    restoreEnv("CP_SETUP_FILE", saved.file);
    restoreEnv("CP_DATA_DIR", saved.dir);
  });

  it("예전 setup.json 을 한 번 DB 로 옮기고 파일 이름을 바꾼다. 다시 켜도 DB 에서 읽는다", async () => {
    const dir = mkdtempSync(join(tmpdir(), "cp-data-"));
    delete process.env.CP_SETUP_FILE;
    process.env.CP_DATA_DIR = dir;
    writeFileSync(join(dir, "setup.json"), JSON.stringify({ adminLogin: "boss", adminApplied: true, webhookProxyUrl: "https://smee.io/x" }));
    const db = await freshDb();
    expect(await initSetupStore(db)).toEqual({ moved: true });
    expect(existsSync(join(dir, "setup.json"))).toBe(false);
    expect(existsSync(join(dir, "setup.json.moved"))).toBe(true);
    expect(readSetup()).toMatchObject({ adminLogin: "boss", webhookProxyUrl: "https://smee.io/x" });

    // 비밀값은 seal 된 채로 DB 에 (평문 없음)
    await saveGithubApp({ appId: "1", slug: "s", clientId: "c", owner: "o", htmlUrl: "h", clientSecret: "plain-secret-1", privateKey: "-----BEGIN PRIVATE KEY-----x", webhookSecret: "plain-hook" });
    const [row] = await db.select().from(schema.serverSettings);
    const raw = JSON.stringify(row!.value);
    expect(raw).not.toContain("plain-secret-1");
    expect(raw).not.toContain("BEGIN PRIVATE KEY");
    expect(open(readSetup().github!.sealed.clientSecret)).toBe("plain-secret-1");

    // 다시 시작: 파일 없이 DB 에서
    resetSetupStoreForTest();
    expect(await initSetupStore(db)).toEqual({ moved: false });
    expect(readSetup()).toMatchObject({ adminLogin: "boss", github: { appId: "1" } });
    // 읽은 값을 고쳐도 저장 전에는 바뀌지 않는다
    const s = readSetup();
    s.adminLogin = "other";
    expect(readSetup().adminLogin).toBe("boss");
    await writeSetup(s);
    resetSetupStoreForTest();
    await initSetupStore(db);
    expect(readSetup().adminLogin).toBe("other");
  });

  it("데이터 폴더 한곳: 처음 설정 코드와 마스터 키", () => {
    const dir = mkdtempSync(join(tmpdir(), "cp-data-"));
    delete process.env.CP_SETUP_FILE;
    process.env.CP_DATA_DIR = dir;
    const code = setupCode();
    expect(existsSync(join(dir, "setup-code.txt"))).toBe(true);
    expect(setupCode()).toBe(code);
    setMasterKeyForTest(undefined);
    const k = masterKey({ CP_DATA_DIR: dir });
    expect(existsSync(dataPath("master.key", { CP_DATA_DIR: dir }))).toBe(true);
    expect(k.length).toBe(32);
    setMasterKeyForTest(randomBytes(32));
  });
});

describe("팀 서버: 처음 설정 전", () => {
  let app: NestFastifyApplication;
  const web = mkdtempSync(join(tmpdir(), "cp-webdir-"));
  const saved = { web: process.env.CP_WEB_DIR, ver: process.env.CP_VERSION };
  const inject = (method: string, url: string, headers: Record<string, string> = {}, body?: unknown) =>
    app
      .getHttpAdapter()
      .getInstance()
      .inject({ method: method as "GET", url, headers: { ...headers, ...(body ? { "content-type": "application/json" } : {}) }, ...(body ? { payload: JSON.stringify(body) } : {}) });

  beforeAll(async () => {
    mkdirSync(join(web, "assets"));
    writeFileSync(join(web, "index.html"), "<!doctype html><title>cp</title>");
    writeFileSync(join(web, "assets", "app-abc.js"), "console.log(1)");
    process.env.CP_WEB_DIR = web;
    process.env.CP_VERSION = "0.2.0";
    const db = await freshDb();
    await seedDemo(db);
    app = await NestFactory.create<NestFastifyApplication>(
      buildAppModule(db, readAuthConfig({ CP_TEAM_SERVER: "1", API_PUBLIC_URL: "http://192.168.0.10:4320" }), null, undefined, {
        githubWeb: "http://github.invalid",
        githubApi: "http://github.invalid",
        newRelayChannel: async () => "https://smee.io/T",
        restart: () => {},
      }),
      new FastifyAdapter({ bodyLimit: BODY_LIMIT }),
      { logger: false },
    );
    configureApp(app);
    await app.init();
    await app.getHttpAdapter().getInstance().ready();
  });
  afterAll(async () => {
    await app?.close();
    restoreEnv("CP_WEB_DIR", saved.web);
    restoreEnv("CP_VERSION", saved.ver);
  });

  it("상태 확인·처음 설정·웹 화면만 열린다", async () => {
    const h = await inject("GET", "/health");
    expect(h.json()).toEqual({ ok: true, version: "0.2.0" });
    expect((await inject("GET", "/auth/config")).json()).toMatchObject({ mode: "setup", webUrl: "http://192.168.0.10:4320" });
    expect((await inject("GET", "/setup/status")).json()).toMatchObject({ authMode: "setup", teamServer: true, webhook: "없음" });

    const page = await inject("GET", "/");
    expect(page.statusCode).toBe(200);
    expect(page.headers["content-type"]).toContain("text/html");
    expect(page.headers["cache-control"]).toBe("no-cache");
    const js = await inject("GET", "/assets/app-abc.js");
    expect(js.statusCode).toBe(200);
    expect(js.headers["content-type"]).toContain("text/javascript");
    expect(js.headers["cache-control"]).toContain("immutable");
    expect((await inject("GET", "/assets/nope.js")).statusCode).toBe(404);

    for (const url of ["/projects", "/me", "/dev/projects"]) {
      const r = await inject("GET", url);
      expect(r.statusCode, url).toBe(503);
      expect(r.json()).toMatchObject({ error: "setup_required" });
    }
  });

  it("x-user-id 로는 아무것도 못 한다", async () => {
    const lead = await inject("GET", "/dev/projects");
    expect(lead.statusCode).toBe(503);
    const r = await inject("GET", "/me", { "x-user-id": "00000000-0000-4000-8000-000000000000" });
    expect(r.statusCode).toBe(503);
  });

  it("처음 설정 시작은 CSRF 헤더가 있어야 한다", async () => {
    const no = await inject("POST", "/setup/github/start", {}, { code: "X", adminLogin: "boss" });
    expect(no.statusCode).toBe(403);
    const bad = await inject("POST", "/setup/github/start", { "x-cp-csrf": "1" }, { code: "WRONGCODE", adminLogin: "boss" });
    expect(bad.statusCode).toBe(403);
    expect(bad.json().message).toContain("처음 설정 코드가 맞지 않습니다");
  });
});

describe("팀 서버: GitHub 로그인", () => {
  let app: NestFastifyApplication;
  beforeAll(async () => {
    const db = await freshDb();
    await seedDemo(db);
    app = await NestFactory.create<NestFastifyApplication>(
      buildAppModule(db, readAuthConfig({ CP_TEAM_SERVER: "1", API_PUBLIC_URL: "http://192.168.0.10:4320", GITHUB_CLIENT_ID: "a", GITHUB_CLIENT_SECRET: "b" }), null),
      new FastifyAdapter({ bodyLimit: BODY_LIMIT }),
      { logger: false },
    );
    configureApp(app);
    await app.init();
    await app.getHttpAdapter().getInstance().ready();
  });
  afterAll(() => app?.close());

  it("x-user-id 는 무시되고 개발용 사용자 목록도 없다", async () => {
    const f = app.getHttpAdapter().getInstance();
    const users = await f.inject({ method: "GET", url: "/dev/projects" });
    expect(users.statusCode).toBe(404);
    const me = await f.inject({ method: "GET", url: "/me", headers: { "x-user-id": "00000000-0000-4000-8000-000000000000" } });
    expect(me.statusCode).toBe(401);
  });
});
