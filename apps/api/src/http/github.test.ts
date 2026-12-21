/**
 * 4단계 GitHub App 연동 QA (가짜 GitHub).
 * 설치(소유 확인) → 저장소 연결 → 보호 규칙 → draft 브랜치 → 읽기 전용 토큰 → 웹훅으로 티켓 상태 변경.
 */
import "reflect-metadata";
import { createHmac, generateKeyPairSync, randomUUID } from "node:crypto";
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
import { MOCK_APP_CLIENT_ID, MOCK_APP_CLIENT_SECRET, MOCK_APP_SLUG, startMockGithub } from "../dev/mock-github.js";
import { GithubService } from "../domain/github.service.js";
import { readGithubAppConfig } from "../github/config.js";
import { BODY_LIMIT, buildAppModule, configureApp } from "./app.module.js";

const API = "http://api.test";
const WEB = "http://web.test";
const SECRET = "webhook-secret";
let app: NestFastifyApplication;
let db: Db;
let gh: Awaited<ReturnType<typeof startMockGithub>>;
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
  return { status: res.statusCode, json, headers: res.headers };
}

/** GitHub이 보내는 것처럼 서명한 웹훅 */
function hook(event: string, payload: unknown, opts: { secret?: string; delivery?: string } = {}) {
  const raw = JSON.stringify(payload);
  const sig = `sha256=${createHmac("sha256", opts.secret ?? SECRET).update(raw).digest("hex")}`;
  return call(null, "POST", "/github/webhook", raw, {
    "x-github-event": event,
    "x-github-delivery": opts.delivery ?? randomUUID(),
    "x-hub-signature-256": sig,
  });
}

/** 팀장이 설정 화면에서 설치를 시작해 GitHub을 거쳐 돌아오는 흐름. 마지막 이동 주소를 돌려준다. */
async function install(extra = "") {
  const start = await call(LEAD, "POST", `/projects/${P}/github/install`, { redirect: `${WEB}/settings` });
  expect(start.status).toBe(201);
  const atGithub = await fetch(start.json.url + extra, { redirect: "manual" });
  const setup = new URL(atGithub.headers.get("location")!);
  const done = await call(null, "GET", setup.pathname + setup.search);
  return { done, location: done.headers.location as string, setupPath: setup.pathname + setup.search };
}

const ticket = async (title: string) => (await call(LEAD, "POST", `/projects/${P}/tickets`, { title })).json;
const getTicket = async (id: string) => (await call(LEAD, "GET", `/projects/${P}/tickets/${id}`)).json;

beforeAll(async () => {
  const { publicKey, privateKey } = generateKeyPairSync("rsa", { modulusLength: 2048 });
  gh = await startMockGithub(0, {
    appPublicKey: publicKey.export({ type: "spki", format: "pem" }).toString(),
    setupUrl: `${API}/github/setup`,
  });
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
    buildAppModule(db, readAuthConfig({ CORS_ORIGINS: WEB }), readGithubAppConfig(env)),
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
});

describe("설정", () => {
  it("App 설정이 없으면 화면에 '설정 안 됨'만 알리고 기능은 404", async () => {
    const svc = new GithubService(db, null);
    expect(await svc.status({ userId: LEAD, role: "lead", orgId: "x", projectId: P })).toEqual({ configured: false });
    await expect(svc.readToken({ userId: LEAD, role: "lead", orgId: "x", projectId: P })).rejects.toThrow();
  });
  it("App 설정 일부가 빠지면 시작할 때 무엇이 빠졌는지 알려 준다", () => {
    expect(() => readGithubAppConfig({ GITHUB_APP_ID: "1" })).toThrow("GITHUB_WEBHOOK_SECRET");
  });
});

describe("설치 (팀장)", () => {
  it("팀장만 설치를 시작할 수 있고, 허용된 웹 주소로만 돌아온다", async () => {
    expect((await call(DEV, "POST", `/projects/${P}/github/install`, { redirect: WEB })).status).toBe(403);
    expect((await call(LEAD, "POST", `/projects/${P}/github/install`, { redirect: "https://evil.example" })).status).toBe(400);
  });

  it("남의 설치 번호를 끼워 넣으면 연결되지 않는다 (GitHub에 소유 확인)", async () => {
    const { location } = await install("&installation_id=888");
    expect(new URL(location).searchParams.get("github_error")).toContain("접근 권한이 없는");
    expect(await db.select().from(schema.githubInstallations)).toHaveLength(0);
  });

  it("설치 때 사용자 확인(OAuth)이 꺼져 있으면 무엇을 켜야 하는지 알려 준다", async () => {
    const { location } = await install("&no_code=1");
    expect(new URL(location).searchParams.get("github_error")).toContain("Request user authorization");
  });

  it("설치를 마치면 조직에 연결되고, 같은 state는 다시 쓸 수 없다", async () => {
    const { location, setupPath } = await install();
    expect(location).toBe(`${WEB}/settings?github=installed`);
    const st = (await call(LEAD, "GET", `/projects/${P}/github`)).json;
    expect(st.installations).toEqual([{ id: 777, account: "demo-org", lastWebhookAt: null }]);
    expect(st.link).toBeNull();
    const again = await call(null, "GET", setupPath);
    expect(again.status).toBe(400);
  });
});

