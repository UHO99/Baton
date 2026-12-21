/**
 * Bitbucket Cloud 연동 QA (가짜 Bitbucket, GitHub App 없이).
 * 연결(토큰 봉인·웹훅) → 브랜치 제한 → draft 브랜치 → 제출 커밋 → 비교 → PR 웹훅·확인으로 티켓 상태 → clone → 키트 PR → 끊기.
 */
import "reflect-metadata";
import { createHmac } from "node:crypto";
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
import { BB_ADMIN, BB_API_TOKEN, BB_EMAIL, BB_WRITER, startMockBitbucket } from "../dev/mock-bitbucket.js";
import { BitbucketService } from "../domain/bitbucket.service.js";
import { bbRepoRef } from "../repo/bitbucket-client.js";
import { bitbucketHost } from "../repo/host.js";
import { BODY_LIMIT, buildAppModule, configureApp } from "./app.module.js";

const API = "https://api.test";
let app: NestFastifyApplication;
let db: Db;
let bb: Awaited<ReturnType<typeof startMockBitbucket>>;
let P: string, LEAD: string, DEV: string, PLANNER: string;
const prevApi = process.env.BITBUCKET_API_URL;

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

const shop = () => bb.state.repos.find((r) => r.slug === "shop")!;
const fileOf = (branch: string, path: string) => bb.state.commits[shop().branches[branch]!]!.files[path];
const fileAt = (branch: string, path: string) => fileOf(branch, path)?.text.toString();
const ticket = async (title: string) => (await call(LEAD, "POST", `/projects/${P}/tickets`, { title })).json;
const getTicket = async (id: string) => (await call(LEAD, "GET", `/projects/${P}/tickets/${id}`)).json.ticket;
const b64 = (s: string) => Buffer.from(s).toString("base64");
const push = (branch: string, files: Record<string, string | null>) => fetch(`${bb.url}/_mock/push`, { method: "POST", body: JSON.stringify({ branch, files }) });
/** Bitbucket 이 보내는 것처럼: 받은 바이트 그대로 HMAC-SHA256 */
const hook = (event: string, payload: Record<string, unknown>, opts: { secret?: string; id?: string; raw?: string } = {}) => {
  const raw = opts.raw ?? JSON.stringify({ repository: { uuid: shop().uuid, full_name: "acme/shop" }, ...payload });
  const sig = createHmac("sha256", opts.secret ?? bb.state.hooks[0]?.secret ?? "").update(raw).digest("hex");
  return call(null, "POST", "/bitbucket/webhook", raw, { "content-type": "application/json", "x-event-key": event, "x-hub-signature": `sha256=${sig}`, ...(opts.id ? { "x-request-uuid": opts.id } : {}) });
};

beforeAll(async () => {
  bb = await startMockBitbucket(0);
  process.env.BITBUCKET_API_URL = bb.api;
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
  await bb?.close();
  if (prevApi === undefined) delete process.env.BITBUCKET_API_URL;
  else process.env.BITBUCKET_API_URL = prevApi;
});

describe("Bitbucket 저장소 칸", () => {
  it("워크스페이스/저장소, 저장소 주소(꼬리·.git 은 버림), ssh 주소를 받고 다른 곳 주소는 받지 않는다", () => {
    expect(bbRepoRef("acme/Shop")).toEqual({ workspace: "acme", slug: "shop" });
    expect(bbRepoRef("https://bitbucket.org/acme/shop/src/main/README.md?at=main")).toEqual({ workspace: "acme", slug: "shop" });
    expect(bbRepoRef("https://lead@bitbucket.org/acme/shop.git")).toEqual({ workspace: "acme", slug: "shop" });
    expect(bbRepoRef("git@bitbucket.org:acme/shop.git")).toEqual({ workspace: "acme", slug: "shop" });
    expect(() => bbRepoRef("https://github.com/acme/shop")).toThrow("bitbucket.org");
    expect(() => bbRepoRef("shop")).toThrow("워크스페이스/저장소");
  });
});

