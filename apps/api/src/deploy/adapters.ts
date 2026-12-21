/**
 * 배포 플랫폼 어댑터: 플랫폼마다 다른 배포 목록을 한 모양(RemoteDeploy)으로 바꾼다.
 * - Vercel: GET /v6/deployments?projectId=…   (토큰: Vercel 계정 토큰)
 * - Render: GET /v1/services/{id}/deploys      (토큰: Render API 키)
 * - Netlify: GET /api/v1/sites/{id}/deploys    (토큰: Netlify 개인 접근 토큰)
 * - GitHub Actions: 연결한 저장소의 배포 워크플로 실행 (토큰 없이 GitHub App 으로. deploy.service 가 직접 읽는다)
 *   Fly.io·AWS·GCP·쿠버네티스처럼 워크플로로 배포하는 곳은 모두 이것으로 본다
 * - fake:   GET {FAKE_DEPLOY_URL}/deployments?target=…  (실제 플랫폼 없이 성공·실패·지연을 재현하는 가짜 서버)
 * 기본 주소는 환경변수로 바꿀 수 있다 (테스트·사내 프록시).
 */
export type DeployStatus = "queued" | "building" | "ready" | "error" | "canceled";

export interface RemoteDeploy {
  externalId: string;
  status: DeployStatus;
  commitSha: string | null;
  branch: string | null;
  url: string | null;
  startedAt: Date;
}

export const PROVIDERS = ["vercel", "render", "netlify", "github", "fake"] as const;
export type Provider = (typeof PROVIDERS)[number];
/** 토큰 없이 쓰는 플랫폼 */
export const TOKENLESS: Provider[] = ["github", "fake"];

export interface TargetRef {
  provider: Provider;
  externalId: string;
  teamId: string | null;
  environment?: string;
}

export class DeployError extends Error {
  constructor(
    readonly status: number,
    message: string,
  ) {
    super(message);
  }
}

export interface DeployBases {
  vercel: string;
  render: string;
  fake: string;
  netlify?: string;
}
const netlifyBase = (b: DeployBases) => b.netlify ?? "https://api.netlify.com";

export function readDeployBases(env: NodeJS.ProcessEnv = process.env): DeployBases {
  return {
    vercel: env.VERCEL_API_BASE ?? "https://api.vercel.com",
    render: env.RENDER_API_BASE ?? "https://api.render.com",
    netlify: env.NETLIFY_API_BASE ?? "https://api.netlify.com",
    fake: env.FAKE_DEPLOY_URL ?? "http://localhost:4397",
  };
}

const VERCEL: Record<string, DeployStatus> = {
  QUEUED: "queued",
  INITIALIZING: "building",
  BUILDING: "building",
  READY: "ready",
  ERROR: "error",
  CANCELED: "canceled",
};
const RENDER: Record<string, DeployStatus> = {
  created: "queued",
  queued: "queued",
  build_in_progress: "building",
  update_in_progress: "building",
  pre_deploy_in_progress: "building",
  live: "ready",
  deactivated: "ready", // 예전에 살아 있던 배포 (지금은 다음 배포로 교체됨)
  build_failed: "error",
  update_failed: "error",
  pre_deploy_failed: "error",
  canceled: "canceled",
};

const NETLIFY: Record<string, DeployStatus> = {
  new: "queued",
  pending_review: "queued",
  accepted: "queued",
  enqueued: "queued",
  retrying: "queued",
  building: "building",
  uploading: "building",
  uploaded: "building",
  preparing: "building",
  prepared: "building",
  processing: "building",
  processed: "building",
  ready: "ready",
  error: "error",
  rejected: "canceled",
};

/** GitHub Actions 실행 → 배포 상태 */
export function runStatus(status: string, conclusion: string | null): DeployStatus {
  if (status !== "completed") return status === "in_progress" ? "building" : "queued";
  if (conclusion === "success") return "ready";
  if (conclusion === "cancelled" || conclusion === "skipped") return "canceled";
  return "error";
}

/** Vercel 팀 지정: team_… 이면 teamId, 아니면 팀 주소 이름(slug, vercel.com/<slug>/…)으로 본다 */
export function setVercelTeam(u: URL, team: string | null) {
  if (!team) return;
  u.searchParams.set(team.startsWith("team_") ? "teamId" : "slug", team);
}

