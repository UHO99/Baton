/**
 * 처음 설정: GitHub App 자동 만들기 (Manifest 흐름, 가짜 GitHub).
 * 코드 확인 → GitHub에 보낼 설정 → (GitHub이 돌려보냄) → App 정보 저장(비밀값 암호화) → 다시 시작 요청 → 저장값이 .env 빈 칸을 채움.
 */
import "reflect-metadata";
import { mkdtempSync, readFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { randomBytes } from "node:crypto";
import { fileURLToPath } from "node:url";
import { PGlite } from "@electric-sql/pglite";
import { NestFactory } from "@nestjs/core";
import { FastifyAdapter, type NestFastifyApplication } from "@nestjs/platform-fastify";
import { drizzle } from "drizzle-orm/pglite";
import { migrate } from "drizzle-orm/pglite/migrator";
import { afterAll, beforeAll, expect, it } from "vitest";
import { readAuthConfig } from "../auth/config.js";
import type { Db } from "../db/client.js";
import * as schema from "../db/schema.js";
import { setMasterKeyForTest } from "../deploy/secrets.js";
import { startMockGithub } from "../dev/mock-github.js";
import { readGithubAppConfig } from "../github/config.js";
import { applyAdmin, applyStoredSetup, readSetup, setupCode } from "../setup/store.js";
import { BODY_LIMIT, buildAppModule, configureApp } from "./app.module.js";

let app: NestFastifyApplication;
let gh: Awaited<ReturnType<typeof startMockGithub>>;
let restarts = 0;
const dir = mkdtempSync(join(tmpdir(), "cp-setup-"));
const saved: Record<string, string | undefined> = {};
const KEYS = ["CP_SETUP_FILE", "GITHUB_APP_ID", "GITHUB_APP_SLUG", "GITHUB_APP_CLIENT_ID", "GITHUB_APP_CLIENT_SECRET", "GITHUB_APP_PRIVATE_KEY", "GITHUB_WEBHOOK_SECRET", "GITHUB_CLIENT_ID", "GITHUB_CLIENT_SECRET", "AUTH_MODE", "CP_RELAY_URL", "WEBHOOK_PROXY_URL"];
const inject = (method: string, url: string, body?: unknown) =>
  app.getHttpAdapter().getInstance().inject({ method: method as "GET", url, ...(body ? { headers: { "content-type": "application/json" }, payload: JSON.stringify(body) } : {}) });

beforeAll(async () => {
  for (const k of KEYS) {
    saved[k] = process.env[k];
    delete process.env[k];
  }
  process.env.CP_SETUP_FILE = join(dir, "setup.json");
  setMasterKeyForTest(randomBytes(32));
  gh = await startMockGithub(0);
  const d = drizzle(new PGlite(), { schema });
  await migrate(d, { migrationsFolder: fileURLToPath(new URL("../../drizzle", import.meta.url)) });
  app = await NestFactory.create<NestFastifyApplication>(
    buildAppModule(d as unknown as Db, readAuthConfig({ CORS_ORIGINS: "http://web.test" }), null, undefined, {
      githubWeb: gh.url,
      githubApi: gh.url,
      newRelayChannel: async () => "https://smee.io/TestChannel123",
      restart: () => void restarts++,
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
  await gh?.close();
  for (const k of KEYS) (saved[k] === undefined ? delete process.env[k] : (process.env[k] = saved[k]));
  setMasterKeyForTest(undefined);
});

it("처음 설정 코드가 있어야 시작하고, GitHub에서 돌아오면 App 정보를 암호화해 저장한 뒤 다시 시작한다", async () => {
  expect((await inject("GET", "/setup/status")).json().githubApp.configured).toBe(false);
  expect((await inject("POST", "/setup/github/start", { code: "WRONG000", adminLogin: "boss" })).statusCode).toBe(403);
  expect((await inject("POST", "/setup/github/start", { code: setupCode(), adminLogin: "boss", owner: "bad org!" })).statusCode).toBe(400);
  expect((await inject("POST", "/setup/github/start", { code: setupCode() })).statusCode).toBe(400);

  // 첫 프로젝트 키는 형식을 본다
  expect((await inject("POST", "/setup/github/start", { code: setupCode(), adminLogin: "boss", projectKey: "1x" })).statusCode).toBe(400);
  const r = await inject("POST", "/setup/github/start", { code: setupCode().toLowerCase(), adminLogin: "boss", projectKey: "shop", projectName: "쇼핑몰 리뉴얼" });
  expect(r.statusCode).toBe(201);
  const { action, manifest } = r.json() as { action: string; manifest: string };
  const m = JSON.parse(manifest);
  // 이 PC(localhost)라 웹훅은 중계 채널로, 로그인 주소까지 담는다. 필요한 권한이 처음부터 들어 있다
  expect(m.hook_attributes.url).toBe("https://smee.io/TestChannel123");
  expect(m.callback_urls).toEqual(expect.arrayContaining([expect.stringMatching(/\/auth\/github\/callback$/), expect.stringMatching(/\/github\/setup$/)]));
  expect(m.default_permissions).toMatchObject({ contents: "write", administration: "write", deployments: "write", secrets: "write", actions_variables: "write" });
  expect(m.default_events).toEqual(expect.arrayContaining(["pull_request", "push", "deployment_protection_rule"]));

  // 브라우저가 GitHub에 폼으로 보낸다 → GitHub이 돌려보낸다
  const toGh = await fetch(action, { method: "POST", body: new URLSearchParams({ manifest }), redirect: "manual" });
  const back = new URL(toGh.headers.get("location")!);
  expect(back.pathname).toBe("/setup/github/done");
  const done = await inject("GET", `${back.pathname}${back.search}`);
  expect(done.statusCode).toBe(302);
  expect(done.headers.location).toContain("setup=github_app");
  expect(restarts).toBe(1);

  // 저장 파일에는 비밀값이 평문으로 없다
  const raw = readFileSync(process.env.CP_SETUP_FILE!, "utf8");
  expect(raw).not.toContain("mock-app-secret");
  expect(raw).not.toContain("BEGIN PRIVATE KEY");
  expect(readSetup().webhookProxyUrl).toBe("https://smee.io/TestChannel123");

  // 다시 시작했을 때: .env 빈 칸을 채워 GitHub App·로그인이 켜진다
  const env: NodeJS.ProcessEnv = { CP_SETUP_FILE: process.env.CP_SETUP_FILE };
  applyStoredSetup(env);
  const cfg = readGithubAppConfig(env)!;
  expect(cfg).toMatchObject({ appId: "12345", clientId: "mock-app-client", clientSecret: "mock-app-secret", webhookSecret: "mock-webhook-secret" });
  expect(cfg.privateKey).toContain("BEGIN PRIVATE KEY");
  expect(env).toMatchObject({ AUTH_MODE: "github", GITHUB_CLIENT_ID: "mock-app-client", CP_RELAY_URL: "https://smee.io/TestChannel123" });
  // .env에 이미 있으면 덮지 않는다
  const env2: NodeJS.ProcessEnv = { CP_SETUP_FILE: process.env.CP_SETUP_FILE, GITHUB_APP_ID: "999", GITHUB_CLIENT_ID: "oauth" };
  applyStoredSetup(env2);
  expect(env2.GITHUB_APP_ID).toBe("999");
  expect(env2.GITHUB_CLIENT_ID).toBe("oauth");

  // 처음 설정한 사람은 첫 프로젝트 팀장으로 (프로젝트가 없으면 만든다), 한 번만
  const fresh = drizzle(new PGlite(), { schema });
  await migrate(fresh, { migrationsFolder: fileURLToPath(new URL("../../drizzle", import.meta.url)) });
  // 처음 설정에서 고른 키·이름으로 만든다 (비우면 PRJ · 첫 프로젝트)
  expect(await applyAdmin(fresh as unknown as Db)).toBe("boss → SHOP 팀장");
  expect((await fresh.select().from(schema.projects)).map((p) => [p.key, p.name])).toEqual([["SHOP", "쇼핑몰 리뉴얼"]]);
  const ms = await fresh.select().from(schema.memberships);
  expect(ms.map((x) => x.role)).toEqual(["lead"]);
  expect(await applyAdmin(fresh as unknown as Db)).toBeNull();

  // 같은 state는 다시 못 쓴다
  expect((await inject("GET", `${back.pathname}${back.search}`)).headers.location).toContain("setup_error");
});
