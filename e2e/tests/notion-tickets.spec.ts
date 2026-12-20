/** Notion 티켓 기록: 팀장이 설정에서 연결(새 데이터베이스) → 모두 기록 → 티켓 상세에 페이지 링크, 개발자는 티켓 하나 기록 (가짜 Notion) */
import { createServer, type Server } from "node:http";
import { expect, test } from "@playwright/test";

let fake: Server;
const pages = new Map<string, any>();
let n = 0;

test.beforeAll(async () => {
  fake = createServer((req, res) => {
    let raw = "";
    req.on("data", (c) => (raw += c));
    req.on("end", () => {
      const body = raw ? JSON.parse(raw) : {};
      const path = (req.url ?? "").split("?")[0]!;
      const send = (j: unknown) => res.writeHead(200, { "content-type": "application/json" }).end(JSON.stringify(j));
      const props = { 제목: { type: "title" }, 키: { type: "rich_text" }, 상태: { type: "select" }, 우선순위: { type: "select" }, 담당자: { type: "rich_text" }, 토픽: { type: "multi_select" }, "상위 티켓": { type: "rich_text" }, PR: { type: "url" }, 브랜치: { type: "rich_text" }, "만든 날": { type: "date" } };
      if (req.method === "POST" && path === "/v1/databases") return send({ id: "db-1", url: "https://www.notion.so/db-1", title: [{ plain_text: "티켓" }], properties: props });
      if (req.method === "GET" && path.startsWith("/v1/databases/")) return send({ id: "db-1", properties: props });
      if (req.method === "POST" && path === "/v1/pages") {
        const id = `pg-${++n}`;
        pages.set(id, body);
        return send({ id, url: `https://www.notion.so/${id}` });
      }
      if (req.method === "GET" && path.endsWith("/children")) return send({ results: [], has_more: false, next_cursor: null });
      send({});
    });
  });
  await new Promise<void>((r) => fake.listen(4198, "127.0.0.1", r));
});
test.afterAll(() => fake?.close());

test("Notion 티켓 기록: 연결·모두 기록·티켓 상세", async ({ page }) => {
  await page.goto("/");
  const sw = page.getByLabel("개발용 사용자 전환");
  const opt = (r: string) => sw.locator("option", { hasText: `(${r})` }).first();
  await sw.selectOption({ label: (await opt("팀장").textContent())! });
  const stamp = Date.now();
  await page.getByLabel("새 티켓 제목").fill(`노션 기록 ${stamp}`);
  await page.getByRole("button", { name: "추가", exact: true }).click();
  await expect(page.getByRole("button", { name: `노션 기록 ${stamp}` })).toBeVisible();

  await page.getByRole("button", { name: "설정", exact: true }).click();
  const card = page.getByRole("region", { name: "Notion 티켓 기록" });
  await card.getByLabel("Notion 통합 토큰").fill("ntn_test");
  await card.getByLabel("상위 페이지").fill("1a2b3c4d5e6f7a8b9c0d1e2f3a4b5c6d");
  await card.getByRole("button", { name: "연결", exact: true }).click();
  await expect(card).toContainText("연결했습니다");
  await card.getByRole("button", { name: "지금 모두 기록" }).click();
  await expect(card).toContainText(/새로 \d+개/);
  const sent = [...pages.values()].find((p) => p.properties["제목"].title[0].text.content === `노션 기록 ${stamp}`);
  expect(sent.parent.database_id).toBe("db-1");
  expect(sent.properties["상태"]).toEqual({ select: { name: "대기" } });

  // 개발자: 티켓 상세에 페이지 링크와 «Notion에 기록»
  await sw.selectOption({ label: (await opt("개발자").textContent())! });
  await page.getByRole("button", { name: "티켓", exact: true }).click();
  await page.getByRole("button", { name: `노션 기록 ${stamp}` }).click();
  const panel = page.getByRole("complementary", { name: "티켓 상세" });
  const row = panel.getByLabel("Notion 기록");
  await expect(row.getByRole("link", { name: "페이지 열기" })).toHaveAttribute("href", /notion\.so\/pg-/);
  await row.getByRole("button", { name: "Notion에 기록" }).click();
  await expect(row.getByRole("button", { name: "Notion에 기록" })).toBeEnabled();
  await expect(panel.locator(".error")).toHaveCount(0);

  // 기획자는 링크만
  await panel.getByRole("button", { name: "닫기" }).click();
  await sw.selectOption({ label: (await opt("기획자").textContent())! });
  await page.getByRole("button", { name: "티켓", exact: true }).click();
  await page.getByRole("button", { name: `노션 기록 ${stamp}` }).click();
  const p2 = page.getByRole("complementary", { name: "티켓 상세" });
  await expect(p2.getByLabel("Notion 기록").getByRole("link", { name: "페이지 열기" })).toBeVisible();
  await expect(p2.getByRole("button", { name: "Notion에 기록" })).toHaveCount(0);
  await p2.getByRole("button", { name: "닫기" }).click();
});
