/**
 * 화면 기본기 (UI/UX 분석 1단계): 알림 상자 닫기, 도우미 «?» 단추와 캔버스 조작 단추가 겹치지 않음,
 * 흐린 글자 대비, 낮은 글자 단추의 누르는 곳, 정의 안 된 색 변수 없음, 글꼴 크기·굵기·간격이 정한 값만 (2단계)
 */
import { readFileSync } from "node:fs";
import { dirname, join } from "node:path";
import { fileURLToPath } from "node:url";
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

test("styles.css 는 정한 글꼴 크기·굵기·간격만 쓴다 (2단계 기준)", () => {
  const css = readFileSync(join(dirname(fileURLToPath(import.meta.url)), "..", "..", "apps", "web", "src", "styles.css"), "utf8").replace(/\/\*[\s\S]*?\*\//g, "");
  // 글꼴 크기는 토큰으로만 (토큰 정의 줄 빼고)
  const sizes = [...css.matchAll(/font-size:\s*([^;}]+)/g)].map((m) => m[1]!.trim()).filter((v) => !/^var\(--fs(-xs|-sm|-md|-lg|-xl)?\)$/.test(v) && v !== "inherit" && !/^\d+%$/.test(v) && v !== "1em");
  expect(sizes, "토큰이 아닌 글꼴 크기").toEqual([]);
  const tokens = Object.fromEntries([...css.matchAll(/(--fs(?:-xs|-sm|-md|-lg|-xl)?):\s*([\d.]+)px/g)].map((m) => [m[1], Number(m[2])]));
  expect(tokens).toEqual({ "--fs-xs": 11, "--fs-sm": 12, "--fs": 13, "--fs-md": 14, "--fs-lg": 16, "--fs-xl": 20 });
  // 굵기 400·500·600
  const weights = new Set([...css.matchAll(/font-weight:\s*([^;}]+)/g)].map((m) => m[1]!.trim()));
  for (const w of weights) expect(["400", "500", "600", "inherit"], `굵기 ${w}`).toContain(w);
  // 간격: 0·1·2·4·6·8·10·12·16·20·24·32, 40 이상은 배치용
  const ok = new Set([0, 1, 2, 4, 6, 8, 10, 12, 16, 20, 24, 32]);
  const bad: string[] = [];
  for (const m of css.matchAll(/(?<![\w-])(padding(?:-[a-z]+)?|margin(?:-[a-z]+)?|gap|row-gap|column-gap)\s*:([^;}]+)/g)) {
    for (const n of m[2]!.matchAll(/(-?\d*\.?\d+)px/g)) {
      const v = Math.abs(Number(n[1]));
      if (v < 40 && !ok.has(v)) bad.push(`${m[1]}: ${m[2]!.trim()}`);
    }
  }
  expect(bad, "정한 간격이 아님").toEqual([]);
});

test("3단계 보드: 도구 줄이 한 줄이고, 새 티켓 칸은 백로그 칸 안에 있다", async ({ page }) => {
  await asLead(page);
  const tops = await page.locator(".toolbar").evaluate((bar) => [...bar.querySelectorAll(":scope > *, .toolbar-end > *")].map((e) => Math.round(e.getBoundingClientRect().top + e.getBoundingClientRect().height / 2)));
  expect(Math.max(...tops) - Math.min(...tops), `도구 줄 세로 중심 ${tops}`).toBeLessThanOrEqual(4);
  const backlog = page.locator(".board section").filter({ has: page.getByRole("heading", { name: "백로그", exact: true }) });
  const input = backlog.getByLabel("새 티켓 제목", { exact: true });
  await expect(input).toBeVisible();
  await expect(backlog.getByRole("button", { name: "추가", exact: true })).toHaveCount(0);
  const title = `백로그에서 만든 티켓 ${Date.now()}`;
  await input.fill(title);
  await input.press("Enter");
  await expect(backlog.getByRole("button", { name: title })).toBeVisible();
  await expect(input).toHaveValue("");
});

test("3단계 설정: 탭 묶음마다 그 카드만 보이고, 시작하기의 «가기»는 카드가 든 탭을 연다", async ({ page }) => {
  await asLead(page);
  await page.getByRole("button", { name: "설정", exact: true }).click();
  const groups: Record<string, string[]> = {
    일반: ["프로젝트", "티켓 템플릿"],
    저장소: ["GitHub 저장소", "GitLab 저장소", "Azure DevOps 저장소", "Bitbucket 저장소", "Claude 공통 키트"],
    연동: ["Notion 연동", "Jira"],
    배포: ["배포 대상"],
    멤버: ["멤버"],
    "감사 로그": ["감사 로그"],
  };
  const all = Object.values(groups).flat();
  for (const [tab, cards] of Object.entries(groups)) {
    await page.getByRole("tab", { name: tab }).click();
    await expect(page.getByRole("tab", { name: tab })).toHaveAttribute("aria-selected", "true");
    for (const c of cards) await expect(page.getByRole("region", { name: c, exact: true })).toBeVisible();
    for (const c of all.filter((x) => !cards.includes(x))) await expect(page.getByRole("region", { name: c, exact: true })).toHaveCount(0);
  }
  // 다른 화면에 갔다 와도 고른 탭이 남는다
  await page.getByRole("button", { name: "티켓", exact: true }).click();
  await page.getByRole("button", { name: "설정", exact: true }).click();
  await expect(page.getByRole("tab", { name: "감사 로그" })).toHaveAttribute("aria-selected", "true");
  // 시작하기 «저장소 연결 → 가기»는 저장소 탭을 연다 (지금 감사 로그 탭이어도)
  await page.getByRole("button", { name: /^시작하기/ }).click();
  await page.getByRole("list", { name: "필수 단계" }).locator("li", { hasText: "저장소 연결" }).getByRole("button", { name: "가기 →" }).click();
  await expect(page.getByRole("tab", { name: "저장소" })).toHaveAttribute("aria-selected", "true");
  await expect(page.getByRole("region", { name: "GitHub 저장소", exact: true })).toBeInViewport();
});

