/**
 * 페르소나 QA: 팀장·개발자·기획자가 실제로 겪을 흐름과 실수를 HTTP 레벨에서 재현한다.
 * DB는 PGlite(메모리)라 Docker 없이 돌아간다.
 */
import "reflect-metadata";
import { fileURLToPath } from "node:url";
import { PGlite } from "@electric-sql/pglite";
import { NestFactory } from "@nestjs/core";
import { FastifyAdapter, type NestFastifyApplication } from "@nestjs/platform-fastify";
import { drizzle } from "drizzle-orm/pglite";
import { migrate } from "drizzle-orm/pglite/migrator";
import { afterAll, beforeAll, describe, expect, it } from "vitest";
import type { Db } from "../db/client.js";
import * as schema from "../db/schema.js";
import { buildAppModule, configureApp } from "./app.module.js";

let app: NestFastifyApplication;
let P: string, P2: string;
let LEAD: string, DEV: string, DEV2: string, PLANNER: string, PLANNER2: string, OUTSIDER: string;

async function call(user: string | null, method: string, url: string, body?: unknown) {
  const res = await app
    .getHttpAdapter()
    .getInstance()
    .inject({
      method: method as "GET",
      url,
      headers: { ...(user ? { "x-user-id": user } : {}), ...(body !== undefined ? { "content-type": "application/json" } : {}) },
      payload: body !== undefined ? (typeof body === "string" ? body : JSON.stringify(body)) : undefined,
    });
  let json: any;
  try {
    json = res.json();
  } catch {
    json = res.body;
  }
  return { status: res.statusCode, json };
}

const draftOf = (topics: string[] = ["결제>환불"], children = 1) => ({
  ticket: {
    title: "환불 사유 선택형으로 변경",
    background: "문의 증가",
    acceptanceCriteria: ["사유 5종 선택"],
    topics,
    impact: ["front"],
    priority: "medium",
    children: Array.from({ length: children }, (_, i) => ({
      title: `프로토타입 ${i + 1}`,
      background: "사본 작업",
      acceptanceCriteria: ["화면 표시"],
      topics,
      impact: ["front"],
      priority: "low",
    })),
  },
  questions: [],
});

beforeAll(async () => {
  const d = drizzle(new PGlite(), { schema });
  await migrate(d, { migrationsFolder: fileURLToPath(new URL("../../drizzle", import.meta.url)) });
  const db = d as unknown as Db;
  const [org] = await db.insert(schema.organizations).values({ name: "o" }).returning();
  const tpl = { version: 1, topics: ["결제", "결제>환불", "회원"], maxChildren: 5, requireAcceptanceCriteria: true };
  const [p, p2] = await db
    .insert(schema.projects)
    .values([
      { orgId: org!.id, key: "PRJ", name: "p", ticketTemplate: tpl },
      { orgId: org!.id, key: "OTH", name: "p2", ticketTemplate: tpl },
    ])
    .returning();
  P = p!.id;
  P2 = p2!.id;
  const us = await db
    .insert(schema.users)
    .values(["lead", "dev", "dev2", "planner", "planner2", "outsider"].map((n) => ({ githubLogin: n, name: n })))
    .returning();
  [LEAD, DEV, DEV2, PLANNER, PLANNER2, OUTSIDER] = us.map((u) => u.id) as [string, string, string, string, string, string];
  const roles = ["lead", "developer", "developer", "planner", "planner"] as const;
  await db.insert(schema.memberships).values(roles.map((role, i) => ({ projectId: P, userId: us[i]!.id, orgId: org!.id, role })));
  // 다른 프로젝트에는 팀장만 멤버
  await db.insert(schema.memberships).values({ projectId: P2, userId: LEAD, orgId: org!.id, role: "lead" });

  app = await NestFactory.create<NestFastifyApplication>(buildAppModule(db), new FastifyAdapter(), { logger: false });
  configureApp(app);
  await app.init();
  await app.getHttpAdapter().getInstance().ready();
});

afterAll(async () => {
  await app?.close();
});

