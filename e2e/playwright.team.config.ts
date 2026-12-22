import { execSync } from "node:child_process";
import { mkdirSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { defineConfig, devices } from "@playwright/test";

/**
 * 팀 서버 E2E (docs/specs/team-server.md): Vite 없이 API 하나가 웹 화면까지 내보낸다.
 * - 4211: 처음 설정 전 (GitHub 없음) → 처음 설정 화면만
 * - 4212: GitHub 로그인 (가짜 GitHub). 예전 setup.json 에 적힌 팀장(team-boss)이 DB 로 옮겨져 첫 프로젝트 팀장이 된다
 * 화면 주소는 127.0.0.1 (localhost 와 다른 주소에서도 같은 주소로 API 를 부르는지)
 */
const GH_PORT = 4996;
export const SETUP_PORT = 4211;
export const TEAM_PORT = 4212;
const ROOT = join(tmpdir(), "cp-e2e-team");
export const SETUP_DATA = join(ROOT, "setup-data");
const WEB_DIR = join(ROOT, "web");
const TEAM_DATA = join(ROOT, "team-data");

// 화면 빌드와 데이터 폴더 준비는 처음 한 번만 (작업자 프로세스도 이 파일을 읽는다)
if (!process.env.TEST_WORKER_INDEX) {
  rmSync(ROOT, { recursive: true, force: true });
  mkdirSync(SETUP_DATA, { recursive: true });
  mkdirSync(TEAM_DATA, { recursive: true });
  writeFileSync(join(TEAM_DATA, "setup.json"), JSON.stringify({ adminLogin: "team-boss", adminApplied: false }));
  execSync(`pnpm --filter @cp/web exec vite build --outDir "${WEB_DIR}" --emptyOutDir --logLevel warn`, {
    stdio: "inherit",
    env: { ...process.env, VITE_API_URL: "same-origin" },
  });
}

const common = {
  DATABASE_URL: "pglite:memory",
  CP_TEAM_SERVER: "1",
  CP_WEB_DIR: WEB_DIR,
  CP_VERSION: "0.9.0",
  CP_POLL_SECONDS: "0",
  CP_MASTER_KEY: Buffer.alloc(32, 9).toString("base64"),
  // 데모 데이터를 넣으라고 해도 팀 서버는 넣지 않는다
  DEV_SEED: "1",
};

export default defineConfig({
  testDir: "./tests-team",
  workers: 1,
  fullyParallel: false,
  timeout: 60_000,
  reporter: [["list"]],
  use: { viewport: { width: 1400, height: 860 }, locale: "ko-KR", screenshot: "only-on-failure" },
  projects: [
    {
      name: "chromium",
      use: {
        ...devices["Desktop Chrome"],
        viewport: { width: 1400, height: 860 },
        launchOptions: process.env.PW_CHROMIUM_PATH ? { executablePath: process.env.PW_CHROMIUM_PATH } : {},
      },
    },
  ],
  webServer: [
    {
      command: "pnpm --filter @cp/api mock:github",
      url: `http://127.0.0.1:${GH_PORT}/health`,
      env: { MOCK_GITHUB_PORT: String(GH_PORT) },
      reuseExistingServer: false,
      timeout: 60_000,
    },
    {
      command: "pnpm --filter @cp/api start:e2e",
      url: `http://127.0.0.1:${SETUP_PORT}/health`,
      env: { ...common, API_PORT: String(SETUP_PORT), API_PUBLIC_URL: `http://127.0.0.1:${SETUP_PORT}`, CP_DATA_DIR: SETUP_DATA },
      reuseExistingServer: false,
      timeout: 120_000,
    },
    {
      command: "pnpm --filter @cp/api start:e2e",
      url: `http://127.0.0.1:${TEAM_PORT}/health`,
      env: {
        ...common,
        API_PORT: String(TEAM_PORT),
        API_PUBLIC_URL: `http://127.0.0.1:${TEAM_PORT}`,
        CP_DATA_DIR: TEAM_DATA,
        GITHUB_CLIENT_ID: "mock-client",
        GITHUB_CLIENT_SECRET: "mock-secret",
        GITHUB_OAUTH_BASE: `http://127.0.0.1:${GH_PORT}`,
        GITHUB_API_BASE: `http://127.0.0.1:${GH_PORT}`,
      },
      reuseExistingServer: false,
      timeout: 120_000,
    },
  ],
});
