import { generateKeyPairSync } from "node:crypto";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { defineConfig, devices } from "@playwright/test";

/**
 * GitHub 로그인 모드 E2E. 가짜 GitHub 서버를 띄워 실제 브라우저로 OAuth 흐름을 따라간다.
 * 개발 모드 E2E(playwright.config.ts)와 포트가 겹치지 않는다.
 */
const GH_PORT = 4998;
const API_PORT = 4200;
const WEB_PORT = 5175;
const DEPLOY_PORT = 4997;
/** 테스트에서 서명한 웹훅을 보낼 때 쓰는 비밀값 (tests-auth/github.spec.ts와 같아야 한다) */
export const E2E_WEBHOOK_SECRET = "e2e-webhook-secret";
// 매 실행마다 새 App 키를 만든다. API는 개인 키로 서명하고, 가짜 GitHub은 공개 키로 검증한다.
const keys = generateKeyPairSync("rsa", { modulusLength: 2048 });
const pem = (k: string) => k.replace(/\n/g, "\\n");
const APP_PRIVATE_KEY = pem(keys.privateKey.export({ type: "pkcs8", format: "pem" }).toString());
const APP_PUBLIC_KEY = pem(keys.publicKey.export({ type: "spki", format: "pem" }).toString());

export default defineConfig({
  testDir: "./tests-auth",
  workers: 1,
  fullyParallel: false,
  timeout: 60_000,
  reporter: [["list"]],
  use: {
    baseURL: `http://localhost:${WEB_PORT}`,
    viewport: { width: 1400, height: 860 },
    locale: "ko-KR",
    screenshot: "only-on-failure",
  },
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
      env: {
        MOCK_GITHUB_PORT: String(GH_PORT),
        MOCK_APP_PUBLIC_KEY: APP_PUBLIC_KEY,
        MOCK_APP_SETUP_URL: `http://localhost:${API_PORT}/github/setup`,
      },
      reuseExistingServer: false,
      timeout: 60_000,
    },
    {
      command: "pnpm --filter @cp/api mock:deploy",
      url: `http://127.0.0.1:${DEPLOY_PORT}/deployments?target=health`,
      env: { FAKE_DEPLOY_PORT: String(DEPLOY_PORT), MOCK_VERCEL_REDIRECT: `http://localhost:${API_PORT}/vercel/callback` },
      reuseExistingServer: false,
      timeout: 60_000,
    },
    {
      command: "pnpm --filter @cp/api start:e2e",
      url: `http://localhost:${API_PORT}/health`,
      env: {
        DATABASE_URL: "pglite:memory",
        DEV_SEED: "1",
        API_PORT: String(API_PORT),
        AUTH_MODE: "github",
        GITHUB_CLIENT_ID: "mock-client",
        GITHUB_CLIENT_SECRET: "mock-secret",
        GITHUB_OAUTH_BASE: `http://127.0.0.1:${GH_PORT}`,
        GITHUB_API_BASE: `http://127.0.0.1:${GH_PORT}`,
        API_PUBLIC_URL: `http://localhost:${API_PORT}`,
        CORS_ORIGINS: `http://localhost:${WEB_PORT}`,
        GITHUB_APP_ID: "12345",
        GITHUB_APP_SLUG: "control-plane-mock",
        GITHUB_APP_PRIVATE_KEY: APP_PRIVATE_KEY,
        GITHUB_WEBHOOK_SECRET: E2E_WEBHOOK_SECRET,
        FAKE_DEPLOY_URL: `http://127.0.0.1:${DEPLOY_PORT}`,
        CP_MASTER_KEY: Buffer.alloc(32, 7).toString("base64"),
        GITHUB_APP_CLIENT_ID: "mock-app-client",
        GITHUB_APP_CLIENT_SECRET: "mock-app-secret",
        // Vercel Integration (OAuth): 설치 화면·토큰 교환도 가짜 배포 서버
        VERCEL_WEB_BASE: `http://127.0.0.1:${DEPLOY_PORT}`,
        VERCEL_API_BASE: `http://127.0.0.1:${DEPLOY_PORT}`,
        CP_SETUP_FILE: join(tmpdir(), `cp-e2e-auth-setup-${process.pid}.json`),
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
