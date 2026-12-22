/**
 * 티켓이 많아질 때의 보드: 칸마다 스크롤, 우선순위 정렬, 최근 완료만, 보류·취소 칸, 찾기·거르기, 간단히 보기.
 * 다른 시험의 보드와 섞이지 않게 새 프로젝트를 만들어 쓴다. 키는 목록(키 순서)의 맨 뒤로 가게 Z 로 시작한다:
 * 맨 앞에 오면 뒤에 도는 시험들이 이 프로젝트를 기본으로 열게 된다.
 */
import { type APIRequestContext, expect, type Page, test } from "@playwright/test";

const API = "http://localhost:4100";
const SHOTS = process.env.SHOT_DIR;

let lead = "";
let P = "";
const h = () => ({ "x-user-id": lead, "x-cp-csrf": "1" });

async function seed(page: Page, request: APIRequestContext) {
  await page.setViewportSize({ width: 1400, height: 900 });
  await page.goto("/");
  const sw = page.getByLabel("개발용 사용자 전환");
  lead = (await sw.locator("option", { hasText: "(팀장)" }).first().getAttribute("value"))!;
  await sw.selectOption(lead);
  if (P) return open(page);
  const home = await page.getByLabel("프로젝트").inputValue();
  const made = await request.post(`${API}/projects/${home}/new-project`, { headers: h(), data: { key: "ZBIG", name: "큰 보드", topics: ["결제", "회원"] } });
  expect(made.ok()).toBe(true);
  P = (await made.json()).id;
  const add = async (title: string, priority: string, status?: string, assign?: boolean) => {
    const t = await (await request.post(`${API}/projects/${P}/tickets`, { headers: h(), data: { title, priority, topics: ["결제"] } })).json();
    let v = t.version;
    if (assign) v = (await (await request.post(`${API}/projects/${P}/tickets/${t.id}/assign`, { headers: h(), data: { assigneeId: lead } })).json()).version;
    if (status) await request.patch(`${API}/projects/${P}/tickets/${t.id}/status`, { headers: h(), data: { status, version: v } });
  };
  // 백로그 30장 (보통) 중간에 긴급·높음을 섞는다: 정렬되면 맨 위로 올라와야 한다
  for (let i = 0; i < 30; i++) await add(`백로그 ${i}`, i === 20 ? "urgent" : i === 25 ? "high" : "medium");
  for (let i = 0; i < 6; i++) await add(`끝난 일 ${i}`, "medium", "done", true);
  await add("잠시 멈춤", "low", "on_hold", true);
  await add("하지 않기로 함", "low", "cancelled", true);
  await open(page);
}
/** 새로 불러와 큰 보드 프로젝트를 연다 */
async function open(page: Page) {
  await page.reload();
  await page.getByLabel("개발용 사용자 전환").selectOption(lead);
  await page.getByLabel("프로젝트").selectOption(P);
}

const column = (page: Page, name: string) => page.locator(".board section", { has: page.getByRole("heading", { name, exact: true }) });

test.describe.configure({ mode: "serial" });

test("칸마다 스크롤하고, 우선순위가 높은 카드가 위에 오며, 보류·취소는 접힌 칸에 있다", async ({ page, request }) => {
  await seed(page, request);
  const backlog = column(page, "백로그");
  await expect(backlog.locator("article")).toHaveCount(30);
  // 우선순위 순서: 긴급 → 높음 → 나머지
  await expect(backlog.locator("article").nth(0)).toContainText("백로그 20");
  await expect(backlog.locator("article").nth(0).locator(".prio")).toHaveText("긴급");
  await expect(backlog.locator("article").nth(1)).toContainText("백로그 25");
  await expect(backlog.locator("article").nth(1).locator(".prio")).toHaveText("높음");
  // 페이지는 창 높이 그대로이고, 백로그 칸 안이 스크롤된다
  const sizes = await page.evaluate(() => {
    const body = document.querySelector(".board section .col-body") as HTMLElement;
    return { page: document.scrollingElement!.scrollHeight, view: innerHeight, inner: body.scrollHeight, box: body.clientHeight };
  });
  expect(sizes.page).toBeLessThanOrEqual(sizes.view);
  expect(sizes.inner).toBeGreaterThan(sizes.box);
  // 칸 안을 내려도 필터 띠와 칸 제목은 그대로 보인다
  await backlog.locator(".col-body").evaluate((el) => (el.scrollTop = el.scrollHeight));
  await expect(page.getByLabel("티켓 찾기")).toBeInViewport();
  await expect(backlog.getByRole("heading", { name: "백로그" })).toBeInViewport();
  await expect(backlog.locator("article").last()).toBeInViewport();
  if (SHOTS) await page.screenshot({ path: `${SHOTS}/board-scroll.png` });

  // 보류·취소: 접혀 있다가 펼치면 상태가 함께 보인다
  const hold = page.getByRole("button", { name: /보류·취소/ });
  await expect(hold).toHaveAttribute("aria-expanded", "false");
  // 접힌 띠: 글자는 세로로 쌓이지만 숫자는 눕지 않고 바로 선다
  const count = hold.locator(".col-count");
  await expect(count).toHaveText("2");
  expect(await count.evaluate((el) => getComputedStyle(el).writingMode)).toBe("horizontal-tb");
  const box = (await count.boundingBox())!;
  expect(box.width).toBeGreaterThanOrEqual(box.height - 1);
  if (SHOTS) await page.locator(".board section.hold").screenshot({ path: `${SHOTS}/board-hold-collapsed.png` });
  await expect(page.locator("article", { hasText: "잠시 멈춤" })).toHaveCount(0);
  await hold.click();
  await expect(page.locator("article", { hasText: "잠시 멈춤" })).toContainText("보류");
  await expect(page.locator("article", { hasText: "하지 않기로 함" })).toContainText("취소");
  if (SHOTS) await page.screenshot({ path: `${SHOTS}/board-hold.png` });
  await hold.click();
});

