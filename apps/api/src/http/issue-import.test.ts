/**
 * 이미 쓰던 이슈를 티켓으로 가져오기 (가짜 GitHub·GitLab·Azure DevOps).
 * 열린 것만 · PR 은 빼고 · 제목·본문·라벨·담당자 옮기기 · 두 번 가져오지 않기 · 팀장만 · 권한이 없을 때 고칠 방법 안내.
 */
import "reflect-metadata";
import { generateKeyPairSync, randomBytes } from "node:crypto";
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
import { seal, setMasterKeyForTest } from "../deploy/secrets.js";
import { AZ_ADMIN, AZ_ORG, startMockAzure } from "../dev/mock-azure.js";
import { MOCK_APP_CLIENT_ID, MOCK_APP_CLIENT_SECRET, MOCK_APP_SLUG, startMockGithub } from "../dev/mock-github.js";
import { GL_MAINTAINER, startMockGitlab } from "../dev/mock-gitlab.js";
import { JIRA_EMAIL, JIRA_TOKEN, startMockJira } from "../dev/mock-jira.js";
import { adfToText, htmlToText, lines, priorityOf, taskList } from "../domain/issue-import.service.js";
import { matchTopics } from "../domain/notion-read.js";
import { readGithubAppConfig } from "../github/config.js";
import { BODY_LIMIT, buildAppModule, configureApp } from "./app.module.js";

let app: NestFastifyApplication;
let db: Db;
let gh: Awaited<ReturnType<typeof startMockGithub>>;
let gl: Awaited<ReturnType<typeof startMockGitlab>>;
let az: Awaited<ReturnType<typeof startMockAzure>>;
let jr: Awaited<ReturnType<typeof startMockJira>>;
let P: string, LEAD: string, DEV: string, PLANNER: string, ORG: string;

