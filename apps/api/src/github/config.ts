/**
 * GitHub App 설정. GITHUB_APP_ID가 없으면 저장소 연동 기능이 꺼진다(화면에 안내만 표시).
 * - 개인 키: GitHub App 설정에서 내려받은 .pem 내용 (GITHUB_APP_PRIVATE_KEY) 또는 파일 경로 (GITHUB_APP_PRIVATE_KEY_FILE)
 * - 설치 시 사용자 확인을 위해 App의 Client ID/Secret도 필요하다. ("Request user authorization (OAuth) during installation" 켜기)
 */
import { existsSync, readFileSync } from "node:fs";
import { dirname, isAbsolute, join, resolve } from "node:path";

/** 저장소 루트(pnpm-workspace.yaml이 있는 곳). 못 찾으면 null */
function repoRoot(from = process.cwd()): string | null {
  for (let d = resolve(from); ; d = dirname(d)) {
    if (existsSync(join(d, "pnpm-workspace.yaml"))) return d;
    if (dirname(d) === d) return null;
  }
}

/**
 * 개인 키 파일 경로. 서버는 apps/api 폴더에서 실행되므로 상대 경로는
 * 지금 폴더 → 저장소 루트 순서로 찾는다. (.env의 다른 경로와 같은 기준으로 쓸 수 있게)
 */
export function resolveKeyFile(p: string, cwd = process.cwd()): string {
  if (isAbsolute(p)) return p;
  const candidates = [resolve(cwd, p), ...(repoRoot(cwd) ? [resolve(repoRoot(cwd)!, p)] : [])];
  const hit = candidates.find((c) => existsSync(c));
  if (!hit) throw new Error(`GitHub App 개인 키 파일을 찾지 못했습니다: ${p} (찾아본 곳: ${candidates.join(", ")})`);
  return hit;
}

export interface GithubAppConfig {
  appId: string;
  slug: string;
  privateKey: string;
  webhookSecret: string;
  clientId: string;
  clientSecret: string;
  webBase: string;
  apiBase: string;
}

export function readGithubAppConfig(env: NodeJS.ProcessEnv = process.env): GithubAppConfig | null {
  if (!env.GITHUB_APP_ID) return null;
  const privateKey = env.GITHUB_APP_PRIVATE_KEY_FILE
    ? readFileSync(resolveKeyFile(env.GITHUB_APP_PRIVATE_KEY_FILE), "utf8")
    : (env.GITHUB_APP_PRIVATE_KEY ?? "").replace(/\\n/g, "\n");
  const missing = [
    ["GITHUB_APP_SLUG", env.GITHUB_APP_SLUG],
    ["GITHUB_APP_PRIVATE_KEY", privateKey],
    ["GITHUB_WEBHOOK_SECRET", env.GITHUB_WEBHOOK_SECRET],
    ["GITHUB_APP_CLIENT_ID", env.GITHUB_APP_CLIENT_ID],
    ["GITHUB_APP_CLIENT_SECRET", env.GITHUB_APP_CLIENT_SECRET],
  ].filter(([, v]) => !v);
  if (missing.length) throw new Error(`GitHub App 설정이 빠졌습니다: ${missing.map(([k]) => k).join(", ")}`);
  return {
    appId: env.GITHUB_APP_ID,
    slug: env.GITHUB_APP_SLUG!,
    privateKey,
    webhookSecret: env.GITHUB_WEBHOOK_SECRET!,
    clientId: env.GITHUB_APP_CLIENT_ID!,
    clientSecret: env.GITHUB_APP_CLIENT_SECRET!,
    webBase: (env.GITHUB_OAUTH_BASE ?? "https://github.com").replace(/\/$/, ""),
    apiBase: (env.GITHUB_API_BASE ?? "https://api.github.com").replace(/\/$/, ""),
  };
}