describe("공통: 잘못된 요청은 500이 아니라 의미 있는 4xx로 답한다", () => {
  it("헤더 없음 → 401", async () => {
    expect((await call(null, "GET", `/projects/${P}/tickets`)).status).toBe(401);
  });
  it("UUID가 아닌 프로젝트·티켓 ID → 404", async () => {
    expect((await call(LEAD, "GET", `/projects/not-a-uuid/tickets`)).status).toBe(404);
    expect((await call(LEAD, "GET", `/projects/${P}/tickets/abc`)).status).toBe(404);
    expect((await call(DEV, "POST", `/projects/${P}/tickets/abc/claim`)).status).toBe(404);
  });
  it("깨진 JSON 본문 → 400", async () => {
    expect((await call(LEAD, "POST", `/projects/${P}/tickets`, "{bad")).status).toBe(400);
  });
  it("프로젝트 멤버가 아니면 403, 없는 프로젝트는 404", async () => {
    expect((await call(OUTSIDER, "GET", `/projects/${P}/tickets`)).status).toBe(403);
    expect((await call(LEAD, "GET", `/projects/00000000-0000-0000-0000-000000000000/tickets`)).status).toBe(404);
  });
  it("공백만 있는 제목은 거부한다", async () => {
    expect((await call(LEAD, "POST", `/projects/${P}/tickets`, { title: "   " })).status).toBe(400);
  });
});

describe("개발 모드 API 토큰", () => {
  it("개발 모드에서는 아이디로 바로 토큰을 받아 Bearer로 쓸 수 있다", async () => {
    const r = await call(null, "POST", "/auth/dev/token", { login: "planner" });
    expect(r.status).toBe(201);
    const res = await app.getHttpAdapter().getInstance().inject({ method: "GET", url: "/me", headers: { authorization: `Bearer ${r.json.token}` } });
    expect(res.json().user.login).toBe("planner");
    expect((await call(null, "POST", "/auth/dev/token", { login: "nobody" })).status).toBe(404);
  });
});

describe("브라우저 호출 (CORS)", () => {
  it("웹 화면에서 PATCH(상태 변경)가 허용된다", async () => {
    const res = await app.getHttpAdapter().getInstance().inject({
      method: "OPTIONS",
      url: `/projects/${P}/tickets/x/status`,
      headers: {
        origin: "http://localhost:5173",
        "access-control-request-method": "PATCH",
        "access-control-request-headers": "content-type,x-user-id",
      },
    });
    expect(res.statusCode).toBeLessThan(300);
    expect(String(res.headers["access-control-allow-methods"])).toContain("PATCH");
  });
  it("허용되지 않은 출처는 CORS 헤더를 받지 못한다", async () => {
    const res = await app.getHttpAdapter().getInstance().inject({
      method: "OPTIONS",
      url: `/projects/${P}/tickets`,
      headers: { origin: "https://evil.example", "access-control-request-method": "GET" },
    });
    expect(res.headers["access-control-allow-origin"]).toBeUndefined();
  });
});