describe("저장소 연결과 보호", () => {
  it("설치가 접근할 수 있는 저장소만 보이고, 남의 저장소는 연결할 수 없다", async () => {
    const repos = (await call(LEAD, "GET", `/projects/${P}/github/repos`)).json;
    expect(repos.map((r: any) => r.fullName)).toEqual(["demo-org/admin", "demo-org/shop"]);
    expect((await call(LEAD, "POST", `/projects/${P}/github/link`, { installationId: 888, repoId: 9100 })).status).toBe(403);
    expect((await call(LEAD, "POST", `/projects/${P}/github/link`, { installationId: 777, repoId: 9100 })).status).toBe(404);
    expect((await call(DEV, "GET", `/projects/${P}/github/repos`)).status).toBe(403);
  });

  it("저장소를 연결하면 기본 브랜치를 기억한다", async () => {
    const r = await call(LEAD, "POST", `/projects/${P}/github/link`, { installationId: 777, repoId: 9001 });
    expect(r.status).toBe(201);
    expect(r.json).toEqual({ fullName: "demo-org/shop", defaultBranch: "main", protected: false });
  });

  it("보호 규칙은 PR·승인 1명·강제 푸시 금지·삭제 금지로 걸리고, 다시 눌러도 하나만 생긴다", async () => {
    const r = await call(LEAD, "POST", `/projects/${P}/github/protect`);
    expect(r.json).toMatchObject({ protected: true, created: true });
    const again = await call(LEAD, "POST", `/projects/${P}/github/protect`);
    expect(again.json).toMatchObject({ protected: true, created: false });
    const sets = gh.state.rulesets["demo-org/shop"]!;
    expect(sets).toHaveLength(1);
    expect(sets[0]!.rules.map((x: any) => x.type)).toEqual(["pull_request", "non_fast_forward", "deletion"]);
    expect(sets[0]!.conditions).toEqual({ ref_name: { include: ["~DEFAULT_BRANCH"], exclude: [] } });
    // 이 작업에 쓴 토큰은 이 저장소 하나, administration 권한으로만 좁혀져 있었다
    const used = gh.state.tokens.filter((t) => t.permissions?.administration === "write");
    expect(used.every((t) => JSON.stringify(t.repositoryIds) === "[9001]")).toBe(true);
    expect((await call(LEAD, "GET", `/projects/${P}/github`)).json.link.protected).toBe(true);
  });

  it("GitHub에서 규칙이 지워졌으면 다시 만든다", async () => {
    gh.state.rulesets["demo-org/shop"] = [];
    expect((await call(LEAD, "POST", `/projects/${P}/github/protect`)).json.created).toBe(true);
  });

  it("이미 있는 저장소: 다시 연결해도 규칙을 이어 쓰고, 번호를 잃어도 같은 이름 규칙을 고친다. 원래 있던 다른 보호는 알린다", async () => {
    const ours = () => gh.state.rulesets["demo-org/shop"]!.filter((x) => x.name === "control-plane: 기본 브랜치 보호");
    expect(ours()).toHaveLength(1);
    // 같은 저장소를 다시 연결: 규칙 번호를 그대로 둔다 (예전에는 비워서 다음에 규칙이 하나 더 생겼다)
    const re = await call(LEAD, "POST", `/projects/${P}/github/link`, { installationId: 777, repoId: 9001 });
    expect(re.json.protected).toBe(true);
    expect((await call(LEAD, "POST", `/projects/${P}/github/protect`)).json.created).toBe(false);
    expect(ours()).toHaveLength(1);
    // 번호를 잃었어도(예전 버전으로 다시 연결) 같은 이름의 규칙을 찾아 고친다
    await db.update(schema.repoLinks).set({ rulesetId: null }).where(eq(schema.repoLinks.projectId, P));
    expect((await call(LEAD, "POST", `/projects/${P}/github/protect`)).json.created).toBe(false);
    expect(ours()).toHaveLength(1);
    const [l] = await db.select().from(schema.repoLinks).where(eq(schema.repoLinks.projectId, P));
    expect(l!.rulesetId).toBe(ours()[0]!.id);
    // 원래 있던 보호: 다른 규칙(조직 규칙 포함, 꺼진 것은 빼고)과 예전 방식 브랜치 보호
    gh.state.rulesets["demo-org/shop"]!.push(
      { id: 8801, name: "release lock", enforcement: "active", rules: [], conditions: {} },
      { id: 8802, name: "org baseline", enforcement: "evaluate", rules: [], conditions: {}, source_type: "Organization" },
      { id: 8803, name: "old off", enforcement: "disabled", rules: [], conditions: {} },
    );
    gh.state.branchProtection["demo-org/shop"] = ["main"];
    try {
      const g = (await call(LEAD, "GET", `/projects/${P}/github/protect`)).json;
      expect(g.others).toEqual(["규칙 «release lock»", "규칙 «org baseline» (조직) (평가만)", "main 의 브랜치 보호 규칙 (예전 방식)"]);
      const s = (await call(LEAD, "GET", `/projects/${P}/github/setup`)).json;
      expect(s.protection.others).toEqual(g.others);
      expect(s.protection.reasons.join(" ")).toContain("이미 다른 보호가 걸려 있습니다");
    } finally {
      gh.state.rulesets["demo-org/shop"] = gh.state.rulesets["demo-org/shop"]!.filter((x) => x.id < 8800);
      gh.state.branchProtection["demo-org/shop"] = [];
    }
    expect((await call(LEAD, "GET", `/projects/${P}/github/protect`)).json.others).toEqual([]);
  });

  it("기존 저장소용: 승인 수와 예외(관리자·Actions·배포 키·사람)를 골라 같은 규칙을 고친다", async () => {
    const before = (await call(LEAD, "GET", `/projects/${P}/github/protect`)).json.settings;
    expect(before).toEqual({ approvals: 1, bypass: { admins: false, actions: false, deployKeys: false, users: [] } });
    const settings = { approvals: 0, bypass: { admins: true, actions: true, deployKeys: true, users: ["release-bot"] } };
    const r = await call(LEAD, "POST", `/projects/${P}/github/protect`, settings);
    expect(r.status).toBe(201);
    expect(r.json).toMatchObject({ protected: true, created: false });
    const sets = gh.state.rulesets["demo-org/shop"]!;
    expect(sets).toHaveLength(1);
    expect((sets[0]!.rules[0] as any).parameters.required_approving_review_count).toBe(0);
    expect(sets[0]!.bypass_actors).toEqual([
      { actor_id: 5, actor_type: "RepositoryRole", bypass_mode: "always" },
      { actor_id: 15368, actor_type: "Integration", bypass_mode: "always" },
      { actor_id: null, actor_type: "DeployKey", bypass_mode: "always" },
      { actor_id: expect.any(Number), actor_type: "User", bypass_mode: "always" },
    ]);
    expect((await call(LEAD, "GET", `/projects/${P}/github/protect`)).json.settings).toEqual(settings);
  });

  it("없는 GitHub 사용자나 잘못된 값은 거부하고, 팀장만 고칠 수 있다", async () => {
    const bad = await call(LEAD, "POST", `/projects/${P}/github/protect`, { approvals: 1, bypass: { admins: false, actions: false, deployKeys: false, users: ["no-such-user"] } });
    expect(bad.status).toBe(400);
    expect(bad.json.message).toContain("no-such-user");
    expect((await call(LEAD, "POST", `/projects/${P}/github/protect`, { approvals: 9, bypass: { admins: false, actions: false, deployKeys: false, users: [] } })).status).toBe(400);
    expect((await call(DEV, "POST", `/projects/${P}/github/protect`, { approvals: 0, bypass: { admins: true, actions: false, deployKeys: false, users: [] } })).status).toBe(403);
    expect((await call(DEV, "GET", `/projects/${P}/github/protect`)).status).toBe(403);
  });
});