test("3단계 사이드바: 좁은 창에서는 아이콘만, 단추로 접고 펴며 고른 것은 새로 고쳐도 남는다", async ({ page }) => {
  await asLead(page);
  await page.evaluate(() => localStorage.removeItem("cp.sidebar"));
  const side = page.locator(".sidebar");
  const width = async () => Math.round((await side.boundingBox())!.width);
  expect(await width()).toBeGreaterThan(200);
  // 좁은 창 → 저절로 접힘, 메뉴 이름은 읽기 프로그램에 남아 눌러 갈 수 있다
  await page.setViewportSize({ width: 1000, height: 760 });
  await expect.poll(width).toBeLessThanOrEqual(56);
  await expect(page.getByLabel("프로젝트")).toBeHidden();
  await side.getByRole("button", { name: "마인드맵", exact: true }).click();
  await expect(page.locator(".topbar h1")).toHaveText("마인드맵");
  // 접힌 메뉴는 마우스를 올리면 이름 풍선이 뜬다 (화면 공통 풍선: title → data-tip)
  await expect(side.getByRole("button", { name: "마인드맵", exact: true })).toHaveAttribute("data-tip", "마인드맵");
  // 단추로 펼침 → 새로 고쳐도 펼친 채
  await page.getByRole("button", { name: "메뉴 펼치기" }).click();
  await expect.poll(width).toBeGreaterThan(200);
  await page.reload();
  await expect.poll(width).toBeGreaterThan(200);
  // 넓은 창으로 돌아오면 고른 것을 지우고 폭에 따른다 → 넓은 창에서 직접 접기
  await page.setViewportSize({ width: 1400, height: 860 });
  await expect.poll(() => page.evaluate(() => localStorage.getItem("cp.sidebar"))).toBeNull();
  await page.getByRole("button", { name: "메뉴 접기" }).click();
  await expect.poll(width).toBeLessThanOrEqual(56);
  await page.getByRole("button", { name: "메뉴 펼치기" }).click();
  await expect.poll(width).toBeGreaterThan(200);
  await page.evaluate(() => localStorage.removeItem("cp.sidebar"));
});

test("3단계: 화면 제목과 같은 카드 제목을 되풀이하지 않는다, 카드 안 거르기 줄은 상자를 두르지 않는다", async ({ page }) => {
  await asLead(page);
  for (const v of ["배포", "개발 계정"]) {
    await page.locator(".sidebar").getByRole("button", { name: v, exact: true }).click();
    await expect(page.locator(".topbar h1")).toHaveText(v);
    await expect(page.locator("main").getByRole("heading", { name: v, exact: true })).toHaveCount(0);
  }
  await page.locator(".sidebar").getByRole("button", { name: "배포", exact: true }).click();
  const bar = page.locator(".card .filter-bar").first();
  await expect(bar).toHaveCSS("border-top-width", "0px");
  await expect(bar).toHaveCSS("background-color", "rgba(0, 0, 0, 0)");
});

test("새 티켓: 보내자마자 칸이 비고, 응답을 기다리는 사이 친 다음 제목이 지워지지 않는다", async ({ page }) => {
  await page.goto("/");
  // 만들기 응답을 늦춘다
  await page.route("**/projects/*/tickets", async (r) => {
    if (r.request().method() === "POST") await new Promise((ok) => setTimeout(ok, 800));
    await r.continue();
  });
  const f = page.getByLabel("새 티켓 제목", { exact: true });
  await f.fill("연달아 첫째");
  await f.press("Enter");
  // 응답(0.8초)을 기다리지 않고 바로 비어야 한다
  await expect(f).toHaveValue("", { timeout: 300 });
  await f.pressSequentially("연달아 둘째");
  await expect(page.locator("article", { hasText: "연달아 첫째" })).toBeVisible();
  await expect(f).toHaveValue("연달아 둘째");
  await page.getByRole("button", { name: "추가" }).click();
  await expect(page.locator("article", { hasText: "연달아 둘째" })).toBeVisible();
});
