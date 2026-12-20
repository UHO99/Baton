/** 일일·주간 보고서: 기간 계산, 내용 모으기, 권한, 비밀값 숨김, Slack·Notion 보내기(가짜 서버), 자동 보내기 */
import "reflect-metadata";
import { randomBytes } from "node:crypto";
import { createServer, type Server } from "node:http";
import type { AddressInfo } from "node:net";
import { fileURLToPath } from "node:url";
import { PGlite } from "@electric-sql/pglite";
import { NestFactory } from "@nestjs/core";
import { FastifyAdapter, type NestFastifyApplication } from "@nestjs/platform-fastify";
import { drizzle } from "drizzle-orm/pglite";
import { migrate } from "drizzle-orm/pglite/migrator";
import { afterAll, beforeAll, describe, expect, it } from "vitest";
import { readAuthConfig } from "../auth/config.js";
import type { Db } from "../db/client.js";
import { seedDemo } from "../db/demo-data.js";
import * as schema from "../db/schema.js";
import { setMasterKeyForTest } from "../deploy/secrets.js";
import { period, ReportsService } from "../domain/reports.service.js";
import { checkWebhook, notionPageId, toNotionBlocks, toSlack } from "../reports/senders.js";
import { BODY_LIMIT, buildAppModule, configureApp } from "./app.module.js";

let app: NestFastifyApplication;
let db: Db;
let P: string, LEAD: string, DEV: string, PLANNER: string;
let fake: Server;
let fakeHost: string;
const got: { path: string; auth?: string; body: any }[] = [];
let notionStatus = 200;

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

beforeAll(async () => {
  setMasterKeyForTest(randomBytes(32));
  // Slack 웹훅·Notion API 대신 받는 가짜 서버
  fake = createServer((req, res) => {
    let raw = "";
    req.on("data", (c) => (raw += c));
    req.on("end", () => {
      got.push({ path: req.url ?? "", auth: req.headers.authorization, body: raw ? JSON.parse(raw) : null });
      if (req.url?.startsWith("/services/gone")) return void res.writeHead(404).end("no_service");
      if (req.url?.startsWith("/services/")) return void res.writeHead(200).end("ok");
      if (req.url === "/v1/pages") {
        if (notionStatus !== 200) return void res.writeHead(notionStatus, { "content-type": "application/json" }).end(JSON.stringify({ message: "nope" }));
        return void res.writeHead(200, { "content-type": "application/json" }).end(JSON.stringify({ id: "pg1", url: "https://www.notion.so/pg1" }));
      }
      res.writeHead(200, { "content-type": "application/json" }).end("{}");
    });
  });
  await new Promise<void>((r) => fake.listen(0, "127.0.0.1", r));
  fakeHost = `127.0.0.1:${(fake.address() as AddressInfo).port}`;
  process.env.CP_REPORT_WEBHOOK_HOSTS = fakeHost;
  process.env.NOTION_API_BASE = `http://${fakeHost}`;
  process.env.CP_REPORT_SCHEDULE = "off";

  const d = drizzle(new PGlite(), { schema });
  await migrate(d, { migrationsFolder: fileURLToPath(new URL("../../drizzle", import.meta.url)) });
  db = d as unknown as Db;
  const seeded = await seedDemo(db);
  P = seeded.project.id;
  [LEAD, DEV, PLANNER] = seeded.people.map((p) => p.id) as [string, string, string];
  app = await NestFactory.create<NestFastifyApplication>(buildAppModule(db, readAuthConfig({ CORS_ORIGINS: "http://web.test" }), null), new FastifyAdapter({ bodyLimit: BODY_LIMIT }), {
    logger: false,
  });
  configureApp(app);
  await app.init();
  await app.getHttpAdapter().getInstance().ready();
});
afterAll(async () => {
  await app?.close();
  fake?.close();
  setMasterKeyForTest(undefined);
  delete process.env.CP_REPORT_WEBHOOK_HOSTS;
  delete process.env.NOTION_API_BASE;
  delete process.env.CP_REPORT_SCHEDULE;
});