describe("draft 브랜치와 읽기 전용 토큰", () => {
  let t: any;
  beforeAll(async () => {
    t = await ticket("결제 완료 화면 시안");
  });

  it("담당자가 없으면 브랜치를 만들 수 없다", async () => {
    const r = await call(LEAD, "POST", `/projects/${P}/tickets/${t.id}/branch`);
    expect(r.status).toBe(400);
    expect(r.json.message).toContain("담당자");
  });

  it("담당 기획자는 자기 티켓 브랜치를 기본 브랜치에서 만들고, 다시 눌러도 같은 브랜치다", async () => {
    await call(LEAD, "POST", `/projects/${P}/tickets/${t.id}/assign`, { assigneeId: PLANNER });
    const r = await call(PLANNER, "POST", `/projects/${P}/tickets/${t.id}/branch`);
    expect(r.status).toBe(201);
    expect(r.json).toMatchObject({ branch: `draft/${t.key}-demo-planner`, created: true });
    expect(gh.state.refs["demo-org/shop"]![`draft/${t.key}-demo-planner`]).toBe("a".repeat(40));
    const again = await call(PLANNER, "POST", `/projects/${P}/tickets/${t.id}/branch`);
    expect(again.json).toMatchObject({ branch: `draft/${t.key}-demo-planner`, created: false });
    const detail = await getTicket(t.id);
    expect(detail.ticket.branch).toBe(`draft/${t.key}-demo-planner`);
    expect(detail.events.filter((e: any) => e.type === "branch_created")).toHaveLength(1);
    // 직접 push 하지 않고 제출만 하므로, 브랜치를 만들면 할당됨 → 진행 중 (다시 눌러도 이력은 한 번)
    expect(detail.ticket.status).toBe("in_progress");
    expect(detail.events.filter((e: any) => e.type === "status_changed").map((e: any) => e.payload)).toEqual([{ from: "assigned", to: "in_progress", via: "branch" }]);
  });

  it("다른 사람의 티켓 브랜치는 기획자가 만들 수 없다", async () => {
    const other = await ticket("남의 티켓");
    await call(LEAD, "POST", `/projects/${P}/tickets/${other.id}/assign`, { assigneeId: DEV });
    expect((await call(PLANNER, "POST", `/projects/${P}/tickets/${other.id}/branch`)).status).toBe(403);
  });

  it("이미 쓰던 저장소: 같은 이름의 브랜치가 원래 있으면 몰래 쓰지 않고 '기존 브랜치 연결'을 안내한다", async () => {
    const x = await ticket("이름이 겹치는 브랜치");
    await call(LEAD, "POST", `/projects/${P}/tickets/${x.id}/assign`, { assigneeId: PLANNER });
    gh.state.refs["demo-org/shop"]![`draft/${x.key}-demo-planner`] = "a".repeat(40); // 누가 먼저 만들어 둔 브랜치
    const r = await call(PLANNER, "POST", `/projects/${P}/tickets/${x.id}/branch`);
    expect(r.status).toBe(409);
    expect(r.json.message).toContain("기존 브랜치 연결");
    expect((await getTicket(x.id)).ticket.branch).toBeNull();
  });

  it("기존 브랜치(feature/…)를 티켓에 연결하고, 그 브랜치의 푸시·PR 이 티켓을 움직인다", async () => {
    const x = await ticket("Jira 에서 시작한 작업");
    await call(LEAD, "POST", `/projects/${P}/tickets/${x.id}/assign`, { assigneeId: DEV });
    gh.state.refs["demo-org/shop"]!["feature/jira-login"] = "a".repeat(40);
    const link = (existing: unknown, user = DEV, id = x.id) => call(user, "POST", `/projects/${P}/tickets/${id}/branch`, { existing });
    expect((await link("feature/jira-login", PLANNER)).status).toBe(403);
    expect((await link("main")).status).toBe(400);
    expect((await link("--upload-pack=x")).status).toBe(400);
    expect((await link("feature/nope")).status).toBe(404);
    const r = await link("feature/jira-login");
    expect(r.status).toBe(201);
    expect(r.json).toMatchObject({ branch: "feature/jira-login", linked: true });
    const d = await getTicket(x.id);
    expect(d.ticket.branch).toBe("feature/jira-login");
    expect(d.events.map((e: any) => e.type)).toContain("branch_linked");
    // 개발자는 push 하지 않고 제출만 하므로, 브랜치를 연결하면 할당됨 → 진행 중
    expect(d.ticket.status).toBe("in_progress");
    // push 로 "진행 중"이 되는 경로 시험: 브랜치는 만들었지만 아직 할당됨인 티켓(이 변경 전에 만든 것)처럼 되돌린다
    await db.update(schema.tickets).set({ status: "assigned" }).where(eq(schema.tickets.id, x.id));
    // 다른 티켓은 같은 브랜치를 쓸 수 없다
    const y = await ticket("같은 브랜치를 노리는 티켓");
    expect((await link("feature/jira-login", DEV, y.id)).status).toBe(409);
    // 키가 이름에 없는 브랜치라도 연결된 브랜치의 푸시·PR 은 이 티켓으로
    const repo = { id: 9001, full_name: "demo-org/shop" };
    const push = await hook("push", { ref: "refs/heads/feature/jira-login", repository: repo, commits: [{}] });
    expect(push.json).toMatchObject({ handled: "pushed", ticket: x.key, status: "in_progress" });
    const pr = { number: 7, html_url: "https://x/7", title: "로그인", draft: false, merged: false, head: { ref: "feature/jira-login" } };
    expect((await hook("pull_request", { action: "opened", pull_request: pr, repository: repo })).json).toMatchObject({ ticket: x.key, status: "review" });
    // 연결 안 된 기능 브랜치 푸시는 이름에 키가 있어도 티켓을 움직이지 않는다
    expect((await hook("push", { ref: `refs/heads/feature/${y.key}-x`, repository: repo, commits: [{}] })).json.handled).toBe("no_ticket");
  });

  it("읽기 전용 토큰은 이 저장소 하나, contents:read 권한만 가진다", async () => {
    const r = await call(PLANNER, "POST", `/projects/${P}/github/read-token`);
    expect(r.status).toBe(201);
    expect(r.json.cloneUrl).toBe(`${gh.url}/demo-org/shop.git`);
    const issued = gh.state.tokens.find((x) => x.token === r.json.token)!;
    expect(issued.repositoryIds).toEqual([9001]);
    expect(issued.permissions).toEqual({ contents: "read", metadata: "read" });
    // 그 토큰으로는 브랜치를 만들 수 없다
    const push = await fetch(`${gh.url}/repos/demo-org/shop/git/refs`, {
      method: "POST",
      headers: { authorization: `Bearer ${r.json.token}`, "content-type": "application/json" },
      body: JSON.stringify({ ref: "refs/heads/hack", sha: "a".repeat(40) }),
    });
    expect(push.status).toBe(403);
  });
});

