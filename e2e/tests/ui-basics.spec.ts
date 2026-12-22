/**
 * 화면 기본기 (UI/UX 분석 1단계): 알림 상자 닫기, 도우미 «?» 단추와 캔버스 조작 단추가 겹치지 않음,
 * 흐린 글자 대비, 낮은 글자 단추의 누르는 곳, 정의 안 된 색 변수 없음
 */
import { expect, type Page, test } from "@playwright/test";

const API = "http://localhost:4100";

async function asLead(page: Page) {
  await page.goto("/");
  const sw = page.getByLabel("개발용 사용자 전환");
  const lead = (await sw.locator("option", { hasText: "(팀장)" }).first().getAttribute("value"))!;
  await sw.selectOption(lead);
  return { lead, P: await page.getByLabel("프로젝트").inputValue() };
}

test("알림 상자: Esc 로 닫히고 알림 단추로 초점이 돌아온다, 바깥을 누르면 닫힌다", async ({ page }) => {
  await asLead(page);
  const bell = page.getByRole("button", { name: /^알림 \d+개 안 읽음$/ });
  const list = page.getByRole("dialog", { name: "알림 목록" });
  await bell.click();
  await expect(list).toBeVisible();
  await page.keyboard.press("Escape");
  await expect(list).toBeHidden();
  await expect(bell).toBeFocused();
  await expect(bell).toHaveAttribute("aria-expanded", "false");

  await bell.click();
  await expect(list).toBeVisible();
  // 상자 안을 누르면 그대로
  await list.getByText("알림", { exact: true }).click();
  await expect(list).toBeVisible();
  // 바깥(보드 제목)을 누르면 닫힘
  await page.getByRole("heading", { name: "백로그", exact: true }).click();
  await expect(list).toBeHidden();
});

test("마인드맵·ERD: 확대·축소 단추와 전체 보기가 도우미 «?» 단추에 가리지 않는다", async ({ page }) => {
  await asLead(page);
  const fab = await page.getByRole("button", { name: "도우미 열기" }).boundingBox();
  const overlaps = (a: { x: number; y: number; width: number; height: number }) =>
    !(a.x + a.width <= fab!.x || fab!.x + fab!.width <= a.x || a.y + a.height <= fab!.y || fab!.y + fab!.height <= a.y);
  for (const view of ["마인드맵", "ERD"]) {
    await page.locator(".sidebar").getByRole("button", { name: view, exact: true }).click();
    const panels = page.locator(".react-flow__panel.bottom.right");
    if (!(await panels.count())) continue;
    for (const box of await panels.evaluateAll((els) => els.map((e) => { const r = e.getBoundingClientRect(); return { x: r.x, y: r.y, width: r.width, height: r.height }; }))) {
      expect(overlaps(box), `${view}: ${JSON.stringify(box)} / «?» ${JSON.stringify(fab)}`).toBe(false);
    }
  }
  // 마인드맵 축소 단추를 실제로 누를 수 있다 (그 자리의 맨 위 요소가 그 단추)
  await page.locator(".sidebar").getByRole("button", { name: "마인드맵", exact: true }).click();
  const zoomOut = page.locator(".react-flow__controls-zoomout");
  await expect(zoomOut).toBeVisible();
  const b = (await zoomOut.boundingBox())!;
  const top = await page.evaluate(([x, y]) => document.elementFromPoint(x!, y!)?.closest(".react-flow__controls-zoomout") != null, [b.x + b.width / 2, b.y + b.height / 2]);
  expect(top).toBe(true);
  if (process.env.SHOT_DIR) await page.screenshot({ path: `${process.env.SHOT_DIR}/ui-mindmap.png` });
});

test("글자 단추(카드 제목)는 보이는 높이보다 위아래로 넓게 눌린다, 흐린 글자는 4.5:1 이상, 정의 안 된 색 변수가 없다", async ({ page, request }) => {
  const { lead, P } = await asLead(page);
  const title = `누르는 곳 ${Date.now()}`;
  await request.post(`${API}/projects/${P}/tickets`, { headers: { "x-user-id": lead, "x-cp-csrf": "1" }, data: { title, topics: [] } });
  await page.reload();
  const btn = page.getByRole("button", { name: title });
  const r = (await btn.boundingBox())!;
  // 단추 위 3px 를 눌러도 그 단추가 눌린다
  const hit = await page.evaluate(([x, y]) => (document.elementFromPoint(x!, y!) as HTMLElement | null)?.closest("button")?.textContent, [r.x + 10, r.y - 3]);
  expect(hit).toBe(title);
  await page.mouse.click(r.x + 10, r.y - 3);
  await expect(page.locator(".panel-wrap:not(.closing)").getByRole("heading", { level: 3 }).first()).toHaveText(title);

  const { dim, fg3, ratios } = await page.evaluate(() => {
    const cs = getComputedStyle(document.documentElement);
    const hex = (v: string) => v.trim();
    const L = (h: string) => {
      const c = [1, 3, 5].map((i) => parseInt(h.slice(i, i + 2), 16) / 255).map((v) => (v <= 0.03928 ? v / 12.92 : ((v + 0.055) / 1.055) ** 2.4));
      return 0.2126 * c[0]! + 0.7152 * c[1]! + 0.0722 * c[2]!;
    };
    const cr = (a: string, b: string) => { const x = L(a), y = L(b); return (Math.max(x, y) + 0.05) / (Math.min(x, y) + 0.05); };
    const dim = hex(cs.getPropertyValue("--dim"));
    return { dim, fg3: hex(cs.getPropertyValue("--fg-3")), ratios: ["--chrome", "--canvas", "--surface"].map((k) => cr(dim, hex(cs.getPropertyValue(k)))) };
  });
  expect(dim).toMatch(/^#[0-9a-f]{6}$/i);
  for (const x of ratios) expect(x).toBeGreaterThanOrEqual(4.5);
  expect(fg3).not.toBe("");
  if (process.env.SHOT_DIR) {
    await page.keyboard.press("Escape");
    await page.locator(".sidebar").getByRole("button", { name: "배포", exact: true }).click();
    await page.screenshot({ path: `${process.env.SHOT_DIR}/ui-deploy-empty.png` });
  }
});