describe("연결", () => {
  const link = (body: Record<string, string>, user = LEAD) => call(user, "POST", `/projects/${P}/bitbucket/link`, { repo: "acme/shop", token: BB_ADMIN, ...body });

  it("처음엔 연결이 없다. 팀장만 연결할 수 있다", async () => {
    expect((await call(LEAD, "GET", `/projects/${P}/bitbucket`)).json).toEqual({ link: null });
    expect((await link({}, DEV)).status).toBe(403);
  });

  it("잘못된 토큰·없는 저장소·빈 저장소·다른 곳 주소는 이유를 알려 준다", async () => {
    expect((await link({ token: "bbat-wrong-token-0123456789" })).json.message).toContain("토큰을 받지 않습니다");
    expect((await link({ token: BB_API_TOKEN })).json.message).toContain("이메일도 넣었는지");
    expect((await link({ repo: "acme/nope" })).json.message).toContain("찾을 수 없습니다");
    expect((await link({ repo: "acme/empty" })).json.message).toContain("빈 저장소");
    expect((await link({ repo: "https://gitlab.com/acme/shop" })).json.message).toContain("bitbucket.org");
    expect((await link({ email: "not-an-email" })).json.message).toContain("이메일");
  });

  it("쓰기만 되는 토큰이면 웹훅 없이 연결하고(1분마다 확인), 왜 그런지 알려 준다", async () => {
    const r = await link({ token: BB_WRITER, repo: "https://bitbucket.org/acme/shop/src/main/" });
    expect(r.status).toBe(201);
    expect(r.json.link).toMatchObject({ fullName: "acme/shop", defaultBranch: "main", tokenKind: "access", webhook: false, protected: false });
    expect(r.json.note).toContain("웹훅 권한");
    expect(bb.state.hooks).toHaveLength(0);
  });

  it("Atlassian API 토큰(이메일+토큰)으로 다시 연결하면 push·PR 웹훅을 비밀과 함께 만들고, 토큰·이메일은 응답·감사 로그·DB 에 그대로 남지 않는다", async () => {
    const r = await link({ token: BB_API_TOKEN, email: BB_EMAIL });
    expect(r.status).toBe(201);
    expect(r.json.link).toMatchObject({ webhook: true, tokenKind: "api" });
    expect(r.json.note).toBeNull();
    expect(bb.state.hooks).toEqual([
      expect.objectContaining({ url: `${API}/bitbucket/webhook`, repo: shop().uuid, events: ["repo:push", "pullrequest:created", "pullrequest:updated", "pullrequest:fulfilled", "pullrequest:rejected"] }),
    ]);
    expect(bb.state.hooks[0]!.secret.length).toBeGreaterThan(20);
    expect(JSON.stringify(r.json)).not.toContain(BB_API_TOKEN);
    expect(JSON.stringify(r.json)).not.toContain(BB_EMAIL);
    const [row] = await db.select().from(schema.bitbucketLinks).where(eq(schema.bitbucketLinks.projectId, P));
    expect(row!.tokenSealed).not.toContain(BB_API_TOKEN);
    expect(row!.emailSealed).not.toContain(BB_EMAIL);
    expect(row!.hookSecretSealed).not.toContain(bb.state.hooks[0]!.secret);
    // clone 주소에서 사용자 이름은 뺀다
    expect(row!.cloneUrl).toBe("https://bitbucket.org/acme/shop.git");
    const logs = await db.select().from(schema.auditLogs).where(eq(schema.auditLogs.action, "bitbucket.link"));
    expect(logs.length).toBeGreaterThan(0);
    expect(JSON.stringify(logs)).not.toContain(BB_API_TOKEN);
    expect(JSON.stringify(logs)).not.toContain(BB_EMAIL);
    expect(logs.at(-1)!.detail).toMatchObject({ repo: "acme/shop" });
    // 액세스 토큰으로 다시 연결해도 훅이 쌓이지 않는다
    await link({});
    expect(bb.state.hooks).toHaveLength(1);
  });

  it("같은 저장소를 다른 프로젝트에 또 연결하지 못하고, 다른 저장소가 있는 프로젝트와 서로 막는다", async () => {
    const other = await call(LEAD, "POST", `/projects/${P}/new-project`, { key: "BBX", name: "다른 프로젝트" });
    expect(other.status).toBe(201);
    const linkOther = () => call(LEAD, "POST", `/projects/${other.json.id}/bitbucket/link`, { repo: "acme/shop", token: BB_ADMIN });
    expect((await linkOther()).json.message).toContain("다른 프로젝트");
    const [op] = await db.select().from(schema.projects).where(eq(schema.projects.id, other.json.id));
    await db.insert(schema.repoLinks).values({ projectId: op!.id, orgId: op!.orgId, installationId: 1, repoId: 1, fullName: "o/r", defaultBranch: "main" });
    const r = await linkOther();
    expect(r.status).toBe(409);
    expect(r.json.message).toContain("GitHub");
    // 반대로 Bitbucket 이 연결된 프로젝트에는 GitLab·Azure DevOps 를 연결하지 못한다
    const gl = await call(LEAD, "POST", `/projects/${P}/gitlab/link`, { baseUrl: "https://gitlab.com", project: "team/shop", token: "glpat-xxxxxxxxxxxx" });
    expect(gl.status).toBe(409);
    expect(gl.json.message).toContain("Bitbucket");
    const az = await call(LEAD, "POST", `/projects/${P}/azure/link`, { baseUrl: "https://dev.azure.com/contoso", repo: "p/r", token: "azpat-xxxxxxxxxxxxxxxxxxxx" });
    expect(az.status).toBe(409);
    expect(az.json.message).toContain("Bitbucket");
  });
});

