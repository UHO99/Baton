import { fileURLToPath } from "node:url";
import { PGlite } from "@electric-sql/pglite";
import { drizzle } from "drizzle-orm/pglite";
import { migrate } from "drizzle-orm/pglite/migrator";
import { beforeEach, describe, expect, it } from "vitest";
import type { Db } from "../db/client.js";
import * as schema from "../db/schema.js";
import { decryptSecret, encryptSecret, LocalKeyManager } from "../infra/keys.js";
import { type Actor, resolveActor } from "./access.js";
import { SpecsService } from "./specs.service.js";
import { TicketsService } from "./tickets.service.js";

let db: Db;
let lead: Actor, dev: Actor, dev2: Actor, planner: Actor;
let tickets: TicketsService;
let specs: SpecsService;

beforeEach(async () => {
  const client = new PGlite();
  const d = drizzle(client, { schema });
  await migrate(d, { migrationsFolder: fileURLToPath(new URL("../../drizzle", import.meta.url)) });
  db = d as unknown as Db;

  const [org] = await db.insert(schema.organizations).values({ name: "o" }).returning();
  const [p] = await db
    .insert(schema.projects)
    .values({
      orgId: org!.id,
      key: "PRJ",
      name: "p",
      ticketTemplate: { version: 1, topics: ["결제", "회원"], maxChildren: 5, requireAcceptanceCriteria: true },
    })
    .returning();
  const us = await db
    .insert(schema.users)
    .values(["lead", "dev", "dev2", "planner"].map((n) => ({ githubLogin: n, name: n })))
    .returning();
  const roles = ["lead", "developer", "developer", "planner"] as const;
  await db
    .insert(schema.memberships)
    .values(us.map((u, i) => ({ projectId: p!.id, userId: u.id, orgId: org!.id, role: roles[i]! })));
  [lead, dev, dev2, planner] = await Promise.all(us.map((u) => resolveActor(db, u.id, p!.id)));
  tickets = new TicketsService(db);
  specs = new SpecsService(db, tickets);
});

const draft = {
  ticket: {
    title: "결제 화면 개편",
    background: "배경",
    acceptanceCriteria: ["카드 저장 가능"],
    topics: ["결제"],
    impact: ["front"],
    priority: "high",
    children: [
      {
        title: "결제 완료 화면 프로토타입",
        background: "사본 작업",
        acceptanceCriteria: ["완료 화면 표시"],
        topics: ["결제"],
        impact: ["front"],
        priority: "medium",
      },
    ],
  },
  questions: [],
};

describe("기획서 → 초안 → 승인 → 티켓", () => {
  it("승인하면 상위·하위 티켓이 생성되고 키가 순번으로 붙는다", async () => {
    const spec = await specs.submit(planner, { title: "결제 개편", body: "본문" });
    const d = await specs.uploadDraft(planner, spec.id, { output: draft, generatedBy: "skill", skillVersion: "1" });
    const r = await specs.decide(lead, d.id, { decision: "approved" });
    expect(r.tickets.map((t) => t.key)).toEqual(["PRJ-1", "PRJ-2"]);
    expect(r.tickets[1]!.parentId).toBe(r.tickets[0]!.id);
    expect((await specs.get(planner, spec.id)).status).toBe("approved");
  });

  it("양식에 맞지 않는 초안은 서버에서 반려한다", async () => {
    const spec = await specs.submit(planner, { title: "t", body: "b" });
    const bad = structuredClone(draft);
    bad.ticket.topics = ["배송"];
    await expect(specs.uploadDraft(planner, spec.id, { output: bad, generatedBy: "skill" })).rejects.toMatchObject({
      code: "invalid",
    });
  });

  it("개발자는 초안을 승인할 수 없다", async () => {
    const spec = await specs.submit(planner, { title: "t", body: "b" });
    const d = await specs.uploadDraft(planner, spec.id, { output: draft, generatedBy: "manual" });
    await expect(specs.decide(dev, d.id, { decision: "approved" })).rejects.toMatchObject({ code: "forbidden" });
  });

  it("기획자는 남의 기획서를 볼 수 없다", async () => {
    const spec = await specs.submit(dev, { title: "t", body: "b" });
    await expect(specs.get(planner, spec.id)).rejects.toMatchObject({ code: "forbidden" });
  });
});

describe("할당·수집·위임", () => {
  it("동시에 수집하면 한 명만 성공한다", async () => {
    const t = await tickets.create(lead, { title: "풀 티켓" });
    const results = await Promise.allSettled([tickets.claim(dev, t.id), tickets.claim(dev2, t.id)]);
    expect(results.filter((r) => r.status === "fulfilled")).toHaveLength(1);
    expect(results.filter((r) => r.status === "rejected")).toHaveLength(1);
  });

  it("개발자는 자기 티켓의 하위 티켓을 기획자에게만 위임한다", async () => {
    const t = await tickets.create(lead, { title: "상위" });
    await tickets.claim(dev, t.id);
    const child = await tickets.createChild(dev, t.id, { title: "하위" });
    await expect(tickets.assign(dev, child.id, dev2.userId)).rejects.toMatchObject({ code: "forbidden" });
    const assigned = await tickets.assign(dev, child.id, planner.userId);
    expect(assigned.assigneeId).toBe(planner.userId);
    await expect(tickets.createChild(dev2, t.id, { title: "남의 티켓" })).rejects.toMatchObject({ code: "forbidden" });
  });

  it("기획자는 티켓을 수집할 수 없다", async () => {
    const t = await tickets.create(lead, { title: "x" });
    await expect(tickets.claim(planner, t.id)).rejects.toMatchObject({ code: "forbidden" });
  });

  it("오래된 버전으로 상태를 바꾸면 충돌로 거부한다", async () => {
    const t = await tickets.create(lead, { title: "x" });
    const claimed = await tickets.claim(dev, t.id);
    await tickets.updateStatus(dev, t.id, "in_progress", claimed.version);
    await expect(tickets.updateStatus(dev, t.id, "review", claimed.version)).rejects.toMatchObject({
      code: "conflict",
    });
  });

  it("토픽으로 필터링한다", async () => {
    await tickets.create(lead, { title: "a", topics: ["결제"] });
    await tickets.create(lead, { title: "b", topics: ["회원"] });
    const r = await tickets.list(lead, { topic: "회원" });
    expect(r.map((t) => t.title)).toEqual(["b"]);
  });
});

describe("시크릿 봉투 암호화", () => {
  it("암호화 후 복호화하면 원문이 나오고, 다른 키로는 풀리지 않는다", async () => {
    const km = LocalKeyManager.fromKey(Buffer.alloc(32, 1));
    const enc = await encryptSecret(km, "DB_PASSWORD=secret");
    expect(enc.data).not.toContain("secret");
    expect(await decryptSecret(km, enc)).toBe("DB_PASSWORD=secret");
    await expect(decryptSecret(LocalKeyManager.fromKey(Buffer.alloc(32, 2)), enc)).rejects.toThrow();
  });
});
