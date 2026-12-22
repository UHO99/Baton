/**
 * GitLab 저장소 (가짜 GitLab, GitHub App 없이)
 *  - 팀장이 새 프로젝트 설정에서 GitLab 주소·프로젝트·토큰으로 연결 → 웹훅을 못 만들면 1분마다 확인한다고 알림
 *  - 기본 브랜치 보호(무료판이면 승인 수는 Premium 안내) → 키트는 MR 로 → 티켓에서 draft 브랜치를 GitLab 에 만든다
 */
import { expect, test } from "@playwright/test";
import { GL_MAINTAINER, startMockGitlab } from "../../apps/api/src/dev/mock-gitlab";

let gl: Awaited<ReturnType<typeof startMockGitlab>>;
test.beforeAll(async () => {
  gl = await startMockGitlab(0);
  // gitlab.com 처럼 내 PC 주소(localhost)로 가는 웹훅은 받지 않는다
  gl.state.rejectLocalHooks = true;
});
test.afterAll(async () => gl?.close());

test("GitLab 연결 → 보호 브랜치 → 키트 MR 버튼 → 티켓 draft 브랜치", async ({ page }) => {
  await page.goto("/");
  const sw = page.getByLabel("개발용 사용자 전환");
  await sw.selectOption({ label: (await sw.locator("option", { hasText: "(팀장)" }).first().textContent())! });
  // 프로젝트 목록은 키 순서라, 데모 프로젝트(PRJ)보다 뒤에 오게 Z 로 시작한다 (뒤 시험들이 데모 프로젝트를 쓴다)
  const key = `ZG${Date.now().toString(36).toUpperCase().slice(-5)}`;
  await page.getByRole("button", { name: "새로 만들기" }).click();
  const dlg = page.getByRole("dialog", { name: "새 프로젝트" });
  await dlg.getByLabel("프로젝트 키").fill(key);
  await dlg.getByLabel("프로젝트 이름").fill("GitLab 프로젝트");
  await dlg.getByRole("button", { name: "만들기" }).click();
  await expect(dlg).toHaveCount(0);
  // 새 프로젝트는 시작하기가 열린다. 저장소는 설정에서
  await expect(page.getByRole("region", { name: "시작하기" })).toBeVisible();
  await page.getByRole("button", { name: "설정", exact: true }).click();
  await page.getByRole("tab", { name: "저장소" }).click();

  const card = page.getByRole("region", { name: "GitLab 저장소" });
  await expect(card.getByRole("button", { name: "GitLab 연결" })).toBeDisabled();
  await card.getByLabel("GitLab 주소").fill(gl.url);
  await card.getByLabel("GitLab 프로젝트").fill(`${gl.url}/team/shop`);
  await card.getByLabel("GitLab 액세스 토큰").fill("glpat-wrong-token");
  await card.getByRole("button", { name: "GitLab 연결" }).click();
  await expect(card.getByRole("alert")).toContainText("토큰을 받지 않습니다");

  await card.getByLabel("GitLab 액세스 토큰").fill(GL_MAINTAINER);
  await card.getByRole("button", { name: "GitLab 연결" }).click();
  await expect(card).toContainText("연결됨: team/shop");
  await expect(card.getByRole("status")).toContainText("웹훅을 만들지 못했습니다");
  await expect(card.getByLabel("GitLab 웹훅")).toContainText("1분마다 GitLab 을 직접 확인");
  // 토큰은 화면에 다시 나오지 않는다
  await expect(page.locator("body")).not.toContainText(GL_MAINTAINER);

  const protect = card.getByRole("form", { name: "GitLab 기본 브랜치 보호" });
  await protect.getByRole("button", { name: "보호 브랜치 적용" }).click();
  await expect(protect.getByRole("status")).toContainText("Premium");
  await expect(card).toContainText("보호 브랜치 적용됨");
  expect(gl.state.projects.find((p) => p.id === 42)!.protected.main).toMatchObject({ push: 0, merge: 40 });
  await card.scrollIntoViewIfNeeded();
  if (process.env.SHOT_DIR) await page.screenshot({ path: `${process.env.SHOT_DIR}/gitlab-settings.png`, fullPage: false });

  // 키트는 GitLab 이면 MR 로
  const kit = page.getByRole("region", { name: "Claude 공통 키트" });
  await expect(kit.getByRole("button", { name: "MR 열기" })).toBeVisible();
  await expect(kit.getByText("GitLab CI", { exact: true })).toBeVisible();
  await expect(kit.getByText("MR 틀", { exact: true })).toBeVisible();
  await kit.getByRole("button", { name: /바뀔 파일 \d+개 보기/ }).click();
  const files = kit.getByRole("list", { name: "바뀔 파일" });
  await expect(files.getByText(".gitlab-ci.yml", { exact: true })).toBeVisible();
  await expect(files.getByText(".gitlab/merge_request_templates/Default.md", { exact: true })).toBeVisible();
  await expect(files.getByText(/^\.github\//)).toHaveCount(0);
  if (process.env.SHOT_DIR) {
    await kit.scrollIntoViewIfNeeded();
    await page.screenshot({ path: `${process.env.SHOT_DIR}/gitlab-kit.png`, fullPage: false });
  }

  // 티켓: 담당자를 정하면 GitLab 에 draft 브랜치를 만든다
  await page.getByRole("button", { name: "티켓", exact: true }).click();
  await page.getByLabel("새 티켓 제목").fill("GitLab 장바구니");
  await page.getByRole("button", { name: "추가", exact: true }).click();
  await page.getByRole("button", { name: "GitLab 장바구니" }).click();
  const panel = page.getByRole("complementary", { name: "티켓 상세" });
  await panel.getByLabel("담당자 지정").selectOption({ label: "팀장" });
  await expect(panel.getByRole("heading", { name: "GitLab", exact: true })).toBeVisible();
  await expect(panel.getByRole("note", { name: "작업 안내" })).toContainText("아래 GitLab 칸에서");
  await panel.getByRole("button", { name: "draft 브랜치 만들기" }).click();
  await expect(panel.locator(".branch code")).toContainText(`draft/${key}-1`);
  const branches = Object.keys(gl.state.projects.find((p) => p.id === 42)!.branches);
  expect(branches.some((b) => b.startsWith(`draft/${key}-1`))).toBe(true);
  if (process.env.SHOT_DIR) await page.screenshot({ path: `${process.env.SHOT_DIR}/gitlab-ticket.png`, fullPage: false });

  // DB 탭: GitLab 이면 CI/CD 변수·파이프라인 일정·MR 로 설치
  await page.getByRole("button", { name: "DB", exact: true }).click();
  const pipe = page.getByRole("region", { name: "DB 파이프라인 설치" });
  await expect(pipe).toContainText("CI/CD 변수");
  await expect(pipe.getByRole("list", { name: "설치 상태" })).toContainText("파이프라인 파일: 아직 없음");
  await expect(pipe.getByRole("list", { name: "설치 상태" })).toContainText("파이프라인 일정: 없음");
  await expect(pipe).toContainText("GitLab 러너에서 닿는 주소");
  await pipe.getByLabel("Control Plane 주소").fill("https://cp.example.test");
  await pipe.getByLabel("dev DB 주소").fill("postgres://ro:E2eSecretPw@db.internal:5432/app");
  await pipe.getByLabel("러너 태그").fill("dev-db");
  await pipe.getByRole("button", { name: "설치", exact: true }).click();
  const result = pipe.getByRole("list", { name: "설치 결과" });
  await expect(result).toContainText("파이프라인 일정: \"Control Plane DB\" 일정을 만들었습니다");
  await expect(result.getByRole("link", { name: /^MR !\d+ 열기$/ })).toBeVisible();
  await expect(result).toContainText(/파이프라인 파일: MR !\d+을 열었습니다/);
  await expect(pipe.getByRole("list", { name: "설치 상태" })).toContainText("17 3 * * * (Asia/Seoul)");
  await expect(page.locator("body")).not.toContainText("E2eSecretPw");
  const shop = gl.state.projects.find((p) => p.id === 42)!;
  expect(shop.variables.find((v) => v.key === "DEV_DB_URL")).toMatchObject({ masked: true, protected: true });
  expect(shop.variables.find((v) => v.key === "CP_RUNNER")?.value).toBe("dev-db");
  if (process.env.SHOT_DIR) {
    await pipe.scrollIntoViewIfNeeded();
    await page.screenshot({ path: `${process.env.SHOT_DIR}/gitlab-db-pipeline.png`, fullPage: false });
  }
});