describe("팀장 페르소나", () => {
  it("다른 프로젝트의 티켓을 이 프로젝트 경로로 조회할 수 없다", async () => {
    const other = await call(LEAD, "POST", `/projects/${P2}/tickets`, { title: "다른 프로젝트" });
    expect(other.status).toBe(201);
    expect((await call(LEAD, "GET", `/projects/${P}/tickets/${other.json.id}`)).status).toBe(404);
  });

  it("진행 중인 티켓의 담당자를 바꿔도 상태가 '할당됨'으로 되돌아가지 않는다", async () => {
    const t = (await call(LEAD, "POST", `/projects/${P}/tickets`, { title: "재할당" })).json;
    const c = (await call(DEV, "POST", `/projects/${P}/tickets/${t.id}/claim`)).json;
    await call(DEV, "PATCH", `/projects/${P}/tickets/${t.id}/status`, { status: "in_progress", version: c.version });
    const r = await call(LEAD, "POST", `/projects/${P}/tickets/${t.id}/assign`, { assigneeId: DEV2 });
    expect(r.status).toBe(201);
    expect(r.json.status).toBe("in_progress");
    expect(r.json.assigneeId).toBe(DEV2);
  });

  it("같은 초안을 두 번 동시에 승인해도 티켓은 한 번만 생긴다", async () => {
    const s = (await call(PLANNER, "POST", `/projects/${P}/specs`, { title: "동시 승인", body: "b" })).json;
    const d = (await call(PLANNER, "POST", `/projects/${P}/specs/${s.id}/drafts`, { output: draftOf(), generatedBy: "manual" })).json;
    const [a, b] = await Promise.all([
      call(LEAD, "POST", `/projects/${P}/drafts/${d.id}/decision`, { decision: "approved" }),
      call(LEAD, "POST", `/projects/${P}/drafts/${d.id}/decision`, { decision: "approved" }),
    ]);
    expect([a.status, b.status].sort()).toEqual([201, 409]);
    const list = (await call(LEAD, "GET", `/projects/${P}/tickets`)).json as { sourceSpecId: string }[];
    expect(list.filter((t) => t.sourceSpecId === s.id)).toHaveLength(2); // 상위 1 + 하위 1
  });

  it("이미 승인된 기획서의 예전 초안을 다시 승인할 수 없다", async () => {
    const s = (await call(PLANNER, "POST", `/projects/${P}/specs`, { title: "초안 두 개", body: "b" })).json;
    const d1 = (await call(PLANNER, "POST", `/projects/${P}/specs/${s.id}/drafts`, { output: draftOf(), generatedBy: "manual" })).json;
    const d2 = (await call(PLANNER, "POST", `/projects/${P}/specs/${s.id}/drafts`, { output: draftOf(), generatedBy: "manual" })).json;
    expect((await call(LEAD, "POST", `/projects/${P}/drafts/${d2.id}/decision`, { decision: "approved" })).status).toBe(201);
    expect((await call(LEAD, "POST", `/projects/${P}/drafts/${d1.id}/decision`, { decision: "approved" })).status).toBe(409);
  });

  it("다른 프로젝트 경로로 초안을 결정할 수 없다", async () => {
    const s = (await call(PLANNER, "POST", `/projects/${P}/specs`, { title: "경로", body: "b" })).json;
    const d = (await call(PLANNER, "POST", `/projects/${P}/specs/${s.id}/drafts`, { output: draftOf(), generatedBy: "manual" })).json;
    expect((await call(LEAD, "POST", `/projects/${P2}/drafts/${d.id}/decision`, { decision: "approved" })).status).toBe(404);
  });

  it("목록의 statusAt 은 지금 상태가 된 때다 (만든 때 → 가져가기 → 상태 변경 순으로 늦어진다)", async () => {
    const t = (await call(LEAD, "POST", `/projects/${P}/tickets`, { title: "상태 시각" })).json;
    const at = async () => ((await call(LEAD, "GET", `/projects/${P}/tickets`)).json as { id: string; statusAt: string }[]).find((x) => x.id === t.id)!.statusAt;
    const made = await at();
    expect(new Date(made).getTime()).toBe(new Date(t.createdAt).getTime());
    await new Promise((r) => setTimeout(r, 5));
    const c = (await call(DEV, "POST", `/projects/${P}/tickets/${t.id}/claim`)).json;
    const claimed = await at();
    expect(claimed > made).toBe(true);
    await new Promise((r) => setTimeout(r, 5));
    await call(DEV, "PATCH", `/projects/${P}/tickets/${t.id}/status`, { status: "in_progress", version: c.version });
    expect((await at()) > claimed).toBe(true);
    // 다른 프로젝트의 이력은 섞이지 않는다
    const other = (await call(LEAD, "GET", `/projects/${P2}/tickets`)).json as { id: string }[];
    expect(other.some((x) => x.id === t.id)).toBe(false);
  });

  it("상위 토픽으로 필터하면 하위 토픽 티켓도 나온다 (결제 → 결제>환불 포함)", async () => {
    await call(LEAD, "POST", `/projects/${P}/tickets`, { title: "환불 토픽", topics: ["결제>환불"] });
    const r = (await call(LEAD, "GET", `/projects/${P}/tickets?topic=${encodeURIComponent("결제")}`)).json as { title: string }[];
    expect(r.map((t) => t.title)).toContain("환불 토픽");
    const exact = (await call(LEAD, "GET", `/projects/${P}/tickets?topic=${encodeURIComponent("결")}`)).json as unknown[];
    expect(exact).toHaveLength(0); // 접두 글자만 같은 토픽은 포함하지 않는다
  });

  it("템플릿에 없는 토픽으로 티켓을 만들 수 없다", async () => {
    expect((await call(LEAD, "POST", `/projects/${P}/tickets`, { title: "x", topics: ["배송"] })).status).toBe(400);
  });
  describe("초안 결정: 사유와 팀장 수정", () => {
    const newDraft = async (title: string, output: unknown = draftOf()) => {
      const s = (await call(PLANNER, "POST", `/projects/${P}/specs`, { title, body: "b" })).json;
      const d = (await call(PLANNER, "POST", `/projects/${P}/specs/${s.id}/drafts`, { output, generatedBy: "manual" })).json;
      return { s, d };
    };

    it("수정 요청·반려는 사유 없이 할 수 없고, 사유는 기획자에게 보인다", async () => {
      const { s, d } = await newDraft("사유 필수");
      const noNote = await call(LEAD, "POST", `/projects/${P}/drafts/${d.id}/decision`, { decision: "changes_requested" });
      expect(noNote.status).toBe(400);
      expect(noNote.json.message).toContain("무엇을 고쳐야");
      expect((await call(LEAD, "POST", `/projects/${P}/drafts/${d.id}/decision`, { decision: "rejected", note: "   " })).status).toBe(400);
      expect(
        (await call(LEAD, "POST", `/projects/${P}/drafts/${d.id}/decision`, { decision: "changes_requested", note: " 완료 조건을 수치로 " })).status,
      ).toBe(201);
      const mine = (await call(PLANNER, "GET", `/projects/${P}/specs/${s.id}/drafts`)).json;
      expect(mine[0].decisionNote).toBe("완료 조건을 수치로");
    });

    it("수정 내용은 승인할 때만 보낼 수 있다", async () => {
      const { d } = await newDraft("수정은 승인만");
      const r = await call(LEAD, "POST", `/projects/${P}/drafts/${d.id}/decision`, { decision: "rejected", note: "x", edited: draftOf() });
      expect(r.status).toBe(400);
    });

    it("팀장이 고쳐서 승인하면 고친 내용으로 티켓이 생기고 원본도 남는다", async () => {
      const { s, d } = await newDraft("고쳐서 승인");
      const edited = draftOf(["결제"], 2);
      edited.ticket.title = "팀장이 고친 제목";
      const r = await call(LEAD, "POST", `/projects/${P}/drafts/${d.id}/decision`, { decision: "approved", edited });
      expect(r.status).toBe(201);
      expect(r.json.tickets.map((t: any) => t.title)).toEqual(["팀장이 고친 제목", "프로토타입 1", "프로토타입 2"]);
      const saved = (await call(LEAD, "GET", `/projects/${P}/specs/${s.id}/drafts`)).json[0];
      expect(saved.outputJson.ticket.title).toBe("환불 사유 선택형으로 변경");
      expect(saved.editedJson.ticket.title).toBe("팀장이 고친 제목");
    });

    it("고친 내용이 양식에 맞지 않으면 어느 항목인지 알려 주고 아무것도 만들지 않는다", async () => {
      const { d } = await newDraft("잘못 고침");
      const bad = draftOf();
      bad.ticket.title = "";
      const r = await call(LEAD, "POST", `/projects/${P}/drafts/${d.id}/decision`, { decision: "approved", edited: bad });
      expect(r.status).toBe(400);
      expect(r.json.details[0].path).toBe("ticket.title");
      expect((await call(LEAD, "POST", `/projects/${P}/drafts/${d.id}/decision`, { decision: "approved" })).status).toBe(201);
    });
  });

  describe("티켓 템플릿 관리", () => {
    const tpl = async () => (await call(LEAD, "GET", `/projects/${P}/ticket-template`)).json.template;
    const put = (user: string, body: unknown) => call(user, "PUT", `/projects/${P}/ticket-template`, body);

    it("팀장만 고칠 수 있다", async () => {
      const t = await tpl();
      expect((await put(DEV, { ...t, topics: [...t.topics, "물류"] })).status).toBe(403);
      expect((await put(PLANNER, { ...t, topics: [...t.topics, "물류"] })).status).toBe(403);
    });

    it("토픽을 추가하면 version이 오르고, 그 토픽으로 티켓을 만들 수 있다", async () => {
      const t = await tpl();
      const r = await put(LEAD, { ...t, topics: [...t.topics, "물류", "물류>반품"] });
      expect(r.status).toBe(200);
      expect(r.json.version).toBe(t.version + 1);
      expect((await call(LEAD, "POST", `/projects/${P}/tickets`, { title: "반품 접수", topics: ["물류>반품"] })).status).toBe(201);
    });

    it("상위 토픽 없는 하위 토픽, 중복, 빈 조각은 거부한다", async () => {
      const t = await tpl();
      const r = await put(LEAD, { ...t, topics: [...t.topics, "정산>월말", "회원", "결제>"] });
      expect(r.status).toBe(400);
      const msgs = r.json.details.map((x: any) => x.message).join(" | ");
      expect(msgs).toContain("상위 토픽 '정산'");
      expect(msgs).toContain("중복된 토픽: 회원");
      expect(msgs).toContain("비어 있는 토픽: 결제>");
    });

    it("티켓이 쓰는 토픽은 지울 수 없고, 몇 개가 쓰는지 알려 준다", async () => {
      const t = await tpl();
      const r = await put(LEAD, { ...t, topics: t.topics.filter((x: string) => x !== "물류>반품") });
      expect(r.status).toBe(409);
      expect(r.json.details[0].message).toMatch(/^물류>반품: 티켓 \d+개가 사용 중$/);
    });

    it("아무도 안 쓰는 토픽은 지울 수 있다", async () => {
      const t = await tpl();
      const added = (await put(LEAD, { ...t, topics: [...t.topics, "임시"] })).json;
      const r = await put(LEAD, { ...added, topics: added.topics.filter((x: string) => x !== "임시") });
      expect(r.status).toBe(200);
      expect(r.json.topics).not.toContain("임시");
    });

    it("읽어 간 뒤 다른 사람이 먼저 고쳤으면 저장하지 않는다 (덮어쓰기 방지)", async () => {
      const t = await tpl();
      expect((await put(LEAD, { ...t, maxChildren: 6 })).status).toBe(200);
      const stale = await put(LEAD, { ...t, maxChildren: 7 });
      expect(stale.status).toBe(409);
      expect((await tpl()).maxChildren).toBe(6);
    });

    it("초안을 만든 뒤 토픽이 바뀌어 양식에 안 맞으면 그대로는 승인할 수 없다", async () => {
      const t = await tpl();
      const added = (await put(LEAD, { ...t, topics: [...t.topics, "이벤트"] })).json;
      const s = (await call(PLANNER, "POST", `/projects/${P}/specs`, { title: "이벤트 기획", body: "b" })).json;
      const d = (await call(PLANNER, "POST", `/projects/${P}/specs/${s.id}/drafts`, { output: draftOf(["이벤트"], 0), generatedBy: "manual" })).json;
      await put(LEAD, { ...added, topics: added.topics.filter((x: string) => x !== "이벤트") });
      const r = await call(LEAD, "POST", `/projects/${P}/drafts/${d.id}/decision`, { decision: "approved" });
      expect(r.status).toBe(400);
      expect(r.json.message).toContain("템플릿이 바뀌어");
      // 고쳐서 승인하면 된다
      const fixed = await call(LEAD, "POST", `/projects/${P}/drafts/${d.id}/decision`, { decision: "approved", edited: draftOf(["결제"], 0) });
      expect(fixed.status).toBe(201);
    });
  });
});