async function call(user: string, method: string, url: string, body?: unknown) {
  const res = await app
    .getHttpAdapter()
    .getInstance()
    .inject({
      method: method as "GET",
      url,
      headers: { "x-user-id": user, ...(body !== undefined ? { "content-type": "application/json" } : {}) },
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

const preview = (user = LEAD) => call(user, "GET", `/projects/${P}/issue-import`);
const importIds = (ids: string[], user = LEAD) => call(user, "POST", `/projects/${P}/issue-import`, { ids });
const ticketOf = async (key: string) => {
  const list = (await call(LEAD, "GET", `/projects/${P}/tickets`)).json as any[];
  return list.find((t) => t.key === key);
};
const unlinkAll = async () => {
  await db.delete(schema.repoLinks).where(eq(schema.repoLinks.projectId, P));
  await db.delete(schema.gitlabLinks).where(eq(schema.gitlabLinks.projectId, P));
  await db.delete(schema.azureLinks).where(eq(schema.azureLinks.projectId, P));
};

beforeAll(async () => {
  setMasterKeyForTest(randomBytes(32));
  const { publicKey, privateKey } = generateKeyPairSync("rsa", { modulusLength: 2048 });
  gh = await startMockGithub(0, { appPublicKey: publicKey.export({ type: "spki", format: "pem" }).toString() });
  gl = await startMockGitlab(0);
  az = await startMockAzure(0);
  jr = await startMockJira(0);
  const d = drizzle(new PGlite(), { schema });
  await migrate(d, { migrationsFolder: fileURLToPath(new URL("../../drizzle", import.meta.url)) });
  db = d as unknown as Db;
  const seeded = await seedDemo(db);
  P = seeded.project.id;
  ORG = seeded.project.orgId;
  [LEAD, DEV, PLANNER] = seeded.people.map((p) => p.id) as [string, string, string];
  const env = {
    GITHUB_APP_ID: "12345",
    GITHUB_APP_SLUG: MOCK_APP_SLUG,
    GITHUB_APP_PRIVATE_KEY: privateKey.export({ type: "pkcs8", format: "pem" }).toString(),
    GITHUB_WEBHOOK_SECRET: "s".repeat(32),
    GITHUB_APP_CLIENT_ID: MOCK_APP_CLIENT_ID,
    GITHUB_APP_CLIENT_SECRET: MOCK_APP_CLIENT_SECRET,
    GITHUB_OAUTH_BASE: gh.url,
    GITHUB_API_BASE: gh.url,
  };
  app = await NestFactory.create<NestFastifyApplication>(
    buildAppModule(db, readAuthConfig({ CORS_ORIGINS: "http://web.test" }), readGithubAppConfig(env)),
    new FastifyAdapter({ bodyLimit: BODY_LIMIT }),
    { logger: false },
  );
  configureApp(app);
  await app.init();
  await app.getHttpAdapter().getInstance().ready();
});

afterAll(async () => {
  await app?.close();
  await Promise.all([gh?.close(), gl?.close(), az?.close(), jr?.close()]);
  setMasterKeyForTest(undefined);
});

describe("글 옮기기", () => {
  it("체크 목록은 완료 조건으로, HTML 은 글로, 라벨에서 우선순위를 찾는다", () => {
    expect(taskList("설명\n- [ ] 배지 4종\n- [x] 색 정하기\n* [ ]  새로 고침 없이 \n- 그냥 목록")).toEqual(["배지 4종", "색 정하기", "새로 고침 없이"]);
    expect(htmlToText("<div>첫 줄<br>둘째 &amp; 셋째</div><ul><li>가</li><li>나&nbsp;다</li></ul>&#54620;")).toBe("첫 줄\n둘째 & 셋째\n\n- 가\n- 나 다\n한");
    expect(lines(htmlToText("<ol><li>로그인된다</li><li>2. 로그아웃된다</li></ol>"))).toEqual(["로그인된다", "로그아웃된다"]);
    expect(priorityOf(["bug", "priority: high"])).toBe("high");
    expect(priorityOf(["P0"])).toBe("urgent");
    expect(priorityOf(["긴급"])).toBe("urgent");
    expect(priorityOf(["frontend"])).toBeNull();
    expect(priorityOf(["type::bug", "priority::high"])).toBe("high");
  });

  it("업종마다 다른 토픽에 도구별 라벨 계층을 맞춘다", () => {
    const hospital = ["진료", "진료>예약", "진료>문진", "수납"];
    expect(matchTopics(["진료::예약"], hospital)).toEqual(["진료>예약"]); // GitLab 범위 라벨
    expect(matchTopics(["문진"], hospital)).toEqual(["진료>문진"]); // 하위 이름만
    expect(matchTopics(["수납", "P2"], hospital)).toEqual(["수납"]);
    const wms = ["Inbound", "Inventory", "Inventory>Cycle Count"];
    expect(matchTopics(["inbound", "Inventory/Cycle Count"], wms)).toEqual(["Inbound", "Inventory>Cycle Count"]); // 대소문자, GitHub식 «/»
    expect(matchTopics(["과제-채점"], ["과제", "과제>채점"])).toEqual(["과제>채점"]); // Jira 라벨엔 공백·«>»를 못 쓴다
    expect(matchTopics(["결제 › 환불"], ["결제", "결제>환불"])).toEqual(["결제>환불"]); // Notion
    // 하위 이름이 여러 곳에 있으면 고르지 않는다
    expect(matchTopics(["설정"], ["앱>설정", "웹>설정"])).toEqual([]);
    // 이름에 «-»가 든 토픽은 그대로 맞춘다
    expect(matchTopics(["e-커머스"], ["e-커머스"])).toEqual(["e-커머스"]);
  });
});

describe("연결된 저장소가 없거나 Bitbucket 이면", () => {
  it("무엇을 하면 되는지 알려 준다", async () => {
    const r = await preview();
    expect(r.status).toBe(404);
    expect(r.json.message).toContain("저장소를 먼저 연결");
  });
});

describe("GitHub 이슈", () => {
  const FULL = "demo-org/shop";
  beforeAll(async () => {
    await db.insert(schema.repoLinks).values({ projectId: P, orgId: ORG, installationId: 777, repoId: 9001, fullName: FULL, defaultBranch: "main" });
    gh.state.issues.push(
      { repo: FULL, number: 1, title: "환불 사유 고르기", body: "환불할 때 사유를 고른다\n\n- [ ] 사유 5종\n- [ ] 기타는 직접 입력", state: "open", labels: ["결제>환불", "priority: high", "frontend"], assignees: ["demo-dev"] },
      { repo: FULL, number: 2, title: "닫힌 이슈", state: "closed" },
      { repo: FULL, number: 3, title: "PR 은 이슈 목록에 섞여 온다", state: "open", pull: true },
      { repo: FULL, number: 4, title: "모르는 사람이 맡은 이슈", body: null, state: "open", assignees: ["someone-else"] },
      { repo: "demo-org/admin", number: 5, title: "다른 저장소", state: "open" },
    );
  });

  it("팀장만 볼 수 있다", async () => {
    expect((await preview(DEV)).status).toBe(403);
    expect((await preview(PLANNER)).status).toBe(403);
    expect((await importIds([`${FULL}#1`], DEV)).status).toBe(403);
  });

  // 설치 토큰은 잠시 기억해 두므로, 토큰을 처음 받기 전에 본다
  it("App 에 이슈 권한이 없으면 GitHub 설정에서 켜는 방법을 알려 준다", async () => {
    gh.state.granted = { metadata: "read", contents: "write", pull_requests: "write" };
    const r = await preview();
    gh.state.granted = undefined;
    expect(r.status).toBe(403);
    expect(r.json.message).toContain("Issues 를 Read-only");
  });

  it("열린 이슈만, PR·다른 저장소는 빼고 보인다. 담당자가 멤버와 맞는지도 보인다", async () => {
    const r = await preview();
    expect(r.status).toBe(200);
    expect(r.json.source).toEqual({ kind: "github", name: FULL, label: "GitHub" });
    expect(r.json.items.map((i: any) => i.ref)).toEqual(["#4", "#1"]);
    const one = r.json.items.find((i: any) => i.ref === "#1");
    expect(one).toMatchObject({ externalId: `${FULL}#1`, title: "환불 사유 고르기", priority: "high", criteria: 2, assignee: "demo-dev", assigneeMember: { id: DEV, name: "개발자" }, importedAs: null });
    expect(r.json.items.find((i: any) => i.ref === "#4").assigneeMember).toBeNull();
    // 미리보기에도 완료 조건으로 옮길 체크 목록 줄은 보이지 않는다
    expect(one.excerpt).not.toContain("[ ]");
  });

  it("가져오면 제목·본문·완료 조건·토픽·우선순위가 옮겨지고, 담당자가 멤버면 할당된다. 다시 가져와도 하나만 생긴다", async () => {
    const r = await importIds([`${FULL}#1`, `${FULL}#4`, `${FULL}#2`, "demo-org/shop#999"]);
    expect(r.status).toBe(201);
    expect(r.json.created).toHaveLength(2);
    // 닫힌 이슈·없는 이슈는 가져오지 않는다 (목록을 바깥에서 다시 읽는다)
    expect(r.json.missing).toBe(2);
    const k1 = r.json.created.find((c: any) => c.title === "환불 사유 고르기");
    expect(k1.assignee).toBe("개발자");
    const t = await ticketOf(k1.key);
    expect(t).toMatchObject({ status: "assigned", assigneeId: DEV, priority: "high", topics: ["결제>환불"], acceptanceCriteria: ["사유 5종", "기타는 직접 입력"] });
    expect(t.description).toContain("환불할 때 사유를 고른다");
    // 완료 조건으로 옮긴 체크 목록은 설명에 다시 넣지 않는다
    expect(t.description).not.toContain("[ ]");
    expect(t.description).toContain(`원본: GitHub ${FULL} #1 - https://github.com/${FULL}/issues/1`);
    expect(t.description).toContain("라벨: priority: high, frontend");
    const t4 = await ticketOf(r.json.created.find((c: any) => c.title === "모르는 사람이 맡은 이슈").key);
    expect(t4).toMatchObject({ status: "backlog", assigneeId: null, description: `원본: GitHub ${FULL} #4 - https://github.com/${FULL}/issues/4` });

    // 이력: 누가 가져왔는지(팀장), 어디서 왔는지
    const detail = (await call(LEAD, "GET", `/projects/${P}/tickets/${t.id}`)).json;
    expect(detail.events.find((e: any) => e.type === "created").payload.via).toBe("github");
    expect(detail.events.find((e: any) => e.type === "assigned")).toMatchObject({ actorId: LEAD, payload: { assigneeId: DEV, via: "github" } });

    const again = await importIds([`${FULL}#1`]);
    expect(again.json).toMatchObject({ created: [], skipped: 1 });
    const after = (await preview()).json.items;
    expect(after.find((i: any) => i.ref === "#1").importedAs).toBe(k1.key);
    const all = (await call(LEAD, "GET", `/projects/${P}/tickets`)).json as any[];
    expect(all.filter((x) => x.title === "환불 사유 고르기")).toHaveLength(1);
    // 감사 로그
    const logs = await db.select().from(schema.auditLogs).where(eq(schema.auditLogs.action, "ticket.import"));
    expect(logs.length).toBeGreaterThan(0);
  });

  afterAll(unlinkAll);
});

describe("GitLab 이슈", () => {
  beforeAll(async () => {
    await db.insert(schema.gitlabLinks).values({
      projectId: P,
      orgId: ORG,
      baseUrl: gl.url,
      tokenSealed: seal(GL_MAINTAINER),
      glProjectId: 42,
      fullName: "team/shop",
      webUrl: `${gl.url}/team/shop`,
      cloneUrl: `${gl.url}/team/shop.git`,
      defaultBranch: "main",
    });
    const shop = gl.state.projects.find((p) => p.id === 42)!;
    // 100개를 넘으면 다음 쪽까지 읽는다
    for (let i = 1; i <= 105; i++) shop.issues.push({ iid: i, title: `이슈 ${i}`, state: i === 50 ? "closed" : "opened", labels: i === 105 ? ["회원", "urgent"] : [], assignees: i === 105 ? [{ username: "kim", name: "개발자" }] : [] });
    shop.issues.find((x) => x.iid === 105)!.description = "회원 탈퇴\n- [ ] 30일 뒤 삭제";
  });

  it("쪽을 넘겨 열린 이슈를 다 읽고, 표시 이름으로도 멤버를 찾는다", async () => {
    const r = await preview();
    expect(r.status).toBe(200);
    expect(r.json.source).toMatchObject({ kind: "gitlab", name: "team/shop" });
    expect(r.json.items).toHaveLength(104);
    const top = r.json.items[0];
    expect(top).toMatchObject({ externalId: "42#105", ref: "#105", priority: "urgent", assigneeMember: { id: DEV } });
    const c = await importIds(["42#105"]);
    const t = await ticketOf(c.json.created[0].key);
    expect(t).toMatchObject({ topics: ["회원"], priority: "urgent", assigneeId: DEV, acceptanceCriteria: ["30일 뒤 삭제"] });
    expect(t.description).toContain("원본: GitLab team/shop #105");
  });

  it("GitHub 에서 가져온 것과 번호가 겹쳐도 출처가 달라 따로 센다", async () => {
    const items = (await preview()).json.items as any[];
    expect(items.find((i) => i.ref === "#1").importedAs).toBeNull();
  });

  afterAll(unlinkAll);
});

describe("Azure Boards 작업 항목", () => {
  beforeAll(async () => {
    await db.insert(schema.azureLinks).values({
      projectId: P,
      orgId: ORG,
      baseUrl: `${az.url}/${AZ_ORG}`,
      tokenSealed: seal(AZ_ADMIN),
      adoProjectId: az.state.project.id,
      adoProject: az.state.project.name,
      repoId: "r1",
      repoName: "shop",
      fullName: "Shop-App/shop",
      webUrl: `${az.url}/${AZ_ORG}/Shop%20App/_git/shop`,
      cloneUrl: `${az.url}/${AZ_ORG}/Shop%20App/_git/shop`,
      defaultBranch: "main",
    });
    az.state.workItems.push(
      {
        id: 120,
        fields: {
          "System.Title": "관리자 로그인 기록",
          "System.State": "Active",
          "System.WorkItemType": "User Story",
          "System.Description": "<div>관리자가 로그인하면 <b>기록</b>을 남긴다</div>",
          "Microsoft.VSTS.Common.AcceptanceCriteria": "<ul><li>IP 를 남긴다</li><li>90일 보관</li></ul>",
          "System.Tags": "관리자; 보안",
          "Microsoft.VSTS.Common.Priority": 1,
          "System.AssignedTo": { displayName: "Kim", uniqueName: "demo-dev@contoso.com" },
        },
      },
      { id: 121, fields: { "System.Title": "끝난 일", "System.State": "Done", "System.WorkItemType": "Task" } },
      { id: 122, fields: { "System.Title": "버그", "System.State": "New", "System.WorkItemType": "Bug", "Microsoft.VSTS.TCM.ReproSteps": "<p>1. 누른다</p>" } },
    );
  });

  it("닫히지 않은 작업 항목을 읽고, HTML 설명·인수 조건·태그·우선순위·담당자(메일 앞부분)를 옮긴다", async () => {
    const r = await preview();
    expect(r.status).toBe(200);
    expect(r.json.source).toMatchObject({ kind: "azure", name: "Shop App", label: "Azure Boards" });
    expect(r.json.items.map((i: any) => i.ref).sort()).toEqual(["#120", "#122"]);
    expect(r.json.items.find((i: any) => i.ref === "#120")).toMatchObject({ kind: "User Story", priority: "high", criteria: 2, assigneeMember: { id: DEV } });
    const c = await importIds([`${az.state.project.id}#120`, `${az.state.project.id}#122`]);
    expect(c.json.created).toHaveLength(2);
    const t = await ticketOf(c.json.created.find((x: any) => x.title === "관리자 로그인 기록").key);
    expect(t).toMatchObject({ topics: ["관리자"], priority: "high", assigneeId: DEV, acceptanceCriteria: ["IP 를 남긴다", "90일 보관"] });
    expect(t.description).toContain("관리자가 로그인하면 기록을 남긴다");
    expect(t.description).toContain("라벨: 보안");
    expect(t.description).toContain("_workitems/edit/120");
    const bug = await ticketOf(c.json.created.find((x: any) => x.title === "버그").key);
    expect(bug.description).toContain("1. 누른다");
  });

  it("토큰에 작업 항목 읽기 범위가 없으면 고칠 방법을 알려 준다", async () => {
    az.state.denyWorkItems = true;
    const r = await preview();
    az.state.denyWorkItems = false;
    expect(r.status).toBe(403);
    expect(r.json.message).toContain("Work Items (Read)");
  });

  afterAll(unlinkAll);
});

describe("Bitbucket", () => {
  it("이슈가 없으니 Jira 를 안내한다", async () => {
    await db.insert(schema.bitbucketLinks).values({
      projectId: P,
      orgId: ORG,
      tokenSealed: seal("x"),
      workspace: "ws",
      repoSlug: "shop",
      repoUuid: "{u}",
      fullName: "ws/shop",
      webUrl: "https://bitbucket.org/ws/shop",
      cloneUrl: "https://bitbucket.org/ws/shop.git",
      defaultBranch: "main",
    } as any);
    const r = await preview();
    expect(r.status).toBe(400);
    expect(r.json.message).toContain("Jira");
  });
});

const adf = (...content: unknown[]) => ({ type: "doc", version: 1, content });
const para = (text: string) => ({ type: "paragraph", content: [{ type: "text", text }] });

describe("Jira 설명(ADF)", () => {
  it("문단·제목·목록·코드는 글로, 할 일 목록은 완료 조건으로", () => {
    const criteria: string[] = [];
    const text = adfToText(
      adf(
        { type: "heading", attrs: { level: 2 }, content: [{ type: "text", text: "배경" }] },
        { type: "paragraph", content: [{ type: "text", text: "첫 줄" }, { type: "hardBreak" }, { type: "text", text: "둘째 줄 " }, { type: "mention", attrs: { text: "@김" } }] },
        { type: "bulletList", content: [{ type: "listItem", content: [para("가")] }, { type: "listItem", content: [para("나")] }] },
        { type: "taskList", content: [{ type: "taskItem", attrs: { state: "TODO" }, content: [{ type: "text", text: "쿠폰 적용" }] }, { type: "taskItem", attrs: { state: "DONE" }, content: [{ type: "text", text: "가격 표시" }] }] },
        { type: "codeBlock", content: [{ type: "text", text: "npm test" }] },
      ),
      criteria,
    );
    expect(text).toBe("## 배경\n\n첫 줄\n둘째 줄 @김\n\n- 가\n- 나\n\n- [ ] 쿠폰 적용\n- [x] 가격 표시\n\n```\nnpm test\n```");
    expect(criteria).toEqual(["쿠폰 적용", "가격 표시"]);
    expect(adfToText(null)).toBe("");
  });
});

describe("Jira 직접 연결", () => {
  const link = (body: Record<string, string>, user = LEAD) =>
    call(user, "PUT", `/projects/${P}/jira`, { baseUrl: `${jr.url}/jira/software/projects/ACME/boards/1`, email: JIRA_EMAIL, token: JIRA_TOKEN, projectKey: "acme", ...body });

  beforeAll(() => {
    jr.state.pageSize = 2;
    jr.state.issues.push(
      { id: "10001", key: "ACME-1", project: "ACME", summary: "장바구니 쿠폰", description: adf(para("쿠폰을 장바구니에서 적용"), { type: "taskList", content: [{ type: "taskItem", attrs: { state: "TODO" }, content: [{ type: "text", text: "쿠폰 하나만" }] }] }), status: "To Do", labels: ["결제"], priority: "Highest", issuetype: "스토리", assignee: { displayName: "개발자" } },
      { id: "10002", key: "ACME-2", project: "ACME", summary: "끝난 일", status: "Done" },
      { id: "10003", key: "ACME-3", project: "ACME", summary: "진행 중 버그", status: "In Progress", priority: "Low", issuetype: "버그", assignee: { displayName: "Kim", emailAddress: "demo-dev@acme.com" } },
      { id: "10004", key: "ACME-4", project: "ACME", summary: "담당 없음", status: "To Do" },
      { id: "10005", key: "OTHER-1", project: "OTHER", summary: "다른 프로젝트", status: "To Do" },
    );
  });

  it("연결 전에는 Jira 가 없다고, 팀장만 연결한다", async () => {
    expect((await call(LEAD, "GET", `/projects/${P}/jira`)).json).toEqual({ link: null });
    expect((await call(LEAD, "GET", `/projects/${P}/issue-import?source=jira`)).json.message).toContain("Jira 카드에서 먼저 연결");
    expect((await link({}, DEV)).status).toBe(403);
  });

  it("틀린 토큰·없는 프로젝트·http 주소·잘못된 키는 이유를 알려 준다", async () => {
    expect((await link({ token: "wrong-token-123" })).json.message).toContain("API 토큰");
    expect((await link({ projectKey: "NOPE" })).json.message).toContain("NOPE 를 찾을 수 없습니다");
    expect((await link({ baseUrl: "http://acme.atlassian.net" })).json.message).toContain("https://");
    expect((await link({ projectKey: "1abc" })).status).toBe(400);
  });

  it("연결하면 사이트 주소만 남기고, 토큰은 응답·DB·감사 로그에 그대로 남지 않는다", async () => {
    const r = await link({});
    expect(r.status).toBe(200);
    expect(r.json.link).toMatchObject({ baseUrl: jr.url, email: JIRA_EMAIL, projectKey: "ACME", projectName: "Acme 웹" });
    expect(JSON.stringify(r.json)).not.toContain(JIRA_TOKEN);
    const [row] = await db.select().from(schema.jiraLinks).where(eq(schema.jiraLinks.projectId, P));
    expect(row!.tokenSealed).not.toContain(JIRA_TOKEN);
    const logs = await db.select().from(schema.auditLogs).where(eq(schema.auditLogs.action, "jira.link"));
    expect(logs.length).toBeGreaterThan(0);
    expect(JSON.stringify(logs)).not.toContain(JIRA_TOKEN);
    expect(JSON.stringify(logs)).not.toContain(JIRA_EMAIL);
    // Bitbucket 저장소와 함께 쓸 수 있다
    expect((await call(LEAD, "GET", `/projects/${P}/issue-import/sources`)).json).toEqual({ repo: null, jira: { kind: "jira", name: "ACME Acme 웹", label: "Jira" } });
  });

  it("끝나지 않은 이슈를 쪽을 넘겨 읽고, 우선순위·종류·담당자(이름·메일 앞부분)를 맞춘다", async () => {
    const r = await call(LEAD, "GET", `/projects/${P}/issue-import?source=jira`);
    expect(r.status).toBe(200);
    expect(r.json.items.map((i: any) => i.ref)).toEqual(["ACME-4", "ACME-3", "ACME-1"]);
    expect(r.json.items.find((i: any) => i.ref === "ACME-1")).toMatchObject({ externalId: "10001", kind: "스토리", priority: "urgent", criteria: 1, assigneeMember: { id: DEV } });
    expect(r.json.items.find((i: any) => i.ref === "ACME-3")).toMatchObject({ priority: "low", assigneeMember: { id: DEV } });
    expect(jr.state.log.filter((l) => l.includes("/search/jql")).length).toBeGreaterThanOrEqual(2);
  });

  it("가져오면 ADF 설명·할 일(완료 조건)·라벨이 옮겨지고, 두 번 가져오지 않는다", async () => {
    const c = await call(LEAD, "POST", `/projects/${P}/issue-import`, { source: "jira", ids: ["10001", "10003"] });
    expect(c.status).toBe(201);
    expect(c.json.created).toHaveLength(2);
    const t = await ticketOf(c.json.created.find((x: any) => x.title === "장바구니 쿠폰").key);
    expect(t).toMatchObject({ topics: ["결제"], priority: "urgent", assigneeId: DEV, status: "assigned", acceptanceCriteria: ["쿠폰 하나만"] });
    expect(t.description).toContain("쿠폰을 장바구니에서 적용");
    expect(t.description).toContain(`원본: Jira ACME-1 - ${jr.url}/browse/ACME-1`);
    const again = await call(LEAD, "POST", `/projects/${P}/issue-import`, { source: "jira", ids: ["10001"] });
    expect(again.json).toMatchObject({ created: [], skipped: 1 });
    expect((await call(LEAD, "GET", `/projects/${P}/issue-import?source=jira`)).json.items.find((i: any) => i.ref === "ACME-1").importedAs).toBe(t.key);
  });

  it("토큰이 지워졌으면 다시 연결하라고 알려 준다", async () => {
    await db.update(schema.jiraLinks).set({ tokenSealed: seal("revoked-token-123") }).where(eq(schema.jiraLinks.projectId, P));
    const r = await call(LEAD, "GET", `/projects/${P}/issue-import?source=jira`);
    expect(r.status).toBe(403);
    expect(r.json.message).toContain("새 토큰으로 다시 연결");
  });

  it("끊으면 가져오기 목록에서 빠지고, 이미 가져온 티켓은 남는다", async () => {
    expect((await call(DEV, "DELETE", `/projects/${P}/jira`)).status).toBe(403);
    expect((await call(LEAD, "DELETE", `/projects/${P}/jira`)).json).toEqual({ link: null });
    expect((await call(LEAD, "GET", `/projects/${P}/issue-import/sources`)).json.jira).toBeNull();
    const all = (await call(LEAD, "GET", `/projects/${P}/tickets`)).json as any[];
    expect(all.some((x) => x.title === "장바구니 쿠폰")).toBe(true);
  });
});
