import { defineConfig } from "@playwright/test";
import auth from "./playwright.auth.config";

/** 데스크톱 앱의 GitHub 로그인 QA. 서버 구성(가짜 GitHub·API·웹)은 웹 로그인 E2E와 같다. */
export default defineConfig({
  testDir: "./tests-desktop-auth",
  workers: 1,
  fullyParallel: false,
  timeout: 120_000,
  reporter: [["list"]],
  outputDir: "test-results-desktop-auth",
  webServer: auth.webServer,
});