describe("제출 → 검토 → 커밋 (6단계)", () => {
  let t: any;
  const b64 = (s: string | Buffer) => Buffer.from(s).toString("base64");
  const MAIN = "a".repeat(40);
  const submit = (user: string, changes: unknown[], baseSha = MAIN, message = "결제 화면 시안") =>
    call(user, "POST", `/projects/${P}/tickets/${t.id}/submissions`, { baseSha, message, changes });
  const review = (user: string, id: string, decision: "accept" | "reject", note?: string) =>
    call(user, "POST", `/projects/${P}/submissions/${id}/review`, { decision, note });
  const subs = async () => (await call(LEAD, "GET", `/projects/${P}/tickets/${t.id}/submissions`)).json;
  const fileAt = (branch: string, path: string) => {
    const c = gh.state.commits[gh.state.refs["demo-org/shop"]![branch]!]!;
    const blob = gh.state.trees[c.tree]![path];
    return blob === undefined ? undefined : Buffer.from(gh.state.blobs[blob]!, "base64").toString();
  };
  const good = [
    { path: "README.md", action: "modify", contentBase64: b64("shop v2\n") },
    { path: "screens/pay.md", action: "add", contentBase64: b64("# 결제\n") },
    { path: "docs/guide.md", action: "delete" },
  ];

  beforeAll(async () => {
    t = await ticket("제출 흐름");
    await call(LEAD, "POST", `/projects/${P}/tickets/${t.id}/assign`, { assigneeId: PLANNER });
    await call(PLANNER, "POST", `/projects/${P}/tickets/${t.id}/branch`);
  });

  it("담당자만 제출할 수 있다", async () => {
    expect((await submit(DEV, good)).status).toBe(403);
  });

  it("저장소 밖·.git·절대 경로·중복 파일은 거부하고 어느 파일인지 알려 준다", async () => {
    const r = await submit(PLANNER, [
      { path: "../x", action: "add", contentBase64: b64("x") },
      { path: ".git/config", action: "add", contentBase64: b64("x") },
      { path: "/etc/passwd", action: "add", contentBase64: b64("x") },
      { path: "a\\b", action: "add", contentBase64: b64("x") },
      { path: "ok.md", action: "add", contentBase64: b64("x") },
      { path: "ok.md", action: "add", contentBase64: b64("y") },
    ]);
    expect(r.status).toBe(400);
    expect(r.json.details.map((d: any) => d.path)).toEqual(["../x", ".git/config", "/etc/passwd", "a\\b", "ok.md"]);
  });

  it("원본과 맞지 않는 제출(있는 파일 추가, 없는 파일 수정, 모르는 기준 커밋)은 거부한다", async () => {
    expect((await submit(PLANNER, [{ path: "README.md", action: "add", contentBase64: b64("x") }])).json.details[0].message).toContain("이미 있는");
    expect((await submit(PLANNER, [{ path: "nope.md", action: "modify", contentBase64: b64("x") }])).json.details[0].message).toContain("원본에 없는");
    const unknown = await submit(PLANNER, good, "f".repeat(40));
    expect(unknown.status).toBe(400);
    expect(unknown.json.message).toContain("다시 동기화");
    expect((await submit(PLANNER, [{ path: "README.md", action: "modify", contentBase64: b64("shop\n") }])).json.message).toContain("달라진 내용이 없습니다");
  });

  it("파일 하나 5MB를 넘으면 거부한다 (lockfile 정도는 들어간다)", async () => {
    const big = await submit(PLANNER, [{ path: "big.bin", action: "add", contentBase64: b64(Buffer.alloc((5 << 20) + 1, 65)) }]);
    expect(big.status).toBe(400);
    expect(big.json.details[0].message).toContain("5MB");
  });

  it("제출하면 서버가 원본과 비교한 diff가 생기고 티켓은 리뷰로 간다", async () => {
    const r = await submit(PLANNER, good);
    expect(r.status).toBe(201);
    expect(r.json.number).toBe(1);
    const files = Object.fromEntries(r.json.files.map((f: any) => [f.path, f]));
    expect(files["README.md"]).toMatchObject({ action: "modify", additions: 1, deletions: 1, binary: false });
    expect(files["README.md"].patch).toContain("-shop\n+shop v2");
    expect(files["screens/pay.md"]).toMatchObject({ action: "add", additions: 1, deletions: 0 });
    expect(files["docs/guide.md"]).toMatchObject({ action: "delete", additions: 0, deletions: 1 });
    const d = await getTicket(t.id);
    expect(d.ticket.status).toBe("review");
    expect(d.events.at(-1)).toMatchObject({ type: "submitted", payload: { number: 1, files: 3 } });
  });

  it("바이너리 파일은 diff 대신 '바이너리'로 표시한다", async () => {
    const r = await submit(PLANNER, [...good, { path: "img/logo.png", action: "add", contentBase64: b64(Buffer.from([0x89, 0x50, 0x00, 0x01])) }]);
    expect(r.json.number).toBe(2);
    expect(r.json.files.find((f: any) => f.path === "img/logo.png")).toMatchObject({ binary: true, patch: "" });
  });

  it("새로 제출하면 검토 대기 중이던 이전 제출은 대체되어 수락할 수 없다", async () => {
    const list = await subs();
    expect(list.map((s: any) => [s.number, s.status])).toEqual([
      [2, "pending"],
      [1, "superseded"],
    ]);
    const old = await review(DEV, list[1].id, "accept");
    expect(old.status).toBe(409);
    expect(old.json.message).toContain("대체된");
  });

  it("기획자는 검토할 수 없고, 반려에는 사유가 필요하다", async () => {
    const [latest] = await subs();
    expect((await review(PLANNER, latest.id, "accept")).status).toBe(403);
    expect((await review(DEV, latest.id, "reject")).status).toBe(400);
  });

  it("개발자가 수락하면 제출한 내용 그대로 draft 브랜치에 커밋된다 (작성자는 기획자)", async () => {
    const [latest] = await subs();
    const r = await review(DEV, latest.id, "accept");
    expect(r.status).toBe(201);
    const branch = `draft/${t.key}-demo-planner`;
    const head = gh.state.refs["demo-org/shop"]![branch]!;
    expect(r.json.commitSha).toBe(head);
    expect(gh.state.commits[head]!.parents).toEqual([MAIN]);
    expect(gh.state.commits[head]!.author).toMatchObject({ name: "기획자", email: "demo-planner@users.noreply.github.com" });
    expect(gh.state.commits[head]!.message).toContain(`${t.key}: 결제 화면 시안`);
    expect(fileAt(branch, "README.md")).toBe("shop v2\n");
    expect(fileAt(branch, "screens/pay.md")).toBe("# 결제\n");
    expect(fileAt(branch, "docs/guide.md")).toBeUndefined();
    expect(fileAt("main", "README.md")).toBe("shop\n"); // 기본 브랜치는 그대로
    expect((await review(LEAD, latest.id, "accept")).status).toBe(409); // 두 번 커밋되지 않는다
    expect((await getTicket(t.id)).events.at(-1)).toMatchObject({ type: "submission_accepted", payload: { commit: head } });
  });

  it("제출한 뒤 브랜치가 움직였으면 덮어쓰지 않고, 다시 동기화하라고 알려 준다", async () => {
    // 옛 기준(main)으로 다시 제출 → 그 사이 브랜치에는 위 커밋이 올라가 있다
    const stale = await submit(PLANNER, [{ path: "README.md", action: "modify", contentBase64: b64("옛 기준\n") }]);
    expect(stale.status).toBe(201);
    const before = gh.state.refs["demo-org/shop"]![`draft/${t.key}-demo-planner`];
    const r = await review(DEV, stale.json.id, "accept");
    expect(r.status).toBe(409);
    expect(r.json.message).toContain("다시 동기화");
    expect(gh.state.refs["demo-org/shop"]![`draft/${t.key}-demo-planner`]).toBe(before);
    expect((await subs())[0].status).toBe("pending"); // 다시 검토할 수 있게 되돌린다
  });

  it("반려하면 사유가 남고 티켓은 진행 중으로 돌아간다", async () => {
    const [latest] = await subs();
    await call(LEAD, "PATCH", `/projects/${P}/tickets/${t.id}/status`, { status: "review", version: (await getTicket(t.id)).ticket.version });
    const r = await review(DEV, latest.id, "reject", "기준 커밋이 오래되었습니다. 다시 동기화해 주세요");
    expect(r.status).toBe(201);
    expect((await subs())[0]).toMatchObject({ status: "rejected", reviewNote: "기준 커밋이 오래되었습니다. 다시 동기화해 주세요" });
    expect((await getTicket(t.id)).ticket.status).toBe("in_progress");
  });
});

