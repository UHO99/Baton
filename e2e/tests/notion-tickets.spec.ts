/**
 * Notion 연동 (가짜 Notion)
 *  - 팀장이 설정에서 연결(새 데이터베이스) → 지금 동기화 → 티켓 상세에 페이지 링크, 개발자는 티켓 하나 기록
 *  - Notion 에서 만든 행 → 티켓, 기획서 데이터베이스의 «제출» 페이지 → 기획서
 */
import { createServer, type Server } from "node:http";
import { expect, test } from "@playwright/test";

type Page = { parent: string; properties: Record<string, any>; children: any[]; created_time: string; last_edited_time: string };
let fake: Server;
const pages = new Map<string, Page>();
const comments: { page: string; text: string }[] = [];
let n = 0;
const T = (s: string) => [{ type: "text", text: { content: s }, plain_text: s }];
const DBS: Record<string, Record<string, any>> = {
  "db-1": { 제목: { type: "title" }, 키: { type: "rich_text" }, 상태: { type: "select", select: { options: ["백로그", "할당", "진행", "리뷰", "완료", "보류", "취소"].map((name) => ({ name })) } }, 우선순위: { type: "select" }, 담당자: { type: "rich_text" }, 토픽: { type: "multi_select" }, "상위 티켓": { type: "rich_text" }, PR: { type: "url" }, 브랜치: { type: "rich_text" }, "만든 날": { type: "date" } },
  "spec-db": { 이름: { type: "title" }, 상태: { type: "select", select: { options: [{ name: "작성 중" }, { name: "제출" }, { name: "승인" }] } }, 작성자: { type: "people" } },
};
/** 진짜 Notion 처럼: 글에 plain_text, 속성 값에 type */
const rich = (v: any): any => {
  if (Array.isArray(v)) return v.map(rich);
  if (v && typeof v === "object") {
    const o: any = Object.fromEntries(Object.entries(v).map(([k, x]) => [k, rich(x)]));
    if (o.text?.content !== undefined && o.plain_text === undefined) o.plain_text = o.text.content;
    return o;
  }
  return v;
};
const pageOut = (id: string, p: Page) => ({
  id,
  url: `https://www.notion.so/${id}`,
  created_time: p.created_time,
  last_edited_time: p.last_edited_time,
  properties: Object.fromEntries(Object.entries(p.properties).map(([k, v]) => [k, { type: DBS[p.parent]?.[k]?.type ?? Object.keys(v)[0], ...rich(v) }])),
});
const now = () => new Date().toISOString();

test.beforeAll(async () => {
  fake = createServer((req, res) => {
    let raw = "";
    req.on("data", (c) => (raw += c));
    req.on("end", () => {
      const body = raw ? JSON.parse(raw) : {};
      const path = (req.url ?? "").split("?")[0]!;
      const send = (j: unknown) => res.writeHead(200, { "content-type": "application/json" }).end(JSON.stringify(j));
      let m: RegExpMatchArray | null;
      if (req.method === "POST" && path === "/v1/databases") return send({ id: "db-1", url: "https://www.notion.so/db-1", title: [{ plain_text: "티켓" }], properties: DBS["db-1"] });
      if (req.method === "POST" && (m = path.match(/^\/v1\/databases\/(.+)\/query$/)))
        return send({ results: [...pages.entries()].filter(([, p]) => p.parent === m![1]).map(([id, p]) => pageOut(id, p)), has_more: false, next_cursor: null });
      if (req.method === "GET" && (m = path.match(/^\/v1\/databases\/(.+)$/))) {
        const id = m[1] === "spec-db" || m[1]!.replace(/-/g, "").startsWith("5bec") ? "spec-db" : "db-1";
        return send({ id, url: `https://www.notion.so/${id}`, title: [{ plain_text: id === "spec-db" ? "기획" : "티켓" }], properties: DBS[id] });
      }
      if (req.method === "POST" && path === "/v1/pages") {
        const id = `pg-${++n}`;
        pages.set(id, { parent: body.parent.database_id, properties: body.properties, children: body.children ?? [], created_time: now(), last_edited_time: now() });
        return send({ id, url: `https://www.notion.so/${id}` });
      }
      if ((m = path.match(/^\/v1\/pages\/(.+)$/))) {
        const p = pages.get(m[1]!);
        if (!p) return res.writeHead(404).end(JSON.stringify({ message: "not found" }));
        if (req.method === "PATCH") p.properties = { ...p.properties, ...body.properties };
        return send(pageOut(m[1]!, p));
      }
      if (req.method === "GET" && (m = path.match(/^\/v1\/blocks\/(.+)\/children$/)))
        return send({ results: (pages.get(m[1]!)?.children ?? []).map((b, i) => ({ id: `${m![1]}-b${i}`, ...rich(b) })), has_more: false, next_cursor: null });
      if (req.method === "POST" && path === "/v1/comments") comments.push({ page: body.parent.page_id, text: body.rich_text.map((r: any) => r.text.content).join("") });
      send({});
    });
  });
  await new Promise<void>((r) => fake.listen(4198, "127.0.0.1", r));
});
test.afterAll(() => fake?.close());