describe("기간과 변환", () => {
  it("일일은 그날 0시(한국)부터, 주간은 그 주 월요일부터", () => {
    const now = new Date("2026-12-20T05:00:00Z"); // 한국 14시, 일요일
    const d = period("daily", undefined, now, 540);
    expect(d.start.toISOString()).toBe("2026-12-19T15:00:00.000Z");
    expect(d.startYmd).toBe("2026-12-20");
    const w = period("weekly", undefined, now, 540);
    expect(w.startYmd).toBe("2026-12-14");
    expect(w.endYmd).toBe("2026-12-20");
    expect(() => period("daily", "2026-12-25", now, 540)).toThrow(/앞으로/);
  });

  it("웹훅은 Slack 주소만, Notion 은 주소에서 ID 를 꺼낸다", () => {
    expect(checkWebhook("https://hooks.slack.com/services/T/B/x", {})).toBeNull();
    expect(checkWebhook("https://evil.test/services/x", {})).toMatch(/Slack/);
    expect(checkWebhook("http://hooks.slack.com/services/x", {})).toMatch(/Slack/);
    expect(notionPageId("https://www.notion.so/team/Weekly-1a2b3c4d5e6f7a8b9c0d1e2f3a4b5c6d?pvs=4")).toBe("1a2b3c4d-5e6f-7a8b-9c0d-1e2f3a4b5c6d");
    expect(notionPageId("없음")).toBeNull();
  });

  it("마크다운을 Slack 블록·Notion 블록으로", () => {
    const md = "# 제목\n\n## 완료한 일\n- **PRJ-1** 로그인 <고침>\n\n## 요약\n문단\n";
    const s = toSlack(md);
    expect(s.blocks[0]).toMatchObject({ type: "header", text: { text: "제목" } });
    expect(JSON.stringify(s.blocks[1])).toContain("• *PRJ-1* 로그인 &lt;고침&gt;");
    const n = toNotionBlocks(md);
    expect(n.map((b) => b.type)).toEqual(["heading_2", "bulleted_list_item", "heading_2", "paragraph"]);
    expect(JSON.stringify(n[1])).toContain('"bold":true');
  });
});

