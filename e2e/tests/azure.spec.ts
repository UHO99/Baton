/**
 * Azure DevOps 저장소 (가짜 Azure DevOps, GitHub App 없이)
 *  - 팀장이 새 프로젝트 설정에서 조직 주소·저장소·PAT 로 연결 → 서비스 훅을 못 만들면 1분마다 확인한다고 알림
 *  - 브랜치 정책(최소 승인자) → 키트는 PR 로(azure-pipelines.yml·.azuredevops 틀) → 티켓에서 draft 브랜치를 Azure DevOps 에 만든다
 */
import { expect, test } from "@playwright/test";
import { AZ_ADMIN, startMockAzure } from "../../apps/api/src/dev/mock-azure";

let az: Awaited<ReturnType<typeof startMockAzure>>;
test.beforeAll(async () => {
  az = await startMockAzure(0);
  // dev.azure.com 처럼 내 PC 주소(localhost)로 가는 서비스 훅은 받지 않는다
  az.state.rejectLocalHooks = true;
});
test.afterAll(async () => az?.close());

test("Azure DevOps 연결 → 브랜치 정책 → 키트 PR 버튼 → 티켓 draft 브랜치", async ({ page }) => {
  await page.goto("/");
  const sw = page.getByLabel("개발용 사용자 전환");
  await sw.selectOption({ label: (await sw.locator("option", { hasText: "(팀장)" }).first().textContent())! });
  // 프로젝트 목록은 키 순서라, 데모 프로젝트(PRJ)보다 뒤에 오게 Z 로 시작한다
  const key = `ZA${Date.now().toString(36).toUpperCase().slice(-5)}`;
  await page.getByRole("button", { name: "새로 만들기" }).click();
  const dlg = page.getByRole("dialog", { name: "새 프로젝트" });
  await dlg.getByLabel("프로젝트 키").fill(key);
  await dlg.getByLabel("프로젝트 이름").fill("Azure 프로젝트");
  await dlg.getByRole("button", { name: "만들기" }).click();
  await expect(dlg).toHaveCount(0);

  const card = page.getByRole("region", { name: "Azure DevOps 저장소" });
  await expect(card.getByRole("button", { name: "Azure DevOps 연결" })).toBeDisabled();
  await card.getByLabel("Azure DevOps 조직 주소").fill(az.org);
  await card.getByLabel("Azure DevOps 저장소").fill(`${az.org}/Shop%20App/_git/shop`);
  await card.getByLabel("Azure DevOps 개인 액세스 토큰").fill("azpat-wrong-token-0123456789");
  await card.getByRole("button", { name: "Azure DevOps 연결" }).click();
  await expect(card.getByRole("alert")).toContainText("토큰을 받지 않습니다");

  await card.getByLabel("Azure DevOps 개인 액세스 토큰").fill(AZ_ADMIN);
  await card.getByRole("button", { name: "Azure DevOps 연결" }).click();
  await expect(card).toContainText("연결됨: Shop App/shop");
  await expect(card.getByRole("status")).toContainText("서비스 훅을 만들지 못했습니다");
  await expect(card.getByLabel("Azure DevOps 서비스 훅")).toContainText("1분마다 Azure DevOps 를 직접 확인");
  // 토큰은 화면에 다시 나오지 않는다
  await expect(page.locator("body")).not.toContainText(AZ_ADMIN);
  // 다른 저장소 칸은 "이미 연결됨" 안내만
  await expect(page.getByRole("region", { name: "GitLab 저장소" })).toContainText("Azure DevOps 저장소가 연결되어 있습니다");

  const protect = card.getByRole("form", { name: "Azure DevOps 기본 브랜치 보호" });
  await protect.getByLabel("PR 승인 수").selectOption("2");
  await protect.getByRole("button", { name: "브랜치 정책 적용" }).click();
  await expect(protect.getByRole("status")).toContainText("azure-pipelines.yml");
  await expect(card).toContainText("브랜치 정책 적용됨");
  expect(az.state.policies).toEqual([expect.objectContaining({ isBlocking: true, settings: expect.objectContaining({ minimumApproverCount: 2 }) })]);
  await card.scrollIntoViewIfNeeded();
  if (process.env.SHOT_DIR) await page.screenshot({ path: `${process.env.SHOT_DIR}/azure-settings.png`, fullPage: false });

  // 키트는 Azure DevOps 면 PR 로, azure-pipelines.yml·PR 틀
  const kit = page.getByRole("region", { name: "Claude 공통 키트" });
  await expect(kit.getByRole("button", { name: "PR 열기" })).toBeVisible();
  await expect(kit.getByText("Azure Pipelines", { exact: true })).toBeVisible();
  await kit.getByRole("button", { name: /바뀔 파일 \d+개 보기/ }).click();
  const files = kit.getByRole("list", { name: "바뀔 파일" });
  await expect(files.getByText("azure-pipelines.yml", { exact: true })).toBeVisible();
  await expect(files.getByText(".azuredevops/pull_request_template.md", { exact: true })).toBeVisible();
  await expect(files.getByText(/^\.github\//)).toHaveCount(0);
  if (process.env.SHOT_DIR) {
    await kit.scrollIntoViewIfNeeded();
    await page.screenshot({ path: `${process.env.SHOT_DIR}/azure-kit.png`, fullPage: false });
  }

  // 티켓: 담당자를 정하면 Azure DevOps 에 draft 브랜치를 만든다
  await page.getByRole("button", { name: "티켓", exact: true }).click();
  await page.getByLabel("새 티켓 제목").fill("Azure 장바구니");
  await page.getByRole("button", { name: "추가", exact: true }).click();
  await page.getByRole("button", { name: "Azure 장바구니" }).click();
  const panel = page.getByRole("complementary", { name: "티켓 상세" });
  await panel.getByLabel("담당자 지정").selectOption({ label: "팀장" });
  await expect(panel.getByRole("heading", { name: "Azure DevOps", exact: true })).toBeVisible();
  await expect(panel.getByRole("note", { name: "작업 안내" })).toContainText("아래 Azure DevOps 칸에서");
  await panel.getByRole("button", { name: "draft 브랜치 만들기" }).click();
  await expect(panel.locator(".branch code")).toContainText(`draft/${key}-1`);
  const shop = az.state.repos.find((r) => r.name === "shop")!;
  expect(Object.keys(shop.branches).some((b) => b.startsWith(`draft/${key}-1`))).toBe(true);
  if (process.env.SHOT_DIR) await page.screenshot({ path: `${process.env.SHOT_DIR}/azure-ticket.png`, fullPage: false });

  // DB 탭: Azure DevOps 는 아직 버튼 설치가 없다고 알려 준다
  await page.getByRole("button", { name: "DB", exact: true }).click();
  await expect(page.getByRole("region", { name: "DB 파이프라인 설치" })).toContainText("Azure DevOps 저장소의 DB 파이프라인은 아직");
});
