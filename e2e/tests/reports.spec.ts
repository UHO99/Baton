/** 보고서 탭: 일일 보고서 미리보기·고치기·저장, Slack 연결(가짜 웹훅)과 보내기, 기획자는 보기만 */
import { createServer, type Server } from "node:http";
import { expect, test } from "@playwright/test";

const API = "http://localhost:4100";
let fake: Server;
const got: any[] = [];

test.beforeAll(async () => {
  fake = createServer((req, res) => {
    let raw = "";
    req.on("data", (c) => (raw += c));
    req.on("end", () => {
      got.push(JSON.parse(raw || "{}"));
      res.writeHead(200).end("ok");
    });
  });
  await new Promise<void>((r) => fake.listen(4199, "127.0.0.1", r));
});
test.afterAll(() => fake?.close());

test("보고서: 만들기·고치기·저장·Slack 보내기", async ({ page, request }) => {
  await page.goto("/");
  const sw = page.getByLabel("개발용 사용자 전환");
  const opt = (r: string) => sw.locator("option", { hasText: `(${r})` }).first();
  const leadId = (await opt("팀장").getAttribute("value"))!;
  const projectId = await page.getByLabel("프로젝트").inputValue();
  const stamp = Date.now();
  const t = await (await request.post(`${API}/projects/${projectId}/tickets`, { headers: { "x-user-id": leadId, "x-cp-csrf": "1" }, data: { title: `보고서 확인 ${stamp}` } })).json();

  await sw.selectOption({ label: (await opt("팀장").textContent())! });
  await page.getByRole("button", { name: "보고서", exact: true }).click();
  const compose = page.getByRole("region", { name: "보고서 만들기" });
  await expect(compose.locator(".report-doc")).toContainText("일일 보고");
  await expect(compose.locator(".report-doc")).toContainText(`${t.key} 보고서 확인 ${stamp}`);
  await compose.getByRole("radio", { name: "주간" }).click();
  await expect(compose.locator(".report-doc")).toContainText("주간 보고");
  await compose.getByRole("radio", { name: "일일" }).click();

  // 고친 내용으로 저장
  await compose.getByRole("tab", { name: /고치기/ }).click();
  const editor = compose.getByLabel("보고서 본문");
  await editor.fill(`${await editor.inputValue()}\n## 메모\n- 내일은 환불 ${stamp}\n`);
  await compose.getByRole("button", { name: "저장", exact: true }).click();
  const saved = page.getByRole("region", { name: "저장한 보고서" });
  await expect(saved).toContainText(`내일은 환불 ${stamp}`);

  // Slack 연결 (가짜 웹훅)
  const chans = page.getByRole("region", { name: "보낼 곳" });
  await chans.getByRole("button", { name: "연결 추가" }).click();
  const form = chans.getByRole("form", { name: "보낼 곳 추가" });
  await form.getByLabel("보낼 곳 이름").fill(`#daily-${stamp}`);
  await form.getByLabel("웹훅 주소").fill("http://127.0.0.1:4199/services/T/B/x");
  await form.getByRole("button", { name: "연결", exact: true }).click();
  await expect(chans).toContainText(`#daily-${stamp}`);

  await saved.getByRole("button", { name: /곳에 보내기/ }).click();
  await page.getByRole("alertdialog", { name: "보고서 보내기" }).getByRole("button", { name: "보내기" }).click();
  await expect(page.getByRole("status").filter({ hasText: "보냈습니다" })).toBeVisible();
  await expect(saved.getByRole("table", { name: "보낸 기록" })).toContainText(`#daily-${stamp}`);
  const msg = got.at(-1);
  expect(msg.blocks[0].type).toBe("header");
  expect(JSON.stringify(msg.blocks)).toContain(`내일은 환불 ${stamp}`);

  // 기획자는 보기만
  await sw.selectOption({ label: (await opt("기획자").textContent())! });
  await page.getByRole("button", { name: "보고서", exact: true }).click();
  await expect(page.getByRole("region", { name: "보고서 만들기" })).toHaveCount(0);
  await expect(page.getByRole("region", { name: "저장한 보고서" })).toContainText(`내일은 환불 ${stamp}`);
  await expect(page.getByRole("region", { name: "보낼 곳" })).toContainText("팀장이 합니다");
  await expect(page.getByRole("button", { name: /곳에 보내기/ })).toHaveCount(0);
});
