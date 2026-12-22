/**
 * 4단계 GitHub 연동 페르소나 QA (가짜 GitHub, GitHub 로그인 모드).
 * 팀장: App 설치 → 저장소 연결 → 보호 규칙 → 티켓을 기획자에게 맡김 → 기획자: draft 브랜치
 * → GitHub 웹훅(PR 열림·머지)으로 티켓이 리뷰 → 완료로 움직이는지 확인한다.
 */
import { createHmac, randomUUID } from "node:crypto";
import { expect, type Page, test } from "@playwright/test";

test.describe.configure({ mode: "serial" });

const API = "http://localhost:4200";
const WEB = "http://localhost:5175";
const SECRET = "e2e-webhook-secret";
let page: Page;
let key = "";
const problems: string[] = [];

async function loginAs(login: string) {
  await page.goto(`${API}/auth/github/start?redirect=${encodeURIComponent(`${WEB}/`)}&login=${login}`);
  await page.waitForURL(`${WEB}/**`);
}
const column = (name: string) => page.locator(".board section", { has: page.getByRole("heading", { name, exact: true }) });

/** GitHub이 보내는 것처럼 서명한 웹훅을 API로 보낸다. */
async function hook(event: string, payload: unknown) {
  const raw = JSON.stringify(payload);
  const res = await fetch(`${API}/github/webhook`, {
    method: "POST",
    headers: {
      "content-type": "application/json",
      "x-github-event": event,
      "x-github-delivery": randomUUID(),
      "x-hub-signature-256": `sha256=${createHmac("sha256", SECRET).update(raw).digest("hex")}`,
    },
    body: raw,
  });
  expect(res.status).toBe(201);
  return res.json();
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

test("팀장: GitHub App을 설치하고 돌아오면 설정 화면에서 결과를 본다", async () => {
  await loginAs("demo-lead");
  await page.getByRole("button", { name: "설정", exact: true }).click();
  await page.getByRole("tab", { name: "저장소" }).click();
  const gh = page.getByRole("region", { name: "GitHub 저장소" });
  await expect(gh).toContainText("아직 연결된 저장소가 없습니다");
  await gh.getByRole("button", { name: "GitHub App 설치" }).click();
  // 가짜 GitHub 설치 화면 → API setup → 웹으로 돌아오며 설정 탭이 자동으로 열린다
  await page.waitForURL(/github=installed/);
  await expect(gh.getByRole("status")).toContainText("GitHub App을 설치했습니다");
  await expect(gh).toContainText("설치된 계정: demo-org");
});

test("팀장: 저장소를 연결하고 기본 브랜치 보호 규칙을 건다", async () => {
  const gh = page.getByRole("region", { name: "GitHub 저장소" });
  const select = gh.getByLabel("연결할 저장소");
  await expect(select.locator("option")).toHaveText(["저장소 선택", "demo-org/admin (비공개)", "demo-org/shop (비공개)"]);
  await select.selectOption({ label: "demo-org/shop (비공개)" });
  await gh.getByRole("button", { name: "연결" }).click();
  await expect(gh).toContainText("연결됨: demo-org/shop (기본 브랜치 main)");
  await expect(gh).toContainText("보호 규칙 없음");
  // 한 번에 설정: 저장소를 보고 추천한 값(팀장·개발자 2명 → 승인 1명)으로 보호 규칙과 공통 키트 PR 을 한 번에
  const wizard = gh.getByRole("group", { name: "한 번에 설정" });
  await expect(wizard).toContainText("기본 브랜치(main) 보호: 승인 1명");
  await expect(wizard).toContainText("Claude 공통 키트 PR: 파일");
  await expect(wizard.getByRole("checkbox").first()).toBeChecked();
  await wizard.screenshot({ path: process.env.SHOT_DIR ? `${process.env.SHOT_DIR}/setup-wizard.png` : "test-results/setup-wizard.png" });
  await wizard.getByRole("button", { name: "한 번에 적용" }).click();
  const results = wizard.getByRole("list", { name: "적용 결과" });
  await expect(results).toContainText("완료 · 보호 규칙: 보호 규칙을 걸었습니다");
  await expect(results).toContainText(/완료 · 공통 키트: 키트 PR #\d+ 을 열었습니다/);
  await expect(gh).toContainText("보호 규칙 적용됨");
  await wizard.screenshot({ path: process.env.SHOT_DIR ? `${process.env.SHOT_DIR}/setup-wizard-done.png` : "test-results/setup-wizard-done.png" });
  const form = gh.getByRole("form", { name: "기본 브랜치 보호" });
  await expect(form.getByLabel("PR 승인 수")).toHaveValue("1");
  await expect(form.getByRole("button", { name: "보호 규칙 적용" })).toHaveCount(0);
  // 이미 쓰던 저장소: 릴리스 워크플로가 main 에 push 하므로 Actions 를 예외로, 혼자 머지할 수 있게 승인 0명
  await form.getByLabel("PR 승인 수").selectOption("0");
  await form.getByLabel(/GitHub Actions 워크플로/).check();
  await form.getByLabel("예외 계정").fill("release-bot");
  await form.getByRole("button", { name: "보호 설정 저장" }).click();
  await expect(form.getByRole("status")).toHaveText("보호 규칙을 고쳤습니다");
  await page.reload();
  const again = page.getByRole("region", { name: "GitHub 저장소" }).getByRole("form", { name: "기본 브랜치 보호" });
  await expect(again.getByLabel("PR 승인 수")).toHaveValue("0");
  await expect(again.getByLabel(/GitHub Actions 워크플로/)).toBeChecked();
  await expect(again.getByLabel("예외 계정")).toHaveValue("release-bot");
  await expect(again.getByRole("button", { name: "보호 설정 저장" })).toBeDisabled();
  await again.screenshot({ path: process.env.SHOT_DIR ? `${process.env.SHOT_DIR}/protect.png` : "test-results/protect.png" });
});

test("팀장: 티켓을 기획자에게 맡기고, 담당자가 정해지면 draft 브랜치를 만들 수 있다", async () => {
  await page.getByRole("button", { name: "티켓", exact: true }).click();
  await page.getByLabel("새 티켓 제목", { exact: true }).fill("결제 시안 GitHub 연동");
  await page.getByRole("button", { name: "추가" }).click();
  await page.getByRole("button", { name: "결제 시안 GitHub 연동" }).click();
  const panel = page.getByRole("complementary", { name: "티켓 상세" });
  key = (await panel.locator(".panel-head small").innerText()).split(" ")[0]!;
  await expect(panel).toContainText("아직 브랜치가 없습니다");
  await expect(panel.getByRole("button", { name: "draft 브랜치 만들기" })).toHaveCount(0); // 담당자 없음
  await panel.getByLabel("담당자 지정").selectOption({ label: "기획자" });
  await expect(panel.getByRole("button", { name: "draft 브랜치 만들기" })).toBeVisible();
  // 다른 도구로 시작한 작업: 팀장·개발자는 기존 브랜치를 연결할 수도 있다 (없는 브랜치는 알려 준다)
  const linkForm = panel.getByRole("form", { name: "기존 브랜치 연결" });
  await linkForm.getByLabel("연결할 브랜치").fill("feature/none");
  await linkForm.getByRole("button", { name: "연결" }).click();
  await expect(page.getByRole("alert").filter({ hasText: "feature/none" })).toContainText("feature/none 브랜치가 없습니다");
  await linkForm.screenshot({ path: process.env.SHOT_DIR ? `${process.env.SHOT_DIR}/link-branch.png` : "test-results/link-branch.png" });
  await linkForm.getByLabel("연결할 브랜치").fill("");
  await page.getByRole("button", { name: "로그아웃" }).click();
});

test("기획자: 자기 티켓의 draft 브랜치를 만든다", async () => {
  await loginAs("demo-planner");
  await page.getByRole("button", { name: "결제 시안 GitHub 연동" }).click();
  const panel = page.getByRole("complementary", { name: "티켓 상세" });
  await panel.getByRole("button", { name: "draft 브랜치 만들기" }).click();
  await expect(panel.locator(".branch")).toContainText(`draft/${key}-demo-planner`);
  await expect(panel.locator(".events")).toContainText("브랜치 생성");
  await panel.getByRole("button", { name: "닫기" }).click();
});

test("GitHub: 첫 푸시 → 진행 중, PR 열림 → 리뷰 (이력에 'GitHub'으로 남는다)", async () => {
  const repo = { id: 9001, full_name: "demo-org/shop" };
  const branch = `draft/${key}-demo-planner`;
  await hook("push", { ref: `refs/heads/${branch}`, repository: repo, commits: [{}] });
  await page.reload();
  await expect(column("진행 중").locator("article", { hasText: "결제 시안 GitHub 연동" })).toBeVisible();

  const pr = { number: 7, html_url: "https://github.com/demo-org/shop/pull/7", title: "시안", draft: false, merged: false, head: { ref: branch } };
  await hook("pull_request", { action: "opened", pull_request: pr, repository: repo });
  await page.reload();
  await expect(column("리뷰").locator("article", { hasText: "결제 시안 GitHub 연동" })).toBeVisible();
  await page.getByRole("button", { name: "결제 시안 GitHub 연동" }).click();
  const panel = page.getByRole("complementary", { name: "티켓 상세" });
  await expect(panel.getByRole("link", { name: "PR #7" })).toHaveAttribute("href", pr.html_url);
  await expect(panel.locator(".events")).toContainText("GitHub · PR 열림");
  await panel.getByRole("button", { name: "닫기" }).click();

  await hook("pull_request", { action: "closed", pull_request: { ...pr, merged: true }, repository: repo });
  await page.reload();
  await expect(column("완료").locator("article", { hasText: "결제 시안 GitHub 연동" })).toBeVisible();
  await page.getByRole("button", { name: "로그아웃" }).click();
});

// ───── 6단계: 제출 검토 (개발자가 브라우저에서 diff를 보고 수락) ─────

/** Node에서 가짜 GitHub 로그인을 끝내고 세션 쿠키를 돌려준다. */
async function nodeLogin(login: string): Promise<string> {
  const start = await fetch(`${API}/auth/github/start?redirect=${encodeURIComponent(`${WEB}/`)}&login=${login}`, { redirect: "manual" });
  const state = start.headers.getSetCookie().find((c) => c.startsWith("cp_oauth_state="))!.split(";")[0]!;
  const atGh = await fetch(start.headers.get("location")!, { redirect: "manual" });
  const done = await fetch(atGh.headers.get("location")!, { redirect: "manual", headers: { cookie: state } });
  return done.headers.getSetCookie().find((c) => c.startsWith("cp_session="))!.split(";")[0]!;
}
async function api(cookie: string, method: string, path: string, body?: unknown) {
  const res = await fetch(`${API}${path}`, {
    method,
    headers: { cookie, "x-cp-csrf": "1", ...(body !== undefined ? { "content-type": "application/json" } : {}) },
    body: body !== undefined ? JSON.stringify(body) : undefined,
  });
  const json = await res.json();
  expect(res.ok, `${method} ${path}: ${JSON.stringify(json)}`).toBe(true);
  return json;
}

test("개발자: 기획자의 제출을 diff로 보고, 반려는 사유가 있어야 하며, 수락하면 커밋된다", async () => {
  const lead = await nodeLogin("demo-lead");
  const planner = await nodeLogin("demo-planner");
  const me = await api(lead, "GET", "/me");
  const P = me.projects[0].id as string;
  const plannerId = me.projects[0].members.find((m: { login: string }) => m.login === "demo-planner").userId;
  const t = await api(lead, "POST", `/projects/${P}/tickets`, { title: "제출 검토 QA" });
  await api(lead, "POST", `/projects/${P}/tickets/${t.id}/assign`, { assigneeId: plannerId });
  await api(planner, "POST", `/projects/${P}/tickets/${t.id}/branch`);
  const b64 = (s: string) => Buffer.from(s).toString("base64");
  await api(planner, "POST", `/projects/${P}/tickets/${t.id}/submissions`, {
    baseSha: "a".repeat(40), // 가짜 GitHub의 main 커밋
    message: "결제 안내 문구 수정",
    changes: [
      { path: "README.md", action: "modify", contentBase64: b64("shop\n결제 안내 추가\n") },
      { path: "docs/guide.md", action: "delete" },
    ],
  });

  await loginAs("demo-dev");
  await page.getByRole("button", { name: "제출 검토 QA" }).click();
  const sub = page.getByRole("complementary", { name: "티켓 상세" }).getByRole("listitem", { name: "제출 #1" });
  await expect(sub).toContainText("검토 대기");
  await expect(sub).toContainText("파일 2개 (+1 −1)");
  await expect(sub.locator(".diff pre .add")).toHaveText(["+결제 안내 추가"]);
  await expect(sub.locator(".diff")).toContainText("docs/guide.md");
  await sub.getByRole("button", { name: "반려" }).click();
  await expect(sub.getByRole("button", { name: "반려하기" })).toBeDisabled();
  await sub.getByRole("button", { name: "취소" }).click();
  await sub.getByRole("button", { name: "수락 → draft 브랜치에 커밋" }).click();
  await expect(sub).toContainText("수락됨");
  await expect(sub).toContainText("커밋 ");
  await expect(page.locator(".events")).toContainText("제출 수락 (커밋)");
  await page.getByRole("button", { name: "로그아웃" }).click();
});

test("개발자: 마이그레이션이 든 제출은 스키마 변경을 미리 보고, ERD에 겹쳐 본다", async () => {
  const lead = await nodeLogin("demo-lead");
  const planner = await nodeLogin("demo-planner");
  const me = await api(lead, "GET", "/me");
  const P = me.projects[0].id as string;
  const plannerId = me.projects[0].members.find((m: { login: string }) => m.login === "demo-planner").userId;
  const col = (name: string, type = "integer") => ({ name, type, nullable: false, default: null });
  await api(lead, "POST", `/projects/${P}/db/snapshots`, {
    source: "dev",
    label: "shop-dev",
    snapshot: {
      version: 1,
      schema: "public",
      enums: [],
      sequences: [],
      tables: [{ name: "members", columns: [col("id"), col("email", "text")], primaryKey: ["id"], uniques: [], foreignKeys: [], indexes: [] }],
    },
  });
  const t = await api(lead, "POST", `/projects/${P}/tickets`, { title: "회원 등급 스키마" });
  await api(lead, "POST", `/projects/${P}/tickets/${t.id}/assign`, { assigneeId: plannerId });
  await api(planner, "POST", `/projects/${P}/tickets/${t.id}/branch`);
  const b64 = (s: string) => Buffer.from(s).toString("base64");
  await api(planner, "POST", `/projects/${P}/tickets/${t.id}/submissions`, {
    baseSha: "a".repeat(40),
    message: "회원 등급 칸 추가",
    changes: [{ path: "drizzle/0007_member_grade.sql", action: "add", contentBase64: b64("ALTER TABLE members ADD COLUMN grade text;\nCREATE TABLE grades (code text PRIMARY KEY);\n") }],
  });

  await loginAs("demo-dev");
  await page.getByRole("button", { name: "회원 등급 스키마" }).click();
  const sub = page.getByRole("complementary", { name: "티켓 상세" }).getByRole("listitem", { name: "제출 #1" });
  const sc = sub.getByLabel("스키마 변경");
  await expect(sc).toContainText("칸 추가: members.grade (text)");
  await expect(sc).toContainText("테이블 추가: grades");
  await expect(sc).toContainText("drizzle/0007_member_grade.sql");
  await sc.getByRole("button", { name: "ERD에서 보기" }).click();
  await expect(page.getByLabel("보는 구조")).toContainText("제출 미리 보기");
  const canvas = page.getByLabel("ERD 그림");
  await expect(canvas.getByRole("group", { name: "테이블 grades (추가)" })).toBeVisible();
  await expect(canvas.getByRole("group", { name: "테이블 members (변경)" })).toBeVisible();
  await page.getByRole("button", { name: "로그아웃" }).click();
});

test("팀장: 이미 설치한 App을 다시 설치하지 않고 가져온다 (여럿이면 골라서)", async () => {
  await loginAs("demo-lead");
  await page.getByRole("button", { name: "설정", exact: true }).click();
  await page.getByRole("tab", { name: "저장소" }).click();
  const gh = page.getByRole("region", { name: "GitHub 저장소" });
  // 가짜 GitHub에서 multi-admin 계정으로 인증한 것처럼: 이 계정은 demo-org와 multi-admin 두 설치에 접근할 수 있다
  await page.route(/\/login\/oauth\/authorize\?/, (route) => {
    const u = new URL(route.request().url());
    u.searchParams.set("login", "multi-admin");
    return route.continue({ url: u.toString() });
  });
  await gh.getByRole("button", { name: "이미 설치한 App 가져오기" }).click();
  await page.waitForURL(/github_pick=/);
  await page.unroute(/\/login\/oauth\/authorize\?/);
  const picker = gh.getByRole("group", { name: "가져올 설치 고르기" });
  await expect(picker).toContainText("demo-org (이미 연결됨)");
  await picker.getByRole("checkbox", { name: "multi-admin" }).check();
  await picker.getByRole("button", { name: "가져오기", exact: true }).click();
  await expect(gh.getByRole("status")).toContainText("GitHub App 설치를 가져왔습니다");
  await expect(gh).toContainText("설치된 계정: demo-org, multi-admin");
  await expect(gh.getByLabel("연결할 저장소").locator("option")).toContainText(["multi-admin/notes"]);
  expect(page.url()).not.toContain("github_pick");
});

test("팀장: draft가 main보다 뒤처지면 티켓 상세에서 보이고, 'main 변경 가져오기'로 합친다", async () => {
  const GH = "http://localhost:4998";
  const MAIN = "a".repeat(40);
  const mockCommit = (body: unknown) =>
    fetch(`${GH}/_mock/commit`, { method: "POST", headers: { "content-type": "application/json" }, body: JSON.stringify(body) });
  const lead = await nodeLogin("demo-lead");
  const me = await api(lead, "GET", "/me");
  const P = me.projects[0].id as string;
  const plannerId = me.projects[0].members.find((m: { login: string }) => m.login === "demo-planner").userId;
  const t = await api(lead, "POST", `/projects/${P}/tickets`, { title: "main 따라잡기 QA" });
  await api(lead, "POST", `/projects/${P}/tickets/${t.id}/assign`, { assigneeId: plannerId });
  await api(lead, "POST", `/projects/${P}/tickets/${t.id}/branch`);
  // 누가 main에 공지 파일을 머지했다
  await mockCommit({ fullName: "demo-org/shop", files: { "README.md": "shop\n", "docs/guide.md": "안내\n", "notice.md": "공지\n" }, parents: [MAIN], branch: "main" });
  try {
    await loginAs("demo-lead");
    await page.getByRole("button", { name: "main 따라잡기 QA" }).click();
    const panel = page.getByRole("complementary", { name: "티켓 상세" });
    const health = panel.getByRole("group", { name: "main과 비교" });
    await expect(health).toContainText("main보다 1커밋 뒤처짐");
    await expect(health).toContainText("notice.md");
    await health.getByRole("button", { name: "main 변경 가져오기" }).click();
    await expect(health.getByRole("status")).toContainText("main 변경을 draft에 합쳤습니다");
    await expect(health).toContainText("main의 최신 변경이 들어 있습니다");
    await expect(panel.locator(".events")).toContainText("main 변경 합침");
  } finally {
    // 다른 테스트를 위해 main을 처음 커밋으로 되돌린다
    await mockCommit({ fullName: "demo-org/shop", sha: MAIN, files: { "README.md": "shop\n", "docs/guide.md": "안내\n" }, branch: "main" });
  }
});

test("팀장: 여러 언어 저장소면 키트 화면에 폴더별 검사(언어·명령)와 인프라 검사 대상이 보인다", async () => {
  const GH = "http://localhost:4998";
  const MAIN = "a".repeat(40);
  const mockCommit = (body: unknown) =>
    fetch(`${GH}/_mock/commit`, { method: "POST", headers: { "content-type": "application/json" }, body: JSON.stringify(body) });
  await mockCommit({
    fullName: "demo-org/shop",
    files: {
      "README.md": "shop\n",
      "docs/guide.md": "안내\n",
      "backend/pom.xml": "<project><properties><java.version>21</java.version></properties></project>",
      "backend/mvnw": "",
      "web/package.json": JSON.stringify({ scripts: { typecheck: "tsc --noEmit", lint: "eslint .", test: "vitest run" } }),
      "web/pnpm-lock.yaml": "",
      "ml/requirements.txt": "pytest\nruff\n",
      "web/Dockerfile": "FROM node:22\n",
      "compose.yaml": "services: {}\n",
      "deploy/charts/shop/Chart.yaml": "apiVersion: v2\nname: shop\n",
      "k8s/deployment.yaml": "kind: Deployment\n",
      CODEOWNERS: "* @demo-org/team\n",
    },
    parents: [MAIN],
    branch: "main",
  });
  try {
    await loginAs("demo-lead");
    await page.getByRole("button", { name: "설정", exact: true }).click();
    await page.getByRole("tab", { name: "저장소" }).click();
    const parts = page.getByRole("region", { name: "Claude 공통 키트" }).getByRole("region", { name: "폴더별 검사" });
    await expect(parts.getByRole("listitem")).toHaveCount(3);
    await expect(parts.getByRole("listitem").nth(0)).toContainText("backend/Java타입 ./mvnw -B -q test-compile");
    await expect(parts.getByRole("listitem").nth(1)).toContainText("ml/Python린트 ruff check .시험 pytest");
    await expect(parts.getByRole("listitem").nth(2)).toContainText("web/Node타입 pnpm run typecheck린트 pnpm run lint시험 pnpm run test");
    const infra = page.getByRole("region", { name: "Claude 공통 키트" }).getByRole("region", { name: "인프라 검사" });
    await expect(infra.getByRole("listitem")).toHaveText(["Dockerfileweb/Dockerfile", "docker composecompose.yaml", "Helm 차트deploy/charts/shop/", "Kubernetes YAMLk8s/"]);
    // 이미 있는 저장소: 루트 CODEOWNERS 는 그대로 두고 "직접 할 일"로 보인다 (.github/CODEOWNERS 를 새로 넣지 않는다)
    const manual = page.getByRole("region", { name: "Claude 공통 키트" }).getByRole("region", { name: "직접 할 일" });
    await expect(manual).toContainText("CODEOWNERS");
    await expect(manual).toContainText("이미 있는 CODEOWNERS 를 그대로 씁니다");
    await infra.scrollIntoViewIfNeeded();
    await page.screenshot({ path: process.env.SHOT_DIR ? `${process.env.SHOT_DIR}/kit-parts.png` : "test-results/kit-parts.png" });
  } finally {
    await mockCommit({ fullName: "demo-org/shop", sha: MAIN, files: { "README.md": "shop\n", "docs/guide.md": "안내\n" }, branch: "main" });
  }
});

test("팀장: 배포 대상을 연결하면, PR 머지 커밋이 든 성공 배포에 티켓이 묶여 배포 탭·보드·상세에 보인다", async () => {
  const DEPLOY = "http://127.0.0.1:4997";
  const MAIN = "a".repeat(40);
  // "결제 시안 GitHub 연동" 티켓의 PR이 main의 첫 커밋으로 머지된 것으로 (앞 테스트가 이미 완료로 옮겼다)
  const repo = { id: 9001, full_name: "demo-org/shop" };
  const pr = { number: 7, html_url: "https://github.com/demo-org/shop/pull/7", title: "시안", draft: false, merged: true, merge_commit_sha: MAIN, head: { ref: `draft/${key}-demo-planner` } };
  await hook("pull_request", { action: "closed", pull_request: pr, repository: repo });

  await loginAs("demo-lead");
  await page.getByRole("button", { name: "설정", exact: true }).click();
  await page.getByRole("tab", { name: "배포" }).click();
  const box = page.getByRole("region", { name: "배포 대상" });
  const form = box.getByRole("form", { name: "배포 대상 추가" });
  const deploy = (body: unknown) => fetch(`${DEPLOY}/_mock/deploy`, { method: "POST", headers: { "content-type": "application/json" }, body: JSON.stringify(body) });
  // 실패 배포가 먼저 있다 → 연결해도 아무것도 안 묶임
  await deploy({ target: "web-qa", commitSha: MAIN, result: "error" });
  // 키만 넣으면 고르기: 플랫폼 → (키) → 목록 불러오기 → 고르면 이름이 채워진다
  await form.getByLabel("배포 플랫폼").selectOption("fake");
  await form.getByRole("button", { name: "서비스 불러오기" }).click();
  await form.getByLabel("플랫폼 프로젝트 선택").selectOption("web-qa");
  await expect(form.getByLabel("Deployable 이름")).toHaveValue("web-qa");
  await form.getByLabel("Deployable 이름").fill("web");
  await form.getByLabel("배포 환경").selectOption("dev");
  await form.getByRole("button", { name: "연결" }).click();
  await expect(box.getByRole("status")).toContainText("web (dev) 연결됨");
  await box.getByRole("button", { name: "지금 확인" }).click();
  await expect(box.getByRole("status")).toContainText("티켓 0개를 새로 묶었습니다");
  // 고치기: 저장된 값이 채워지고, 목록도 다시 불러올 수 있다
  await box.getByRole("button", { name: "고치기" }).click();
  const edit = box.getByRole("form", { name: "배포 대상 고치기" });
  await expect(edit.getByLabel("플랫폼 프로젝트 ID")).toHaveValue("web-qa");
  await edit.getByRole("button", { name: "서비스 불러오기" }).click();
  await expect(edit.getByLabel("플랫폼 프로젝트 선택")).toContainText("이미 연결됨");
  await edit.getByRole("button", { name: "저장" }).click();
  await expect(box.getByRole("status")).toContainText("web (dev) 고쳤습니다");
  await deploy({ target: "web-qa", commitSha: MAIN });
  await box.getByRole("button", { name: "지금 확인" }).click();
  await expect(box.getByRole("status")).toContainText("티켓 1개를 새로 묶었습니다");

  await page.getByRole("button", { name: "배포", exact: true }).click();
  const table = page.getByRole("table", { name: "배포 목록" });
  const ok = table.locator("tr", { hasText: "성공" });
  await expect(ok).toContainText(key);
  await expect(table.locator("tr", { hasText: "실패" })).toHaveCount(1);
  await ok.getByRole("button", { name: new RegExp(key) }).click();
  const panel = page.getByRole("complementary", { name: "티켓 상세" });
  await expect(panel.getByRole("list", { name: "배포 상태" })).toContainText("web dev ✓");
  await expect(panel.locator(".events")).toContainText("배포됨 (web dev)");
  // 배포 화면에 머문 채 서랍이 열리고, 티켓 화면으로 가도 서랍은 남는다. 카드에도 배포 칩
  await expect(page.locator("header h1")).toHaveText("배포");
  await page.getByRole("button", { name: "티켓", exact: true }).click();
  await expect(panel).toBeVisible();
  await expect(page.locator("article", { hasText: "결제 시안 GitHub 연동" })).toContainText("web dev");
});

test("팀장: GitHub Actions 배포 워크플로를 토큰 없이 연결하면, 성공한 실행에 티켓이 묶인다", async () => {
  const GH = "http://localhost:4998";
  const MAIN = "a".repeat(40);
  const run = (body: object) => fetch(`${GH}/_mock/workflow-run`, { method: "POST", headers: { "content-type": "application/json" }, body: JSON.stringify({ fullName: "demo-org/shop", ...body }) });
  await run({ workflow: "deploy-fly.yml", sha: MAIN, conclusion: "failure" });
  await loginAs("demo-lead");
  await page.getByRole("button", { name: "설정", exact: true }).click();
  await page.getByRole("tab", { name: "배포" }).click();
  const box = page.getByRole("region", { name: "배포 대상" });
  const form = box.getByRole("form", { name: "배포 대상 추가" });
  await form.getByLabel("배포 플랫폼").selectOption("github");
  await expect(form.getByLabel("플랫폼 API 토큰")).toHaveCount(0);
  await expect(form).toContainText("Fly.io·AWS·GCP·쿠버네티스처럼");
  await form.getByRole("button", { name: "워크플로 불러오기" }).click();
  await form.getByLabel("플랫폼 프로젝트 선택").selectOption("deploy-fly.yml");
  await expect(form.getByLabel("Deployable 이름")).toHaveValue("deploy-fly");
  await form.getByLabel("Deployable 이름").fill("fly");
  // dev 로 (prod 에 나간 것으로 치면 뒤의 승인 시험에서 "새로 나갈 티켓"이 없어진다)
  await form.getByLabel("배포 환경").selectOption("dev");
  await form.getByLabel("배포 브랜치").fill("main");
  await form.screenshot({ path: process.env.SHOT_DIR ? `${process.env.SHOT_DIR}/deploy-github.png` : "test-results/deploy-github.png" });
  await form.getByRole("button", { name: "연결" }).click();
  await expect(box.getByRole("status")).toContainText("fly (dev) 연결됨");
  const row = box.locator("tr", { hasText: "GitHub Actions" });
  await expect(row).toContainText("deploy-fly.yml · 브랜치 main");
  await run({ workflow: "deploy-fly.yml", sha: MAIN, conclusion: "success" });
  await row.getByRole("button", { name: "지금 확인" }).click();
  await expect(box.getByRole("status")).toContainText("배포 2개를 읽었고, 티켓 1개를 새로 묶었습니다");
  await page.getByRole("button", { name: "배포", exact: true }).click();
  const table = page.getByRole("table", { name: "배포 목록" });
  await expect(table.locator("tr", { hasText: "fly" }).filter({ hasText: "성공" })).toContainText(key);
});

test("개발: 티켓의 '이후 로그'로 로그 탭을 열면 개인정보가 가려져 있고, 오류 줄을 티켓에 붙인다", async () => {
  await loginAs("demo-dev");
  await page.getByText("결제 시안 GitHub 연동").first().click();
  const panel = page.getByRole("complementary", { name: "티켓 상세" });
  await panel.getByRole("list", { name: "배포 상태" }).getByRole("button", { name: "이후 로그" }).click();
  await expect(page.getByLabel("로그 대상")).toHaveValue(/.+/);
  const box = page.getByLabel("로그 줄");
  await expect(box).toContainText("Server listening");
  await expect(box).toContainText("@example.test");
  await expect(box).not.toContainText("hong@example.com");
  await expect(box).not.toContainText("4111-1111");
  await expect(box).not.toContainText("sk_live_");
  await expect(page.getByLabel("로그 대상").locator("option", { hasText: "(prod)" })).toHaveCount(0);
  await page.getByLabel("로그 레벨").selectOption("error");
  await expect(box.locator(".log-line")).toHaveCount(2); // 실패한 빌드 + 결제 오류
  await page.getByLabel("로그 찾기").fill("payment");
  await expect(box.locator(".log-line")).toHaveCount(1);
  await box.getByLabel("1번째 줄 고르기").check();
  const form = page.getByRole("form", { name: "티켓에 붙이기" });
  const value = await form.getByLabel("붙일 티켓").locator("option", { hasText: `${key} ` }).first().getAttribute("value");
  await form.getByLabel("붙일 티켓").selectOption(value!);
  await form.getByLabel("메모").fill("결제 실패 재현");
  await form.getByRole("button", { name: "티켓에 붙이기" }).click();
  await expect(page.getByRole("status")).toContainText("티켓에 1줄을 붙였습니다");

  await page.getByRole("button", { name: "티켓", exact: true }).click();
  await page.getByText("결제 시안 GitHub 연동").first().click();
  const tl = panel.getByRole("region", { name: "타임라인" });
  await expect(tl).toContainText("로그 첨부 (web dev, 1줄)");
  await expect(tl).toContainText("결제 실패 재현");
  await tl.getByText("로그 보기").click();
  await expect(tl).toContainText("payment failed");
  await expect(tl).not.toContainText("sk_live_");
});

test("팀장: production에 승인 규칙을 걸면, GitHub이 물어 온 배포를 배포 탭에서 승인한다", async () => {
  const GH = "http://127.0.0.1:4998";
  await loginAs("demo-lead");
  await page.getByRole("button", { name: "설정", exact: true }).click();
  await page.getByRole("tab", { name: "배포" }).click();
  const box = page.getByRole("region", { name: "배포 승인 연결" });
  await box.getByRole("button", { name: "승인 규칙 걸기" }).click();
  await expect(box.getByRole("status")).toContainText("production 환경에 승인 규칙을 걸었습니다");
  await expect(box).toContainText("Control Plane 승인이 필요합니다");

  // GitHub Actions가 production 배포를 시작 → GitHub이 우리 App에 물어 온다
  await hook("deployment_protection_rule", {
    action: "requested",
    environment: "production",
    deployment_callback_url: `${GH}/repos/demo-org/shop/actions/runs/9001/deployment_protection_rule`,
    deployment: { sha: "a".repeat(40), ref: "main", creator: { login: "github-actions[bot]" } },
    repository: { id: 9001, full_name: "demo-org/shop" },
  });
  // 새로 고침 없이 머리말에 승인 대기
  const badge = page.getByRole("button", { name: "배포 승인 대기 1" });
  await expect(badge).toBeVisible({ timeout: 10_000 });
  await badge.click();
  const list = page.getByRole("table", { name: "배포 승인 목록" });
  const row = list.locator("tr", { hasText: "승인" }).first();
  await expect(row).toContainText("production");
  await expect(row).toContainText(key); // 결제 시안 티켓의 머지 커밋이 든 배포
  await row.getByLabel("승인 메모").fill("QA 통과");
  await row.getByRole("button", { name: "승인", exact: true }).click();
  await expect(page.getByRole("region", { name: "배포 승인" }).getByRole("status")).toContainText("production 배포를 승인했습니다");
  await expect(list).toContainText("승인함");
  await expect(badge).toHaveCount(0);
  const state = (await (await fetch(`${GH}/_mock/state`)).json()) as { callbacks: { runId: string; body: any }[] };
  expect(state.callbacks).toContainEqual({ runId: "9001", body: { environment_name: "production", state: "approved", comment: "QA 통과" } });
});

test("팀장: DB 탭에서 DB 파이프라인을 버튼 한 번으로 설치하면 변수·비밀이 들어가고 워크플로 PR이 열린다", async () => {
  const GH = "http://127.0.0.1:4998";
  await loginAs("demo-lead");
  await page.getByRole("button", { name: "DB", exact: true }).click();
  const card = page.getByRole("region", { name: "DB 파이프라인 설치" });
  await expect(card.getByRole("list", { name: "설치 상태" })).toContainText("워크플로: 아직 없음");
  const form = card.getByRole("form", { name: "DB 파이프라인 설치 양식" });
  await form.getByLabel("dev DB 주소").fill("postgres://ro:e2e-secret@db.internal:5432/app");
  await form.getByLabel("러너").selectOption("self-hosted");
  await form.getByRole("button", { name: "설치" }).click();
  const result = card.getByRole("list", { name: "설치 결과" });
  await expect(result).toContainText("PR #");
  await expect(result).toContainText("CPLANE_TOKEN 비밀을 넣었습니다");
  await expect(result).toContainText("DEV_DB_URL 비밀을 넣었습니다");
  await expect(card.getByRole("list", { name: "설치 상태" })).toContainText("머지 대기");
  await expect(card.getByRole("list", { name: "설치 상태" })).toContainText("dev DB 주소: 있음");
  const state = (await (await fetch(`${GH}/_mock/state`)).json()) as { secrets: Record<string, Record<string, string>>; variables: Record<string, Record<string, string>> };
  expect(state.secrets["demo-org/shop"]!.DEV_DB_URL).toBe("postgres://ro:e2e-secret@db.internal:5432/app");
  expect(state.variables["demo-org/shop"]).toMatchObject({ CPLANE_PROJECT: expect.any(String), CP_RUNNER: "self-hosted" });
  // 화면에는 비밀값이 남지 않는다
  await expect(form.getByLabel("dev DB 주소")).toHaveValue("");
  await expect(card).not.toContainText("e2e-secret");
});

test("팀장: Vercel Integration 정보를 넣고 'Vercel 연결'로 설치하면, 토큰 없이 연결을 골라 배포 대상을 만든다", async () => {
  await loginAs("demo-lead");
  await page.getByRole("button", { name: "설정", exact: true }).click();
  await page.getByRole("tab", { name: "배포" }).click();
  const box = page.getByRole("region", { name: "배포 대상" });
  const vc = box.getByLabel("Vercel 연결", { exact: true });
  await vc.getByRole("button", { name: "넣기" }).click();
  const f = vc.getByRole("form", { name: "Vercel Integration 정보" });
  await f.getByLabel("Integration slug").fill("control-plane-mock");
  await f.getByLabel("Client ID").fill("oac_mockclient");
  await f.getByLabel("Client Secret").fill("mock-vercel-secret");
  await f.getByRole("button", { name: "저장" }).click();
  await expect(vc).toContainText("Integration 정보를 저장했습니다");
  // 설치 화면은 새 창으로 열리고, 끝나면 API가 토큰을 받아 웹으로 돌려보낸다
  const [popup] = await Promise.all([page.waitForEvent("popup"), vc.getByRole("button", { name: "Vercel 연결" }).click()]);
  await popup.waitForURL(/vercel=connected/);
  await popup.close();
  // 이 창으로 돌아오면 연결 목록이 새로 고쳐진다
  await page.reload();
  await page.getByRole("button", { name: "설정", exact: true }).click();
  await page.getByRole("tab", { name: "배포" }).click();
  await expect(box.getByRole("list", { name: "Vercel 연결 목록" })).toContainText("Mock Team");
  const form = box.getByRole("form", { name: "배포 대상 추가" });
  await form.getByLabel("배포 플랫폼").selectOption("vercel");
  await expect(form.getByLabel("Vercel 인증")).toContainText("Vercel 연결: Mock Team");
  await expect(form.getByLabel("플랫폼 API 토큰")).toHaveCount(0);
  await form.getByRole("button", { name: "프로젝트 불러오기" }).click();
  await form.getByLabel("플랫폼 프로젝트 선택").selectOption("prj_mock_web");
  await expect(form.getByLabel("Deployable 이름")).toHaveValue("shop-web");
  await form.getByLabel("배포 환경").selectOption("dev");
  await form.getByRole("button", { name: "연결" }).click();
  await expect(box.getByRole("status")).toContainText("shop-web (dev) 연결됨");
  await expect(box.locator("tr", { hasText: "shop-web" })).toContainText("prj_mock_web");
});