describe("개발자 페르소나", () => {
  it("다른 개발자의 하위 티켓을 풀에서 가져갈 수 없다", async () => {
    const t = (await call(LEAD, "POST", `/projects/${P}/tickets`, { title: "상위" })).json;
    await call(DEV, "POST", `/projects/${P}/tickets/${t.id}/claim`);
    const child = (await call(DEV, "POST", `/projects/${P}/tickets/${t.id}/children`, { title: "하위" })).json;
    expect((await call(DEV2, "POST", `/projects/${P}/tickets/${child.id}/claim`)).status).toBe(409);
  });

  it("완료·취소된 티켓에는 하위 티켓을 만들 수 없다", async () => {
    const t = (await call(LEAD, "POST", `/projects/${P}/tickets`, { title: "끝난 일" })).json;
    const c = (await call(DEV, "POST", `/projects/${P}/tickets/${t.id}/claim`)).json;
    await call(DEV, "PATCH", `/projects/${P}/tickets/${t.id}/status`, { status: "done", version: c.version });
    expect((await call(DEV, "POST", `/projects/${P}/tickets/${t.id}/children`, { title: "늦은 하위" })).status).toBe(409);
  });

  it("하위 티켓 위임과 회수(다른 기획자로 재위임)가 된다", async () => {
    const t = (await call(LEAD, "POST", `/projects/${P}/tickets`, { title: "위임 상위" })).json;
    await call(DEV, "POST", `/projects/${P}/tickets/${t.id}/claim`);
    const child = (await call(DEV, "POST", `/projects/${P}/tickets/${t.id}/children`, { title: "위임 하위" })).json;
    expect((await call(DEV, "POST", `/projects/${P}/tickets/${child.id}/assign`, { assigneeId: PLANNER })).status).toBe(201);
    expect((await call(DEV, "POST", `/projects/${P}/tickets/${child.id}/assign`, { assigneeId: PLANNER2 })).json.assigneeId).toBe(PLANNER2);
  });

  it("티켓을 백로그로 되돌리면 담당자가 비워져 다시 수집할 수 있다", async () => {
    const t = (await call(LEAD, "POST", `/projects/${P}/tickets`, { title: "반납" })).json;
    const c = (await call(DEV, "POST", `/projects/${P}/tickets/${t.id}/claim`)).json;
    const back = await call(DEV, "PATCH", `/projects/${P}/tickets/${t.id}/status`, { status: "backlog", version: c.version });
    expect(back.json.assigneeId).toBeNull();
    expect((await call(DEV2, "POST", `/projects/${P}/tickets/${t.id}/claim`)).status).toBe(201);
  });

  it("티켓 상세에 하위 티켓과 이력이 함께 온다", async () => {
    const t = (await call(LEAD, "POST", `/projects/${P}/tickets`, { title: "상세" })).json;
    await call(DEV, "POST", `/projects/${P}/tickets/${t.id}/claim`);
    await call(DEV, "POST", `/projects/${P}/tickets/${t.id}/children`, { title: "c" });
    const r = (await call(DEV, "GET", `/projects/${P}/tickets/${t.id}`)).json;
    expect(r.children).toHaveLength(1);
    expect(r.events.map((e: { type: string }) => e.type)).toEqual(["created", "claimed"]);
  });
});