describe("웹훅 → 티켓 상태", () => {
  const repo = { id: 9001, full_name: "demo-org/shop" };
  const pr = (key: string, extra: Record<string, unknown> = {}) => ({
    number: 42,
    html_url: "https://github.com/demo-org/shop/pull/42",
    title: "시안 반영",
    draft: false,
    merged: false,
    head: { ref: `draft/${key}-demo-planner` },
    ...extra,
  });

  it("서명이 틀리거나 없으면 거부한다", async () => {
    expect((await hook("ping", {}, { secret: "wrong" })).status).toBe(401);
    const noSig = await call(null, "POST", "/github/webhook", "{}", { "x-github-event": "ping", "x-github-delivery": "x" });
    expect(noSig.status).toBe(401);
    expect((await hook("ping", { zen: "hi" })).json).toEqual({ handled: "ping" });
  });

  it("담당자가 처음 푸시하면 진행 중, PR을 열면 리뷰, 머지되면 완료가 되고 이력에 남는다", async () => {
    const t = await ticket("웹훅 흐름");
    await call(LEAD, "POST", `/projects/${P}/tickets/${t.id}/assign`, { assigneeId: PLANNER });
    const push = await hook("push", { ref: `refs/heads/draft/${t.key}-demo-planner`, repository: repo, commits: [{}, {}] });
    expect(push.json).toMatchObject({ handled: "pushed", status: "in_progress" });
    expect((await hook("pull_request", { action: "opened", pull_request: pr(t.key), repository: repo })).json.status).toBe("review");
    const d1 = await getTicket(t.id);
    expect(d1.ticket).toMatchObject({ status: "review", prNumber: 42, prUrl: "https://github.com/demo-org/shop/pull/42" });
    const merged = await hook("pull_request", { action: "closed", pull_request: pr(t.key, { merged: true }), repository: repo });
    expect(merged.json.status).toBe("done");
    const events = (await getTicket(t.id)).events.map((e: any) => [e.type, e.actorId]);
    expect(events).toEqual(expect.arrayContaining([["pushed", null], ["pr_opened", null], ["pr_merged", null]]));
  });

  it("같은 웹훅이 두 번 와도 한 번만 처리한다", async () => {
    const t = await ticket("중복 웹훅");
    await call(LEAD, "POST", `/projects/${P}/tickets/${t.id}/assign`, { assigneeId: PLANNER });
    const payload = { action: "opened", pull_request: pr(t.key), repository: repo };
    await hook("pull_request", payload, { delivery: "same-delivery" });
    expect((await hook("pull_request", payload, { delivery: "same-delivery" })).json).toEqual({ handled: "duplicate" });
    expect((await getTicket(t.id)).events.filter((e: any) => e.type === "pr_opened")).toHaveLength(1);
  });

  it("머지 없이 닫히면 리뷰에서 진행 중으로 돌아가고, 초안 PR은 상태를 바꾸지 않는다", async () => {
    const t = await ticket("닫힌 PR");
    await call(LEAD, "POST", `/projects/${P}/tickets/${t.id}/assign`, { assigneeId: PLANNER });
    expect((await hook("pull_request", { action: "opened", pull_request: pr(t.key, { draft: true }), repository: repo })).json.status).toBe(
      "assigned",
    );
    await hook("pull_request", { action: "ready_for_review", pull_request: pr(t.key), repository: repo });
    const closed = await hook("pull_request", { action: "closed", pull_request: pr(t.key), repository: repo });
    expect(closed.json.status).toBe("in_progress");
  });

  it("브랜치가 아니라 PR 제목의 티켓 키로도 찾고, PRJ-1이 PRJ-10과 섞이지 않는다", async () => {
    const t = await ticket("제목으로 연결");
    await call(LEAD, "POST", `/projects/${P}/tickets/${t.id}/assign`, { assigneeId: DEV });
    const byTitle = pr("x", { head: { ref: "feature/whatever" }, title: `[${t.key}] 결제 수정` });
    expect((await hook("pull_request", { action: "opened", pull_request: byTitle, repository: repo })).json.ticket).toBe(t.key);
    const n = Number(t.key.split("-")[1]);
    const longer = pr("x", { head: { ref: `draft/PRJ-${n}0-x` }, title: "다른 티켓" });
    expect((await hook("pull_request", { action: "opened", pull_request: longer, repository: repo })).json.handled).toBe("no_ticket");
  });

  it("이미 쓰던 저장소: 연결 전에 열린 PR, 티켓보다 먼저 열린 PR 은 같은 키가 있어도 붙이지 않는다", async () => {
    const t = await ticket("예전 PR 과 같은 키");
    await call(LEAD, "POST", `/projects/${P}/tickets/${t.id}/assign`, { assigneeId: DEV });
    const old = pr("x", { head: { ref: "feature/login" }, title: `${t.key} 로그인 고침 (Jira)`, created_at: "2020-01-01T00:00:00Z" });
    expect((await hook("pull_request", { action: "closed", pull_request: { ...old, merged: true }, repository: repo })).json.handled).toBe("no_ticket");
    expect((await getTicket(t.id)).ticket.status).toBe("assigned");
    const fresh = pr("x", { head: { ref: "feature/login" }, title: `${t.key} 로그인 고침`, created_at: new Date().toISOString() });
    expect((await hook("pull_request", { action: "opened", pull_request: fresh, repository: repo })).json.ticket).toBe(t.key);
  });

  it("티켓에 draft 브랜치가 있으면 그 브랜치의 PR·푸시만 받는다", async () => {
    const t = await ticket("자기 브랜치만");
    await call(LEAD, "POST", `/projects/${P}/tickets/${t.id}/assign`, { assigneeId: PLANNER });
    await call(LEAD, "POST", `/projects/${P}/tickets/${t.id}/branch`);
    const branch = (await getTicket(t.id)).ticket.branch;
    expect(branch).toBe(`draft/${t.key}-demo-planner`);
    const other = pr("x", { head: { ref: "feature/other" }, title: `${t.key} 다른 작업` });
    expect((await hook("pull_request", { action: "opened", pull_request: other, repository: repo })).json.handled).toBe("no_ticket");
    expect((await hook("push", { ref: `refs/heads/draft/${t.key}-someone`, repository: repo, commits: [{}] })).json.handled).toBe("no_ticket");
    expect((await hook("pull_request", { action: "opened", pull_request: pr(t.key), repository: repo })).json.status).toBe("review");
  });

  it("GitHub 에서 저장소 이름·기본 브랜치를 바꾸면 웹훅으로 따라가고, 설정 화면을 열 때 GitHub 값으로 다시 맞춘다", async () => {
    await hook("repository", { action: "renamed", repository: { id: 9001, full_name: "demo-org/shop-v2", default_branch: "develop" } });
    const [l] = await db.select().from(schema.repoLinks).where(eq(schema.repoLinks.projectId, P));
    expect(l).toMatchObject({ fullName: "demo-org/shop-v2", defaultBranch: "develop" });
    // 가짜 GitHub 은 여전히 demo-org/shop · main 이라고 답한다 → 화면을 열면 그 값으로
    expect((await call(LEAD, "GET", `/projects/${P}/github`)).json.link).toMatchObject({ fullName: "demo-org/shop", defaultBranch: "main" });
  });

  it("연결되지 않은 저장소의 이벤트는 무시한다", async () => {
    const r = await hook("pull_request", { action: "opened", pull_request: pr("PRJ-1"), repository: { id: 9100, full_name: "other-org/secret" } });
    expect(r.json.handled).toBe("no_ticket");
  });

  it("App이 삭제되면 저장소 연결도 끊긴다", async () => {
    await hook("installation", { action: "deleted", installation: { id: 777 } });
    expect((await call(LEAD, "GET", `/projects/${P}/github`)).json).toMatchObject({ installations: [], link: null });
    expect(await db.select().from(schema.repoLinks).where(eq(schema.repoLinks.projectId, P))).toHaveLength(0);
  });
});

