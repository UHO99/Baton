/** GitHub OAuth 웹 흐름의 서버 쪽 두 단계: code → access token, token → 사용자 정보. */
import type { AuthConfig } from "./config.js";

export interface GithubUser {
  id: number;
  login: string;
  name: string | null;
}

export function authorizeUrl(cfg: AuthConfig, state: string, loginHint?: string): string {
  const u = new URL(`${cfg.github.oauthBase}/login/oauth/authorize`);
  u.searchParams.set("client_id", cfg.github.clientId);
  u.searchParams.set("redirect_uri", `${cfg.apiPublicUrl}/auth/github/callback`);
  u.searchParams.set("state", state);
  // 신원 확인만 필요하다. 저장소 권한은 GitHub App 설치 토큰으로 따로 받는다(4단계).
  u.searchParams.set("scope", "read:user");
  u.searchParams.set("allow_signup", "false");
  if (loginHint) u.searchParams.set("login", loginHint);
  return u.toString();
}

export async function exchangeCode(cfg: AuthConfig, code: string): Promise<string> {
  const res = await fetch(`${cfg.github.oauthBase}/login/oauth/access_token`, {
    method: "POST",
    headers: { accept: "application/json", "content-type": "application/json" },
    body: JSON.stringify({
      client_id: cfg.github.clientId,
      client_secret: cfg.github.clientSecret,
      code,
      redirect_uri: `${cfg.apiPublicUrl}/auth/github/callback`,
    }),
  });
  const json = (await res.json().catch(() => ({}))) as { access_token?: string; error?: string; error_description?: string };
  if (!res.ok || !json.access_token) throw new Error(`GitHub 토큰 교환 실패: ${json.error_description ?? json.error ?? res.status}`);
  return json.access_token;
}

export async function fetchGithubUser(cfg: AuthConfig, token: string): Promise<GithubUser> {
  const res = await fetch(`${cfg.github.apiBase}/user`, {
    headers: { authorization: `Bearer ${token}`, accept: "application/vnd.github+json", "user-agent": "control-plane" },
  });
  if (!res.ok) throw new Error(`GitHub 사용자 정보를 받을 수 없습니다 (${res.status})`);
  const u = (await res.json()) as GithubUser;
  if (typeof u.id !== "number" || typeof u.login !== "string") throw new Error("GitHub 사용자 정보 형식이 올바르지 않습니다");
  return u;
}