/** 플랫폼이 돌려준 오류 문구 (Vercel: {error:{code,message}}, Render: {message}) — 짧게, 비밀값 없이 */
export async function platformMessage(res: Response): Promise<string> {
  try {
    const t = (await res.text()).slice(0, 2000);
    let m = t;
    try {
      const j = JSON.parse(t) as { error?: { code?: string; message?: string } | string; message?: string };
      m = typeof j.error === "object" && j.error ? [j.error.code, j.error.message].filter(Boolean).join(": ") : (j.message ?? (typeof j.error === "string" ? j.error : t));
    } catch {
      /* 글 그대로 */
    }
    return m.replace(/\s+/g, " ").replace(/[A-Za-z0-9_-]{24,}/g, "…").trim().slice(0, 200);
  } catch {
    return "";
  }
}

/** 401·403일 때 무엇을 확인할지 */
export function authHint(url: string, status: number, detail: string): string {
  const vercel = /vercel/i.test(url) || url.includes("/v6/deployments") || url.includes("/v3/deployments");
  const netlify = /netlify/i.test(url) || url.includes("/api/v1/sites");
  const tips = netlify
    ? "Netlify: User settings → Applications → Personal access tokens 에서 만든 토큰인지, 그 사이트가 토큰 주인의 팀에 있는지 확인하세요."
    : vercel
    ? "Vercel: 팀(Team) 프로젝트라면 \"팀 ID\" 칸에 team_… 또는 팀 주소 이름(vercel.com/<이름>/…)을 넣어야 하고, 토큰을 만들 때 Scope를 그 팀으로 골라야 합니다. 토큰이 만료되지 않았는지도 확인하세요."
    : "Render: Account Settings → API Keys의 키인지, 그 서비스가 이 키 주인의 워크스페이스에 있는지 확인하세요.";
  return `배포 플랫폼이 토큰을 거부했습니다 (${status}${detail ? `: ${detail}` : ""}). ${tips}`;
}

async function getJson(url: string, token: string | null): Promise<unknown> {
  let res: Response;
  try {
    res = await fetch(url, { headers: { accept: "application/json", ...(token ? { authorization: `Bearer ${token}` } : {}) } });
  } catch (e) {
    throw new DeployError(502, `배포 플랫폼에 연결할 수 없습니다: ${(e as Error).message}`);
  }
  if (res.status === 401 || res.status === 403) throw new DeployError(res.status, authHint(url, res.status, await platformMessage(res)));
  if (res.status === 404) throw new DeployError(404, `배포 플랫폼에서 그 프로젝트·서비스를 찾을 수 없습니다 (${await platformMessage(res)})`);
  if (!res.ok) throw new DeployError(res.status, `배포 플랫폼 오류 (${res.status}: ${await platformMessage(res)})`);
  return res.json();
}

/** 최근 배포 (최신순, 최대 20개) */
export async function listDeployments(bases: DeployBases, t: TargetRef, token: string | null): Promise<RemoteDeploy[]> {
  switch (t.provider) {
    case "vercel": {
      const u = new URL("/v6/deployments", bases.vercel);
      u.searchParams.set("projectId", t.externalId);
      u.searchParams.set("limit", "20");
      setVercelTeam(u, t.teamId);
      const j = (await getJson(u.toString(), token)) as {
        deployments?: { uid: string; url?: string; state?: string; readyState?: string; created: number; meta?: Record<string, string> }[];
      };
      return (j.deployments ?? []).map((d) => ({
        externalId: d.uid,
        status: VERCEL[d.state ?? d.readyState ?? ""] ?? "queued",
        commitSha: d.meta?.githubCommitSha ?? null,
        branch: d.meta?.githubCommitRef ?? null,
        url: d.url ? `https://${d.url}` : null,
        startedAt: new Date(d.created),
      }));
    }
    case "render": {
      const u = new URL(`/v1/services/${encodeURIComponent(t.externalId)}/deploys`, bases.render);
      u.searchParams.set("limit", "20");
      const j = (await getJson(u.toString(), token)) as { deploy: { id: string; status: string; commit?: { id?: string }; createdAt: string } }[];
      return j.map(({ deploy: d }) => ({
        externalId: d.id,
        status: RENDER[d.status] ?? "queued",
        commitSha: d.commit?.id ?? null,
        branch: null,
        url: null,
        startedAt: new Date(d.createdAt),
      }));
    }
    case "netlify": {
      const u = new URL(`/api/v1/sites/${encodeURIComponent(t.externalId)}/deploys`, netlifyBase(bases));
      u.searchParams.set("per_page", "20");
      // prod 는 실제 사이트에 나간 배포만 (미리 보기·브랜치 배포 제외)
      if (t.environment === "prod") u.searchParams.set("production", "true");
      if (t.teamId) u.searchParams.set("branch", t.teamId);
      const j = (await getJson(u.toString(), token)) as {
        id: string;
        state?: string;
        commit_ref?: string | null;
        branch?: string | null;
        deploy_ssl_url?: string | null;
        ssl_url?: string | null;
        created_at: string;
        error_message?: string | null;
        skipped?: boolean | null;
      }[];
      return j.map((d) => ({
        externalId: d.id,
        status: d.skipped || (d.state === "error" && /cancel/i.test(d.error_message ?? "")) ? "canceled" : (NETLIFY[d.state ?? ""] ?? "queued"),
        commitSha: d.commit_ref ?? null,
        branch: d.branch ?? null,
        url: d.deploy_ssl_url ?? d.ssl_url ?? null,
        startedAt: new Date(d.created_at),
      }));
    }
    case "github":
      throw new DeployError(400, "GitHub Actions 배포는 연결한 저장소에서 읽습니다");
    case "fake": {
      const u = new URL("/deployments", bases.fake);
      u.searchParams.set("target", t.externalId);
      const j = (await getJson(u.toString(), token)) as {
        id: string;
        status: DeployStatus;
        commitSha: string | null;
        branch: string | null;
        url: string | null;
        startedAt: string;
      }[];
      return j.map((d) => ({
        externalId: d.id,
        status: d.status,
        commitSha: d.commitSha,
        branch: d.branch,
        url: d.url,
        startedAt: new Date(d.startedAt),
      }));
    }
  }
}

