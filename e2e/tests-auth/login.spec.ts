/**
 * GitHub 로그인 모드 페르소나 QA (가짜 GitHub 사용).
 * 팀장 로그인 → 신입 초대 → 신입 로그인 → 초대 안 된 사람 → GitHub 거부 → 마지막 팀장 보호 순으로 따라간다.
 */
import { expect, type Page, test } from "@playwright/test";

test.describe.configure({ mode: "serial" });

const API = "http://localhost:4200";
const WEB = "http://localhost:5175";
let page: Page;
const problems: string[] = [];
/** 초대 안내에 든 웹 링크 (신입이 이 링크로 들어온다) */
let inviteLink = "";

/** 특정 GitHub 아이디로 로그인한다. (가짜 GitHub은 login 값으로 사용자를 고른다) */
async function loginAs(login: string, back = `${WEB}/`) {
  await page.goto(`${API}/auth/github/start?redirect=${encodeURIComponent(back)}&login=${login}`);
  await page.waitForURL(`${WEB}/**`);
}

test.beforeAll(async ({ browser }) => {
  page = await browser.newPage();
  page.on("response", (r) => r.status() >= 500 && problems.push(`${r.status()} ${r.url()}`));
  page.on("pageerror", (e) => problems.push(`pageerror: ${e.message}`));
});

test.afterAll(async () => {
  expect(problems, "서버 오류나 화면 오류가 없어야 한다").toEqual([]);
  await page?.close();
});

test("로그인 전에는 로그인 화면이 나오고, GitHub으로 로그인하면 보드로 간다", async () => {
  await page.goto("/");
  const login = page.getByRole("region", { name: "로그인" });
  await expect(login).toContainText("저장소 권한은 요청하지 않고");
  await login.getByRole("button", { name: "GitHub으로 로그인" }).click();
  // 가짜 GitHub 기본 사용자 = demo-lead
  await expect(page.locator(".side-foot .who")).toContainText("김팀장 (@demo-lead)");
  await expect(page.getByLabel("개발용 사용자 전환")).toHaveCount(0);
  await expect(page.getByRole("heading", { name: "백로그", exact: true })).toBeVisible();
});

test("팀장: 쿠키 세션으로 티켓을 만들 수 있다 (CSRF 헤더 포함)", async () => {
  await page.getByLabel("새 티켓 제목", { exact: true }).fill("로그인 후 첫 티켓");
  await page.getByRole("button", { name: "추가" }).click();
  await expect(page.locator("article", { hasText: "로그인 후 첫 티켓" })).toBeVisible();
});

test("팀장: 설정에서 아직 로그인한 적 없는 사람을 GitHub 아이디로 초대한다", async () => {
  await page.getByRole("button", { name: "설정", exact: true }).click();
  await page.getByRole("tab", { name: "멤버" }).click();
  const members = page.getByRole("region", { name: "멤버" });
  await expect(members.locator("tr")).toHaveCount(3);
  await members.getByLabel("초대할 GitHub 아이디").fill("@newbie");
  await members.getByLabel("초대할 역할").selectOption({ label: "기획자" });
  await members.getByRole("button", { name: "초대" }).click();
  await expect(members.getByRole("status")).toContainText("처음 로그인하면 바로 참여합니다");
  const row = members.locator("tr", { hasText: "@newbie" });
  await expect(row).toContainText("아직 로그인 안 함");
  // 보낼 참여 안내: 앱 링크와 웹 링크, 로그인할 아이디
  const guide = members.getByRole("group", { name: "참여 안내" });
  await expect(guide).toContainText("기획자(으)로 초대했습니다");
  await expect(guide).toContainText("controlplane://open?project=");
  // 앱 링크에 서버 주소가 실려, 처음 여는 앱의 서버 주소 화면이 채워진다
  await expect(guide).toContainText(/controlplane:\/\/open\?project=[0-9a-f-]{36}&api=http%3A%2F%2Flocalhost%3A\d+/);
  await expect(guide).toContainText(/데스크톱 앱의 서버 주소: http:\/\/localhost:\d+/);
  await expect(guide).toContainText("GitHub 아이디 newbie 으로 로그인");
  inviteLink = /웹으로 열기: (\S+)/.exec((await guide.locator("pre").textContent()) ?? "")![1]!;
  expect(inviteLink).toMatch(new RegExp(`^${WEB}/\\?project=[0-9a-f-]{36}$`));
  await page.context().grantPermissions(["clipboard-read", "clipboard-write"], { origin: WEB });
  await guide.getByRole("button", { name: "참여 안내 복사" }).click();
  await expect(guide).toContainText("복사했습니다");
  expect(await page.evaluate(() => navigator.clipboard.readText())).toContain(inviteLink);
  await guide.screenshot({ path: process.env.SHOT_DIR ? `${process.env.SHOT_DIR}/invite-guide.png` : "test-results/invite-guide.png" });

  // 잘못된 아이디는 서버가 이유를 알려 준다
  await members.getByLabel("초대할 GitHub 아이디").fill("bad id!");
  await members.getByRole("button", { name: "초대" }).click();
  await expect(members.getByRole("alert")).toContainText("GitHub 아이디 형식");
});

