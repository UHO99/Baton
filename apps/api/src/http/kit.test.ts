/** 공통 키트 PR (가짜 GitHub): 미리 보기, 팀장만, 파일이 한 커밋으로 PR 브랜치에, 다시 누르면 같은 PR, 기존 CLAUDE.md 는 합침 */
import "reflect-metadata";
import { createHash, generateKeyPairSync, randomBytes } from "node:crypto";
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
import { setMasterKeyForTest } from "../deploy/secrets.js";
import { MOCK_APP_CLIENT_ID, MOCK_APP_CLIENT_SECRET, MOCK_APP_SLUG, startMockGithub } from "../dev/mock-github.js";
import { readGithubAppConfig } from "../github/config.js";
import { BODY_LIMIT, buildAppModule, configureApp } from "./app.module.js";

const REPO = "demo-org/shop";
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

const filesOf = (ref: string) => {
  const t = gh.state.trees[gh.state.commits[ref]!.tree]!;
  return Object.fromEntries(Object.entries(t).map(([p, b]) => [p, Buffer.from(gh.state.blobs[b]!, "base64").toString()]));
};

describe("공통 키트 PR", () => {
  it("저장소 연결이 필요하고 팀장만 본다", async () => {
    expect((await call(LEAD, "GET", `/projects/${P}/kit`)).json.message).toContain("저장소를 연결");
    const [p] = await db.select().from(schema.projects).where(eq(schema.projects.id, P));
    await db.insert(schema.githubInstallations).values({ installationId: 777, orgId: p!.orgId, accountLogin: "demo-org" });
    await db.insert(schema.repoLinks).values({ projectId: P, orgId: p!.orgId, installationId: 777, repoId: 9001, fullName: REPO, defaultBranch: "main" });
    expect((await call(DEV, "GET", `/projects/${P}/kit`)).status).toBe(403);
    expect((await call(DEV, "POST", `/projects/${P}/kit`, { modules: ["claude"] })).status).toBe(403);
    expect((await call(LEAD, "POST", `/projects/${P}/kit`, { modules: [] })).status).toBe(400);
  });

  it("main 의 package.json 으로 짐작하고, 바뀔 파일을 보여 준다", async () => {
    // main 에 package.json·CLAUDE.md 를 더한다
    const main = gh.state.refs[REPO]!.main!;
    const add = (path: string, text: string) => {
      const b64 = Buffer.from(text).toString("base64");
      const sha = createHash("sha1").update(path).digest("hex");
      gh.state.blobs[sha] = b64;
      return [path, sha] as const;
    };
    const tree = { ...gh.state.trees[gh.state.commits[main]!.tree]!, ...Object.fromEntries([add("package.json", JSON.stringify({ scripts: { typecheck: "tsc --noEmit", test: "vitest run" } })), add("pnpm-lock.yaml", ""), add("CLAUDE.md", "# shop 규칙\n")]) };
    gh.state.trees["e".repeat(40)] = tree;
    gh.state.commits["d".repeat(40)] = { tree: "e".repeat(40), parents: [main], message: "add pkg" };
    gh.state.refs[REPO]!.main = "d".repeat(40);

    const st = (await call(LEAD, "GET", `/projects/${P}/kit`)).json;
    expect(st).toMatchObject({ repo: REPO, installed: null, latest: "2", pull: null, options: { packageManager: "pnpm", checkCommand: "pnpm run typecheck", testCommand: "pnpm run test", lintCommand: "" } });
    const by = Object.fromEntries(st.files.map((f: any) => [f.path, f.action]));
    expect(by).toMatchObject({ "CLAUDE.md": "merge", ".claude/KIT.md": "create", ".githooks/pre-push": "create", ".github/workflows/ci.yml": "create" });
  });

  it("PR 을 열고, 모든 파일이 PR 브랜치에만 들어간다. 다시 누르면 같은 PR", async () => {
    const r = (await call(LEAD, "POST", `/projects/${P}/kit`, { modules: ["claude", "githooks", "ci", "pr"], lintCommand: "pnpm run lint" })).json;
    expect(r).toMatchObject({ ok: true, pull: { number: expect.any(Number), created: true } });
    const branch = filesOf(gh.state.refs[REPO]!["control-plane/claude-kit"]!);
    expect(branch["CLAUDE.md"]).toMatch(/^# shop 규칙[\s\S]*@\.claude\/KIT\.md/);
    expect(JSON.parse(branch[".claude/kit.json"]!)).toMatchObject({ checkCommand: "pnpm run typecheck", lintCommand: "pnpm run lint" });
    expect(JSON.parse(branch[".claude/settings.json"]!).hooks.PreToolUse[0].hooks.length).toBe(6);
    expect(branch[".github/workflows/ci.yml"]).toContain("pnpm run lint");
    expect(branch[".claude/skills/screen-qa/SKILL.md"]).toContain("11축");
    expect(filesOf(gh.state.refs[REPO]!.main!)[".claude/KIT.md"]).toBeUndefined();
    const pr = gh.state.pulls.find((p: any) => p.head === "control-plane/claude-kit")!;
    expect(pr.base).toBe("main");
    expect(pr.body).toContain("core.hooksPath");

    const again = (await call(LEAD, "POST", `/projects/${P}/kit`, { modules: ["claude"] })).json;
    expect(again.pull).toMatchObject({ number: r.pull.number, created: false });
    expect((await call(LEAD, "GET", `/projects/${P}/kit`)).json.pull.number).toBe(r.pull.number);
    await new Promise((res) => setTimeout(res, 50));
    expect(JSON.stringify((await call(LEAD, "GET", `/projects/${P}/audit?action=kit`)).json)).toContain("kit.install");
  });
});