// ───────────── 키만 넣으면 고르기: 플랫폼에서 서비스·프로젝트·팀 목록 ─────────────

export interface DiscoverItem {
  id: string;
  name: string;
  /** 보여 줄 덧붙임 (Render 서비스 종류, Vercel 프레임워크) */
  detail: string | null;
}
export interface DiscoverResult {
  items: DiscoverItem[];
  /** Vercel: 토큰이 볼 수 있는 팀 (팀을 고르면 그 팀의 프로젝트) */
  teams?: { id: string; slug: string; name: string }[];
  /** 고른(또는 하나뿐이라 자동으로 고른) 팀 */
  team?: string | null;
}

/** 토큰으로 볼 수 있는 Render 서비스 / Vercel 프로젝트 목록 */
export async function discover(bases: DeployBases, provider: Provider, token: string | null, team: string | null): Promise<DiscoverResult> {
  switch (provider) {
    case "netlify": {
      const u = new URL("/api/v1/sites", netlifyBase(bases));
      u.searchParams.set("per_page", "100");
      u.searchParams.set("filter", "all");
      const j = (await getJson(u.toString(), token)) as { id: string; name: string; ssl_url?: string; url?: string }[];
      return { items: j.map((s) => ({ id: s.id, name: s.name, detail: s.ssl_url ?? s.url ?? null })) };
    }
    case "github":
      throw new DeployError(400, "GitHub Actions 워크플로 목록은 연결한 저장소에서 읽습니다");
    case "render": {
      const u = new URL("/v1/services", bases.render);
      u.searchParams.set("limit", "100");
      const j = (await getJson(u.toString(), token)) as { service: { id: string; name: string; type?: string; serviceDetails?: { env?: string } } }[];
      return { items: j.map(({ service: s }) => ({ id: s.id, name: s.name, detail: s.type ?? null })) };
    }
    case "vercel": {
      let teams: { id: string; slug: string; name: string }[] = [];
      try {
        const t = (await getJson(new URL("/v2/teams?limit=50", bases.vercel).toString(), token)) as { teams?: { id: string; slug: string; name?: string }[] };
        teams = (t.teams ?? []).map((x) => ({ id: x.id, slug: x.slug, name: x.name || x.slug }));
      } catch (e) {
        // 팀 목록을 못 읽는 토큰도 있다 (개인 범위). 토큰 자체가 틀렸으면 아래 프로젝트 목록에서 알려 준다
        if (!(e instanceof DeployError) || (e.status !== 403 && e.status !== 404)) throw e;
      }
      const chosen = team || (teams.length === 1 ? teams[0]!.id : null);
      const u = new URL("/v9/projects", bases.vercel);
      u.searchParams.set("limit", "100");
      setVercelTeam(u, chosen);
      const j = (await getJson(u.toString(), token)) as { projects?: { id: string; name: string; framework?: string | null }[] };
      return { items: (j.projects ?? []).map((p) => ({ id: p.id, name: p.name, detail: p.framework ?? null })), teams, team: chosen };
    }
    case "fake": {
      const u = new URL("/targets", bases.fake);
      const j = (await getJson(u.toString(), token)) as string[];
      return { items: j.map((t) => ({ id: t, name: t, detail: null })) };
    }
  }
}