test("찾기·담당자·우선순위로 거르고, 다른 화면에 다녀와도 필터가 남는다", async ({ page, request }) => {
  await seed(page, request);
  await page.getByLabel("티켓 찾기").fill("백로그 2");
  // "백로그 2", "백로그 20" ~ "백로그 29"
  await expect(page.locator(".board article")).toHaveCount(11);
  await expect(page.getByRole("status").filter({ hasText: "11개" })).toBeVisible();
  // 키로도 찾는다
  await page.getByLabel("티켓 찾기").fill("ZBIG-1");
  await expect(page.locator(".board article", { hasText: "ZBIG-1" }).first()).toBeVisible();
  await page.getByLabel("티켓 찾기").fill("");

  await page.getByLabel("우선순위 필터").selectOption("high");
  await expect(page.locator(".board article")).toHaveCount(2);
  await page.getByLabel("우선순위 필터").selectOption("urgent");
  await expect(page.locator(".board article")).toHaveCount(1);
  await page.getByLabel("우선순위 필터").selectOption("");

  await page.getByLabel("담당자 필터").selectOption("none");
  await expect(column(page, "완료").locator("article")).toHaveCount(0);
  await expect(column(page, "백로그").locator("article")).toHaveCount(30);
  // 다른 화면에 다녀와도 남는다
  await page.getByRole("button", { name: "마인드맵" }).click();
  await page.getByRole("button", { name: "티켓", exact: true }).click();
  await expect(page.getByLabel("담당자 필터")).toHaveValue("none");
  await expect(column(page, "완료").locator("article")).toHaveCount(0);
  await page.getByRole("button", { name: "필터 지우기" }).click();
  await expect(column(page, "완료").locator("article")).toHaveCount(6);
});

test("완료는 최근 2주만 먼저 보이고, 더 보기로 예전 것을 편다", async ({ page, request }) => {
  await seed(page, request);
  // 브라우저 시계를 20일 뒤로: 방금 끝낸 6장이 모두 "예전 완료"가 된다
  await page.clock.install({ time: new Date(Date.now() + 20 * 86_400_000) });
  await open(page);
  const done = column(page, "완료");
  await expect(done.locator("h3")).toContainText("6");
  await expect(done.locator("article")).toHaveCount(0);
  await done.getByRole("button", { name: "이전 완료 6개 더 보기" }).click();
  await expect(done.locator("article")).toHaveCount(6);
  await done.getByRole("button", { name: "최근 14일만 보기" }).click();
  await expect(done.locator("article")).toHaveCount(0);
  // 찾는 중이면 예전 완료도 나온다
  await page.getByLabel("티켓 찾기").fill("끝난 일 3");
  await expect(done.locator("article")).toHaveCount(1);
  await page.getByLabel("티켓 찾기").fill("");
});

test("간단히: 카드가 촘촘해지고, 버튼은 마우스를 올리면 나오며, 다시 열어도 기억한다", async ({ page, request }) => {
  await seed(page, request);
  const first = column(page, "백로그").locator("article").first();
  const tall = (await first.boundingBox())!.height;
  await page.getByRole("button", { name: "간단히" }).click();
  await expect(page.getByRole("button", { name: "간단히" })).toHaveAttribute("aria-pressed", "true");
  const short = (await first.boundingBox())!.height;
  expect(short).toBeLessThan(tall * 0.75);
  const take = first.getByRole("button", { name: "가져오기" });
  await page.mouse.move(5, 5);
  await expect(take).toBeHidden();
  await first.hover();
  await expect(take).toBeVisible();
  if (SHOTS) await page.screenshot({ path: `${SHOTS}/board-compact.png` });
  await open(page);
  await expect(page.getByRole("button", { name: "간단히" })).toHaveAttribute("aria-pressed", "true");
  await page.getByRole("button", { name: "간단히" }).click();
});
