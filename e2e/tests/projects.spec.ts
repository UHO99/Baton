/** 프로젝트: 팀장이 사이드바 + 로 새 프로젝트를 만들고(바로 선택됨), 시작하기가 열리고, 설정에서 이름·키(티켓 전에만)를 바꾸고, 새로 고쳐도 그 프로젝트가 선택돼 있다 */
import { expect, test } from "@playwright/test";

test("새 프로젝트 만들기·이름 바꾸기·선택 기억", async ({ page }) => {
  await page.goto("/");
  const sw = page.getByLabel("개발용 사용자 전환");
  // 개발자는 + 버튼이 없다
  await sw.selectOption({ label: (await sw.locator("option", { hasText: "(개발자)" }).first().textContent())! });
  await expect(page.getByRole("button", { name: "새로 만들기" })).toHaveCount(0);
  await sw.selectOption({ label: (await sw.locator("option", { hasText: "(팀장)" }).first().textContent())! });

  const key = `Z${Date.now().toString(36).toUpperCase().slice(-6)}`;
  await page.getByRole("button", { name: "새로 만들기" }).click();
  const dlg = page.getByRole("dialog", { name: "새 프로젝트" });
  await dlg.getByLabel("프로젝트 키").fill(key.toLowerCase());
  await expect(dlg.getByLabel("프로젝트 키")).toHaveValue(key);
  await dlg.getByLabel("프로젝트 이름").fill("시험 프로젝트");
  await dlg.getByRole("button", { name: "만들기" }).click();
  await expect(dlg).toHaveCount(0);

  const picker = page.getByLabel("프로젝트", { exact: true });
  await expect(picker.locator("option:checked")).toHaveText(`${key} · 시험 프로젝트`);
  // 새 프로젝트는 시작하기(할 일 순서)가 열린다. 이름은 설정에서 바꾸고, 같은 키로는 다시 못 만든다
  await expect(page.getByRole("region", { name: "시작하기" })).toBeVisible();
  await page.getByRole("button", { name: "설정", exact: true }).click();
  const card = page.getByRole("region", { name: "프로젝트" });
  await card.getByLabel("프로젝트 이름").fill("시험 프로젝트 2");
  await card.getByRole("button", { name: "저장" }).click();
  await expect(card).toContainText("이름을 바꿨습니다");
  await expect(picker.locator("option:checked")).toHaveText(`${key} · 시험 프로젝트 2`);
  // 티켓이 없으니 키도 바꿀 수 있다 (소문자로 쳐도 대문자로)
  await expect(card).toContainText("아직 티켓이 없어 키를 바꿀 수 있습니다");
  const key2 = `${key}K`.slice(0, 10);
  await card.getByLabel("프로젝트 키").fill(key2.toLowerCase());
  await expect(card.getByLabel("프로젝트 키")).toHaveValue(key2);
  await card.getByRole("button", { name: "저장" }).click();
  await expect(card).toContainText(`키를 ${key2} 로 바꿨습니다. 새 티켓은 ${key2}-1 부터 시작합니다`);
  await expect(picker.locator("option:checked")).toHaveText(`${key2} · 시험 프로젝트 2`);

  await page.getByRole("button", { name: "새로 만들기" }).click();
  await dlg.getByLabel("프로젝트 키").fill(key2);
  await dlg.getByLabel("프로젝트 이름").fill("중복");
  await dlg.getByRole("button", { name: "만들기" }).click();
  await expect(dlg.getByRole("alert")).toContainText("이미 쓰고 있습니다");
  await dlg.getByRole("button", { name: "취소" }).click();

  // 새로 고쳐도 기억
  await page.reload();
  await expect(page.getByLabel("프로젝트", { exact: true }).locator("option:checked")).toHaveText(`${key2} · 시험 프로젝트 2`);
  // 새 프로젝트에서 티켓 번호는 새 키로
  await page.getByRole("button", { name: "티켓", exact: true }).click();
  await page.getByLabel("새 티켓 제목").fill("첫 티켓");
  await page.getByRole("button", { name: "추가", exact: true }).click();
  await expect(page.getByText(`${key2}-1`).first()).toBeVisible();
  // 티켓이 생기면 키는 고정
  await page.getByRole("button", { name: "설정", exact: true }).click();
  await expect(card.getByLabel("프로젝트 키")).toBeDisabled();
  await expect(card).not.toContainText("아직 티켓이 없어");
});