describe("기획자 페르소나", () => {
  it("위임받은 하위 티켓을 진행하고 리뷰로 넘길 수 있다", async () => {
    const t = (await call(LEAD, "POST", `/projects/${P}/tickets`, { title: "기획 진행" })).json;
    await call(DEV, "POST", `/projects/${P}/tickets/${t.id}/claim`);
    const child = (await call(DEV, "POST", `/projects/${P}/tickets/${t.id}/children`, { title: "프로토" })).json;
    const a = (await call(DEV, "POST", `/projects/${P}/tickets/${child.id}/assign`, { assigneeId: PLANNER })).json;
    const s1 = (await call(PLANNER, "PATCH", `/projects/${P}/tickets/${child.id}/status`, { status: "in_progress", version: a.version })).json;
    const s2 = await call(PLANNER, "PATCH", `/projects/${P}/tickets/${child.id}/status`, { status: "review", version: s1.version });
    expect(s2.json.status).toBe("review");
  });

  it("기획자는 '완료' 처리는 할 수 없다 (리뷰까지만)", async () => {
    const t = (await call(LEAD, "POST", `/projects/${P}/tickets`, { title: "완료 권한" })).json;
    await call(DEV, "POST", `/projects/${P}/tickets/${t.id}/claim`);
    const child = (await call(DEV, "POST", `/projects/${P}/tickets/${t.id}/children`, { title: "c" })).json;
    const a = (await call(DEV, "POST", `/projects/${P}/tickets/${child.id}/assign`, { assigneeId: PLANNER })).json;
    expect((await call(PLANNER, "PATCH", `/projects/${P}/tickets/${child.id}/status`, { status: "done", version: a.version })).status).toBe(403);
  });

  it("남의 기획서에 초안을 올릴 수 없다", async () => {
    const s = (await call(PLANNER2, "POST", `/projects/${P}/specs`, { title: "남의 것", body: "b" })).json;
    expect((await call(PLANNER, "POST", `/projects/${P}/specs/${s.id}/drafts`, { output: draftOf(), generatedBy: "manual" })).status).toBe(403);
  });

  it("양식 오류는 어느 항목이 틀렸는지 알려준다", async () => {
    const s = (await call(PLANNER, "POST", `/projects/${P}/specs`, { title: "오류", body: "b" })).json;
    const r = await call(PLANNER, "POST", `/projects/${P}/specs/${s.id}/drafts`, { output: draftOf(["배송"]), generatedBy: "manual" });
    expect(r.status).toBe(400);
    expect(r.json.details[0].path).toBe("ticket.topics.0");
  });

  it("반려된 기획서는 고쳐서 다시 초안을 올릴 수 있다", async () => {
    const s = (await call(PLANNER, "POST", `/projects/${P}/specs`, { title: "재제출", body: "b" })).json;
    const d = (await call(PLANNER, "POST", `/projects/${P}/specs/${s.id}/drafts`, { output: draftOf(), generatedBy: "manual" })).json;
    await call(LEAD, "POST", `/projects/${P}/drafts/${d.id}/decision`, { decision: "changes_requested", note: "하위 티켓을 더 잘게 나눠 주세요" });
    expect((await call(PLANNER, "POST", `/projects/${P}/specs/${s.id}/drafts`, { output: draftOf(), generatedBy: "manual" })).status).toBe(201);
  });

  describe("초안 질문에 답하고 다시 만들기", () => {
    const Q1 = "부분 환불도 범위에 포함되나요?";
    const Q2 = "기존 자유 입력 사유는 어떻게 처리하나요?";
    const withQuestions = { ...draftOf(), questions: [Q1, Q2] };
    let specId: string, first: any;

    beforeAll(async () => {
      specId = (await call(PLANNER, "POST", `/projects/${P}/specs`, { title: "질문 있는 기획서", body: "b" })).json.id;
      first = (await call(PLANNER, "POST", `/projects/${P}/specs/${specId}/drafts`, { output: withQuestions, generatedBy: "skill" })).json;
    });

    it("작성자는 질문에 답할 수 있고, 비운 답은 저장되지 않으며 질문 순서대로 남는다", async () => {
      const r = await call(PLANNER, "PUT", `/projects/${P}/drafts/${first.id}/answers`, {
        answers: [
          { question: Q2, answer: "  '기타'로 분류  " },
          { question: Q1, answer: "   " },
        ],
      });
      expect(r.status).toBe(200);
      expect(r.json.answers).toEqual([{ question: Q2, answer: "'기타'로 분류" }]);
      const r2 = await call(PLANNER, "PUT", `/projects/${P}/drafts/${first.id}/answers`, {
        answers: [
          { question: Q2, answer: "'기타'로 분류" },
          { question: Q1, answer: "포함하지 않는다" },
        ],
      });
      expect(r2.json.answers.map((a: any) => a.question)).toEqual([Q1, Q2]);
    });

    it("팀장도 초안 목록에서 답변을 볼 수 있다", async () => {
      const list = (await call(LEAD, "GET", `/projects/${P}/specs/${specId}/drafts`)).json;
      expect(list[0].answers).toHaveLength(2);
    });

    it("작성자가 아니면 답할 수 없다 (다른 기획자 403, 팀장 403)", async () => {
      const body = { answers: [{ question: Q1, answer: "x" }] };
      expect((await call(PLANNER2, "PUT", `/projects/${P}/drafts/${first.id}/answers`, body)).status).toBe(403);
      expect((await call(LEAD, "PUT", `/projects/${P}/drafts/${first.id}/answers`, body)).status).toBe(403);
    });

    it("초안에 없는 질문, 너무 긴 답, 잘못된 ID는 4xx", async () => {
      expect((await call(PLANNER, "PUT", `/projects/${P}/drafts/${first.id}/answers`, { answers: [{ question: "없는 질문", answer: "x" }] })).status).toBe(400);
      expect((await call(PLANNER, "PUT", `/projects/${P}/drafts/${first.id}/answers`, { answers: [{ question: Q1, answer: "가".repeat(2001) }] })).status).toBe(400);
      expect((await call(PLANNER, "PUT", `/projects/${P}/drafts/not-a-uuid/answers`, { answers: [] })).status).toBe(404);
    });

    it("다른 기획서의 초안을 기준으로 다시 만들 수 없다", async () => {
      const other = (await call(PLANNER, "POST", `/projects/${P}/specs`, { title: "다른 기획서", body: "b" })).json;
      const od = (await call(PLANNER, "POST", `/projects/${P}/specs/${other.id}/drafts`, { output: draftOf(), generatedBy: "manual" })).json;
      const r = await call(PLANNER, "POST", `/projects/${P}/specs/${specId}/drafts`, { output: draftOf(), generatedBy: "skill", basedOnDraftId: od.id });
      expect(r.status).toBe(400);
    });

    it("새 초안이 올라오면 예전 초안은 '대체됨'이 되어 승인도, 답변도 할 수 없다", async () => {
      const second = (
        await call(PLANNER, "POST", `/projects/${P}/specs/${specId}/drafts`, { output: draftOf(), generatedBy: "skill", basedOnDraftId: first.id })
      ).json;
      expect(second.basedOnDraftId).toBe(first.id);
      const list = (await call(LEAD, "GET", `/projects/${P}/specs/${specId}/drafts`)).json;
      expect(list.find((d: any) => d.id === first.id).decision).toBe("superseded");
      const old = await call(LEAD, "POST", `/projects/${P}/drafts/${first.id}/decision`, { decision: "approved" });
      expect(old.status).toBe(409);
      expect(old.json.message).toContain("대체된 초안");
      expect((await call(PLANNER, "PUT", `/projects/${P}/drafts/${first.id}/answers`, { answers: [] })).status).toBe(409);
      expect((await call(LEAD, "POST", `/projects/${P}/drafts/${second.id}/decision`, { decision: "approved" })).status).toBe(201);
    });

    it("승인된 뒤에는 답변을 바꿀 수 없다", async () => {
      const list = (await call(PLANNER, "GET", `/projects/${P}/specs/${specId}/drafts`)).json;
      expect((await call(PLANNER, "PUT", `/projects/${P}/drafts/${list[0].id}/answers`, { answers: [] })).status).toBe(409);
    });

    it("수정 요청을 받은 초안에는 답하고 다시 만들 수 있다", async () => {
      const s = (await call(PLANNER, "POST", `/projects/${P}/specs`, { title: "수정 요청", body: "b" })).json;
      const d = (await call(PLANNER, "POST", `/projects/${P}/specs/${s.id}/drafts`, { output: withQuestions, generatedBy: "skill" })).json;
      await call(LEAD, "POST", `/projects/${P}/drafts/${d.id}/decision`, { decision: "changes_requested", note: "하위 티켓을 더 잘게 나눠 주세요" });
      expect((await call(PLANNER, "PUT", `/projects/${P}/drafts/${d.id}/answers`, { answers: [{ question: Q1, answer: "아니요" }] })).status).toBe(200);
      const again = await call(PLANNER, "POST", `/projects/${P}/specs/${s.id}/drafts`, { output: draftOf(), generatedBy: "skill", basedOnDraftId: d.id });
      expect(again.status).toBe(201);
      // 이미 결정(수정 요청)된 초안은 '대체됨'으로 덮어쓰지 않는다
      const list = (await call(LEAD, "GET", `/projects/${P}/specs/${s.id}/drafts`)).json;
      expect(list.find((x: any) => x.id === d.id).decision).toBe("changes_requested");
    });
  });

  it("기획자는 다른 사람의 티켓 상태를 바꿀 수 없다", async () => {
    const t = (await call(LEAD, "POST", `/projects/${P}/tickets`, { title: "남의 티켓" })).json;
    expect((await call(PLANNER, "PATCH", `/projects/${P}/tickets/${t.id}/status`, { status: "in_progress", version: t.version })).status).toBe(403);
  });
});