describe("보고서", () => {
  let reportId: string;
  let slackId: string, notionId: string, goneId: string;

  it("오늘 한 일이 보고서에 들어간다", async () => {
    const t = (await call(LEAD, "POST", `/projects/${P}/tickets`, { title: "보고서용 결제 고치기" })).json;
    await call(LEAD, "POST", `/projects/${P}/tickets/${t.id}/assign`, { assigneeId: DEV });
    const cur = (await call(DEV, "GET", `/projects/${P}/tickets/${t.id}`)).json.ticket;
    const r = await call(DEV, "PATCH", `/projects/${P}/tickets/${t.id}/status`, { status: "done", version: cur.version });
    expect(r.status).toBeLessThan(300);
    const pv = await call(DEV, "POST", `/projects/${P}/reports/preview`, { kind: "daily" });
    expect(pv.status).toBe(201);
    expect(pv.json.title).toMatch(/일일 보고/);
    expect(pv.json.body).toContain("## 완료한 일");
    expect(pv.json.body).toContain(`**${t.key}** 보고서용 결제 고치기`);
    expect(pv.json.stats.done).toBeGreaterThanOrEqual(1);
    const wk = await call(LEAD, "POST", `/projects/${P}/reports/preview`, { kind: "weekly" });
    expect(wk.json.title).toMatch(/주간 보고 · \d{4}-\d{2}-\d{2} ~ /);
  });

  it("기획자는 볼 수만 있고, 고친 본문으로 저장된다", async () => {
    expect((await call(PLANNER, "POST", `/projects/${P}/reports/preview`, { kind: "daily" })).status).toBe(403);
    expect((await call(LEAD, "POST", `/projects/${P}/reports/preview`, { kind: "monthly" })).status).toBe(400);
    const s = await call(DEV, "POST", `/projects/${P}/reports`, { kind: "daily", body: "# 고친 제목\n\n## 메모\n- 내일은 환불\n" });
    expect(s.status).toBe(201);
    expect(s.json).toMatchObject({ title: "고친 제목", kind: "daily", createdBy: DEV });
    reportId = s.json.id;
    expect((await call(PLANNER, "GET", `/projects/${P}/reports`)).json[0].id).toBe(reportId);
  });

  it("보낼 곳은 팀장만 연결하고, 비밀값은 돌려주지 않는다", async () => {
    const hook = `http://${fakeHost}/services/T1/B1/secret-xyz`;
    expect((await call(DEV, "POST", `/projects/${P}/report-channels`, { provider: "slack", label: "팀 채널", webhookUrl: hook })).status).toBe(403);
    expect((await call(LEAD, "POST", `/projects/${P}/report-channels`, { provider: "slack", label: "x", webhookUrl: "https://evil.test/a" })).status).toBe(400);
    const a = await call(LEAD, "POST", `/projects/${P}/report-channels`, { provider: "slack", label: "팀 채널", webhookUrl: hook, autoDaily: true });
    expect(a.status).toBe(201);
    slackId = a.json.id;
    const n = await call(LEAD, "POST", `/projects/${P}/report-channels`, { provider: "notion", label: "주간 노트", token: "secret_ntn_abc", parentPage: "1a2b3c4d5e6f7a8b9c0d1e2f3a4b5c6d" });
    expect(n.status).toBe(201);
    notionId = n.json.id;
    goneId = (await call(LEAD, "POST", `/projects/${P}/report-channels`, { provider: "slack", label: "지운 웹훅", webhookUrl: `http://${fakeHost}/services/gone` })).json.id;
    const list = await call(DEV, "GET", `/projects/${P}/report-channels`);
    expect(list.json).toHaveLength(3);
    expect(JSON.stringify(list.json)).not.toMatch(/secret-xyz|secret_ntn|secretSealed/);
    const rows = await db.select().from(schema.reportChannels);
    expect(rows.every((r) => r.secretSealed.startsWith("v1.") && !r.secretSealed.includes("secret"))).toBe(true);
  });

  it("Slack·Notion 으로 보내고, 실패는 그 곳만 실패로 남긴다", async () => {
    got.length = 0;
    expect((await call(DEV, "POST", `/projects/${P}/reports/${reportId}/publish`, { channelIds: [slackId] })).status).toBe(403);
    const r = await call(LEAD, "POST", `/projects/${P}/reports/${reportId}/publish`, { channelIds: [slackId, notionId, goneId] });
    expect(r.status).toBe(201);
    expect(r.json.results.map((x: any) => x.ok)).toEqual([true, true, false]);
    expect(r.json.results[1].url).toBe("https://www.notion.so/pg1");
    expect(r.json.results[2].error).toMatch(/웹훅을 찾지 못했습니다/);
    const slack = got.find((g) => g.path.startsWith("/services/T1"))!;
    expect(slack.body.blocks[0].text.text).toBe("고친 제목");
    const notion = got.find((g) => g.path === "/v1/pages")!;
    expect(notion.auth).toBe("Bearer secret_ntn_abc");
    expect(notion.body.parent.page_id).toBe("1a2b3c4d-5e6f-7a8b-9c0d-1e2f3a4b5c6d");
    expect(notion.body.properties.title.title[0].text.content).toBe("고친 제목");
    expect((await call(LEAD, "GET", `/projects/${P}/reports`)).json[0].deliveries).toHaveLength(3);
    // Notion 이 토큰을 거절하면 알아볼 수 있는 말로
    notionStatus = 401;
    const t = await call(LEAD, "POST", `/projects/${P}/report-channels/${notionId}/test`);
    expect(t.json).toEqual({ ok: false, error: expect.stringMatching(/토큰/) });
    notionStatus = 200;
  });

  it("자동 보내기는 정한 시각 뒤에 하루 한 번만", async () => {
    got.length = 0;
    const svc = (now: string) => new ReportsService(db, fetch, { ...process.env, CP_REPORT_HOUR: "18" }, () => new Date(now));
    expect(await svc("2026-12-21T08:00:00Z").tick()).toEqual({ sent: 0 }); // 한국 17시
    expect(await svc("2026-12-21T09:30:00Z").tick()).toEqual({ sent: 1 }); // 18시 30분
    expect(await svc("2026-12-21T10:30:00Z").tick()).toEqual({ sent: 0 }); // 같은 날 다시는 안 보냄
    expect(got.filter((g) => g.path.startsWith("/services/T1"))).toHaveLength(1);
    const auto = (await call(LEAD, "GET", `/projects/${P}/reports`)).json.find((r: any) => r.createdBy === null);
    expect(auto.title).toMatch(/2026-12-21 \(월\)/);
  });

  it("지우기는 팀장만", async () => {
    expect((await call(DEV, "DELETE", `/projects/${P}/report-channels/${goneId}`)).status).toBe(403);
    expect((await call(LEAD, "DELETE", `/projects/${P}/report-channels/${goneId}`)).status).toBeLessThan(300);
    expect((await call(LEAD, "DELETE", `/projects/${P}/reports/${reportId}`)).status).toBeLessThan(300);
  });
});
