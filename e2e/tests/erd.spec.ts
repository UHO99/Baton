/** ERD 탭: 최신 dev 구조를 그림으로, 이전 버전과 겹쳐 추가·삭제·변경 표시, 티켓 글에 나온 테이블 강조, 테이블 상세 */
import { expect, test } from "@playwright/test";

const API = "http://localhost:4100";
const col = (name: string, type = "text", nullable = false) => ({ name, type, nullable, default: null });
const t = (name: string, columns: ReturnType<typeof col>[], fks: { columns: string[]; refTable: string }[] = []) => ({
  name,
  columns,
  primaryKey: [columns[0]!.name],
  uniques: [],
  foreignKeys: fks.map((f) => ({ name: `${name}_${f.columns[0]}_fkey`, columns: f.columns, refTable: f.refTable, refColumns: ["id"], onDelete: "NO ACTION" })),
  indexes: [],
});
const V1 = {
  version: 1,
  schema: "public",
  enums: [],
  sequences: [],
  tables: [
    t("shops", [col("id", "integer"), col("title")]),
    t("products", [col("id", "integer"), col("shop_id", "integer"), col("price", "integer")], [{ columns: ["shop_id"], refTable: "shops" }]),
    t("legacy_logs", [col("id", "integer")]),
  ],
};
const V2 = {
  ...V1,
  tables: [
    t("shops", [col("id", "integer"), col("title"), col("region", "text", true)]),
    t("products", [col("id", "integer"), col("shop_id", "integer"), col("price", "bigint")], [{ columns: ["shop_id"], refTable: "shops" }]),
    t("wishlists", [col("id", "integer"), col("product_id", "integer")], [{ columns: ["product_id"], refTable: "products" }]),
  ],
};

test("ERD: 버전 비교와 티켓 강조", async ({ page, request }) => {
  await page.goto("/");
  const sw = page.getByLabel("개발용 사용자 전환");
  const lead = sw.locator("option", { hasText: "(팀장)" }).first();
  const leadId = (await lead.getAttribute("value"))!;
  const projectId = await page.getByLabel("프로젝트").inputValue();
  const headers = { "x-user-id": leadId, "x-cp-csrf": "1" };
  for (const snapshot of [V1, V2])
    expect((await request.post(`${API}/projects/${projectId}/db/snapshots`, { headers, data: { source: "dev", label: "shop-dev", snapshot } })).status()).toBe(201);
  const stamp = Date.now();
  const tk = await request.post(`${API}/projects/${projectId}/tickets`, { headers, data: { title: `찜 목록 ${stamp}: wishlist 저장`, topics: [] } });
  expect(tk.status()).toBe(201);
  const key = (await tk.json()).key as string;

  // 기획자도 ERD를 본다
  await sw.selectOption({ label: (await sw.locator("option", { hasText: "(기획자)" }).first().textContent())! });
  await page.getByRole("button", { name: "ERD", exact: true }).click();
  const canvas = page.getByLabel("ERD 그림");
  await expect(canvas.getByRole("group", { name: "테이블 wishlists (추가)" })).toBeVisible();
  await expect(canvas.getByRole("group", { name: "테이블 legacy_logs (삭제)" })).toBeVisible();
  await expect(canvas.getByRole("group", { name: "테이블 products (변경)" })).toBeVisible();
  await expect(canvas.getByRole("group", { name: "테이블 shops (변경)" })).toBeVisible();
  await expect(page.getByLabel("비교 결과")).toContainText("추가 1");
  await expect(page.getByLabel("비교 결과")).toContainText("삭제 1");

  // 테이블 상세: 바뀐 칸의 이전 정의
  await canvas.getByRole("group", { name: "테이블 products (변경)" }).click();
  const side = page.getByRole("complementary", { name: "테이블 products 상세" });
  await expect(side).toContainText("bigint NOT NULL");
  await expect(side).toContainText("이전: integer NOT NULL");
  await expect(side).toContainText("shop_id → shops(id)");

  // 티켓 강조: wishlist(단수)로 써도 wishlists 테이블
  await page.getByLabel("강조할 티켓").selectOption({ label: `${key} 찜 목록 ${stamp}: wishlist 저장` });
  await expect(page.getByLabel("비교 결과")).toContainText(`${key} 관련 테이블 1개`);
  await expect(canvas.getByRole("group", { name: "테이블 wishlists (추가)" })).toHaveClass(/hl/);
  await expect(canvas.getByRole("group", { name: "테이블 shops (변경)" })).toHaveClass(/dim/);
  await canvas.getByRole("group", { name: "테이블 wishlists (추가)" }).click();
  await expect(page.getByRole("complementary", { name: "테이블 wishlists 상세" })).toContainText(key);

  // 비교 안 함 → 표시 없음
  await page.getByLabel("비교 기준").selectOption("none");
  await expect(canvas.getByRole("group", { name: "테이블 wishlists" })).toBeVisible();
  await expect(canvas.getByRole("group", { name: "테이블 legacy_logs (삭제)" })).toHaveCount(0);
});