test("Notion 연동: 연결·동기화·티켓 상세, Notion 에서 만든 행과 기획서 가져오기", async ({ page }) => {
  await page.goto("/");
  const sw = page.getByLabel("개발용 사용자 전환");
  const opt = (r: string) => sw.locator("option", { hasText: `(${r})` }).first();
  await sw.selectOption({ label: (await opt("팀장").textContent())! });
  const stamp = Date.now();
  await page.getByLabel("새 티켓 제목").fill(`노션 기록 ${stamp}`);
  await page.getByRole("button", { name: "추가", exact: true }).click();
  await expect(page.getByRole("button", { name: `노션 기록 ${stamp}` })).toBeVisible();

  await page.getByRole("button", { name: "설정", exact: true }).click();
  await page.getByRole("tab", { name: "연동" }).click();
  const card = page.getByRole("region", { name: "Notion 연동" });
  await card.getByLabel("Notion 통합 토큰").fill("ntn_test");
  await card.getByLabel("상위 페이지").fill("1a2b3c4d5e6f7a8b9c0d1e2f3a4b5c6d");
  await card.getByRole("button", { name: "연결", exact: true }).click();
  await expect(card).toContainText("연결했습니다");
  await card.getByRole("button", { name: "지금 동기화" }).click();
  await expect(card).toContainText(/보냄: 새로 \d+개/);
  const sent = [...pages.values()].find((p) => p.properties["제목"].title[0].text.content === `노션 기록 ${stamp}`)!;
  expect(sent.parent).toBe("db-1");
  expect(sent.properties["상태"]).toEqual({ select: { name: "백로그" } });

  // Notion 에서 사람이 만든 행 → 티켓
  pages.set(`user-${stamp}`, {
    parent: "db-1",
    properties: { 제목: { title: T(`노션에서 만든 ${stamp}`) }, 상태: { select: { name: "백로그" } } },
    children: [{ type: "paragraph", paragraph: { rich_text: T("Notion 에서 쓴 설명") } }, { type: "to_do", to_do: { rich_text: T("목록이 보인다"), checked: false } }],
    created_time: now(),
    last_edited_time: now(),
  });
  // 기획서 데이터베이스 잇기 → «제출» 페이지 가져오기
  const specs = card.getByRole("group", { name: "Notion 기획서 가져오기" });
  await specs.getByLabel("기획서 데이터베이스", { exact: true }).fill("5bec0000000040008000000000000001");
  await specs.getByRole("button", { name: "잇기" }).click();
  await expect(specs.getByLabel("가져올 상태")).toHaveValue("제출");
  pages.set(`spec-${stamp}`, {
    parent: "spec-db",
    properties: { 이름: { title: T(`노션 기획 ${stamp}`) }, 상태: { select: { name: "제출" } }, 작성자: { people: [{ object: "user", id: "u", name: "기획자" }] } },
    children: [{ type: "heading_1", heading_1: { rich_text: T("배경") } }, { type: "paragraph", paragraph: { rich_text: T("Notion 기획서 본문") } }],
    created_time: now(),
    last_edited_time: now(),
  });
  await card.getByRole("button", { name: "지금 동기화" }).click();
  await expect(card).toContainText(/받음: 새 티켓 1개 · 기획서 1개/);
  await expect(specs).toContainText("가져온 기획서 1개");
  expect(comments.map((c) => c.text).join()).toContain("기획서로 가져왔습니다");

  // 보드에 가져온 티켓, 상세에 «Notion 에서 가져옴»
  await page.getByRole("button", { name: "티켓", exact: true }).click();
  await page.getByRole("button", { name: `노션에서 만든 ${stamp}` }).click();
  const panel = page.getByRole("complementary", { name: "티켓 상세" });
  await expect(panel).toContainText("Notion 에서 쓴 설명");
  await expect(panel.getByRole("list", { name: "완료 조건" })).toContainText("목록이 보인다");
  await expect(panel.getByLabel("Notion 기록")).toContainText("Notion 에서 가져옴");
  await panel.getByRole("button", { name: "닫기" }).click();

  // 개발자: 티켓 상세에 페이지 링크와 «Notion에 기록»
  await sw.selectOption({ label: (await opt("개발자").textContent())! });
  await page.getByRole("button", { name: "티켓", exact: true }).click();
  await page.getByRole("button", { name: `노션 기록 ${stamp}` }).click();
  const p1 = page.getByRole("complementary", { name: "티켓 상세" });
  const row = p1.getByLabel("Notion 기록");
  await expect(row.getByRole("link", { name: "페이지 열기" })).toHaveAttribute("href", /notion\.so\/pg-/);
  await row.getByRole("button", { name: "Notion에 기록" }).click();
  await expect(row.getByRole("button", { name: "Notion에 기록" })).toBeEnabled();
  await expect(p1.locator(".error")).toHaveCount(0);
  await p1.getByRole("button", { name: "닫기" }).click();

  // 기획자: 이름으로 찾아 작성자가 된 기획서가 보이고, 티켓에는 링크만
  await sw.selectOption({ label: (await opt("기획자").textContent())! });
  await page.getByRole("button", { name: "티켓", exact: true }).click();
  await page.getByRole("button", { name: "기획서", exact: true }).click();
  const dlg = page.getByRole("dialog", { name: "기획서" });
  await expect(dlg).toContainText(`노션 기획 ${stamp}`);
  await dlg.getByRole("button", { name: "닫기" }).click();
  await page.getByRole("button", { name: `노션 기록 ${stamp}` }).click();
  const p2 = page.getByRole("complementary", { name: "티켓 상세" });
  await expect(p2.getByLabel("Notion 기록").getByRole("link", { name: "페이지 열기" })).toBeVisible();
  await expect(p2.getByRole("button", { name: "Notion에 기록" })).toHaveCount(0);
  await p2.getByRole("button", { name: "닫기" }).click();
});
