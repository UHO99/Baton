/**
 * Bitbucket 저장소 (가짜 Bitbucket 127.0.0.1:4197, GitHub App 없이)
 *  - 팀장이 새 프로젝트 설정에서 저장소·토큰으로 연결 → 웹훅을 못 만들면 1분마다 확인한다고 알림
 *  - 브랜치 제한 → 키트는 PR 로(bitbucket-pipelines.yml) → 티켓에서 draft 브랜치를 Bitbucket 에 만든다
 */
import { expect, test } from "@playwright/test";
import { BB_ADMIN, BB_API_TOKEN, BB_EMAIL, startMockBitbucket } from "../../apps/api/src/dev/mock-bitbucket";

let bb: Awaited<ReturnType<typeof startMockBitbucket>>;
test.beforeAll(async () => {
  // API 서버가 BITBUCKET_API_URL 로 이 주소를 본다 (playwright.config.ts)
  bb = await startMockBitbucket(4197);
  // bitbucket.org 처럼 내 PC 주소(localhost)로 가는 웹훅은 받지 않는다
  bb.state.rejectLocalHooks = true;
});
test.afterAll(async () => bb?.close());

test("Bitbucket 연결 → 브랜치 제한 → 키트 PR 버튼 → 티켓 draft 브랜치", async ({ page }) => {
  await page.goto("/");
  const sw = page.getByLabel("개발용 사용자 전환");
  await sw.selectOption({ label: (await sw.locator("option", { hasText: "(팀장)" }).first().textContent())! });
  const key = `ZB${Date.now().toString(36).toUpperCase().slice(-5)}`;
  await page.getByRole("button", { name: "새로 만들기" }).click();
  const dlg = page.getByRole("dialog", { name: "새 프로젝트" });
  await dlg.getByLabel("프로젝트 키").fill(key);
  await dlg.getByLabel("프로젝트 이름").fill("Bitbucket 프로젝트");
  await dlg.getByRole("button", { name: "만들기" }).click();
  await expect(dlg).toHaveCount(0);

  const card = page.getByRole("region", { name: "Bitbucket 저장소" });
  await expect(card.getByRole("button", { name: "Bitbucket 연결" })).toBeDisabled();
  await card.getByLabel("Bitbucket 저장소", { exact: true }).fill("https://bitbucket.org/acme/shop/src/main/");
  // Atlassian API 토큰이면 이메일도 넣어야 버튼이 켜진다
  await card.getByLabel("Bitbucket 토큰 종류").selectOption("api");
  await card.getByLabel("Bitbucket 토큰", { exact: true }).fill(BB_API_TOKEN);
  await expect(card.getByRole("button", { name: "Bitbucket 연결" })).toBeDisabled();
  await card.getByLabel("Atlassian 계정 이메일").fill("someone-else@example.test");
  await card.getByRole("button", { name: "Bitbucket 연결" }).click();
  await expect(card.getByRole("alert")).toContainText("토큰을 받지 않습니다");

  await card.getByLabel("Atlassian 계정 이메일").fill(BB_EMAIL);
  await card.getByRole("button", { name: "Bitbucket 연결" }).click();
  await expect(card).toContainText("연결됨: acme/shop");
  await expect(card.getByRole("status")).toContainText("웹훅을 만들지 못했습니다");
  await expect(card.getByLabel("Bitbucket 웹훅")).toContainText("1분마다 Bitbucket 을 직접 확인");
  // 토큰·이메일은 화면에 다시 나오지 않는다
  await expect(page.locator("body")).not.toContainText(BB_API_TOKEN);
  await expect(page.locator("body")).not.toContainText(BB_ADMIN);
  await expect(card).not.toContainText(BB_EMAIL);
  // 다른 저장소 칸은 "이미 연결됨" 안내만
  await expect(page.getByRole("region", { name: "GitLab 저장소" })).toContainText("Bitbucket 저장소가 연결되어 있습니다");
  await expect(page.getByRole("region", { name: "Azure DevOps 저장소" })).toContainText("Bitbucket 저장소가 연결되어 있습니다");

  const protect = card.getByRole("form", { name: "Bitbucket 기본 브랜치 보호" });
  await protect.getByLabel("PR 승인 수").selectOption("2");
  await protect.getByRole("button", { name: "브랜치 제한 적용" }).click();
  await expect(protect.getByRole("status")).toContainText("bitbucket-pipelines.yml");
  await expect(card).toContainText("브랜치 제한 적용됨");
  expect(bb.state.restrictions.map((r) => r.kind).sort()).toEqual(["delete", "force", "push", "require_approvals_to_merge"]);
  await card.scrollIntoViewIfNeeded();
  if (process.env.SHOT_DIR) await page.screenshot({ path: `${process.env.SHOT_DIR}/bitbucket-settings.png`, fullPage: false });

  // 키트는 Bitbucket 이면 PR 로, bitbucket-pipelines.yml (PR 틀 파일은 없다)
  const kit = page.getByRole("region", { name: "Claude 공통 키트" });
  await expect(kit.getByRole("button", { name: "PR 열기" })).toBeVisible();
  await expect(kit.getByText("Bitbucket Pipelines", { exact: true })).toBeVisible();
  await expect(kit.getByText("PR 틀", { exact: true })).toHaveCount(0);
  await kit.getByRole("button", { name: /바뀔 파일 \d+개 보기/ }).click();
  const files = kit.getByRole("list", { name: "바뀔 파일" });
  await expect(files.getByText("bitbucket-pipelines.yml", { exact: true })).toBeVisible();
  await expect(files.getByText(/^\.github\//)).toHaveCount(0);
  if (process.env.SHOT_DIR) {
    await kit.scrollIntoViewIfNeeded();
    await page.screenshot({ path: `${process.env.SHOT_DIR}/bitbucket-kit.png`, fullPage: false });
  }

  // 티켓: 담당자를 정하면 Bitbucket 에 draft 브랜치를 만든다
  await page.getByRole("button", { name: "티켓", exact: true }).click();
  await page.getByLabel("새 티켓 제목").fill("Bitbucket 장바구니");
  await page.getByRole("button", { name: "추가", exact: true }).click();
  await page.getByRole("button", { name: "Bitbucket 장바구니" }).click();
  const panel = page.getByRole("complementary", { name: "티켓 상세" });
  await panel.getByLabel("담당자 지정").selectOption({ label: "팀장" });
  await expect(panel.getByRole("heading", { name: "Bitbucket", exact: true })).toBeVisible();
  await expect(panel.getByRole("note", { name: "작업 안내" })).toContainText("아래 Bitbucket 칸에서");
  await panel.getByRole("button", { name: "draft 브랜치 만들기" }).click();
  await expect(panel.locator(".branch code")).toContainText(`draft/${key}-1`);
  const shop = bb.state.repos.find((r) => r.slug === "shop")!;
  expect(Object.keys(shop.branches).some((b) => b.startsWith(`draft/${key}-1`))).toBe(true);
  if (process.env.SHOT_DIR) await page.screenshot({ path: `${process.env.SHOT_DIR}/bitbucket-ticket.png`, fullPage: false });
});
