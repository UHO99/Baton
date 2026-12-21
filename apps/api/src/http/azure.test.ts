/**
 * Azure DevOps 연동 QA (가짜 Azure DevOps, GitHub App 없이).
 * 연결(토큰 봉인·서비스 훅) → 브랜치 정책 → draft 브랜치 → 제출 push → 비교 → PR 서비스 훅·확인으로 티켓 상태 → clone → 키트 PR → 끊기.
 */
import "reflect-metadata";
import { fileURLToPath } from "node:url";
import { PGlite } from "@electric-sql/pglite";
import { NestFactory } from "@nestjs/core";
import { FastifyAdapter, type NestFastifyApplication } from "@nestjs/platform-fastify";
import { eq } from "drizzle-orm";
import { drizzle } from "drizzle-orm/pglite";
import { migrate } from "drizzle-orm/pglite/migrator";
import { afterAll, beforeAll, describe, expect, it } from "vitest";
import { readAuthConfig } from "../auth/config.js";
import type { Db } from "../db/client.js";
import { seedDemo } from "../db/demo-data.js";
import * as schema from "../db/schema.js";
import { AZ_ADMIN, AZ_CONTRIB, startMockAzure } from "../dev/mock-azure.js";
import { AzureService } from "../domain/azure.service.js";
import { normalizeAzureUrl, repoRef } from "../repo/azure-client.js";
import { azureHost } from "../repo/host.js";
import { BODY_LIMIT, buildAppModule, configureApp } from "./app.module.js";

const API = "https://api.test";
let app: NestFastifyApplication;
let db: Db;
let az: Awaited<ReturnType<typeof startMockAzure>>;
let P: string, LEAD: string, DEV: string, PLANNER: string;

