/** DB 탭: 팀장이 마스킹 규칙 저장 → dev 구조가 바뀌면 지난번과의 차이·내 사본과의 차이가 보인다. 기획자는 드리프트만 */
import { expect, test } from "@playwright/test";

const API = "http://localhost:4100";
const col = (name: string, type = "text", nullable = false) => ({ name, type, nullable, default: null });
const snap = (extra: boolean) => ({
  version: 1,
  schema: "public",
  enums: [],
  sequences: [],
  tables: [
    {
      name: "members",
      columns: [col("id", "integer"), col("email"), ...(extra ? [col("grade", "text", true)] : [])],
      primaryKey: ["id"],
      uniques: [{ name: "members_email_key", columns: ["email"] }],
      foreignKeys: [],
      indexes: [],
    },
    ...(extra ? [{ name: "coupons", columns: [col("code")], primaryKey: ["code"], uniques: [], foreignKeys: [], indexes: [] }] : []),
  ],
});

test("DB 탭: 마스킹 규칙과 드리프트", async ({ page, request }) => {
  await page.goto("/");
  const sw = page.getByLabel("개발용 사용자 전환");
  const opt = (role: string) => sw.locator("option", { hasText: `(${role})` }).first();
  const leadId = (await opt("팀장").getAttribute("value"))!;
  const devId = (await opt("개발자").getAttribute("value"))!;
  const projectId = (await page.getByLabel("프로젝트").inputValue())!;
  const up = (user: string, source: "dev" | "copy", extra: boolean, label: string) =>
    request.post(`${API}/projects/${projectId}/db/snapshots`, {
      headers: { "x-user-id": user, "x-cp-csrf": "1" },
      data: { source, label, snapshot: snap(extra) },
    });

  await sw.selectOption({ label: (await opt("팀장").textContent())! });
  await page.getByRole("button", { name: "DB", exact: true }).click();
  const drift = page.getByRole("region", { name: "DB 구조 차이" });
  await expect(drift).toContainText("아직 올라온 dev DB 구조가 없습니다");

  // 규칙 저장
  const rules = page.getByRole("region", { name: "마스킹 규칙" });
  await rules.getByRole("button", { name: "규칙 추가" }).click();
  await rules.getByLabel("대상 1").fill("members.email");
  await rules.getByLabel("처리 1").selectOption("email");
  await rules.getByRole("button", { name: "규칙 추가" }).click();
  await rules.getByLabel("대상 2").fill("members.password_hash");
  await rules.getByLabel("처리 2").selectOption("fixed");
  await rules.getByLabel("고정 값 2").fill("$2b$10$copyhash");
  await rules.getByRole("button", { name: "저장" }).click();
  await expect(rules.getByRole("status")).toContainText("저장했습니다");
  await rules.getByLabel("대상 1").fill("bad key");
  await rules.getByRole("button", { name: "저장" }).click();
  await expect(rules.getByRole("alert")).toContainText("테이블.칸");
  await rules.getByLabel("대상 1").fill("members.email");
  await rules.getByRole("button", { name: "저장" }).click();

  // 매일 자동 파이프라인: 워크플로 내려받기 (팀장)
  const wf = page.getByRole("region", { name: "사용 방법" }).getByRole("link", { name: /워크플로 내려받기/ });
  const href = (await wf.getAttribute("href"))!;
  expect(href).toContain("/tools/db-workflow.yml?project=");
  const yml = await request.get(href);
  expect(yml.status()).toBe(200);
  expect(await yml.text()).toContain("node cplane.cjs db dump");

  // dev 구조 → 개발자 사본(같음) → dev 변경
  expect((await up(leadId, "dev", false, "customer-pg")).status()).toBe(201);
  expect((await up(devId, "copy", false, "내 사본")).status()).toBe(201);
  expect((await up(leadId, "dev", true, "customer-pg")).status()).toBe(201);

  await sw.selectOption({ label: (await opt("개발자").textContent())! });
  await page.getByRole("button", { name: "DB", exact: true }).click();
  await expect(drift).toContainText("테이블 2개");
  await expect(drift).toContainText("칸 추가: members.grade (text)");
  const mine = drift.getByRole("table", { name: "사본 목록" }).locator("tr", { hasText: "내 사본" });
  await expect(mine).toContainText("dev와 2곳 다름");
  await expect(mine).toContainText("테이블 추가: coupons");
  // 개발자는 규칙을 읽기만
  await expect(rules.getByText("members.password_hash")).toBeVisible();
  await expect(rules.getByRole("button", { name: "저장" })).toHaveCount(0);
  await expect(page.getByRole("region", { name: "사용 방법" })).toContainText("cplane db copy");
  await expect(page.getByRole("link", { name: /워크플로 내려받기/ })).toHaveCount(0);

  // 사본을 맞추면 같음
  expect((await up(devId, "copy", true, "내 사본")).status()).toBe(201);
  await drift.getByRole("button", { name: "새로 고침" }).click();
  await expect(mine).toContainText("dev와 같음");

  // 기획자: 드리프트만, 규칙·사용 방법은 없음
  await sw.selectOption({ label: (await opt("기획자").textContent())! });
  await page.getByRole("button", { name: "DB", exact: true }).click();
  await expect(drift).toContainText("dev DB");
  await expect(page.getByRole("region", { name: "마스킹 규칙" })).toHaveCount(0);
  await expect(page.getByRole("region", { name: "사용 방법" })).toHaveCount(0);
});