describe("기본 브랜치 보호 (브랜치 제한)", () => {
  const protect = (body: unknown) => call(LEAD, "POST", `/projects/${P}/bitbucket/protect`, body);
  const NO = { admins: false, actions: false, deployKeys: false, users: [] };
  const kinds = () => bb.state.restrictions.map((x) => `${x.kind}:${x.pattern}${x.value ? `=${x.value}` : ""}`).sort();

  it("승인 2명: 직접 push·강제 push·삭제 금지와 승인 수를 기본 브랜치에만 건다. 파이프라인 파일이 없으면 빌드 조건은 안 건다고 알려 준다", async () => {
    const r = await protect({ approvals: 2, bypass: NO });
    expect(r.status).toBe(201);
    expect(r.json).toMatchObject({ protected: true, created: true });
    expect(r.json.note).toContain("bitbucket-pipelines.yml");
    expect(r.json.note).toContain("Premium");
    expect(kinds()).toEqual(["delete:main", "force:main", "push:main", "require_approvals_to_merge:main=2"]);
    expect(bb.state.restrictions.find((x) => x.kind === "push")).toMatchObject({ users: [], groups: [], branch_match_kind: "glob" });
    expect((await call(LEAD, "GET", `/projects/${P}/bitbucket`)).json.link.protected).toBe(true);
    expect((await call(LEAD, "GET", `/projects/${P}/bitbucket/protect`)).json.settings).toEqual({ approvals: 2, bypass: NO, checks: false });
  });

  it("시작하기: Bitbucket 저장소로 연결·보호를 마치면 끝난 것으로 세고, GitHub App·배포 승인(GitHub 만) 단계는 없다", async () => {
    const r = (await call(LEAD, "GET", `/projects/${P}/onboarding`)).json;
    const by = Object.fromEntries(r.items.map((i: any) => [i.id, i]));
    expect(by.github_app).toBeUndefined();
    expect(by.approval).toBeUndefined();
    expect(by.repo).toMatchObject({ done: true, card: "Bitbucket 저장소" });
    expect(by.repo.detail).toMatch(/^Bitbucket · /);
    expect(by.protection).toMatchObject({ done: true, card: "Bitbucket 저장소" });
  });

  it("승인 0명이면 승인 조건을 지우고, bitbucket-pipelines.yml 이 있으면 빌드 통과 조건을 건다. 남이 넣은 push 예외 사용자는 그대로 둔다", async () => {
    bb.state.restrictions.find((x) => x.kind === "push")!.users = [{ uuid: "{deploy-bot}" }];
    await push("main", { "bitbucket-pipelines.yml": "# Control Plane 키트\npipelines: {}\n" });
    const r = await protect({ approvals: 0, bypass: NO });
    expect(r.json).toMatchObject({ created: false });
    expect(kinds()).toEqual(["delete:main", "force:main", "push:main", "require_passing_builds_to_merge:main=1"]);
    expect(bb.state.restrictions.find((x) => x.kind === "push")!.users).toEqual([{ uuid: "{deploy-bot}" }]);
    // 다시 걸어도 같은 종류는 하나
    await protect({ approvals: 1, bypass: NO });
    expect(bb.state.restrictions).toHaveLength(5);
    expect((await call(LEAD, "GET", `/projects/${P}/bitbucket/protect`)).json.settings).toEqual({ approvals: 1, bypass: NO, checks: true });
  });

  it("예외는 Bitbucket 에서 직접 고르라고 알려 준다. 쓰기만 되는 토큰이면 권한이 모자라다고 하고 제한을 반쯤 남기지 않는다", async () => {
    const r = await protect({ approvals: 1, bypass: { ...NO, admins: true } });
    expect(r.status).toBe(400);
    expect(r.json.message).toContain("브랜치 제한");
    const [row] = await db.select().from(schema.bitbucketLinks).where(eq(schema.bitbucketLinks.projectId, P));
    const { seal } = await import("../deploy/secrets.js");
    await db.update(schema.bitbucketLinks).set({ tokenSealed: seal(BB_WRITER) }).where(eq(schema.bitbucketLinks.projectId, P));
    try {
      const before = JSON.stringify(bb.state.restrictions);
      const d = await protect({ approvals: 2, bypass: NO });
      expect(d.status).toBe(403);
      expect(d.json.message).toContain("Bitbucket이 거부했습니다");
      expect(JSON.stringify(bb.state.restrictions)).toBe(before);
    } finally {
      await db.update(schema.bitbucketLinks).set({ tokenSealed: row!.tokenSealed }).where(eq(schema.bitbucketLinks.projectId, P));
    }
  });
});