async function call(user: string | null, method: string, url: string, body?: unknown, headers: Record<string, string> = {}) {
  const res = await app
    .getHttpAdapter()
    .getInstance()
    .inject({
      method: method as "GET",
      url,
      headers: { ...(user ? { "x-user-id": user } : {}), ...(body !== undefined ? { "content-type": "application/json" } : {}), ...headers },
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

const shop = () => az.state.repos.find((r) => r.name === "shop")!;
const fileAt = (branch: string, path: string) => {
  const f = az.state.commits[shop().branches[branch]!]!.files[path];
  return f ? Buffer.from(az.state.blobs[f.blob]!, "base64").toString() : undefined;
};
const ticket = async (title: string) => (await call(LEAD, "POST", `/projects/${P}/tickets`, { title })).json;
const getTicket = async (id: string) => (await call(LEAD, "GET", `/projects/${P}/tickets/${id}`)).json.ticket;
const b64 = (s: string) => Buffer.from(s).toString("base64");
const push = (branch: string, files: Record<string, string>) => fetch(`${az.url}/_mock/push`, { method: "POST", body: JSON.stringify({ branch, files }) });
const secret = () => az.state.hooks[0]?.headers.replace(/^X-CP-Token: /, "") ?? "";
/** Azure DevOps 서비스 훅이 보내는 것처럼 */
const hook = (eventType: string, resource: Record<string, unknown>, token = secret(), id?: string) =>
  call(null, "POST", "/azure/webhook", { id, eventType, publisherId: "tfs", resource: { repository: { id: shop().id, name: "shop", defaultBranch: "refs/heads/main" }, ...resource } }, { "x-cp-token": token });

beforeAll(async () => {
  az = await startMockAzure(0);
  const d = drizzle(new PGlite(), { schema });
  await migrate(d, { migrationsFolder: fileURLToPath(new URL("../../drizzle", import.meta.url)) });
  db = d as unknown as Db;
  const seeded = await seedDemo(db);
  P = seeded.project.id;
  [LEAD, DEV, PLANNER] = seeded.people.map((p) => p.id) as [string, string, string];
  app = await NestFactory.create<NestFastifyApplication>(
    buildAppModule(db, readAuthConfig({ CORS_ORIGINS: "http://web.test", API_PUBLIC_URL: API }), null),
    new FastifyAdapter({ bodyLimit: BODY_LIMIT }),
    { logger: false },
  );
  configureApp(app);
  await app.init();
  await app.getHttpAdapter().getInstance().ready();
});

afterAll(async () => {
  await app?.close();
  await az?.close();
});

describe("Azure DevOps 주소·저장소 칸", () => {
  it("조직 주소는 https 만(내 PC 시험 서버는 http 도), dev.azure.com 은 조직 이름까지", () => {
    expect(normalizeAzureUrl("https://dev.azure.com/contoso/")).toBe("https://dev.azure.com/contoso");
    expect(normalizeAzureUrl("https://tfs.example.co.kr/tfs/DefaultCollection/_apis")).toBe("https://tfs.example.co.kr/tfs/DefaultCollection");
    expect(() => normalizeAzureUrl("https://dev.azure.com")).toThrow("조직 이름");
    expect(() => normalizeAzureUrl("http://tfs.example.co.kr")).toThrow("https://");
    expect(() => normalizeAzureUrl("http://127.0.0.1:8080/x", { NODE_ENV: "production" })).toThrow("https://");
    expect(normalizeAzureUrl("http://tfs.example.co.kr/tfs", { AZURE_ALLOW_HTTP: "1" })).toBe("http://tfs.example.co.kr/tfs");
  });

  it("저장소는 프로젝트/저장소, 저장소 주소, 이름만(프로젝트와 같은 이름) 모두 받는다", () => {
    const base = "https://dev.azure.com/contoso";
    expect(repoRef(base, "Shop App/shop")).toEqual({ project: "Shop App", repo: "shop" });
    expect(repoRef(base, `${base}/Shop%20App/_git/shop?path=/README.md`)).toEqual({ project: "Shop App", repo: "shop" });
    expect(repoRef(base, "shop")).toEqual({ project: "shop", repo: "shop" });
    expect(() => repoRef(base, "https://other.example/x/_git/y")).toThrow("시작하지 않습니다");
    expect(() => repoRef(base, "a/b/c")).toThrow("프로젝트/저장소");
  });
});

describe("연결", () => {
  const link = (body: Record<string, string>, user = LEAD) => call(user, "POST", `/projects/${P}/azure/link`, { baseUrl: az.org, repo: "Shop App/shop", token: AZ_ADMIN, ...body });

  it("처음엔 연결이 없다. 팀장만 연결할 수 있다", async () => {
    expect((await call(LEAD, "GET", `/projects/${P}/azure`)).json).toEqual({ link: null });
    expect((await link({}, DEV)).status).toBe(403);
  });

  it("잘못된 토큰·없는 저장소·빈 저장소·http 주소는 이유를 알려 준다", async () => {
    expect((await link({ token: "azpat-wrong-token-0123456789" })).json.message).toContain("토큰을 받지 않습니다");
    expect((await link({ repo: "Shop App/nope" })).json.message).toContain("찾을 수 없습니다");
    expect((await link({ repo: "Shop App/empty" })).json.message).toContain("빈 저장소");
    expect((await link({ baseUrl: "http://tfs.example.co.kr/tfs" })).json.message).toContain("https://");
  });

  it("기여자 토큰이면 서비스 훅 없이 연결하고(1분마다 확인), 왜 그런지 알려 준다. 공백 있는 프로젝트 이름은 작업 폴더용 이름으로 바꾼다", async () => {
    const r = await link({ token: AZ_CONTRIB, repo: `${az.org}/Shop%20App/_git/shop` });
    expect(r.status).toBe(201);
    expect(r.json.link).toMatchObject({ project: "Shop App", repo: "shop", fullName: "Shop-App/shop", defaultBranch: "main", webhook: false, protected: false });
    expect(r.json.note).toContain("프로젝트 관리자");
    expect(az.state.hooks).toHaveLength(0);
  });

  it("관리자 토큰으로 다시 연결하면 push·PR 서비스 훅 3개를 만들고, 토큰은 응답·감사 로그·DB 에 그대로 남지 않는다", async () => {
    const r = await link({});
    expect(r.status).toBe(201);
    expect(r.json.link.webhook).toBe(true);
    expect(r.json.note).toBeNull();
    expect(az.state.hooks.map((h) => h.eventType).sort()).toEqual(["git.pullrequest.created", "git.pullrequest.updated", "git.push"]);
    expect(az.state.hooks.every((h) => h.url === `${API}/azure/webhook` && h.repository === shop().id && h.projectId === az.state.project.id)).toBe(true);
    expect(JSON.stringify(r.json)).not.toContain(AZ_ADMIN);
    const [row] = await db.select().from(schema.azureLinks).where(eq(schema.azureLinks.projectId, P));
    expect(row!.tokenSealed).not.toContain(AZ_ADMIN);
    expect(row!.hookSecretSealed).not.toContain(secret());
    const logs = await db.select().from(schema.auditLogs).where(eq(schema.auditLogs.action, "azure.link"));
    expect(logs.length).toBeGreaterThan(0);
    expect(JSON.stringify(logs)).not.toContain(AZ_ADMIN);
    expect(logs.at(-1)!.detail).toMatchObject({ repo: "Shop App/shop" });
    // 다시 연결해도 훅이 쌓이지 않는다
    await link({});
    expect(az.state.hooks).toHaveLength(3);
  });

  it("같은 저장소를 다른 프로젝트에 또 연결하지 못하고, GitLab·GitHub 저장소가 있는 프로젝트에도 연결하지 못한다", async () => {
    const other = await call(LEAD, "POST", `/projects/${P}/new-project`, { key: "AZX", name: "다른 프로젝트" });
    expect(other.status).toBe(201);
    const linkOther = () => call(LEAD, "POST", `/projects/${other.json.id}/azure/link`, { baseUrl: az.org, repo: "Shop App/shop", token: AZ_ADMIN });
    expect((await linkOther()).json.message).toContain("다른 프로젝트");
    const [op] = await db.select().from(schema.projects).where(eq(schema.projects.id, other.json.id));
    await db.insert(schema.repoLinks).values({ projectId: op!.id, orgId: op!.orgId, installationId: 1, repoId: 1, fullName: "o/r", defaultBranch: "main" });
    const r = await linkOther();
    expect(r.status).toBe(409);
    expect(r.json.message).toContain("GitHub");
    // 반대로 Azure DevOps 가 연결된 프로젝트에는 GitLab 을 연결하지 못한다
    const gl = await call(LEAD, "POST", `/projects/${P}/gitlab/link`, { baseUrl: "https://gitlab.com", project: "team/shop", token: "glpat-xxxxxxxxxxxx" });
    expect(gl.status).toBe(409);
    expect(gl.json.message).toContain("Azure DevOps");
  });
});

describe("기본 브랜치 보호 (브랜치 정책)", () => {
  const protect = (body: unknown) => call(LEAD, "POST", `/projects/${P}/azure/protect`, body);
  const NO = { admins: false, actions: false, deployKeys: false, users: [] };

  it("승인 2명: 최소 승인자 정책(필수)을 기본 브랜치에만 건다. 파이프라인 파일이 없으면 PR 검사는 안 건다고 알려 준다", async () => {
    const r = await protect({ approvals: 2, bypass: NO });
    expect(r.status).toBe(201);
    expect(r.json).toMatchObject({ protected: true, created: true });
    expect(r.json.note).toContain("azure-pipelines.yml");
    expect(az.state.policies).toEqual([
      expect.objectContaining({
        isEnabled: true,
        isBlocking: true,
        type: { id: "fa4e907d-c16b-4a4c-9dfa-4906e5d171dd" },
        settings: expect.objectContaining({ minimumApproverCount: 2, creatorVoteCounts: false, scope: [{ repositoryId: shop().id, refName: "refs/heads/main", matchKind: "exact" }] }),
      }),
    ]);
    expect((await call(LEAD, "GET", `/projects/${P}/azure`)).json.link.protected).toBe(true);
    expect((await call(LEAD, "GET", `/projects/${P}/azure/protect`)).json.settings).toEqual({ approvals: 2, bypass: NO, checks: false });
  });

  it("시작하기: Azure DevOps 저장소로 연결·보호를 마치면 끝난 것으로 세고, GitHub App·배포 승인(GitHub 만) 단계는 없다", async () => {
    const r = (await call(LEAD, "GET", `/projects/${P}/onboarding`)).json;
    const by = Object.fromEntries(r.items.map((i: any) => [i.id, i]));
    expect(by.github_app).toBeUndefined();
    expect(by.approval).toBeUndefined();
    expect(by.repo).toMatchObject({ done: true, card: "Azure DevOps 저장소" });
    expect(by.repo.detail).toMatch(/^Azure DevOps · /);
    expect(by.protection).toMatchObject({ done: true, card: "Azure DevOps 저장소" });
  });

  it("승인 0명이면 병합 방식 정책으로 PR 만 받게 하고, 예전 정책은 지운다. azure-pipelines.yml 이 있으면 파이프라인을 등록해 PR 검사로 건다", async () => {
    await push("main", { "azure-pipelines.yml": "# Control Plane 키트\ntrigger: none\n" });
    const r = await protect({ approvals: 0, bypass: NO });
    expect(r.json).toMatchObject({ created: false, note: null });
    expect(az.state.pipelines).toEqual([expect.objectContaining({ name: "shop - Control Plane 검사", folder: "\\Control Plane", path: "/azure-pipelines.yml", repoId: shop().id })]);
    expect(az.state.policies.map((p) => p.type.id).sort()).toEqual(["0609b952-1397-4640-95ec-e00a01b2c241", "fa4e907d-c16b-4a4c-9dfa-4916e5d171ab"]);
    expect(az.state.policies.find((p) => p.settings.buildDefinitionId)!.settings).toMatchObject({ buildDefinitionId: az.state.pipelines[0]!.id, queueOnSourceUpdateOnly: true });
    // 다시 걸어도 파이프라인은 하나
    await protect({ approvals: 1, bypass: NO });
    expect(az.state.pipelines).toHaveLength(1);
    expect(az.state.policies).toHaveLength(2);
    expect((await call(LEAD, "GET", `/projects/${P}/azure/protect`)).json.settings).toEqual({ approvals: 1, bypass: NO, checks: true });
  });

  it("예외(관리자·CI·사람)는 Azure DevOps 에서 고르지 못한다고 알려 준다. 기여자 토큰이면 권한이 모자라다고 하고 정책을 반쯤 남기지 않는다", async () => {
    const r = await protect({ approvals: 1, bypass: { ...NO, admins: true } });
    expect(r.status).toBe(400);
    expect(r.json.message).toContain("Bypass policies when pushing");
    const [row] = await db.select().from(schema.azureLinks).where(eq(schema.azureLinks.projectId, P));
    const { seal } = await import("../deploy/secrets.js");
    await db.update(schema.azureLinks).set({ tokenSealed: seal(AZ_CONTRIB) }).where(eq(schema.azureLinks.projectId, P));
    try {
      const before = az.state.policies.length;
      const d = await protect({ approvals: 2, bypass: NO });
      expect(d.status).toBe(403);
      expect(d.json.message).toContain("프로젝트 관리자");
      expect(az.state.policies).toHaveLength(before);
    } finally {
      await db.update(schema.azureLinks).set({ tokenSealed: row!.tokenSealed }).where(eq(schema.azureLinks.projectId, P));
    }
  });
});

describe("draft 브랜치 → 제출 → push", () => {
  let t: any;
  let branch: string;
  const head = () => shop().branches[branch]!;
  const submit = (changes: unknown[], baseSha = head(), user = PLANNER) =>
    call(user, "POST", `/projects/${P}/tickets/${t.id}/submissions`, { baseSha, message: "장바구니 문구", changes });

  beforeAll(async () => {
    t = await ticket("Azure 제출 흐름");
    await call(LEAD, "POST", `/projects/${P}/tickets/${t.id}/assign`, { assigneeId: PLANNER });
  });

  it("draft 브랜치를 Azure DevOps 에 만들고 그 브랜치 주소를 돌려준다", async () => {
    const r = await call(PLANNER, "POST", `/projects/${P}/tickets/${t.id}/branch`);
    expect(r.status).toBe(201);
    branch = r.json.branch;
    expect(branch).toMatch(/^draft\//);
    expect(r.json.url).toBe(`${az.org}/Shop%20App/_git/shop?version=GB${encodeURIComponent(branch)}`);
    expect(head()).toBe(shop().branches.main);
    expect((await call(PLANNER, "POST", `/projects/${P}/tickets/${t.id}/branch`)).json.created).toBe(false);
  });

  it("제출의 diff 는 Azure DevOps 원본과 비교해 만들고, 수락하면 push 하나로 올린다", async () => {
    const r = await submit([
      { path: "screens/cart.md", action: "modify", contentBase64: b64("장바구니 v2\n") },
      { path: "docs/새 문서.md", action: "add", contentBase64: b64("한글 경로\n") },
      { path: "README.md", action: "delete" },
    ]);
    expect(r.status).toBe(201);
    const files = (await call(LEAD, "GET", `/projects/${P}/tickets/${t.id}/submissions`)).json[0].files;
    expect(files.find((f: any) => f.path === "screens/cart.md").patch).toContain("+장바구니 v2");
    const acc = await call(DEV, "POST", `/projects/${P}/submissions/${r.json.id}/review`, { decision: "accept" });
    expect(acc.status).toBe(201);
    expect(acc.json.commitSha).toBe(head());
    expect(fileAt(branch, "screens/cart.md")).toBe("장바구니 v2\n");
    expect(fileAt(branch, "docs/새 문서.md")).toBe("한글 경로\n");
    expect(fileAt(branch, "README.md")).toBeUndefined();
    expect(az.state.commits[head()]!.message).toContain("장바구니 문구");
  });

  it("제출한 뒤 브랜치에 다른 커밋이 올라갔으면 덮어쓰지 않고 다시 동기화하라고 한다", async () => {
    const r = await submit([{ path: "screens/cart.md", action: "modify", contentBase64: b64("v3\n") }]);
    await push(branch, { "other.md": "dev\n" });
    const acc = await call(DEV, "POST", `/projects/${P}/submissions/${r.json.id}/review`, { decision: "accept" });
    expect(acc.status).toBe(409);
    expect(fileAt(branch, "screens/cart.md")).toBe("장바구니 v2\n");
  });

  it("main 과 비교해 뒤처진 커밋·겹치는 파일을 보여 주고, 따라잡기는 Azure DevOps 에서 하라고 안내한다", async () => {
    await push("main", { "screens/cart.md": "main 쪽 수정\n" });
    const r = await call(PLANNER, "GET", `/projects/${P}/tickets/${t.id}/branch-status`);
    expect(r.status).toBe(200);
    expect(r.json).toMatchObject({ mainFiles: ["screens/cart.md"], overlap: ["screens/cart.md"] });
    expect(r.json.behindBy).toBeGreaterThan(0);
    expect(r.json.aheadBy).toBeGreaterThan(0);
    expect((await call(PLANNER, "POST", `/projects/${P}/tickets/${t.id}/catch-up`)).json.message).toContain("Azure DevOps 에서는 아직");
  });
});

describe("PR → 티켓 상태 (서비스 훅)", () => {
  let t: any;
  let branch: string;
  const pr = (status: string, extra: Record<string, unknown> = {}) => ({
    pullRequestId: 7,
    status,
    isDraft: false,
    title: "장바구니",
    sourceRefName: `refs/heads/${branch}`,
    targetRefName: "refs/heads/main",
    creationDate: new Date().toISOString(),
    ...extra,
  });

  beforeAll(async () => {
    t = await ticket("PR 추적");
    await call(LEAD, "POST", `/projects/${P}/tickets/${t.id}/assign`, { assigneeId: DEV });
    branch = (await call(DEV, "POST", `/projects/${P}/tickets/${t.id}/branch`)).json.branch;
    // push 로 "진행 중"이 되는 경로 시험: 브랜치는 만들었지만 아직 할당됨인 티켓(이 변경 전에 만든 것)처럼 되돌린다
    await db.update(schema.tickets).set({ status: "assigned" }).where(eq(schema.tickets.id, t.id));
  });

  it("비밀 헤더가 틀리면 거부한다", async () => {
    expect((await hook("git.pullrequest.created", pr("active"), "wrong")).status).toBe(401);
    expect((await hook("git.pullrequest.created", pr("active"), "")).status).toBe(401);
  });

  it("push 하면 진행 중, draft PR 은 상태를 두고, draft 를 풀면 리뷰. 같은 이벤트가 두 번 와도 한 번만, 투표 같은 바뀜은 무시", async () => {
    const p = await hook("git.push", { refUpdates: [{ name: `refs/heads/${branch}`, oldObjectId: "a".repeat(40), newObjectId: "f".repeat(40) }], commits: [{}] });
    expect(p.json).toMatchObject({ handled: "pushed", status: "in_progress" });
    expect((await hook("git.pullrequest.created", pr("active", { isDraft: true }))).json).toMatchObject({ handled: "pr_draft_opened" });
    const r = await hook("git.pullrequest.updated", pr("active"), undefined, "ev-1");
    expect(r.json).toMatchObject({ handled: "pr_opened", status: "review" });
    expect((await hook("git.pullrequest.updated", pr("active"), undefined, "ev-1")).json).toEqual({ handled: "duplicate" });
    expect((await hook("git.pullrequest.updated", pr("active"))).json).toEqual({ handled: "ignored" });
    const tk = await getTicket(t.id);
    expect(tk).toMatchObject({ status: "review", prNumber: 7, prUrl: `${az.org}/Shop%20App/_git/shop/pullrequest/7` });
    const evs = await db.select().from(schema.ticketEvents).where(eq(schema.ticketEvents.ticketId, t.id));
    expect(evs.find((e) => e.type === "pr_opened")!.payload).toMatchObject({ via: "azure", number: 7 });
    expect((await call(LEAD, "GET", `/projects/${P}/azure`)).json.link.lastWebhookAt).not.toBeNull();
  });

  it("버리면(abandoned) 진행 중으로, 다시 열면 리뷰, 완료하면 완료와 머지 커밋", async () => {
    expect((await hook("git.pullrequest.updated", pr("abandoned"))).json.status).toBe("in_progress");
    expect((await hook("git.pullrequest.updated", pr("active"))).json.status).toBe("review");
    const m = await hook("git.pullrequest.updated", pr("completed", { lastMergeCommit: { commitId: "e".repeat(40) } }));
    expect(m.json).toMatchObject({ handled: "pr_merged", status: "done" });
    expect((await getTicket(t.id)).mergeSha).toBe("e".repeat(40));
  });

  it("감사 로그에 서비스 훅과 프로젝트가 남는다", async () => {
    const logs = await db.select().from(schema.auditLogs).where(eq(schema.auditLogs.action, "azure.webhook"));
    const done = logs.find((l) => (l.detail as any).webhookAction === "completed");
    expect(done).toMatchObject({ projectId: P, detail: expect.objectContaining({ pr: 7, repo: "shop", event: "git.pullrequest.updated" }) });
  });
});

describe("서비스 훅 없이 확인", () => {
  it("PR 을 열고 완료한 것을 Azure DevOps 에서 직접 확인해 티켓을 맞춘다. 배포 연결용 비교도 된다", async () => {
    const t = await ticket("확인으로 맞추기");
    await call(LEAD, "POST", `/projects/${P}/tickets/${t.id}/assign`, { assigneeId: DEV });
    const branch = (await call(DEV, "POST", `/projects/${P}/tickets/${t.id}/branch`)).json.branch;
    // push 로 "진행 중"이 되는 경로 시험: 브랜치는 만들었지만 아직 할당됨인 티켓(이 변경 전에 만든 것)처럼 되돌린다
    await db.update(schema.tickets).set({ status: "assigned" }).where(eq(schema.tickets.id, t.id));
    const svc = new AzureService(db, API);
    expect((await svc.pollWithoutWebhooks()).checked).toBe(0);
    await push(branch, { "a.md": "a\n" });
    expect((await svc.pollWithoutWebhooks({ force: true })).moved).toContainEqual(expect.objectContaining({ handled: "pushed", ticket: t.key }));
    const [row] = await db.select().from(schema.azureLinks).where(eq(schema.azureLinks.projectId, P));
    const opened = await azureHost(row!).openPull({ head: branch, base: "main", title: `${t.key} 작업`, body: "x".repeat(5000) });
    expect(shop().pulls.find((p) => p.pullRequestId === opened.number)!.description.length).toBeLessThanOrEqual(4000);
    expect((await svc.pollWithoutWebhooks({ force: true })).moved).toContainEqual(expect.objectContaining({ handled: "pr_opened", ticket: t.key }));
    await fetch(`${az.url}/_mock/complete`, { method: "POST", body: JSON.stringify({ id: opened.number }) });
    await svc.pollWithoutWebhooks({ force: true });
    const tk = await getTicket(t.id);
    expect(tk.status).toBe("done");
    expect(tk.mergeSha).toBe(shop().branches.main);
    await push("main", { "later.md": "x\n" });
    const host = azureHost(row!);
    expect((await host.compare(tk.mergeSha, shop().branches.main!)).behindBy).toBe(0);
    expect((await host.compare(shop().branches.main!, tk.mergeSha)).behindBy).toBeGreaterThan(0);
  });
});

describe("clone · 키트 · 끊기", () => {
  it("clone 은 토큰 없이 주소만 준다 (연결 토큰을 PC 로 내려보내지 않는다)", async () => {
    const a = await call(PLANNER, "POST", `/projects/${P}/github/read-token`);
    expect(a.status).toBe(201);
    expect(a.json).toMatchObject({ token: null, cloneUrl: expect.stringContaining("/_git/shop"), fullName: "Shop-App/shop" });
    expect(a.json.note).toContain("Git 로그인");
    expect(JSON.stringify(a.json)).not.toContain(AZ_ADMIN);
  });

  it("키트는 Azure DevOps PR 로 넣고, azure-pipelines.yml·PR 틀(.azuredevops)을 넣는다. CODEOWNERS·.github 는 넣지 않는다", async () => {
    // 보호 시험에서 넣은 가짜 azure-pipelines.yml 은 키트 표시가 있어 키트 판으로 바꾼다
    const st = await call(LEAD, "GET", `/projects/${P}/kit`);
    expect(st.status).toBe(200);
    expect(st.json).toMatchObject({ host: "azure", repo: "Shop-App/shop", pull: null });
    const paths = st.json.files.map((f: any) => f.path);
    expect(paths).toEqual(expect.arrayContaining(["azure-pipelines.yml", ".azuredevops/pull_request_template.md"]));
    expect(paths.some((p: string) => p.startsWith(".github/") || p.startsWith(".gitlab") || p.endsWith("CODEOWNERS"))).toBe(false);
    expect(st.json.modules.ci.label).toBe("Azure Pipelines");
    const r = await call(LEAD, "POST", `/projects/${P}/kit`, { modules: ["claude", "ci", "pr"] });
    expect(r.status).toBe(201);
    expect(r.json.message).toMatch(/^PR #\d+을 열었습니다/);
    const p = shop().pulls.find((x) => x.sourceRefName === "refs/heads/control-plane/claude-kit")!;
    expect(p).toMatchObject({ targetRefName: "refs/heads/main", status: "active" });
    expect(p.description).toContain("**Azure Pipelines**");
    expect(p.description).toContain("기본 브랜치 보호");
    expect(fileAt("control-plane/claude-kit", "azure-pipelines.yml")).toContain("trigger: none");
    expect(fileAt("control-plane/claude-kit", ".azuredevops/pull_request_template.md")).toBeDefined();
    expect((await call(LEAD, "GET", `/projects/${P}/kit`)).json.pull).toMatchObject({ number: p.pullRequestId });
  });

  it("DB 파이프라인: 파일 PR → 머지 → 다시 설치하면 파이프라인 등록·변수·비밀 변수. dev DB 주소는 어디에도 남기지 않는다", async () => {
    const DEV_DB = "postgres://ro:AzSecretPw@db.internal:5432/app";
    const FILE = ".azuredevops/control-plane-db.yml";
    const status = async () => (await call(LEAD, "GET", `/projects/${P}/db/pipeline`)).json;
    const install = async (body: Record<string, unknown>) => (await call(LEAD, "POST", `/projects/${P}/db/pipeline/install`, { apiUrl: "https://cp.example.test", ...body })).json;
    const ciTokens = () => db.select().from(schema.apiTokens).where(eq(schema.apiTokens.userId, LEAD)).then((r) => r.filter((t) => t.name.startsWith("ci-db") && !t.revokedAt));
    const step = (r: any, s: string) => r.steps.find((x: any) => x.step === s);

    expect(await status()).toMatchObject({ host: "azure", repo: "Shop-App/shop", workflow: "missing", pipeline: null, schedule: null });

    // 1) 처음: 파일만 PR 로. 파이프라인이 아직 없어 변수·토큰은 넣지 않고(토큰도 만들지 않는다), dev DB 주소는 다시 넣으라고
    const a = await install({ devDbUrl: DEV_DB });
    expect(step(a, "workflow")).toMatchObject({ ok: true, detail: expect.stringMatching(/^PR #\d+을 열었습니다/) });
    expect(step(a, "pipeline").detail).toContain("머지한 뒤");
    expect(step(a, "dev_db_url").detail).toContain("다시 넣어");
    expect(az.state.pipelines.some((p) => p.name === "shop - Control Plane DB")).toBe(false);
    expect(await ciTokens()).toHaveLength(0);
    const pr = shop().pulls.find((x) => x.sourceRefName === "refs/heads/control-plane/db-pipeline")!;
    const yml = fileAt("control-plane/db-pipeline", FILE)!;
    expect(yml).toContain('  - cron: "17 18 * * *"');
    expect(yml).toContain("    always: true");
    expect(yml).toContain("pool:\n  vmImage: ubuntu-latest\n");
    expect(yml).toContain("CPLANE_PROJECT : 프로젝트 키 (PRJ)");
    expect(yml).toMatch(/branches:\n {4}include:\n {6}- main\n/);
    expect(yml).toContain("          DEV_DB_URL: $(DEV_DB_URL)");
    expect(yml).not.toContain("__");

    // 2) 머지한 뒤 다시: 파이프라인을 \Control Plane 에 등록하고 변수·비밀 변수를 넣는다
    await fetch(`${az.url}/_mock/complete`, { method: "POST", body: JSON.stringify({ id: pr.pullRequestId }) });
    const mid = await status();
    expect(mid).toMatchObject({ workflow: "installed", pipeline: null });
    expect(mid.problems.join()).toContain("한 번 더");
    const b = await install({ devDbUrl: DEV_DB });
    expect(b.ok).toBe(true);
    expect(step(b, "pipeline").detail).toContain("등록했습니다");
    const pl = az.state.pipelines.find((p) => p.name === "shop - Control Plane DB")!;
    expect(pl).toMatchObject({ folder: "\\Control Plane", path: `/${FILE}` });
    expect(pl.variables).toMatchObject({
      CPLANE_API_URL: { value: "https://cp.example.test", isSecret: false },
      CPLANE_PROJECT: { value: "PRJ" },
      DEV_DB_URL: { value: DEV_DB, isSecret: true },
      CPLANE_TOKEN: { isSecret: true },
    });
    expect(pl.variables.CP_RUNNER).toBeUndefined();
    expect(await ciTokens()).toHaveLength(1);
    const token1 = pl.variables.CPLANE_TOKEN!.value;

    // 3) 주소 없이 다시: 비밀 변수는 그대로 (secretsSource 로 옛 값을 지킨다), 토큰도 그대로
    const c = await install({});
    expect(step(c, "ci_token").detail).toContain("이미 있습니다");
    expect(pl.variables.DEV_DB_URL!.value).toBe(DEV_DB);
    expect(pl.variables.CPLANE_TOKEN!.value).toBe(token1);
    const s = await status();
    expect(s).toMatchObject({
      workflow: "installed",
      pipeline: { id: pl.id, name: "shop - Control Plane DB", url: `${az.org}/Shop%20App/_build?definitionId=${pl.id}` },
      variables: { CPLANE_API_URL: "https://cp.example.test", CPLANE_PROJECT: "PRJ" },
      schedule: { cron: "17 18 * * *", active: true },
      runner: "",
      problems: [],
    });
    expect(s.secrets.sort()).toEqual(["CPLANE_TOKEN", "DEV_DB_URL"]);

    // 4) 자체 에이전트 풀로 바꾸면 파일 PR 이 다시 열리고, 토큰을 새로 만들면 예전 것은 폐기
    const d = await install({ runner: "dev-db", rotateToken: true });
    expect(step(d, "workflow").detail).toMatch(/^PR #\d+/);
    expect(fileAt("control-plane/db-pipeline", FILE)).toContain("pool:\n  name: dev-db\n");
    expect(pl.variables.CP_RUNNER).toMatchObject({ value: "dev-db" });
    expect(pl.variables.CPLANE_TOKEN!.value).not.toBe(token1);
    expect(await ciTokens()).toHaveLength(1);
    expect((await status())).toMatchObject({ workflow: "outdated", runner: "dev-db" });

    // dev DB 주소는 응답·감사 로그·Control Plane DB 어디에도 없다
    const dump = JSON.stringify([a, b, c, d, s, await db.select().from(schema.auditLogs), await db.select().from(schema.azureLinks)]);
    expect(dump).not.toContain("AzSecretPw");
    expect(dump).not.toContain(token1!);
  });

  it("DB 파이프라인: 기여자 토큰이면 파이프라인 등록에서 무엇이 모자란지 알려 준다", async () => {
    const [row] = await db.select().from(schema.azureLinks).where(eq(schema.azureLinks.projectId, P));
    const { seal } = await import("../deploy/secrets.js");
    const saved = az.state.pipelines.splice(0);
    await db.update(schema.azureLinks).set({ tokenSealed: seal(AZ_CONTRIB) }).where(eq(schema.azureLinks.projectId, P));
    try {
      const r = (await call(LEAD, "POST", `/projects/${P}/db/pipeline/install`, { apiUrl: "https://cp.example.test", runner: "" })).json;
      expect(r.steps.find((x: any) => x.step === "pipeline")).toMatchObject({ ok: false, detail: expect.stringContaining("Build (Read & execute)") });
    } finally {
      az.state.pipelines.push(...saved);
      await db.update(schema.azureLinks).set({ tokenSealed: row!.tokenSealed }).where(eq(schema.azureLinks.projectId, P));
    }
  });

  it("끊으면 서비스 훅을 지우고 연결을 없앤다", async () => {
    expect((await call(DEV, "DELETE", `/projects/${P}/azure`)).status).toBe(403);
    expect((await call(LEAD, "DELETE", `/projects/${P}/azure`)).status).toBe(200);
    expect(az.state.hooks).toHaveLength(0);
    expect((await call(LEAD, "GET", `/projects/${P}/azure`)).json).toEqual({ link: null });
  });
});
