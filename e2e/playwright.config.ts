import { tmpdir } from "node:os";
import { join } from "node:path";
import { defineConfig, devices } from "@playwright/test";

// E2E 전용 포트. 개발 서버(4000/5173)와 겹치지 않아 동시에 띄워 둬도 된다.
const API_PORT = 4100;
const WEB_PORT = 5174;

export default defineConfig({
  testDir: "./tests",
  // 페르소나 흐름은 앞 단계의 결과를 이어 쓰므로 순서대로 한 작업자로 실행한다.
  workers: 1,
  fullyParallel: false,
  timeout: 60_000,
  reporter: [["list"], ["html", { open: "never" }]],
  use: {
    baseURL: `http://localhost:${WEB_PORT}`,
    viewport: { width: 1400, height: 860 },
    locale: "ko-KR",
    screenshot: "only-on-failure",
    trace: "retain-on-failure",
  },
  projects: [
    {
      name: "chromium",
      use: {
        ...devices["Desktop Chrome"],
        viewport: { width: 1400, height: 860 },
        // 브라우저를 내려받을 수 없는 환경(CI 등)에서는 설치된 Chromium 경로를 지정한다.
        launchOptions: process.env.PW_CHROMIUM_PATH ? { executablePath: process.env.PW_CHROMIUM_PATH } : {},
      },
    },
  ],
  webServer: [
    {
      // 메모리 내장 DB(PGlite)로 API를 띄운다. Docker가 필요 없고 매 실행마다 빈 DB에서 시작한다.
      command: "pnpm --filter @cp/api start:e2e",
      url: `http://localhost:${API_PORT}/health`,
      env: {
        DATABASE_URL: "pglite:memory",
        DEV_SEED: "1",
        // 처음 설정 파일은 시험용 임시 위치에 (개발 폴더의 .data를 건드리지 않게)
        CP_SETUP_FILE: join(tmpdir(), `cp-e2e-setup-${process.pid}`, "setup.json"),
        API_PORT: String(API_PORT),
        CORS_ORIGINS: `http://localhost:${WEB_PORT}`,
        // 보고서: 진짜 Slack 대신 시험이 띄우는 가짜 웹훅(127.0.0.1:4199)만 받는다. 자동 보내기는 끈다
        CP_REPORT_WEBHOOK_HOSTS: "127.0.0.1:4199",
        CP_REPORT_SCHEDULE: "off",
        // Notion 티켓 기록: 시험이 띄우는 가짜 Notion(127.0.0.1:4198). 자동 기록은 끈다
        NOTION_API_BASE: "http://127.0.0.1:4198",
        CP_NOTION_SYNC: "off",
        // Bitbucket: 시험이 띄우는 가짜 Bitbucket(127.0.0.1:4197)
        BITBUCKET_API_URL: "http://127.0.0.1:4197/2.0",
      },
      reuseExistingServer: false,
      timeout: 120_000,
    },
    {
      command: `pnpm --filter @cp/web exec vite --port ${WEB_PORT} --strictPort`,
      url: `http://localhost:${WEB_PORT}`,
      env: { VITE_API_URL: `http://localhost:${API_PORT}` },
      reuseExistingServer: false,
      timeout: 120_000,
    },
  ],
});