test("팀장: 마지막 팀장은 자기 역할을 낮출 수 없다", async () => {
  const members = page.getByRole("region", { name: "멤버" });
  await members.getByLabel("demo-lead 역할").selectOption({ label: "개발자" });
  await expect(members.getByRole("alert")).toContainText("마지막 팀장");
  await expect(members.getByLabel("demo-lead 역할")).toHaveValue("lead"); // 화면도 원래 값 유지
});

test("로그아웃하면 로그인 화면으로 돌아가고, 보호된 API는 401이다", async () => {
  await page.getByRole("button", { name: "로그아웃" }).click();
  await expect(page.getByRole("region", { name: "로그인" })).toBeVisible();
  const status = await page.evaluate(async (api) => (await fetch(`${api}/me`, { credentials: "include" })).status, API);
  expect(status).toBe(401);
});

test("초대받은 신입: 안내 링크로 첫 로그인하면 바로 그 프로젝트에 들어가고, 기획자 권한만 갖는다", async () => {
  await loginAs("newbie", inviteLink);
  // 링크의 값은 한 번 쓰고 주소에서 지운다
  await expect(page.getByRole("heading", { name: "백로그", exact: true })).toBeVisible();
  expect(page.url()).not.toContain("project=");
  await expect(page.locator(".side-foot .who")).toContainText("신입사원 (@newbie)");
  await expect(page.getByRole("button", { name: "설정", exact: true })).toHaveCount(0);
  await expect(page.getByLabel("새 티켓 제목", { exact: true })).toHaveCount(0);
  await page.getByRole("button", { name: "기획서", exact: true }).click();
  await expect(page.getByLabel("기획 내용", { exact: true })).toBeVisible();
  // 기획서는 티켓 화면에서 여는 창이다. 닫고 나서 로그아웃
  await page.getByRole("dialog", { name: "기획서" }).getByRole("button", { name: "닫기" }).click();
  await page.getByRole("button", { name: "로그아웃" }).click();
});

test("팀장 화면에서도 신입이 '로그인함'으로 바뀐다", async () => {
  await loginAs("demo-lead");
  await page.getByRole("button", { name: "설정", exact: true }).click();
  await page.getByRole("tab", { name: "멤버" }).click();
  const row = page.getByRole("region", { name: "멤버" }).locator("tr", { hasText: "@newbie" });
  await expect(row).toContainText("신입사원");
  await expect(row).not.toContainText("아직 로그인 안 함");
  await page.getByRole("button", { name: "로그아웃" }).click();
});

test("참여하지 않은 프로젝트 링크로 들어오면 알려 주고, 내 프로젝트를 연다", async () => {
  await loginAs("newbie", `${WEB}/?project=00000000-0000-4000-8000-000000000000`);
  await expect(page.getByRole("alert").filter({ hasText: "링크의 프로젝트에 아직 참여하지 않았습니다" })).toBeVisible();
  await expect(page.getByRole("heading", { name: "백로그", exact: true })).toBeVisible();
  await page.getByRole("button", { name: "로그아웃" }).click();
});

test("초대받지 않은 사람: 로그인은 되지만 프로젝트가 없다는 안내를 본다", async () => {
  await loginAs("stranger");
  const empty = page.getByRole("region", { name: "참여 중인 프로젝트 없음" });
  await expect(empty).toContainText("stranger");
  await page.getByRole("button", { name: "로그아웃" }).click();
});

test("GitHub에서 거부하면 로그인 화면에 이유가 보인다", async () => {
  await loginAs("deny");
  await expect(page.getByRole("region", { name: "로그인" }).getByRole("alert")).toContainText("거부");
});
