/**
 * 8단계 배포 승인 연동 QA (가짜 GitHub). 이 파일 머리는 deploy.test.ts와 같은 준비를 쓴다.
 * (원래 설명) 8단계 배포 어댑터 QA (가짜 GitHub + 가짜 배포 서버).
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
import { startMockDeploy } from "../dev/mock-deploy.js";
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
    buildAppModule(db, readAuthConfig({ CORS_ORIGINS: "http://web.test" }), readGithubAppConfig(env), { vercel: fake.url, render: fake.url, fake: fake.url }),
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


async function requested(runId: number, sha: string, env = "production") {
  return hook("deployment_protection_rule", {
    action: "requested",
    environment: env,
    event: "workflow_dispatch",
    deployment_callback_url: `${gh.url}/repos/${REPO}/actions/runs/${runId}/deployment_protection_rule`,
    deployment: { sha, ref: "main", creator: { login: "github-actions[bot]" } },
    repository: { id: 9001, full_name: REPO },
    installation: { id: 777 },
  });
}
const list = async (u = LEAD) => (await call(u, "GET", `/projects/${P}/approvals`)).json;

describe("배포 승인 연동", () => {
  it("팀장만 걸 수 있고, 환경을 만들고 이 App을 보호 규칙으로 건다 (두 번 걸어도 하나)", async () => {
    expect((await call(DEV, "POST", `/projects/${P}/approvals/enable`, { environment: "production" })).status).toBe(403);
    expect((await call(LEAD, "POST", `/projects/${P}/approvals/enable`, { environment: "prod uction" })).status).toBe(400);
    expect((await call(LEAD, "POST", `/projects/${P}/approvals/enable`, { environment: "production" })).status).toBe(201);
    expect((await call(LEAD, "POST", `/projects/${P}/approvals/enable`, { environment: "production" })).status).toBe(201);
    expect(gh.state.environments[REPO]!.production!.rules).toEqual([{ id: expect.any(Number), appId: 12345 }]);
    expect(await list()).toMatchObject({ linked: true, environment: "production", items: [] });
  });

  it("GitHub이 물어 오면 승인 대기가 생기고, 이 배포로 처음 나갈 티켓을 보여 준다", async () => {
    const a = await mergedTicket("승인 A", "a.md");
    expect((await requested(101, a.sha)).json).toMatchObject({ handled: "approval_requested" });
    // 같은 요청이 다시 와도 하나
    expect((await requested(101, a.sha)).json).toMatchObject({ handled: "duplicate" });
    const items = (await list(DEV)).items;
    expect(items).toHaveLength(1);
    expect(items[0]).toMatchObject({ environment: "production", status: "pending", sha: a.sha, ref: "main", requestedBy: "github-actions[bot]" });
    expect(items[0].tickets.map((t: any) => t.key)).toContain(a.key);
    expect(items[0]).not.toHaveProperty("callbackUrl");
  });

  it("개발자는 승인할 수 없고, 거절은 이유가 있어야 하며, 팀장이 승인하면 GitHub에 approved로 답한다 (한 번만)", async () => {
    const id = (await list()).items[0].id;
    expect((await call(DEV, "POST", `/projects/${P}/approvals/${id}/decide`, { decision: "approved" })).status).toBe(403);
    expect((await call(LEAD, "POST", `/projects/${P}/approvals/${id}/decide`, { decision: "rejected" })).status).toBe(400);
    const r = await call(LEAD, "POST", `/projects/${P}/approvals/${id}/decide`, { decision: "approved", comment: "QA 완료" });
    expect(r.status).toBe(201);
    expect(r.json).toMatchObject({ status: "approved", decidedBy: LEAD, comment: "QA 완료" });
    expect(gh.state.callbacks).toEqual([{ runId: "101", body: { environment_name: "production", state: "approved", comment: "QA 완료" } }]);
    expect((await call(LEAD, "POST", `/projects/${P}/approvals/${id}/decide`, { decision: "rejected", comment: "x" })).status).toBe(409);
    await new Promise((res) => setTimeout(res, 50));
    const audit = (await call(LEAD, "GET", `/projects/${P}/audit?action=approval`)).json.items;
    expect(audit.some((x: any) => x.action === "approval.decide" && x.status === 201 && x.detail.decision === "approved")).toBe(true);
  });

  it("거절하면 rejected로 답하고, GitHub이 이미 끝낸 요청이면 실패로 남긴다", async () => {
    await requested(102, gh.state.refs[REPO]!.main!);
    let id = (await list()).items.find((x: any) => x.status === "pending").id;
    expect((await call(LEAD, "POST", `/projects/${P}/approvals/${id}/decide`, { decision: "rejected", comment: "점검 시간" })).status).toBe(201);
    expect(gh.state.callbacks.at(-1)).toEqual({ runId: "102", body: { environment_name: "production", state: "rejected", comment: "점검 시간" } });
    // GitHub에 이미 답이 간 run (다른 곳에서 결정됨) → 422 → 실패
    gh.state.callbacks.push({ runId: "103", body: { environment_name: "production" } });
    await requested(103, gh.state.refs[REPO]!.main!);
    id = (await list()).items.find((x: any) => x.status === "pending").id;
    const r = await call(LEAD, "POST", `/projects/${P}/approvals/${id}/decide`, { decision: "approved" });
    expect(r.status).toBe(400);
    expect((await list()).items.find((x: any) => x.id === id)).toMatchObject({ status: "failed", error: expect.any(String) });
  });

  it("엉뚱한 주소로 답하라는 요청은 따르지 않는다 (토큰이 새지 않게)", async () => {
    await hook("deployment_protection_rule", {
      action: "requested",
      environment: "production",
      deployment_callback_url: "https://evil.example/steal",
      deployment: { sha: "x", ref: "main" },
      repository: { id: 9001, full_name: REPO },
    });
    const id = (await list()).items.find((x: any) => x.status === "pending").id;
    const r = await call(LEAD, "POST", `/projects/${P}/approvals/${id}/decide`, { decision: "approved" });
    expect(r.status).toBe(400);
    expect(r.json.message).toContain("알 수 없는 승인 주소");
  });

  it("승인 요청이 오면 화면에 바로 알린다 (실시간)", async () => {
    const got: string[] = [];
    const off = app.get(RealtimeService).subscribe((m) => m.kind === "change" && got.push(m.type));
    await requested(104, gh.state.refs[REPO]!.main!);
    await app.get(RealtimeService).tick();
    off();
    expect(got).toContain("approval_pending");
  });
});