describe("티켓의 출처 기획서", () => {
  it("상위·하위 티켓 상세에 기획서 원문이 붙고, 기획자는 본인 기획서이거나 맡은 티켓일 때만 본다", async () => {
    const body = "# 환불 개선\n\n- 부분 환불을 지원한다\n- 사유를 5종으로 고른다";
    const s = (await call(PLANNER, "POST", `/projects/${P}/specs`, { title: "환불 개선 기획", body })).json;
    const d = (await call(PLANNER, "POST", `/projects/${P}/specs/${s.id}/drafts`, { output: draftOf(), generatedBy: "manual" })).json;
    const { tickets } = (await call(LEAD, "POST", `/projects/${P}/drafts/${d.id}/decision`, { decision: "approved" })).json as { tickets: { id: string; parentId: string | null }[] };
    const root = tickets.find((t) => !t.parentId)!;
    const child = tickets.find((t) => t.parentId)!;

    for (const id of [root.id, child.id]) {
      const r = (await call(DEV, "GET", `/projects/${P}/tickets/${id}`)).json;
      expect(r.spec).toMatchObject({ id: s.id, hidden: false, title: "환불 개선 기획", body, author: expect.any(String) });
    }
    // 작성자인 기획자는 본다. 다른 기획자는 제목·본문 없이 hidden
    expect((await call(PLANNER, "GET", `/projects/${P}/tickets/${child.id}`)).json.spec.hidden).toBe(false);
    const other = (await call(PLANNER2, "GET", `/projects/${P}/tickets/${child.id}`)).json.spec;
    expect(other).toEqual({ id: s.id, hidden: true });
    // 그 기획자에게 하위 티켓을 맡기면 원문을 본다
    await call(LEAD, "POST", `/projects/${P}/tickets/${child.id}/assign`, { assigneeId: PLANNER2 });
    expect((await call(PLANNER2, "GET", `/projects/${P}/tickets/${child.id}`)).json.spec).toMatchObject({ hidden: false, body });
    // 기획서 없이 만든 티켓은 null
    const plain = (await call(LEAD, "POST", `/projects/${P}/tickets`, { title: "직접 만든 티켓" })).json;
    expect((await call(LEAD, "GET", `/projects/${P}/tickets/${plain.id}`)).json.spec).toBeNull();
  });
});
