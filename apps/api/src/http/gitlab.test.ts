/**
 * GitLab 연동 QA (가짜 GitLab, GitHub App 없이).
 * 연결(토큰 봉인·웹훅) → 보호 브랜치 → draft 브랜치 → 제출 커밋 → 비교 → MR 웹훅·확인으로 티켓 상태 → 읽기 토큰 → 키트 MR → 끊기.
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
import { GL_DEVELOPER, GL_MAINTAINER, startMockGitlab } from "../dev/mock-gitlab.js";
import { GITLAB_DB_FILE, GITLAB_DB_INCLUDE } from "@cp/kit";
import { workflowTemplate } from "../domain/db-pipeline.service.js";
import { GitlabService } from "../domain/gitlab.service.js";
import { normalizeBaseUrl } from "../repo/gitlab-client.js";
import { gitlabHost } from "../repo/host.js";
import { BODY_LIMIT, buildAppModule, configureApp } from "./app.module.js";

const API = "https://api.test";
let app: NestFastifyApplication;
let db: Db;
let gl: Awaited<ReturnType<typeof startMockGitlab>>;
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

const shop = () => gl.state.projects.find((p) => p.id === 42)!;
const fileAt = (branch: string, path: string) => {
  const f = gl.state.commits[shop().branches[branch]!]!.files[path];
  return f ? { text: Buffer.from(gl.state.blobs[f.blob]!, "base64").toString(), mode: f.mode } : undefined;
};
const ticket = async (title: string) => (await call(LEAD, "POST", `/projects/${P}/tickets`, { title })).json;
const getTicket = async (id: string) => (await call(LEAD, "GET", `/projects/${P}/tickets/${id}`)).json.ticket;
const b64 = (s: string) => Buffer.from(s).toString("base64");
/** GitLab 이 보내는 것처럼 */
const hook = (event: string, body: unknown, token = shop().hooks[0]?.token ?? "", uuid?: string) =>
  call(null, "POST", "/gitlab/webhook", body, { "x-gitlab-event": event, "x-gitlab-token": token, ...(uuid ? { "x-gitlab-event-uuid": uuid } : {}) });
const project = { id: 42, path_with_namespace: "team/shop", default_branch: "main" };

beforeAll(async () => {
  gl = await startMockGitlab(0);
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
  await gl?.close();
});

describe("GitLab 주소", () => {
  it("https 만 받고(내 PC 시험 서버는 http 도), 끝의 / 와 /api/v4 는 떼어 낸다", () => {
    expect(normalizeBaseUrl("https://gitlab.com/")).toBe("https://gitlab.com");
    expect(normalizeBaseUrl("https://git.example.co.kr/gitlab/api/v4")).toBe("https://git.example.co.kr/gitlab");
    expect(normalizeBaseUrl("http://127.0.0.1:8080", {})).toBe("http://127.0.0.1:8080");
    expect(() => normalizeBaseUrl("http://127.0.0.1:8080", { NODE_ENV: "production" })).toThrow("https://");
    expect(() => normalizeBaseUrl("http://git.example.co.kr")).toThrow("https://");
    expect(normalizeBaseUrl("http://git.example.co.kr", { GITLAB_ALLOW_HTTP: "1" })).toBe("http://git.example.co.kr");
    expect(() => normalizeBaseUrl("https://u:p@gitlab.com")).toThrow("계정");
  });
});

