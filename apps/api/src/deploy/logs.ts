/**
 * 서버 로그 중계 (9단계): 플랫폼 로그 API를 그때그때 불러 마스킹한 뒤 그대로 넘긴다. 서버에 저장하지 않는다.
 *
 * - fake:   GET {FAKE_DEPLOY_URL}/logs?target=…&since=…&until=…
 * - Render: GET /v1/logs?ownerId=…&resource=…&startTime=…&endTime=…&limit=…&direction=backward
 *           (ownerId = 배포 대상의 "팀 ID" 칸의 Render 워크스페이스 ID. 비어 있으면 GET /v1/services/{id}의 ownerId로 찾는다)
 * - Vercel: GET /v3/deployments/{id}/events  (가장 최근 배포의 빌드 로그)
 *           런타임 로그는 통합 토큰으로 403이 났다는 보고가 있어 PoC 4에서 확인한다.
 */
import { createHmac, randomBytes } from "node:crypto";
import { authHint, type DeployBases, DeployError, platformMessage, setVercelTeam, type TargetRef } from "./adapters.js";

export type LogLevel = "debug" | "info" | "warn" | "error";
export interface LogLine {
  at: string;
  level: LogLevel;
  message: string;
  /** 어느 배포의 로그인지 (알 때만) */
  deployment: string | null;
  source: "build" | "runtime";
}
export interface LogQuery {
  since: Date;
  until: Date;
  limit: number;
  /** Vercel 빌드 로그에 쓸 배포 id (없으면 가장 최근) */
  deployment?: string | null;
}

const LEVELS: LogLevel[] = ["debug", "info", "warn", "error"];
const toLevel = (v: unknown): LogLevel => {
  const s = String(v ?? "").toLowerCase();
  if (s.startsWith("err") || s === "fatal" || s === "stderr") return "error";
  if (s.startsWith("warn")) return "warn";
  if (s === "debug" || s === "trace") return "debug";
  return LEVELS.includes(s as LogLevel) ? (s as LogLevel) : "info";
};

/** 플랫폼이 수준을 주지 않거나(Render 빌드 로그) stderr로만 주는(Vercel: CLI가 정보도 stderr로 씀) 줄은 글로 판단한다 */
const guessLevel = (msg: string, fallback: LogLevel): LogLevel =>
  /\b(error|err!|fatal|exception|failed|failure)\b|실패|오류/i.test(msg) ? "error" : /\bwarn(ing)?\b|경고/i.test(msg) ? "warn" : fallback;

async function getJson(url: string, token: string | null): Promise<unknown> {
  let res: Response;
  try {
    res = await fetch(url, { headers: { accept: "application/json", ...(token ? { authorization: `Bearer ${token}` } : {}) } });
  } catch (e) {
    throw new DeployError(502, `배포 플랫폼에 연결할 수 없습니다: ${(e as Error).message}`);
  }
  if (res.status === 401 || res.status === 403) throw new DeployError(res.status, authHint(url, res.status, await platformMessage(res)));
  if (res.status === 404) throw new DeployError(404, `배포 플랫폼에서 로그를 찾을 수 없습니다 (${await platformMessage(res)})`);
  if (!res.ok) throw new DeployError(res.status, `배포 플랫폼 오류 (${res.status}: ${await platformMessage(res)})`);
  return res.json();
}

/** Render 서비스 → 워크스페이스 ID (한 번 찾으면 기억) */
const OWNER = new Map<string, string>();