describe("draft 브랜치 → 제출 → 커밋", () => {
  let t: any;
  let branch: string;
  const head = () => shop().branches[branch]!;
  const submit = (changes: unknown[], baseSha = head(), user = PLANNER) =>
    call(user, "POST", `/projects/${P}/tickets/${t.id}/submissions`, { baseSha, message: "장바구니 문구", changes });

  beforeAll(async () => {
    t = await ticket("Bitbucket 제출 흐름");
    await call(LEAD, "POST", `/projects/${P}/tickets/${t.id}/assign`, { assigneeId: PLANNER });
  });

  it("draft 브랜치를 Bitbucket 에 만들고 그 브랜치 주소를 돌려준다", async () => {
    const r = await call(PLANNER, "POST", `/projects/${P}/tickets/${t.id}/branch`);
    expect(r.status).toBe(201);
    branch = r.json.branch;
    expect(branch).toMatch(/^draft\//);
    expect(r.json.url).toBe(`${bb.url}/web/acme/shop/src/${encodeURIComponent(branch)}`);
    expect(head()).toBe(shop().branches.main);
    expect((await call(PLANNER, "POST", `/projects/${P}/tickets/${t.id}/branch`)).json.created).toBe(false);
  });

  it("제출의 diff 는 Bitbucket 원본(여러 쪽 목록)과 비교해 만들고, 수락하면 커밋 하나로 올린다. 실행 권한은 그대로", async () => {
    const r = await submit([
      { path: "screens/cart.md", action: "modify", contentBase64: b64("장바구니 v2\n") },
      { path: "docs/새 문서.md", action: "add", contentBase64: b64("한글 경로\n") },
      { path: "scripts/run.sh", action: "modify", contentBase64: b64("#!/bin/sh\necho bye\n") },
      { path: "README.md", action: "delete" },
    ]);
    expect(r.status).toBe(201);
    const files = (await call(LEAD, "GET", `/projects/${P}/tickets/${t.id}/submissions`)).json[0].files;
    expect(files.find((f: any) => f.path === "screens/cart.md").patch).toContain("+장바구니 v2");
    const before = head();
    const acc = await call(DEV, "POST", `/projects/${P}/submissions/${r.json.id}/review`, { decision: "accept" });
    expect(acc.status).toBe(201);
    expect(acc.json.commitSha).toBe(head());
    expect(bb.state.commits[head()]!.parents).toEqual([before]);
    expect(fileAt(branch, "screens/cart.md")).toBe("장바구니 v2\n");
    expect(fileAt(branch, "docs/새 문서.md")).toBe("한글 경로\n");
    expect(fileOf(branch, "scripts/run.sh")).toMatchObject({ attr: "executable" });
    expect(fileAt(branch, "README.md")).toBeUndefined();
    expect(bb.state.commits[head()]!.message).toContain("장바구니 문구");
    expect(bb.state.commits[head()]!.author).toMatch(/^.+ <.+@.+>$/);
  });

  it("제출한 뒤 브랜치에 다른 커밋이 올라갔으면 덮어쓰지 않고 다시 동기화하라고 한다", async () => {
    const r = await submit([{ path: "screens/cart.md", action: "modify", contentBase64: b64("v3\n") }]);
    await push(branch, { "other.md": "dev\n" });
    const acc = await call(DEV, "POST", `/projects/${P}/submissions/${r.json.id}/review`, { decision: "accept" });
    expect(acc.status).toBe(409);
    expect(fileAt(branch, "screens/cart.md")).toBe("장바구니 v2\n");
  });

  it("main 과 비교해 뒤처진 커밋·겹치는 파일을 보여 주고, 따라잡기는 Bitbucket 에서 하라고 안내한다", async () => {
    await push("main", { "screens/cart.md": "main 쪽 수정\n" });
    const r = await call(PLANNER, "GET", `/projects/${P}/tickets/${t.id}/branch-status`);
    expect(r.status).toBe(200);
    expect(r.json).toMatchObject({ mainFiles: expect.arrayContaining(["screens/cart.md"]), overlap: ["screens/cart.md"] });
    expect(r.json.behindBy).toBeGreaterThan(0);
    expect(r.json.aheadBy).toBe(2);
    expect((await call(PLANNER, "POST", `/projects/${P}/tickets/${t.id}/catch-up`)).json.message).toContain("Bitbucket 에서는 아직");
  });
});

describe("PR → 티켓 상태 (웹훅)", () => {
  let t: any;
  let branch: string;
  const pr = (state: string, extra: Record<string, unknown> = {}) => ({
    pullrequest: {
      id: 7,
      state,
      draft: false,
      title: "장바구니",
      source: { branch: { name: branch } },
      destination: { branch: { name: "main" } },
      links: { html: { href: `https://bitbucket.org/acme/shop/pull-requests/7` } },
      created_on: new Date().toISOString(),
      ...extra,
    },
  });

  beforeAll(async () => {
    t = await ticket("PR 추적");
    await call(LEAD, "POST", `/projects/${P}/tickets/${t.id}/assign`, { assigneeId: DEV });
    branch = (await call(DEV, "POST", `/projects/${P}/tickets/${t.id}/branch`)).json.branch;
    // push 로 "진행 중"이 되는 경로 시험: 브랜치는 만들었지만 아직 할당됨인 티켓(이 변경 전에 만든 것)처럼 되돌린다
    await db.update(schema.tickets).set({ status: "assigned" }).where(eq(schema.tickets.id, t.id));
  });

  it("서명이 틀리거나 없거나, 서명한 뒤 본문을 바꾸면 거부한다", async () => {
    expect((await hook("pullrequest:created", pr("OPEN"), { secret: "wrong" })).status).toBe(401);
    const raw = JSON.stringify({ repository: { uuid: shop().uuid }, ...pr("OPEN") });
    const sig = createHmac("sha256", bb.state.hooks[0]!.secret).update(raw).digest("hex");
    const tampered = await call(null, "POST", "/bitbucket/webhook", raw.replace("장바구니", "바뀐 제목"), { "content-type": "application/json", "x-event-key": "pullrequest:created", "x-hub-signature": `sha256=${sig}` });
    expect(tampered.status).toBe(401);
    expect((await call(null, "POST", "/bitbucket/webhook", raw, { "content-type": "application/json", "x-event-key": "pullrequest:created" })).status).toBe(401);
  });

  it("push 하면 진행 중, draft PR 은 상태를 두고, draft 를 풀면 리뷰. 같은 배달이 두 번 와도 한 번만, 제목 바뀜 같은 것은 무시", async () => {
    const p = await hook("repo:push", { push: { changes: [{ new: { type: "branch", name: branch, target: { hash: "f".repeat(40) } }, old: { type: "branch", name: branch }, commits: [{}] }] } });
    expect(p.json).toMatchObject({ handled: "pushed", status: "in_progress" });
    expect((await hook("pullrequest:created", pr("OPEN", { draft: true }))).json).toMatchObject({ handled: "pr_draft_opened" });
    expect((await hook("pullrequest:updated", pr("OPEN", { draft: true }))).json).toEqual({ handled: "ignored" });
    const r = await hook("pullrequest:updated", pr("OPEN"), { id: "ev-1" });
    expect(r.json).toMatchObject({ handled: "pr_opened", status: "review" });
    expect((await hook("pullrequest:updated", pr("OPEN"), { id: "ev-1" })).json).toEqual({ handled: "duplicate" });
    expect((await hook("pullrequest:updated", pr("OPEN"))).json).toEqual({ handled: "ignored" });
    const tk = await getTicket(t.id);
    expect(tk).toMatchObject({ status: "review", prNumber: 7, prUrl: "https://bitbucket.org/acme/shop/pull-requests/7" });
    const evs = await db.select().from(schema.ticketEvents).where(eq(schema.ticketEvents.ticketId, t.id));
    expect(evs.find((e) => e.type === "pr_opened")!.payload).toMatchObject({ via: "bitbucket", number: 7 });
    expect((await call(LEAD, "GET", `/projects/${P}/bitbucket`)).json.link.lastWebhookAt).not.toBeNull();
  });

  it("거절하면(declined) 진행 중으로, 다시 열면 리뷰, 머지하면 완료와 머지 커밋(짧은 해시는 늘린다)", async () => {
    expect((await hook("pullrequest:rejected", pr("DECLINED"))).json.status).toBe("in_progress");
    expect((await hook("pullrequest:updated", pr("OPEN"))).json.status).toBe("review");
    const full = shop().branches.main!;
    const m = await hook("pullrequest:fulfilled", pr("MERGED", { merge_commit: { hash: full.slice(0, 12) } }));
    expect(m.json).toMatchObject({ handled: "pr_merged", status: "done" });
    expect((await getTicket(t.id)).mergeSha).toBe(full);
  });

  it("감사 로그에 웹훅과 프로젝트가 남는다", async () => {
    const logs = await db.select().from(schema.auditLogs).where(eq(schema.auditLogs.action, "bitbucket.webhook"));
    const done = logs.find((l) => (l.detail as any).webhookAction === "fulfilled");
    expect(done).toMatchObject({ projectId: P, detail: expect.objectContaining({ pr: 7, repo: "acme/shop", event: "pullrequest:fulfilled" }) });
    expect(logs.find((l) => (l.detail as any).event === "repo:push")!.detail).toMatchObject({ ref: `refs/heads/${branch}` });
  });
});

describe("웹훅 없이 확인", () => {
  it("PR 을 열고 머지한 것을 Bitbucket 에서 직접 확인해 티켓을 맞춘다. 배포 연결용 비교도 된다", async () => {
    const t = await ticket("확인으로 맞추기");
    await call(LEAD, "POST", `/projects/${P}/tickets/${t.id}/assign`, { assigneeId: DEV });
    const branch = (await call(DEV, "POST", `/projects/${P}/tickets/${t.id}/branch`)).json.branch;
    // push 로 "진행 중"이 되는 경로 시험: 브랜치는 만들었지만 아직 할당됨인 티켓(이 변경 전에 만든 것)처럼 되돌린다
    await db.update(schema.tickets).set({ status: "assigned" }).where(eq(schema.tickets.id, t.id));
    const svc = new BitbucketService(db, API);
    expect((await svc.pollWithoutWebhooks()).checked).toBe(0);
    await push(branch, { "a.md": "a\n" });
    expect((await svc.pollWithoutWebhooks({ force: true })).moved).toContainEqual(expect.objectContaining({ handled: "pushed", ticket: t.key }));
    const [row] = await db.select().from(schema.bitbucketLinks).where(eq(schema.bitbucketLinks.projectId, P));
    const opened = await bitbucketHost(row!).openPull({ head: branch, base: "main", title: `${t.key} 작업`, body: "본문" });
    expect(opened.url).toBe(`${bb.url}/web/acme/shop/pull-requests/${opened.number}`);
    expect((await bitbucketHost(row!).findPull(branch, "main"))?.number).toBe(opened.number);
    expect((await svc.pollWithoutWebhooks({ force: true })).moved).toContainEqual(expect.objectContaining({ handled: "pr_opened", ticket: t.key }));
    await fetch(`${bb.url}/_mock/merge`, { method: "POST", body: JSON.stringify({ id: opened.number }) });
    await svc.pollWithoutWebhooks({ force: true });
    const tk = await getTicket(t.id);
    expect(tk.status).toBe("done");
    expect(tk.mergeSha).toBe(shop().branches.main);
    await push("main", { "later.md": "x\n" });
    const host = bitbucketHost(row!);
    expect((await host.compare(tk.mergeSha, shop().branches.main!)).behindBy).toBe(0);
    expect((await host.compare(shop().branches.main!, tk.mergeSha)).behindBy).toBeGreaterThan(0);
  });
});

describe("clone · 키트 · 끊기", () => {
  it("clone 은 토큰 없이 주소만 준다 (연결 토큰을 PC 로 내려보내지 않는다)", async () => {
    const a = await call(PLANNER, "POST", `/projects/${P}/github/read-token`);
    expect(a.status).toBe(201);
    expect(a.json).toMatchObject({ token: null, cloneUrl: "https://bitbucket.org/acme/shop.git", fullName: "acme/shop" });
    expect(a.json.note).toContain("Git 로그인");
    expect(JSON.stringify(a.json)).not.toContain(BB_ADMIN);
  });

  it("키트는 Bitbucket PR 로 넣고 bitbucket-pipelines.yml 을 넣는다. PR 틀·CODEOWNERS·.github 는 넣지 않는다", async () => {
    const st = await call(LEAD, "GET", `/projects/${P}/kit`);
    expect(st.status).toBe(200);
    expect(st.json).toMatchObject({ host: "bitbucket", repo: "acme/shop", pull: null });
    const paths = st.json.files.map((f: any) => f.path);
    expect(paths).toContain("bitbucket-pipelines.yml");
    expect(paths.some((p: string) => p.startsWith(".github/") || p.startsWith(".gitlab") || p.startsWith(".azuredevops") || p.endsWith("CODEOWNERS"))).toBe(false);
    expect(st.json.modules.ci.label).toBe("Bitbucket Pipelines");
    const r = await call(LEAD, "POST", `/projects/${P}/kit`, { modules: ["claude", "githooks", "ci"] });
    expect(r.status).toBe(201);
    expect(r.json.message).toMatch(/^PR #\d+을 열었습니다/);
    const p = shop().pulls.find((x) => x.source === "control-plane/claude-kit")!;
    expect(p).toMatchObject({ destination: "main", state: "OPEN" });
    expect(p.description).toContain("**Bitbucket Pipelines**");
    expect(p.description).toContain("Pipelines 를 켜야");
    expect(fileAt("control-plane/claude-kit", "bitbucket-pipelines.yml")).toContain("pull-requests:");
    expect(fileOf("control-plane/claude-kit", ".githooks/pre-push")).toMatchObject({ attr: "executable" });
    expect((await call(LEAD, "GET", `/projects/${P}/kit`)).json.pull).toMatchObject({ number: p.id });
  });

  it("DB 파이프라인: 키트 파일에 묶음 PR → 머지 → 다시 설치하면 Pipelines 켜기·일정. 변수는 Secured, dev DB 주소는 어디에도 남기지 않는다", async () => {
    const DEV_DB = "postgres://ro:BbSecretPw@db.internal:5432/app";
    const FILE = "bitbucket-pipelines.yml";
    const status = async () => (await call(LEAD, "GET", `/projects/${P}/db/pipeline`)).json;
    const install = async (body: Record<string, unknown>) => (await call(LEAD, "POST", `/projects/${P}/db/pipeline/install`, { apiUrl: "https://cp.example.test", ...body })).json;
    const step = (r: any, s: string) => r.steps.find((x: any) => x.step === s);
    const merge = (source: string) => fetch(`${bb.url}/_mock/merge`, { method: "POST", body: JSON.stringify({ id: shop().pulls.find((x) => x.source === source && x.state === "OPEN")!.id }) });
    const varOf = (k: string) => bb.state.variables.find((v) => v.key === k);

    // 키트 PR 을 머지해 기본 브랜치에 키트의 bitbucket-pipelines.yml 이 있게 한다
    await merge("control-plane/claude-kit");
    expect(await status()).toMatchObject({ host: "bitbucket", repo: "acme/shop", workflow: "missing", schedule: null, runner: "" });

    // 1) 처음: 변수·Secured 변수, 묶음은 PR 로. 일정은 머지 뒤
    const a = await install({ devDbUrl: DEV_DB });
    expect(step(a, "variables")).toMatchObject({ ok: true });
    expect(step(a, "dev_db_url")).toMatchObject({ ok: true, detail: expect.stringContaining("Secured") });
    expect(step(a, "ci_token")).toMatchObject({ ok: true });
    expect(step(a, "workflow").detail).toMatch(/^PR #\d+을 열었습니다/);
    expect(step(a, "schedule")).toMatchObject({ ok: true, pending: true });
    expect(a.ok).toBe(true);
    expect(varOf("CPLANE_API_URL")).toMatchObject({ value: "https://cp.example.test", secured: false });
    expect(varOf("CPLANE_PROJECT")).toMatchObject({ secured: false });
    expect(varOf("DEV_DB_URL")).toMatchObject({ value: DEV_DB, secured: true });
    expect(varOf("CPLANE_TOKEN")).toMatchObject({ secured: true });
    expect(bb.state.schedules).toHaveLength(0);
    const yml = fileAt("control-plane/db-pipeline", FILE)!;
    // 키트의 PR 검사는 그대로 두고 pipelines: 아래에 묶음을 붙인다
    expect(yml).toContain("  pull-requests:\n    '**':");
    expect(yml).toContain("  custom:\n    control-plane-db:\n      - step: &cp-db\n");
    expect(yml).toContain('  branches:\n    "main":\n      - step:\n          <<: *cp-db\n');
    expect(yml).not.toContain("runs-on");
    expect(yml).not.toContain("__");
    expect(JSON.stringify(a)).not.toContain("BbSecretPw");
    expect(JSON.stringify(await status())).not.toContain("BbSecretPw");
    const logs = await db.select().from(schema.auditLogs);
    expect(JSON.stringify(logs)).not.toContain("BbSecretPw");

    // 2) 머지한 뒤: 묶음은 있는데 일정이 없다고 알려 주고, 다시 설치하면 Pipelines 를 켜고 일정을 만든다 (토큰은 그대로)
    await merge("control-plane/db-pipeline");
    const s1 = await status();
    expect(s1).toMatchObject({ workflow: "installed", secrets: expect.arrayContaining(["CPLANE_TOKEN", "DEV_DB_URL"]), variables: { CPLANE_API_URL: "https://cp.example.test" } });
    expect(s1.problems.join(" ")).toContain("Pipelines 가 꺼져");
    const tokenBefore = varOf("CPLANE_TOKEN")!.value;
    const b = await install({});
    expect(b.ok).toBe(true);
    expect(step(b, "schedule").detail).toContain("Pipelines 를 켰습니다");
    expect(step(b, "workflow").detail).toContain("이미");
    expect(step(b, "ci_token").detail).toContain("이미 있습니다");
    expect(varOf("CPLANE_TOKEN")!.value).toBe(tokenBefore);
    expect(bb.state.pipelinesEnabled).toBe(true);
    expect(bb.state.schedules).toEqual([
      expect.objectContaining({ enabled: true, cron_pattern: "0 17 18 * * ? *", target: expect.objectContaining({ ref_name: "main", selector: { type: "custom", pattern: "control-plane-db" } }) }),
    ]);
    expect(await status()).toMatchObject({ workflow: "installed", schedule: { cron: "0 17 18 * * ? *", active: true }, problems: [] });
    // 다시 눌러도 일정은 하나
    await install({});
    expect(bb.state.schedules).toHaveLength(1);

    // 3) 자체 러너: 묶음에 runs-on 을 넣는 PR. 키트를 다시 만들어도 묶음은 그대로
    const c = await install({ runner: "dbnet" });
    expect(step(c, "workflow").detail).toMatch(/^PR #\d+을 열었습니다/);
    expect(fileAt("control-plane/db-pipeline", FILE)).toContain("          runs-on:\n            - self.hosted\n            - linux\n            - dbnet\n");
    await merge("control-plane/db-pipeline");
    expect(await status()).toMatchObject({ workflow: "installed", runner: "dbnet" });
    const kit = (await call(LEAD, "GET", `/projects/${P}/kit`)).json;
    expect(kit.files.find((f: any) => f.path === FILE)).toMatchObject({ action: "same" });
  });

  it("DB 파이프라인: 남이 만든 bitbucket-pipelines.yml 은 손대지 않고 넣을 묶음을 알려 준다. 쓰기만 되는 토큰이면 무엇이 모자란지 알려 준다", async () => {
    const [row] = await db.select().from(schema.bitbucketLinks).where(eq(schema.bitbucketLinks.projectId, P));
    const { seal } = await import("../deploy/secrets.js");
    await db.update(schema.bitbucketLinks).set({ tokenSealed: seal(BB_WRITER) }).where(eq(schema.bitbucketLinks.projectId, P));
    try {
      const r = (await call(LEAD, "POST", `/projects/${P}/db/pipeline/install`, { apiUrl: "https://cp.example.test" })).json;
      expect(r.ok).toBe(false);
      expect(r.steps.find((x: any) => x.step === "variables").detail).toContain("Pipelines(변수·일정)");
    } finally {
      await db.update(schema.bitbucketLinks).set({ tokenSealed: row!.tokenSealed }).where(eq(schema.bitbucketLinks.projectId, P));
    }
    await push("main", { "bitbucket-pipelines.yml": "image: node:22\npipelines:\n  default:\n    - step:\n        script: [npm test]\n" });
    const pullsBefore = shop().pulls.length;
    const r = (await call(LEAD, "POST", `/projects/${P}/db/pipeline/install`, { apiUrl: "https://cp.example.test" })).json;
    expect(r.steps.find((x: any) => x.step === "workflow")).toMatchObject({ ok: false, detail: expect.stringContaining("docs/db-pipeline-bitbucket.yml") });
    expect(shop().pulls.length).toBe(pullsBefore);
    expect((await call(LEAD, "GET", `/projects/${P}/db/pipeline`)).json).toMatchObject({ workflow: "missing", problems: expect.arrayContaining([expect.stringContaining("키트 파일이 아니라")]) });
  });

  it("끊으면 웹훅을 지우고 연결을 없앤다", async () => {
    expect((await call(DEV, "DELETE", `/projects/${P}/bitbucket`)).status).toBe(403);
    expect((await call(LEAD, "DELETE", `/projects/${P}/bitbucket`)).status).toBe(200);
    expect(bb.state.hooks).toHaveLength(0);
    expect((await call(LEAD, "GET", `/projects/${P}/bitbucket`)).json).toEqual({ link: null });
  });
});