describe("연결", () => {
  const link = (body: Record<string, string>, user = LEAD) => call(user, "POST", `/projects/${P}/gitlab/link`, { baseUrl: gl.url, project: "team/shop", token: GL_MAINTAINER, ...body });

  it("처음엔 연결이 없다. 팀장만 연결할 수 있다", async () => {
    expect((await call(LEAD, "GET", `/projects/${P}/gitlab`)).json).toEqual({ link: null });
    expect((await link({}, DEV)).status).toBe(403);
  });

  it("잘못된 토큰·없는 프로젝트·빈 저장소·http 주소는 이유를 알려 준다", async () => {
    expect((await link({ token: "glpat-wrong-token" })).json.message).toContain("토큰을 받지 않습니다");
    expect((await link({ project: "team/nope" })).json.message).toContain("찾을 수 없습니다");
    expect((await link({ project: "team/empty" })).json.message).toContain("빈 저장소");
    expect((await link({ baseUrl: "http://git.example.co.kr" })).json.message).toContain("https://");
    expect((await link({ project: "../../etc" })).status).toBe(400);
  });

  it("Developer 토큰이면 웹훅 없이 연결하고(1분마다 확인), 왜 그런지 알려 준다", async () => {
    const r = await link({ token: GL_DEVELOPER, project: `${gl.url}/team/shop.git` });
    expect(r.status).toBe(201);
    expect(r.json.link).toMatchObject({ fullName: "team/shop", defaultBranch: "main", webhook: false, protected: false });
    expect(r.json.note).toContain("Maintainer");
  });

  it("Maintainer 토큰으로 다시 연결하면 웹훅을 만들고, 토큰은 응답·감사 로그·DB 에 그대로 남지 않는다", async () => {
    const r = await link({});
    expect(r.status).toBe(201);
    expect(r.json.link.webhook).toBe(true);
    expect(r.json.note).toBeNull();
    expect(shop().hooks).toHaveLength(1);
    expect(shop().hooks[0]!.url).toBe(`${API}/gitlab/webhook`);
    expect(JSON.stringify(r.json)).not.toContain(GL_MAINTAINER);
    const [row] = await db.select().from(schema.gitlabLinks).where(eq(schema.gitlabLinks.projectId, P));
    expect(row!.tokenSealed).not.toContain(GL_MAINTAINER);
    expect(row!.hookSecretSealed).not.toContain(shop().hooks[0]!.token);
    const logs = await db.select().from(schema.auditLogs).where(eq(schema.auditLogs.action, "gitlab.link"));
    expect(logs.length).toBeGreaterThan(0);
    expect(JSON.stringify(logs)).not.toContain(GL_MAINTAINER);
    expect(logs.at(-1)!.detail).toMatchObject({ project: "team/shop" });
  });

  it("같은 저장소를 다른 프로젝트에 또 연결하지 못하고, GitHub 저장소가 있는 프로젝트에도 연결하지 못한다", async () => {
    const other = await call(LEAD, "POST", `/projects/${P}/new-project`, { key: "GLX", name: "다른 프로젝트" });
    expect(other.status).toBe(201);
    const linkOther = () => call(LEAD, "POST", `/projects/${other.json.id}/gitlab/link`, { baseUrl: gl.url, project: "team/shop", token: GL_MAINTAINER });
    expect((await linkOther()).json.message).toContain("다른 프로젝트");
    const [op] = await db.select().from(schema.projects).where(eq(schema.projects.id, other.json.id));
    await db.insert(schema.repoLinks).values({ projectId: op!.id, orgId: op!.orgId, installationId: 1, repoId: 1, fullName: "o/r", defaultBranch: "main" });
    const r = await linkOther();
    expect(r.status).toBe(409);
    expect(r.json.message).toContain("GitHub");
  });
});

