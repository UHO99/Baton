/**
 * 팀 서버: API 하나가 화면까지 내보내고, 화면은 같은 주소로 API 를 부른다. 개발용 사용자 전환은 없다.
 */
import { existsSync, readFileSync } from "node:fs";
import { join } from "node:path";
import { expect, test } from "@playwright/test";
import { SETUP_DATA, SETUP_PORT, TEAM_PORT } from "../playwright.team.config";

const SETUP = `http://127.0.0.1:${SETUP_PORT}`;
const TEAM = `http://127.0.0.1:${TEAM_PORT}`;

test("처음 설정 전: 처음 설정 화면만 나오고 다른 API 는 막혀 있다", async ({ page, request }) => {
  const problems: string[] = [];
  page.on("pageerror", (e) => problems.push(e.message));
  const other: string[] = [];
  page.on("request", (r) => !r.url().startsWith(SETUP) && other.push(r.url()));

  await page.goto(`${SETUP}/`);
  const card = page.getByRole("region", { name: "팀 서버 처음 설정" });
  await expect(card).toContainText("아직 GitHub 과 연결되지 않았습니다");
  await expect(card.getByRole("form", { name: "GitHub App 자동 만들기" })).toBeVisible();
  await expect(page.getByLabel("개발용 사용자 전환")).toHaveCount(0);

  // 첫 프로젝트 키는 고를 수 있고(비우면 PRJ), 형식이 틀리면 서버가 그 이유를 알려 준다
  await card.getByLabel("처음 설정 코드").fill("WRONG1");
  await card.getByLabel("내 GitHub 아이디").fill("team-boss");
  await card.getByLabel("첫 프로젝트 키").fill("1shop");
  await expect(card.getByLabel("첫 프로젝트 키")).toHaveValue("1SHOP");
  await card.getByRole("button", { name: "GitHub에서 만들기" }).click();
  await expect(card.getByRole("alert")).toContainText("키는 영문 대문자로 시작하는 2~10자");
  await card.getByLabel("첫 프로젝트 키").fill("shop");
  await card.getByLabel("첫 프로젝트 이름").fill("쇼핑몰 리뉴얼");

  // 틀린 코드 → 서버가 거절, 화면에 그 이유
  await card.getByRole("button", { name: "GitHub에서 만들기" }).click();
  await expect(card.getByRole("alert")).toContainText("처음 설정 코드가 맞지 않습니다");

  // 처음 설정 코드는 데이터 폴더에 있다 (데모 데이터 없음, 다른 API 는 503)
  expect(existsSync(join(SETUP_DATA, "setup-code.txt"))).toBe(true);
  expect(readFileSync(join(SETUP_DATA, "setup-code.txt"), "utf8").trim()).toMatch(/^[0-9A-F]{10}$/);
  const projects = await request.get(`${SETUP}/projects`);
  expect(projects.status()).toBe(503);
  expect((await projects.json()).error).toBe("setup_required");
  expect(await (await request.get(`${SETUP}/health`)).json()).toEqual({ ok: true, version: "0.9.0" });

  // GitHub 에서 App 을 만들고 돌아왔는데 서버가 아직 다시 켜지는 중이면, 빈 처음 설정 칸 대신 기다리는 안내
  await page.goto(`${SETUP}/?setup=github_app&slug=cp-team`);
  await expect(page.getByRole("region", { name: "팀 서버 다시 켜는 중" })).toContainText("서버를 다시 켜는 중입니다");
  await expect(page.getByRole("form", { name: "GitHub App 자동 만들기" })).toHaveCount(0);

  expect(other, "화면은 자기를 내보낸 서버만 부른다").toEqual([]);
  expect(problems).toEqual([]);
});

test("GitHub 로그인: 예전 설정의 팀장이 첫 프로젝트 팀장으로 들어오고, 같은 주소로 티켓을 만든다", async ({ page }) => {
  const problems: string[] = [];
  page.on("pageerror", (e) => problems.push(e.message));
  page.on("response", (r) => r.status() >= 500 && problems.push(`${r.status()} ${r.url()}`));
  const other: string[] = [];
  page.on("request", (r) => {
    const u = r.url();
    if (!u.startsWith(TEAM) && !u.startsWith("http://127.0.0.1:4996")) other.push(u);
  });

  await page.goto(`${TEAM}/`);
  await page.getByRole("region", { name: "로그인" }).getByRole("button", { name: "GitHub으로 로그인" }).click();
  // 가짜 GitHub 은 기본으로 demo-lead 로 로그인한다 → 초대 안 된 사람
  await expect(page.getByRole("region", { name: "참여 중인 프로젝트 없음" })).toBeVisible();
  await page.getByRole("button", { name: "로그아웃" }).click();

  await page.goto(`${TEAM}/auth/github/start?redirect=${encodeURIComponent(`${TEAM}/`)}&login=team-boss`);
  await page.waitForURL(`${TEAM}/**`);
  await expect(page.locator(".side-foot .who")).toContainText("@team-boss");
  await expect(page.getByLabel("개발용 사용자 전환")).toHaveCount(0);
  await expect(page.getByRole("heading", { name: "백로그", exact: true })).toBeVisible();

  await page.getByLabel("새 티켓 제목", { exact: true }).fill("팀 서버 첫 티켓");
  await page.getByRole("button", { name: "추가" }).click();
  await expect(page.locator("article", { hasText: "팀 서버 첫 티켓" })).toBeVisible();

  // 새로 고쳐도 세션 쿠키로 그대로
  await page.reload();
  await expect(page.locator("article", { hasText: "팀 서버 첫 티켓" })).toBeVisible();

  expect(other, "화면은 자기를 내보낸 서버(와 GitHub 로그인)만 부른다").toEqual([]);
  expect(problems).toEqual([]);
});