describe("이미 설치한 App 가져오기 (다시 설치하지 않고)", () => {
  /** 팀장이 "가져오기"를 눌러 App 사용자 인증을 거쳐 돌아오는 흐름. GitHub에는 login 계정으로 인증한다 */
  async function connect(login: string) {
    const start = await call(LEAD, "POST", `/projects/${P}/github/connect`, { redirect: `${WEB}/settings` });
    expect(start.status).toBe(201);
    expect(start.json.url).toContain(`client_id=${MOCK_APP_CLIENT_ID}`);
    const atGithub = await fetch(`${start.json.url}&login=${login}`, { redirect: "manual" });
    const setup = new URL(atGithub.headers.get("location")!);
    expect(setup.searchParams.get("installation_id")).toBeNull();
    const done = await call(null, "GET", setup.pathname + setup.search);
    return new URL(done.headers.location as string);
  }
  const installs = async () => (await call(LEAD, "GET", `/projects/${P}/github`)).json.installations.map((i: any) => i.id).sort();

  it("팀장만 시작할 수 있다", async () => {
    expect((await call(DEV, "POST", `/projects/${P}/github/connect`, { redirect: WEB })).status).toBe(403);
    expect((await call(LEAD, "POST", `/projects/${P}/github/connect`, { redirect: "https://evil.example" })).status).toBe(400);
  });

  it("접근할 수 있는 설치가 하나면 바로 연결된다", async () => {
    const back = await connect("demo-lead");
    expect(back.searchParams.get("github")).toBe("installed");
    expect(await installs()).toEqual([777]);
  });

  it("접근할 수 있는 설치가 없으면 먼저 설치하라고 알려 준다", async () => {
    const back = await connect("newbie");
    expect(back.searchParams.get("github_error")).toContain("먼저 설치");
  });

  it("여럿이면 GitHub이 확인해 준 후보 중에서만 본인이 고를 수 있다", async () => {
    const back = await connect("multi-admin");
    const token = back.searchParams.get("github_pick")!;
    expect(token).toBeTruthy();
    expect((await call(DEV, "GET", `/projects/${P}/github/pick?token=${encodeURIComponent(token)}`)).status).toBe(403);
    expect((await call(LEAD, "GET", `/projects/${P}/github/pick?token=wrong`)).status).toBe(404);
    const list = (await call(LEAD, "GET", `/projects/${P}/github/pick?token=${encodeURIComponent(token)}`)).json;
    expect(list).toEqual([
      { id: 777, account: "demo-org" },
      { id: 999, account: "multi-admin" },
    ]);
    // 후보에 없는 남의 설치는 끼워 넣을 수 없다
    expect((await call(LEAD, "POST", `/projects/${P}/github/pick`, { token, installationIds: [888] })).status).toBe(400);
    const ok = await call(LEAD, "POST", `/projects/${P}/github/pick`, { token, installationIds: [999] });
    expect(ok.status).toBe(201);
    expect(await installs()).toEqual([777, 999]);
    const repos = (await call(LEAD, "GET", `/projects/${P}/github/repos`)).json.map((r: any) => r.fullName);
    expect(repos).toContain("multi-admin/notes");
    // 한 번 고르면 끝
    expect((await call(LEAD, "POST", `/projects/${P}/github/pick`, { token, installationIds: [999] })).status).toBe(404);
  });

  it("다른 조직에 이미 연결된 설치는 후보에서 빠진다", async () => {
    const [other] = await db.insert(schema.organizations).values({ name: "다른 조직" }).returning();
    await db.update(schema.githubInstallations).set({ orgId: other!.id }).where(eq(schema.githubInstallations.installationId, 999));
    const back = await connect("multi-admin");
    expect(back.searchParams.get("github")).toBe("installed"); // 777 하나만 남아 바로 연결
    await db.update(schema.githubInstallations).set({ orgId: (await db.select().from(schema.projects).where(eq(schema.projects.id, P)))[0]!.orgId }).where(eq(schema.githubInstallations.installationId, 999));
  });
});

describe("main 따라잡기와 충돌 경고", () => {
  const REPO = "demo-org/shop";
  let t: any, branch: string;
  const status = async (id = t.id, user = PLANNER) => call(user, "GET", `/projects/${P}/tickets/${id}/branch-status`);
  const catchUp = (id = t.id, user = PLANNER) => call(user, "POST", `/projects/${P}/tickets/${id}/catch-up`);
  /** 브랜치 끝 커밋에 파일을 바꾼 새 커밋을 얹는다 (누가 GitHub에 푸시한 것처럼) */
  async function push(b: string, change: Record<string, string>) {
    const head = gh.state.refs[REPO]![b]!;
    const tree = gh.state.trees[gh.state.commits[head]!.tree]!;
    const files: Record<string, string> = {};
    for (const [p, blob] of Object.entries(tree)) files[p] = Buffer.from(gh.state.blobs[blob]!, "base64").toString();
    Object.assign(files, change);
    const r = await fetch(`${gh.url}/_mock/commit`, {
      method: "POST",
      headers: { "content-type": "application/json" },
      body: JSON.stringify({ fullName: REPO, files, parents: [head], branch: b }),
    });
    return ((await r.json()) as { sha: string }).sha;
  }
  const fileAt = (b: string, path: string) => {
    const c = gh.state.commits[gh.state.refs[REPO]![b]!]!;
    const blob = gh.state.trees[c.tree]![path];
    return blob === undefined ? undefined : Buffer.from(gh.state.blobs[blob]!, "base64").toString();
  };

  beforeAll(async () => {
    // 앞 테스트(설치 삭제 웹훅 등)와 상관없이 demo-org/shop을 다시 연결해 둔다
    const [p] = await db.select().from(schema.projects).where(eq(schema.projects.id, P));
    await db.insert(schema.githubInstallations).values({ installationId: 777, orgId: p!.orgId, accountLogin: "demo-org" }).onConflictDoNothing();
    expect((await call(LEAD, "POST", `/projects/${P}/github/link`, { installationId: 777, repoId: 9001 })).status).toBe(201);
    t = await ticket("main 따라잡기");
    await call(LEAD, "POST", `/projects/${P}/tickets/${t.id}/assign`, { assigneeId: PLANNER });
    const br = await call(PLANNER, "POST", `/projects/${P}/tickets/${t.id}/branch`);
    branch = br.json.branch;
  });

  it("막 만든 draft는 main과 같다", async () => {
    const r = await status();
    expect(r.status).toBe(200);
    expect(r.json).toMatchObject({ branch, defaultBranch: "main", behindBy: 0, aheadBy: 0, mainFiles: [], draftFiles: [], overlap: [] });
  });

  it("main이 앞서가면 몇 커밋 뒤처졌는지와 main에서 바뀐 파일을 알려 주고, 합치면 draft에 들어온다", async () => {
    await push("main", { "notice.md": "공지\n" });
    await push(branch, { "screens/cart.md": "# 장바구니\n" });
    const before = (await status()).json;
    expect(before).toMatchObject({ behindBy: 1, aheadBy: 1, mainFiles: ["notice.md"], draftFiles: ["screens/cart.md"], overlap: [] });
    const r = await catchUp();
    expect(r.status).toBe(201);
    expect(r.json.result).toBe("merged");
    expect(gh.state.refs[REPO]![branch]).toBe(r.json.sha);
    expect(gh.state.commits[r.json.sha]!.parents).toHaveLength(2); // 합치기 커밋: draft 기록은 그대로
    expect(fileAt(branch, "notice.md")).toBe("공지\n");
    expect(fileAt(branch, "screens/cart.md")).toBe("# 장바구니\n");
    expect((await status()).json).toMatchObject({ behindBy: 0, mainFiles: [] });
    expect((await getTicket(t.id)).events.some((e: any) => e.type === "main_merged")).toBe(true);
    // 다시 눌러도 이미 최신
    expect((await catchUp()).json).toEqual({ result: "upToDate" });
  });

  it("main과 draft가 같은 파일을 고쳤으면 '겹침'으로 경고하고, 자동으로 합치지 않는다", async () => {
    await push("main", { "README.md": "main에서 고침\n" });
    await push(branch, { "README.md": "draft에서 고침\n" });
    const s = (await status()).json;
    expect(s.overlap).toEqual(["README.md"]);
    const r = await catchUp();
    expect(r.status).toBe(409);
    expect(r.json.message).toContain("자동으로 합칠 수 없습니다");
    expect(fileAt(branch, "README.md")).toBe("draft에서 고침\n"); // 아무것도 바뀌지 않았다
  });

  it("같은 파일을 고치는 다른 진행 중 티켓을 알려 준다", async () => {
    const o = await ticket("같은 README를 고치는 티켓");
    await call(LEAD, "POST", `/projects/${P}/tickets/${o.id}/assign`, { assigneeId: DEV });
    const ob = (await call(DEV, "POST", `/projects/${P}/tickets/${o.id}/branch`)).json.branch;
    await push(ob, { "README.md": "또 다른 수정\n" });
    const s = (await status()).json;
    expect(s.others).toEqual(expect.arrayContaining([{ key: o.key, title: "같은 README를 고치는 티켓", files: ["README.md"] }]));
  });

  it("남의 티켓은 기획자가 합칠 수 없고, 검토 대기 중인 제출이 있으면 막는다", async () => {
    const o = await ticket("남의 티켓 2");
    await call(LEAD, "POST", `/projects/${P}/tickets/${o.id}/assign`, { assigneeId: DEV });
    await call(DEV, "POST", `/projects/${P}/tickets/${o.id}/branch`);
    expect((await catchUp(o.id, PLANNER)).status).toBe(403);

    const p = await ticket("제출 대기 중");
    await call(LEAD, "POST", `/projects/${P}/tickets/${p.id}/assign`, { assigneeId: PLANNER });
    const pb = (await call(PLANNER, "POST", `/projects/${P}/tickets/${p.id}/branch`)).json.branch;
    const base = gh.state.refs[REPO]![pb]!;
    const sub = await call(PLANNER, "POST", `/projects/${P}/tickets/${p.id}/submissions`, {
      baseSha: base,
      message: "대기",
      changes: [{ path: "wait.md", action: "add", contentBase64: Buffer.from("x\n").toString("base64") }],
    });
    expect(sub.status).toBe(201);
    await push("main", { "later.md": "나중\n" });
    const r = await catchUp(p.id, PLANNER);
    expect(r.status).toBe(409);
    expect(r.json.message).toContain("검토 대기 중인 제출 #1");
    // 대기 중인 제출 파일도 이 티켓이 고치는 파일로 본다
    expect((await status(p.id)).json.draftFiles).toContain("wait.md");
  });

  it("draft 브랜치가 없으면 알려 준다", async () => {
    const n = await ticket("브랜치 없음");
    expect((await status(n.id, LEAD)).status).toBe(400);
  });
});