describe("기본 브랜치 보호", () => {
  const protect = (body: unknown) => call(LEAD, "POST", `/projects/${P}/gitlab/protect`, body);

  it("무료판: 직접 push 를 막고(머지는 Maintainer), 승인 수는 Premium 만 된다고 알려 준다", async () => {
    const r = await protect({ approvals: 1, bypass: { admins: false, actions: false, deployKeys: false, users: [] } });
    expect(r.status).toBe(201);
    expect(r.json).toMatchObject({ protected: true, created: true });
    expect(r.json.note).toContain("Premium");
    expect(shop().protected.main).toMatchObject({ push: 0, merge: 40, allow_force_push: false });
    expect((await call(LEAD, "GET", `/projects/${P}/gitlab`)).json.link.protected).toBe(true);
  });

  it("Premium: 승인 규칙을 걸고, 관리자 예외면 Maintainer 는 push 할 수 있다. 다시 걸면 고친다", async () => {
    gl.state.premium = true;
    const r = await protect({ approvals: 2, bypass: { admins: true, actions: false, deployKeys: false, users: [] } });
    expect(r.json).toMatchObject({ created: false, note: null });
    expect(shop().protected.main!.push).toBe(40);
    expect(shop().approvalRules).toEqual([expect.objectContaining({ name: "Control Plane", approvals_required: 2, protected_branch_ids: [shop().protected.main!.id] })]);
    await protect({ approvals: 1, bypass: { admins: false, actions: false, deployKeys: false, users: [] } });
    expect(shop().approvalRules).toHaveLength(1);
    expect((await call(LEAD, "GET", `/projects/${P}/gitlab/protect`)).json.settings).toEqual({
      approvals: 1,
      bypass: { admins: false, actions: false, deployKeys: false, users: [] },
    });
  });

  it("시작하기: GitLab 저장소로 연결·보호를 마치면 끝난 것으로 세고, GitHub App·배포 승인(GitHub 만) 단계는 없다", async () => {
    const r = (await call(LEAD, "GET", `/projects/${P}/onboarding`)).json;
    const by = Object.fromEntries(r.items.map((i: any) => [i.id, i]));
    expect(by.github_app).toBeUndefined();
    expect(by.approval).toBeUndefined();
    expect(by.repo).toMatchObject({ done: true, card: "GitLab 저장소" });
    expect(by.repo.detail).toMatch(/^GitLab · /);
    expect(by.protection).toMatchObject({ done: true, card: "GitLab 저장소" });
  });

  it("CI·배포 키·사람별 예외는 GitLab 에서 고르지 못한다고 알려 준다", async () => {
    const r = await protect({ approvals: 1, bypass: { admins: false, actions: true, deployKeys: false, users: [] } });
    expect(r.status).toBe(400);
    expect(r.json.message).toContain("Maintainer");
  });
});