export async function fetchLogs(bases: DeployBases, t: TargetRef, token: string | null, q: LogQuery): Promise<LogLine[]> {
  switch (t.provider) {
    case "fake": {
      const u = new URL("/logs", bases.fake);
      u.searchParams.set("target", t.externalId);
      u.searchParams.set("since", q.since.toISOString());
      u.searchParams.set("until", q.until.toISOString());
      u.searchParams.set("limit", String(q.limit));
      const j = (await getJson(u.toString(), token)) as { at: string; level: string; message: string; deployment?: string; source?: string }[];
      return j.map((l) => ({ at: l.at, level: toLevel(l.level), message: l.message, deployment: l.deployment ?? null, source: l.source === "build" ? "build" : "runtime" }));
    }
    case "render": {
      // 워크스페이스 ID(ownerId): "팀 ID" 칸에 없으면 서비스 정보에서 찾는다
      let ownerId = t.teamId ?? OWNER.get(t.externalId);
      if (!ownerId) {
        const svc = (await getJson(new URL(`/v1/services/${encodeURIComponent(t.externalId)}`, bases.render).toString(), token)) as { ownerId?: string };
        if (!svc.ownerId) throw new DeployError(400, "Render 서비스의 워크스페이스 ID를 찾지 못했습니다. 배포 대상의 \"팀 ID\" 칸에 tea-…를 넣어 주세요");
        ownerId = svc.ownerId;
        OWNER.set(t.externalId, ownerId);
      }
      const u = new URL("/v1/logs", bases.render);
      u.searchParams.set("ownerId", ownerId);
      u.searchParams.append("resource", t.externalId);
      u.searchParams.set("startTime", q.since.toISOString());
      u.searchParams.set("endTime", q.until.toISOString());
      u.searchParams.set("limit", String(Math.min(q.limit, 100)));
      u.searchParams.set("direction", "backward");
      const j = (await getJson(u.toString(), token)) as { logs?: { timestamp: string; message: string; labels?: { name: string; value: string }[] }[] };
      return (j.logs ?? []).map((l) => {
        const label = (n: string) => l.labels?.find((x) => x.name === n)?.value;
        const lv = label("level");
        const type = label("type");
        // 빌드 로그는 "==>"로 시작하고 type 표시가 없을 수 있다
        const build = type === "build" || (!type && /^\s*(\u001b\[[0-9;]*m)*==>/.test(l.message));
        return { at: l.timestamp, level: lv && toLevel(lv) !== "info" ? toLevel(lv) : guessLevel(l.message, "info"), message: l.message, deployment: null, source: build ? "build" : "runtime" };
      });
    }
    case "netlify":
    case "github":
      throw new DeployError(400, "이 플랫폼의 로그는 아직 볼 수 없습니다 (Vercel·Render 만)");
    case "vercel": {
      let id = q.deployment;
      if (!id) {
        const u = new URL("/v6/deployments", bases.vercel);
        u.searchParams.set("projectId", t.externalId);
        u.searchParams.set("limit", "1");
        setVercelTeam(u, t.teamId);
        const j = (await getJson(u.toString(), token)) as { deployments?: { uid: string }[] };
        id = j.deployments?.[0]?.uid;
        if (!id) return [];
      }
      const u = new URL(`/v3/deployments/${encodeURIComponent(id)}/events`, bases.vercel);
      u.searchParams.set("limit", String(q.limit));
      u.searchParams.set("since", String(q.since.getTime()));
      u.searchParams.set("until", String(q.until.getTime()));
      setVercelTeam(u, t.teamId);
      const j = (await getJson(u.toString(), token)) as { created: number; type?: string; payload?: { text?: string }; text?: string }[];
      return (Array.isArray(j) ? j : [])
        .filter((e) => (e.payload?.text ?? e.text) !== undefined)
        .map((e) => ({
          at: new Date(e.created).toISOString(),
          level: guessLevel(String(e.payload?.text ?? e.text ?? ""), "info"),
          message: String(e.payload?.text ?? e.text ?? ""),
          deployment: id!,
          source: "build" as const,
        }));
    }
  }
}

// ───────────── 마스킹 ─────────────

const SALT = randomBytes(16).toString("hex");
const h = (s: string) => createHmac("sha256", SALT).update(s).digest("hex").slice(0, 8);

/** 로그 한 줄에서 개인정보·비밀값을 가린다. 같은 값은 (서버가 떠 있는 동안) 같은 가림 값이 되어 흐름을 따라갈 수 있다 */
/** 터미널 색 코드(ANSI)를 뺀다: Render·Vercel 빌드 로그에 섞여 온다 */
export const stripAnsi = (s: string) => s.replace(/\u001b\[[0-9;?]*[ -/]*[@-~]/g, "").replace(/\u001b\][^\u0007]*\u0007/g, "");

export function maskLog(s: string): string {
  return (
    stripAnsi(s)
      // 키=값 꼴의 비밀값 (password=…, "token": "…", api_key: …)
      .replace(
        /((?:pass(?:word|wd)?|pwd|secret|token|api[_-]?key|access[_-]?key|client[_-]?secret|session|cookie)["']?\s*[:=]\s*["']?)([^\s"',;&]+)/gi,
        "$1[가림]",
      )
      .replace(/\b(Bearer|Basic)\s+[A-Za-z0-9._~+/=-]{8,}/g, "$1 [가림]")
      .replace(/\b(?:sk|pk|rk|ghp|gho|ghs|ghu|github_pat|xox[abprs]|cpat|whsec)_[A-Za-z0-9_-]{8,}\b/g, "[토큰 가림]")
      .replace(/\beyJ[A-Za-z0-9_-]{10,}\.[A-Za-z0-9_-]{10,}\.[A-Za-z0-9_-]{5,}\b/g, "[JWT 가림]")
      .replace(/(postgres(?:ql)?|mysql|mongodb(?:\+srv)?|redis):\/\/([^:\s/]+):([^@\s]+)@/gi, "$1://$2:[가림]@")
      .replace(/[A-Za-z0-9._%+-]+@[A-Za-z0-9.-]+\.[A-Za-z]{2,}/g, (m) => `user_${h(m)}@example.test`)
      .replace(/\b(?:\d{4}[- ]?){3}\d{4}\b/g, "****-****-****-****")
      .replace(/\b\d{6}-?[1-4]\d{6}\b/g, "******-*******")
      .replace(/(?<!\d)01[016789][- .]?\d{3,4}[- .]?\d{4}(?!\d)/g, (m) => `010-****-${h(m).slice(0, 4)}`)
  );
}