describe("웹훅 수신 표시", () => {
  it("설치로 웹훅을 받으면 설정 화면용 상태에 마지막 수신 시각이 남는다", async () => {
    const [p] = await db.select().from(schema.projects).where(eq(schema.projects.id, P));
    await db.insert(schema.githubInstallations).values({ installationId: 777, orgId: p!.orgId, accountLogin: "demo-org" }).onConflictDoNothing();
    await db.update(schema.githubInstallations).set({ lastWebhookAt: null }).where(eq(schema.githubInstallations.installationId, 777));
    const before = (await call(LEAD, "GET", `/projects/${P}/github`)).json.installations.find((i: any) => i.id === 777);
    expect(before.lastWebhookAt).toBeNull();
    expect((await hook("ping", { zen: "hi", installation: { id: 777 } })).status).toBe(201);
    const after = (await call(LEAD, "GET", `/projects/${P}/github`)).json.installations.find((i: any) => i.id === 777);
    expect(Date.now() - new Date(after.lastWebhookAt).getTime()).toBeLessThan(60_000);
  });
});

describe("제출: 파일 모드(실행 권한)와 LFS", () => {
  let t: any;
  let head: string;
  const b64 = (v: string) => Buffer.from(v).toString("base64");
  const submit = (changes: unknown[]) =>
    call(PLANNER, "POST", `/projects/${P}/tickets/${t.id}/submissions`, { baseSha: head, message: "스크립트 고침", changes });
  const accept = (id: string) => call(LEAD, "POST", `/projects/${P}/submissions/${id}/review`, { decision: "accept" });
  const modeAt = (path: string) => {
    const c = gh.state.commits[gh.state.refs["demo-org/shop"]![t.branch]!]!;
    return gh.state.treeModes[c.tree]?.[path] ?? "100644";
  };

  beforeAll(async () => {
    t = await ticket("실행 파일 제출");
    await call(LEAD, "POST", `/projects/${P}/tickets/${t.id}/assign`, { assigneeId: PLANNER });
    t.branch = (await call(PLANNER, "POST", `/projects/${P}/tickets/${t.id}/branch`)).json.branch;
    // 브랜치에 실행 파일(100755)이 든 커밋을 얹는다
    const r = await fetch(`${gh.url}/_mock/commit`, {
      method: "POST",
      headers: { "content-type": "application/json" },
      body: JSON.stringify({
        fullName: "demo-org/shop",
        files: { "README.md": "shop\n", "run.sh": "#!/bin/sh\necho hi\n" },
        modes: { "run.sh": "100755" },
        parents: [gh.state.refs["demo-org/shop"]![t.branch]!],
        branch: t.branch,
      }),
    });
    head = ((await r.json()) as { sha: string }).sha;
  });

  it("모드를 보내지 않은 수정(예전 데스크톱)도 원본의 실행 권한을 지켜 커밋한다", async () => {
    const r = await submit([{ path: "run.sh", action: "modify", contentBase64: b64("#!/bin/sh\necho bye\n") }]);
    expect(r.status).toBe(201);
    expect(r.json.files[0]).toMatchObject({ path: "run.sh", mode: "100755" });
    expect((await accept(r.json.id)).status).toBe(201);
    expect(modeAt("run.sh")).toBe("100755");
    head = gh.state.refs["demo-org/shop"]![t.branch]!;
  });

  it("내용은 같고 실행 권한만 바꾼 것도 변경으로 받아 커밋한다", async () => {
    const r = await submit([{ path: "README.md", action: "modify", contentBase64: b64("shop\n"), mode: "100755" }]);
    expect(r.status).toBe(201);
    expect(r.json.files[0]).toMatchObject({ path: "README.md", mode: "100755", modeFrom: "100644", additions: 0, deletions: 0 });
    expect((await accept(r.json.id)).status).toBe(201);
    expect(modeAt("README.md")).toBe("100755");
    expect(modeAt("run.sh")).toBe("100755");
    head = gh.state.refs["demo-org/shop"]![t.branch]!;
  });

  it("Git LFS 포인터 파일은 거부한다 (실제 내용 없이 포인터만 커밋되지 않게)", async () => {
    const pointer = "version https://git-lfs.github.com/spec/v1\noid sha256:" + "0".repeat(64) + "\nsize 5\n";
    const r = await submit([{ path: "image.bin", action: "add", contentBase64: b64(pointer) }]);
    expect(r.status).toBe(400);
    expect(r.json.details[0].message).toContain("Git LFS");
  });

  it("큰 저장소(GitHub 이 파일 목록을 잘라 줄 때)에서도 필요한 폴더만 따라가 제출·수락하고, 2MB lockfile 도 받는다", async () => {
    gh.state.truncateTrees = true;
    try {
      const lock = "lockfileVersion: '9.0'\n" + "x".repeat(2 << 20);
      const r = await submit([
        { path: "run.sh", action: "modify", contentBase64: b64("#!/bin/sh\necho big\n") },
        { path: "deps/pnpm-lock.yaml", action: "add", contentBase64: b64(lock) },
      ]);
      expect(r.status).toBe(201);
      expect(r.json.files.find((f: any) => f.path === "run.sh")).toMatchObject({ mode: "100755" });
      expect((await accept(r.json.id)).status).toBe(201);
      expect(modeAt("run.sh")).toBe("100755");
      head = gh.state.refs["demo-org/shop"]![t.branch]!;
      // 잘린 목록에 없는 깊은 파일도 "이미 있는 파일"로 알아본다
      const again = await submit([{ path: "deps/pnpm-lock.yaml", action: "add", contentBase64: b64("x") }]);
      expect(again.json.details[0].message).toContain("이미 있는");
    } finally {
      gh.state.truncateTrees = false;
    }
  });

  it("모르는 모드는 형식 오류로 거부한다", async () => {
    expect((await submit([{ path: "x.md", action: "add", contentBase64: b64("x"), mode: "160000" }])).status).toBe(400);
  });
});