describe("draft 브랜치 → 제출 → 커밋", () => {
  let t: any;
  let branch: string;
  const head = () => shop().branches[branch]!;
  const submit = (changes: unknown[], baseSha = head(), user = PLANNER) =>
    call(user, "POST", `/projects/${P}/tickets/${t.id}/submissions`, { baseSha, message: "장바구니 문구", changes });

  beforeAll(async () => {
    t = await ticket("GitLab 제출 흐름");
    await call(LEAD, "POST", `/projects/${P}/tickets/${t.id}/assign`, { assigneeId: PLANNER });
  });

  it("draft 브랜치를 GitLab 에 만들고 GitLab 주소를 돌려준다", async () => {
    const r = await call(PLANNER, "POST", `/projects/${P}/tickets/${t.id}/branch`);
    expect(r.status).toBe(201);
    branch = r.json.branch;
    expect(branch).toMatch(/^draft\//);
    expect(r.json.url).toBe(`${gl.url}/team/shop/-/tree/${branch}`);
    expect(head()).toBe(shop().branches.main);
    expect((await call(PLANNER, "POST", `/projects/${P}/tickets/${t.id}/branch`)).json.created).toBe(false);
  });

  it("제출의 diff 는 GitLab 원본과 비교해 만들고, 수락하면 커밋 하나로 올린다 (실행 권한 포함)", async () => {
    const r = await submit([
      { path: "screens/cart.md", action: "modify", contentBase64: b64("장바구니 v2\n") },
      { path: "scripts/run.sh", action: "add", contentBase64: b64("#!/bin/sh\necho hi\n"), mode: "100755" },
      { path: "README.md", action: "delete" },
    ]);
    expect(r.status).toBe(201);
    const files = (await call(LEAD, "GET", `/projects/${P}/tickets/${t.id}/submissions`)).json[0].files;
    expect(files.find((f: any) => f.path === "screens/cart.md").patch).toContain("+장바구니 v2");
    const acc = await call(DEV, "POST", `/projects/${P}/submissions/${r.json.id}/review`, { decision: "accept" });
    expect(acc.status).toBe(201);
    expect(acc.json.commitSha).toBe(head());
    expect(fileAt(branch, "screens/cart.md")).toEqual({ text: "장바구니 v2\n", mode: "100644" });
    expect(fileAt(branch, "scripts/run.sh")).toEqual({ text: "#!/bin/sh\necho hi\n", mode: "100755" });
    expect(fileAt(branch, "README.md")).toBeUndefined();
    expect(gl.state.commits[head()]!.message).toContain("장바구니 문구");
  });

  it("실행 권한만 바꿔도 커밋된다 (chmod)", async () => {
    const r = await submit([{ path: "scripts/run.sh", action: "modify", contentBase64: b64("#!/bin/sh\necho hi\n"), mode: "100644" }]);
    expect(r.status).toBe(201);
    await call(DEV, "POST", `/projects/${P}/submissions/${r.json.id}/review`, { decision: "accept" });
    expect(fileAt(branch, "scripts/run.sh")!.mode).toBe("100644");
  });

  it("제출한 뒤 브랜치에 다른 커밋이 올라갔으면 덮어쓰지 않고 다시 동기화하라고 한다", async () => {
    const r = await submit([{ path: "screens/cart.md", action: "modify", contentBase64: b64("v3\n") }]);
    await fetch(`${gl.url}/_mock/push`, { method: "POST", body: JSON.stringify({ project: 42, branch, files: { "other.md": "dev\n" } }) });
    const acc = await call(DEV, "POST", `/projects/${P}/submissions/${r.json.id}/review`, { decision: "accept" });
    expect(acc.status).toBe(409);
    expect(fileAt(branch, "screens/cart.md")!.text).toBe("장바구니 v2\n");
  });

  it("심볼릭 링크는 GitLab 으로 커밋할 수 없다고 알려 준다", async () => {
    const r = await submit([{ path: "link", action: "add", contentBase64: b64("README.md"), mode: "120000" }]);
    const acc = await call(DEV, "POST", `/projects/${P}/submissions/${r.json.id}/review`, { decision: "accept" });
    expect(acc.status).toBe(400);
    expect(acc.json.message).toContain("심볼릭 링크");
  });

  it("main 과 비교해 뒤처진 커밋·겹치는 파일을 보여 준다 (GitLab compare)", async () => {
    await fetch(`${gl.url}/_mock/push`, { method: "POST", body: JSON.stringify({ project: 42, branch: "main", files: { "screens/cart.md": "main 쪽 수정\n" } }) });
    const r = await call(PLANNER, "GET", `/projects/${P}/tickets/${t.id}/branch-status`);
    expect(r.status).toBe(200);
    expect(r.json).toMatchObject({ behindBy: 1, mainFiles: ["screens/cart.md"], overlap: ["screens/cart.md"] });
    expect(r.json.aheadBy).toBeGreaterThan(0);
    expect((await call(PLANNER, "POST", `/projects/${P}/tickets/${t.id}/catch-up`)).json.message).toContain("Rebase");
  });

  it("큰 저장소: 파일 목록을 쪽을 넘기며 다 받는다", async () => {
    gl.state.treePageSize = 2;
    const [row] = await db.select().from(schema.gitlabLinks).where(eq(schema.gitlabLinks.projectId, P));
    const tree = await gitlabHost(row!).treeOf(head());
    expect([...tree.files.keys()].sort()).toEqual(["other.md", "package.json", "screens/cart.md", "scripts/run.sh"]);
    expect(tree.dirs).toEqual(new Set(["screens", "scripts"]));
    gl.state.treePageSize = 100;
  });
});

describe("MR → 티켓 상태 (웹훅)", () => {
  let t: any;
  let branch: string;
  const mr = (action: string, extra: Record<string, unknown> = {}) => ({
    object_kind: "merge_request",
    project,
    object_attributes: { iid: 7, url: `${gl.url}/team/shop/-/merge_requests/7`, title: "장바구니", action, source_branch: branch, target_branch: "main", draft: false, created_at: new Date().toISOString(), ...extra },
  });

  beforeAll(async () => {
    t = await ticket("MR 추적");
    await call(LEAD, "POST", `/projects/${P}/tickets/${t.id}/assign`, { assigneeId: DEV });
    branch = (await call(DEV, "POST", `/projects/${P}/tickets/${t.id}/branch`)).json.branch;
    // push 로 "진행 중"이 되는 경로 시험: 브랜치는 만들었지만 아직 할당됨인 티켓(이 변경 전에 만든 것)처럼 되돌린다
    await db.update(schema.tickets).set({ status: "assigned" }).where(eq(schema.tickets.id, t.id));
  });

  it("비밀 토큰이 틀리면 거부한다", async () => {
    expect((await hook("Merge Request Hook", mr("open"), "wrong")).status).toBe(401);
    expect((await hook("Merge Request Hook", mr("open"), "")).status).toBe(401);
  });

  it("푸시하면 진행 중, MR 을 열면 리뷰, 같은 이벤트가 두 번 와도 한 번만", async () => {
    const push = await hook("Push Hook", { object_kind: "push", ref: `refs/heads/${branch}`, after: "f".repeat(40), project_id: 42, project, commits: [{}] });
    expect(push.json).toMatchObject({ handled: "pushed", status: "in_progress" });
    const r = await hook("Merge Request Hook", mr("open"), undefined, "uuid-1");
    expect(r.json).toMatchObject({ handled: "pr_opened", status: "review" });
    expect((await hook("Merge Request Hook", mr("open"), undefined, "uuid-1")).json).toEqual({ handled: "duplicate" });
    const tk = await getTicket(t.id);
    expect(tk).toMatchObject({ status: "review", prNumber: 7, prUrl: `${gl.url}/team/shop/-/merge_requests/7` });
    const evs = await db.select().from(schema.ticketEvents).where(eq(schema.ticketEvents.ticketId, t.id));
    expect(evs.find((e) => e.type === "pr_opened")!.payload).toMatchObject({ via: "gitlab", number: 7 });
    expect((await call(LEAD, "GET", `/projects/${P}/gitlab`)).json.link.lastWebhookAt).not.toBeNull();
  });

  it("닫으면 진행 중으로, 머지하면 완료와 머지 커밋", async () => {
    expect((await hook("Merge Request Hook", mr("close", { state: "closed" }))).json.status).toBe("in_progress");
    await hook("Merge Request Hook", mr("reopen"));
    const m = await hook("Merge Request Hook", mr("merge", { state: "merged", merge_commit_sha: "e".repeat(40) }));
    expect(m.json).toMatchObject({ handled: "pr_merged", status: "done" });
    expect((await getTicket(t.id)).mergeSha).toBe("e".repeat(40));
  });

  it("감사 로그에 GitLab 웹훅과 프로젝트가 남는다", async () => {
    const logs = await db.select().from(schema.auditLogs).where(eq(schema.auditLogs.action, "gitlab.webhook"));
    const merged = logs.find((l) => (l.detail as any).webhookAction === "merge");
    expect(merged).toMatchObject({ projectId: P, detail: expect.objectContaining({ mr: 7, repo: "team/shop", event: "Merge Request Hook" }) });
  });
});

describe("웹훅 없이 확인", () => {
  it("MR 을 열고 머지한 것을 GitLab 에서 직접 확인해 티켓을 맞춘다", async () => {
    const t = await ticket("확인으로 맞추기");
    await call(LEAD, "POST", `/projects/${P}/tickets/${t.id}/assign`, { assigneeId: DEV });
    const branch = (await call(DEV, "POST", `/projects/${P}/tickets/${t.id}/branch`)).json.branch;
    // push 로 "진행 중"이 되는 경로 시험: 브랜치는 만들었지만 아직 할당됨인 티켓(이 변경 전에 만든 것)처럼 되돌린다
    await db.update(schema.tickets).set({ status: "assigned" }).where(eq(schema.tickets.id, t.id));
    const svc = new GitlabService(db, API);
    // 웹훅이 왔던 연결은 건너뛴다 (force 로만)
    expect((await svc.pollWithoutWebhooks()).checked).toBe(0);
    await fetch(`${gl.url}/_mock/push`, { method: "POST", body: JSON.stringify({ project: 42, branch, files: { "a.md": "a\n" } }) });
    expect((await svc.pollWithoutWebhooks({ force: true })).moved).toContainEqual(expect.objectContaining({ handled: "pushed", ticket: t.key }));
    const [row] = await db.select().from(schema.gitlabLinks).where(eq(schema.gitlabLinks.projectId, P));
    const opened = await gitlabHost(row!).openPull({ head: branch, base: "main", title: `${t.key} 작업`, body: "" });
    expect((await svc.pollWithoutWebhooks({ force: true })).moved).toContainEqual(expect.objectContaining({ handled: "pr_opened", ticket: t.key }));
    await fetch(`${gl.url}/_mock/merge`, { method: "POST", body: JSON.stringify({ project: 42, iid: opened.number }) });
    await svc.pollWithoutWebhooks({ force: true });
    const tk = await getTicket(t.id);
    expect(tk.status).toBe("done");
    expect(tk.mergeSha).toBe(shop().branches.main);
    // 배포 연결: 머지 커밋이 그 뒤 main 커밋에 들어 있는지 GitLab 비교로 안다
    await fetch(`${gl.url}/_mock/push`, { method: "POST", body: JSON.stringify({ project: 42, branch: "main", files: { "later.md": "x\n" } }) });
    const host = gitlabHost(row!);
    expect((await host.compare(tk.mergeSha, shop().branches.main!)).behindBy).toBe(0);
    expect((await host.compare(shop().branches.main!, tk.mergeSha)).behindBy).toBeGreaterThan(0);
  });
});

describe("읽기 토큰 · 키트 · 끊기", () => {
  it("clone 용 읽기 토큰은 GitLab 배포 토큰(read_repository)이고, 만료 전엔 다시 쓴다", async () => {
    const a = await call(PLANNER, "POST", `/projects/${P}/github/read-token`);
    expect(a.status).toBe(201);
    expect(a.json).toMatchObject({ cloneUrl: `${gl.url}/team/shop.git`, fullName: "team/shop", username: expect.stringMatching(/^gitlab\+deploy-token-/) });
    expect(shop().deployTokens).toHaveLength(1);
    expect(shop().deployTokens[0]!.scopes).toEqual(["read_repository"]);
    const b = await call(DEV, "POST", `/projects/${P}/github/read-token`);
    expect(b.json.token).toBe(a.json.token);
    expect(shop().deployTokens).toHaveLength(1);
  });

  it("키트는 GitLab MR 로 넣고, GitHub Actions 대신 .gitlab-ci.yml·MR 틀을 넣는다", async () => {
    const st = await call(LEAD, "GET", `/projects/${P}/kit`);
    expect(st.status).toBe(200);
    expect(st.json).toMatchObject({ host: "gitlab", repo: "team/shop", pull: null });
    expect(st.json.files.some((f: any) => f.path.startsWith(".github/"))).toBe(false);
    expect(st.json.files.map((f: any) => f.path)).toEqual(expect.arrayContaining([".gitlab-ci.yml", ".gitlab/merge_request_templates/Default.md", ".gitlab/CODEOWNERS"]));
    expect(st.json.modules.ci.label).toBe("GitLab CI");
    expect(st.json.options.modules).toContain("ci");
    const r = await call(LEAD, "POST", `/projects/${P}/kit`, { modules: ["claude", "ci", "pr"] });
    expect(r.status).toBe(201);
    expect(r.json.message).toMatch(/^MR !\d+을 열었습니다/);
    const m = shop().mrs.find((x) => x.source_branch === "control-plane/claude-kit")!;
    expect(m).toMatchObject({ target_branch: "main", state: "opened" });
    expect(m.description).toContain("Control Plane 이 만든 MR");
    expect(m.description).toContain("**GitLab CI**");
    expect(fileAt("control-plane/claude-kit", ".claude/KIT.md")).toBeDefined();
    expect(Object.keys(gl.state.commits[shop().branches["control-plane/claude-kit"]!]!.files).some((p) => p.startsWith(".github/"))).toBe(false);
    expect(fileAt("control-plane/claude-kit", ".gitlab-ci.yml")?.text).toContain('$CI_PIPELINE_SOURCE == "merge_request_event"');
    expect(fileAt("control-plane/claude-kit", ".gitlab/merge_request_templates/Default.md")).toBeDefined();
    expect((await call(LEAD, "GET", `/projects/${P}/kit`)).json.pull).toMatchObject({ number: m.iid });
  });

  it("DB 파이프라인: 변수(가림·보호)·일정·파이프라인 파일 MR 을 넣고, dev DB 주소는 어디에도 남기지 않는다", async () => {
    const DEV_DB = "postgres://ro:Sup3rSecretPw@db.internal:5432/app";
    const before = (await call(LEAD, "GET", `/projects/${P}/db/pipeline`)).json;
    expect(before).toMatchObject({ host: "gitlab", repo: "team/shop", workflow: "missing", schedule: null, variables: {}, secrets: [] });

    const r = await call(LEAD, "POST", `/projects/${P}/db/pipeline/install`, { apiUrl: "https://cp.example.test/", devDbUrl: DEV_DB, runner: "" });
    expect(r.status).toBe(201);
    expect(r.json.steps.map((s: any) => [s.step, s.ok])).toEqual([["variables", true], ["dev_db_url", true], ["ci_token", true], ["schedule", true], ["workflow", true]]);
    expect(r.json.pull).toMatchObject({ number: expect.any(Number) });
    expect(JSON.stringify(r.json)).not.toContain("Sup3rSecretPw");
    // 변수: 보통 변수는 값 그대로, 비밀은 가림·숨김·보호
    const vars = Object.fromEntries(shop().variables.map((v) => [v.key, v]));
    expect(vars.CPLANE_API_URL).toMatchObject({ value: "https://cp.example.test", masked: false, protected: false });
    expect(vars.CPLANE_PROJECT!.value).toBe(before.project);
    expect(vars.DEV_DB_URL).toMatchObject({ value: DEV_DB, masked: true, hidden: true, protected: true, raw: true });
    expect(vars.CPLANE_TOKEN).toMatchObject({ masked: true, hidden: true, protected: true });
    expect(vars.CPLANE_TOKEN!.value).toMatch(/^cpat_/);
    // 일정: 매일 03:17 한국 시간, CP_DB_PIPELINE=1
    expect(shop().schedules).toEqual([expect.objectContaining({ description: "Control Plane DB", ref: "main", cron: "17 3 * * *", cron_timezone: "Asia/Seoul", variables: [{ key: "CP_DB_PIPELINE", value: "1" }] })]);
    // MR 브랜치: 파이프라인 파일 + .gitlab-ci.yml(없었으므로 include 만)
    const mr = shop().mrs.find((m) => m.source_branch === "control-plane/db-pipeline")!;
    expect(mr.description).toContain("Control Plane이 만든 MR");
    expect(fileAt("control-plane/db-pipeline", GITLAB_DB_FILE)?.text).toBe(workflowTemplate(before.project, "gitlab"));
    expect(fileAt("control-plane/db-pipeline", ".gitlab-ci.yml")?.text).toBe(GITLAB_DB_INCLUDE);
    // dev DB 주소는 Control Plane DB(감사 로그 포함)에 없다
    const dump = JSON.stringify(await db.select().from(schema.auditLogs)) + JSON.stringify(await db.select().from(schema.gitlabLinks));
    expect(dump).not.toContain("Sup3rSecretPw");

    // 머지 전: 아직 없음 · MR 대기, 머지 뒤: 설치됨
    const mid = (await call(LEAD, "GET", `/projects/${P}/db/pipeline`)).json;
    expect(mid).toMatchObject({ workflow: "missing", pull: { number: mr.iid }, secrets: expect.arrayContaining(["DEV_DB_URL", "CPLANE_TOKEN"]), schedule: { cron: "17 3 * * *", active: true } });
    expect(mid.variables).toEqual({ CPLANE_API_URL: "https://cp.example.test", CPLANE_PROJECT: before.project });
    await fetch(`${gl.url}/_mock/merge`, { method: "POST", body: JSON.stringify({ project: 42, iid: mr.iid }) });
    const after = (await call(LEAD, "GET", `/projects/${P}/db/pipeline`)).json;
    expect(after).toMatchObject({ workflow: "installed", problems: [] });

    // 다시 설치: 일정·파일은 그대로, 새 MR 없음. 러너 태그를 주면 CP_RUNNER
    const again = (await call(LEAD, "POST", `/projects/${P}/db/pipeline/install`, { apiUrl: "https://cp.example.test", runner: "dev-db" })).json;
    expect(again.ok).toBe(true);
    expect(again.pull).toBeNull();
    expect(again.steps.find((s: any) => s.step === "schedule").detail).toContain("이미 있습니다");
    expect(shop().schedules).toHaveLength(1);
    expect(shop().variables.find((v) => v.key === "CP_RUNNER")?.value).toBe("dev-db");
  });

  it("DB 파이프라인: 예전 GitLab 이 가리기를 거절하면 보호만 하고 알린다. include: 가 이미 있는 .gitlab-ci.yml 은 손대지 않는다. Developer 토큰은 무엇을 켤지 알려 준다", async () => {
    gl.state.strictMask = true;
    try {
      const r = (await call(LEAD, "POST", `/projects/${P}/db/pipeline/install`, { apiUrl: "https://cp.example.test", devDbUrl: "postgres://ro:pw@db:5432/app?sslmode=require" })).json;
      expect(r.steps.find((s: any) => s.step === "dev_db_url")).toMatchObject({ ok: true, detail: expect.stringContaining("가림은 못 켬") });
      expect(shop().variables.find((v) => v.key === "DEV_DB_URL")).toMatchObject({ masked: false, protected: true });
      const st = (await call(LEAD, "GET", `/projects/${P}/db/pipeline`)).json;
      expect(st.problems.join(" ")).toContain("DEV_DB_URL 가 가려지지 않았습니다");
      expect(st.variables.DEV_DB_URL).toBeUndefined();
    } finally {
      gl.state.strictMask = false;
    }

    // 사용자의 .gitlab-ci.yml 에 이미 include: 가 있으면 파일만 두고 include 는 직접 더하라고
    await fetch(`${gl.url}/_mock/push`, { method: "POST", body: JSON.stringify({ project: 42, branch: "main", files: { ".gitlab-ci.yml": "include:\n  - local: ci/build.yml\n" } }) });
    const st = (await call(LEAD, "GET", `/projects/${P}/db/pipeline`)).json;
    expect(st.workflow).toBe("outdated");
    expect(st.problems.join(" ")).toContain("include 가 필요합니다");
    const r = (await call(LEAD, "POST", `/projects/${P}/db/pipeline/install`, { apiUrl: "https://cp.example.test" })).json;
    expect(r.ok).toBe(false);
    expect(r.steps.find((s: any) => s.step === "workflow")).toMatchObject({ ok: false, detail: expect.stringContaining(`- local: ${GITLAB_DB_FILE}`) });

    // 연결 토큰이 Developer 면 변수·일정에서 무엇이 모자란지
    const [link] = await db.select().from(schema.gitlabLinks).where(eq(schema.gitlabLinks.projectId, P));
    const { seal } = await import("../deploy/secrets.js");
    await db.update(schema.gitlabLinks).set({ tokenSealed: seal(GL_DEVELOPER) }).where(eq(schema.gitlabLinks.projectId, P));
    try {
      const d = (await call(LEAD, "POST", `/projects/${P}/db/pipeline/install`, { apiUrl: "https://cp.example.test" })).json;
      expect(d.steps.find((s: any) => s.step === "variables")).toMatchObject({ ok: false, detail: expect.stringContaining("Maintainer") });
    } finally {
      await db.update(schema.gitlabLinks).set({ tokenSealed: link!.tokenSealed }).where(eq(schema.gitlabLinks.projectId, P));
    }
  });

  it("끊으면 웹훅을 지우고 연결을 없앤다", async () => {
    expect((await call(DEV, "DELETE", `/projects/${P}/gitlab`)).status).toBe(403);
    expect((await call(LEAD, "DELETE", `/projects/${P}/gitlab`)).status).toBe(200);
    expect(shop().hooks).toHaveLength(0);
    expect((await call(LEAD, "GET", `/projects/${P}/gitlab`)).json).toEqual({ link: null });
  });
});
