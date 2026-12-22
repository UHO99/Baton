/**
 * 인증 설정.
 * - dev: x-user-id 헤더로 사용자를 고른다. 로컬 개발·테스트 전용이며 운영(NODE_ENV=production)에서는 켤 수 없다.
 * - github: GitHub OAuth로 로그인하고 HttpOnly 세션 쿠키를 쓴다.
 * - setup: 팀 서버(CP_TEAM_SERVER=1)인데 GitHub App 이 아직 없을 때. 로그인 없이 처음 설정만 열린다.
 * GITHUB_CLIENT_ID가 있으면 기본값이 github다. 팀 서버에서는 dev 를 쓸 수 없다.
 */
export interface AuthConfig {
  mode: "dev" | "github" | "setup";
  /** 팀 서버 모드 (여러 사람이 붙는 서버) */
  teamServer: boolean;
  github: { clientId: string; clientSecret: string; oauthBase: string; apiBase: string };
  /** 브라우저가 이 API에 접속하는 주소. OAuth 콜백 주소를 만들 때 쓴다. */
  apiPublicUrl: string;
  /** 로그인 후 돌아갈 수 있는 웹 화면 출처(origin) 목록. CORS 허용 목록과 같다. */
  webOrigins: string[];
  sessionDays: number;
  cookieSecure: boolean;
}

export const SESSION_COOKIE = "cp_session";
export const STATE_COOKIE = "cp_oauth_state";
export const CSRF_HEADER = "x-cp-csrf";

export function readAuthConfig(env: NodeJS.ProcessEnv = process.env): AuthConfig {
  const teamServer = env.CP_TEAM_SERVER === "1";
  if (teamServer && env.AUTH_MODE === "dev") throw new Error("팀 서버에서는 개발용 로그인을 쓸 수 없습니다. GitHub App 을 먼저 설정하세요");
  const mode = (env.AUTH_MODE ?? (env.GITHUB_CLIENT_ID ? "github" : teamServer ? "setup" : "dev")) as AuthConfig["mode"];
  if (mode !== "dev" && mode !== "github" && !(teamServer && mode === "setup")) throw new Error(`AUTH_MODE는 dev 또는 github 이어야 합니다 (현재: ${mode})`);
  if (mode === "dev" && env.NODE_ENV === "production") {
    throw new Error("운영(NODE_ENV=production)에서는 개발용 인증을 쓸 수 없습니다. GITHUB_CLIENT_ID/SECRET을 설정하세요");
  }
  const port = env.API_PORT ?? "4000";
  const apiPublicUrl = (env.API_PUBLIC_URL ?? `http://localhost:${port}`).replace(/\/$/, "");
  if (mode === "github" && (!env.GITHUB_CLIENT_ID || !env.GITHUB_CLIENT_SECRET)) {
    throw new Error("AUTH_MODE=github 에는 GITHUB_CLIENT_ID와 GITHUB_CLIENT_SECRET이 필요합니다");
  }
  return {
    mode,
    teamServer,
    github: {
      clientId: env.GITHUB_CLIENT_ID ?? "",
      clientSecret: env.GITHUB_CLIENT_SECRET ?? "",
      // 테스트에서는 가짜 GitHub 서버 주소로 바꾼다.
      oauthBase: (env.GITHUB_OAUTH_BASE ?? "https://github.com").replace(/\/$/, ""),
      apiBase: (env.GITHUB_API_BASE ?? "https://api.github.com").replace(/\/$/, ""),
    },
    apiPublicUrl,
    // 팀 서버는 웹 화면을 API 와 같은 주소에서 내보낸다
    webOrigins: (env.CORS_ORIGINS ?? (teamServer ? apiPublicUrl : "http://localhost:5173")).split(",").map((o) => o.trim()).filter(Boolean),
    sessionDays: Number(env.SESSION_DAYS ?? 30),
    cookieSecure: apiPublicUrl.startsWith("https://"),
  };
}