describe("제출 알림", () => {
  it("제출하면 팀장·개발자에게, 수락하면 제출한 기획자에게 알림이 간다", async () => {
    const { RealtimeService } = await import("../domain/realtime.service.js");
    const rt = app.get(RealtimeService);
    const unread = async (u: string) => (await call(u, "GET", `/projects/${P}/notifications`)).json;
    const t = await ticket("제출 알림 QA");
    await call(LEAD, "POST", `/projects/${P}/tickets/${t.id}/assign`, { assigneeId: PLANNER });
    const b = (await call(PLANNER, "POST", `/projects/${P}/tickets/${t.id}/branch`)).json.branch;
    await rt.tick();
    const before = { lead: (await unread(LEAD)).unread, dev: (await unread(DEV)).unread, planner: (await unread(PLANNER)).unread };
    const sub = await call(PLANNER, "POST", `/projects/${P}/tickets/${t.id}/submissions`, {
      baseSha: gh.state.refs["demo-org/shop"]![b],
      message: "알림 확인",
      changes: [{ path: "notify.md", action: "add", contentBase64: Buffer.from("알림\n").toString("base64") }],
    });
    expect(sub.status).toBe(201);
    await rt.tick();
    const lead = await unread(LEAD);
    expect(lead.unread).toBe(before.lead + 1);
    expect(lead.items[0]).toMatchObject({ type: "submitted", ticketKey: t.key, payload: { number: 1 } });
    expect((await unread(DEV)).unread).toBe(before.dev + 1);
    expect((await unread(PLANNER)).unread).toBe(before.planner); // 본인이 한 제출
    const r = await call(DEV, "POST", `/projects/${P}/submissions/${sub.json.id}/review`, { decision: "accept" });
    expect(r.status).toBe(201);
    await rt.tick();
    const pl = await unread(PLANNER);
    expect(pl.unread).toBe(before.planner + 1);
    expect(pl.items[0]).toMatchObject({ type: "submission_accepted", payload: { number: 1 } });
  });
});

describe("웹훅 감사 기록", () => {
  it("연결된 저장소의 웹훅은 그 프로젝트 감사 로그에 사건·결과와 함께 남는다 (서명이 틀린 것도)", async () => {
    const body = { action: "opened", repository: { id: 9001, full_name: "demo-org/shop" }, pull_request: { number: 77, head: { ref: "feature/x" }, title: "x" } };
    expect((await hook("pull_request", body, { secret: "틀린 비밀" })).status).toBe(401);
    expect((await hook("pull_request", body)).status).toBe(201);
    await new Promise((r) => setTimeout(r, 50));
    const items = (await call(LEAD, "GET", `/projects/${P}/audit?action=github.webhook&limit=5`)).json.items;
    expect(items[0]).toMatchObject({ action: "github.webhook", status: 201, actorId: null, detail: { event: "pull_request", webhookAction: "opened", repo: "demo-org/shop", pr: 77 } });
    expect(items[1]).toMatchObject({ status: 401, detail: { repo: "demo-org/shop" } });
  });
});

describe("웹훅이 오지 않는 설치: GitHub 을 직접 확인해 티켓 상태를 맞춘다", () => {
  it("push → 진행 중, PR → 리뷰, 머지 → 완료. 다시 확인해도 이력이 늘지 않고, 웹훅을 받는 설치는 건드리지 않는다", async () => {
    const svc = app.get(GithubService);
    const REPO_NAME = "demo-org/shop";
    // 이 설치는 웹훅을 받은 적이 없다고 친다
    await db.update(schema.githubInstallations).set({ lastWebhookAt: null });
    const x = await ticket("웹훅 없이 따라가기");
    await call(LEAD, "POST", `/projects/${P}/tickets/${x.id}/assign`, { assigneeId: DEV });
    const branch = (await call(DEV, "POST", `/projects/${P}/tickets/${x.id}/branch`)).json.branch as string;
    // push 로 "진행 중"이 되는 경로 시험: 브랜치는 만들었지만 아직 할당됨인 티켓(이 변경 전에 만든 것)처럼 되돌린다
    await db.update(schema.tickets).set({ status: "assigned" }).where(eq(schema.tickets.id, x.id));
    const status = async () => (await getTicket(x.id)).ticket.status;
    const events = async () => (await getTicket(x.id)).events.length;

    // 아직 커밋이 없으면 그대로
    await svc.pollWithoutWebhooks();
    expect(await status()).toBe("assigned");

    // 브랜치에 커밋 하나
    const base = gh.state.refs[REPO_NAME]![branch]!;
    const next = "7".repeat(40);
    gh.state.commits[next] = { tree: gh.state.commits[base]!.tree, parents: [base], message: "작업" };
    gh.state.refs[REPO_NAME]![branch] = next;
    await svc.pollWithoutWebhooks();
    expect(await status()).toBe("in_progress");
    const afterPush = await events();
    await svc.pollWithoutWebhooks();
    expect(await events()).toBe(afterPush);

    // 초안 PR 은 상태를 바꾸지 않고, 준비되면 리뷰
    const pr = { repo: REPO_NAME, number: 900, head: branch, base: "main", title: "작업", state: "open" as const, draft: true };
    gh.state.pulls.push(pr);
    await svc.pollWithoutWebhooks();
    expect(await status()).toBe("in_progress");
    pr.draft = false;
    await svc.pollWithoutWebhooks();
    expect(await status()).toBe("review");
    const afterPr = await events();
    await svc.pollWithoutWebhooks();
    expect(await events()).toBe(afterPr);

    // 웹훅을 받는 설치는 확인하지 않는다 (웹훅이 맡는다)
    await db.update(schema.githubInstallations).set({ lastWebhookAt: new Date() });
    Object.assign(pr, { state: "closed", merged: true });
    expect((await svc.pollWithoutWebhooks()).checked).toBe(0);
    expect(await status()).toBe("review");

    // 다시 웹훅이 없는 설치: 머지를 따라가 완료
    await db.update(schema.githubInstallations).set({ lastWebhookAt: null });
    const r = await svc.pollWithoutWebhooks();
    expect(r.moved).toContainEqual(expect.objectContaining({ handled: "pr_merged", ticket: x.key, status: "done" }));
    expect(await status()).toBe("done");
    expect((await getTicket(x.id)).ticket.prNumber).toBe(900);
  });
});

describe("한 프로젝트에 저장소 하나", () => {
  it("GitLab 저장소가 연결된 프로젝트에는 GitHub 저장소를 연결하지 못한다", async () => {
    const np = await call(LEAD, "POST", `/projects/${P}/new-project`, { key: "GHGL", name: "GitLab 쓰는 프로젝트" });
    expect(np.status).toBe(201);
    const [p] = await db.select().from(schema.projects).where(eq(schema.projects.id, np.json.id));
    await db.insert(schema.gitlabLinks).values({
      projectId: p!.id,
      orgId: p!.orgId,
      baseUrl: "https://gitlab.example.com",
      tokenSealed: "x",
      glProjectId: 1,
      fullName: "g/r",
      webUrl: "https://gitlab.example.com/g/r",
      cloneUrl: "https://gitlab.example.com/g/r.git",
      defaultBranch: "main",
    });
    const r = await call(LEAD, "POST", `/projects/${p!.id}/github/link`, { installationId: 777, repoId: 9002 });
    expect(r.status).toBe(409);
    expect(r.json.message).toContain("GitLab");
  });
});
