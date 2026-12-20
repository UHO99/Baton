import { defineConfig } from "@playwright/test";

// 데스크톱(Electron) 페르소나 QA. 웹 E2E와 같은 전용 포트(4100/5174)로 서버를 띄운다.
const API_PORT = 4100;
const WEB_PORT = 5174;

export default defineConfig({
  testDir: "./tests-desktop",
  workers: 1,
  fullyParallel: false,
  // 실제 Claude 스킬 변환이 포함되어 있어 넉넉하게 잡는다.
  timeout: 300_000,
  reporter: [["list"], ["html", { open: "never", outputFolder: "playwright-report-desktop" }]],
  outputDir: "test-results-desktop",
  webServer: [
    {
      command: "pnpm --filter @cp/api start:e2e",
      url: `http://localhost:${API_PORT}/health`,
      env: {
        DATABASE_URL: "pglite:memory",
        DEV_SEED: "1",
        API_PORT: String(API_PORT),
        CORS_ORIGINS: `http://localhost:${WEB_PORT}`,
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
