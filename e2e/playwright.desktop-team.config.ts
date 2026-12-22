import { defineConfig } from "@playwright/test";

/**
 * 데스크톱 «이 PC를 팀 서버로» E2E: 실제 Electron 두 벌(팀장 PC·팀원 PC)과 실제 서버 묶음(apps/api/bundle).
 * 바깥 서비스는 가짜 GitHub 만. 서버 묶음이 없으면 먼저: pnpm --filter @cp/api bundle
 */
export const GH_PORT = 4995;
export default defineConfig({
  testDir: "./tests-desktop-team",
  workers: 1,
  fullyParallel: false,
  timeout: 240_000,
  reporter: [["list"]],
  outputDir: "test-results-desktop-team",
  webServer: [
    {
      command: "pnpm --filter @cp/api mock:github",
      url: `http://127.0.0.1:${GH_PORT}/health`,
      env: { MOCK_GITHUB_PORT: String(GH_PORT) },
      reuseExistingServer: false,
      timeout: 60_000,
    },
  ],
});
