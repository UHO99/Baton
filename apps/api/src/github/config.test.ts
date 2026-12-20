import { mkdirSync, mkdtempSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { describe, expect, it } from "vitest";
import { readGithubAppConfig, resolveKeyFile } from "./config";

describe("GitHub App 설정", () => {
  const root = mkdtempSync(join(tmpdir(), "cp-cfg-"));
  writeFileSync(join(root, "pnpm-workspace.yaml"), "");
  mkdirSync(join(root, "apps", "api", ".keys"), { recursive: true });
  writeFileSync(join(root, "apps", "api", ".keys", "github-app.pem"), "PEM");
  const apiDir = join(root, "apps", "api");

  it("개인 키 경로: apps/api에서 실행해도 저장소 루트 기준 경로와 apps/api 기준 경로를 모두 찾는다", () => {
    expect(resolveKeyFile("apps/api/.keys/github-app.pem", apiDir)).toBe(join(apiDir, ".keys", "github-app.pem"));
    expect(resolveKeyFile(".keys/github-app.pem", apiDir)).toBe(join(apiDir, ".keys", "github-app.pem"));
    expect(() => resolveKeyFile("apps/api/.keys/none.pem", apiDir)).toThrow("찾지 못했습니다");
  });

  it("빠진 값은 이름을 알려 준다", () => {
    expect(readGithubAppConfig({})).toBeNull();
    expect(() => readGithubAppConfig({ GITHUB_APP_ID: "1", GITHUB_APP_PRIVATE_KEY: "x" })).toThrow(/GITHUB_APP_SLUG.*GITHUB_WEBHOOK_SECRET.*GITHUB_APP_CLIENT_ID/);
  });
});
