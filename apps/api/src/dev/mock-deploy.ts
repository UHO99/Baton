/**
 * 가짜 배포 서버 (fake-provider): 실제 Vercel·Render 없이 배포 어댑터와 Release Group을 시험한다.
 * 같은 서버가 세 가지 모양을 흉내 낸다.
 *   GET /deployments?target=…           (provider "fake")
 *   GET /v6/deployments?projectId=…     (Vercel 모양)
 *   GET /v1/services/{id}/deploys       (Render 모양)
 *   GET /api/v1/sites/{id}/deploys      (Netlify 모양)
 * 배포 만들기: POST /_mock/deploy {target, commitSha, branch?, result?: "ready"|"error"|"canceled", buildMs?}
 *   → buildMs 동안 building이었다가 result가 된다 (기본: 바로 ready). 성공·실패·지연을 재현한다.
 * 로그: 배포를 만들면 빌드 로그와 런타임 로그(개인정보가 섞인 줄 포함)가 생긴다. POST /_mock/log {target, level, message}로 더 넣는다.
 *   GET /logs?target=…&since=…&until=…   GET /v1/logs?resource=…(Render 모양)   GET /v3/deployments/{id}/events(Vercel 모양)
 * 토큰: MOCK_DEPLOY_TOKEN을 주면 그 토큰이 있어야만 응답한다 (Vercel·Render 모양만).
 *
 *   node --import tsx src/dev/mock-deploy.ts      (포트: FAKE_DEPLOY_PORT, 기본 4397)
 */
import { randomUUID } from "node:crypto";
import { createServer, type IncomingMessage, type Server } from "node:http";
import { fileURLToPath } from "node:url";

interface Fake {
  id: string;
  target: string;
  commitSha: string;
  branch: string | null;
  result: "ready" | "error" | "canceled";
  readyAt: number;
  startedAt: number;
}

interface FakeLog {
  target: string;
  at: number;
  level: string;
  message: string;
  deployment: string | null;
  source: "build" | "runtime";
}

export const MOCK_VERCEL_CLIENT_ID = "oac_mockclient";
export const MOCK_VERCEL_CLIENT_SECRET = "mock-vercel-secret";

export async function startMockDeploy(port = 0, opts: { token?: string; vercelRedirect?: string } = {}) {
  const vercelCodes = new Map<string, string | null>();
  const deploys: Fake[] = [];
  const logs: FakeLog[] = [];
  const sampleLogs = (d: Fake) => {
    const base = d.startedAt;
    const add = (dt: number, level: string, message: string, source: FakeLog["source"] = "runtime") =>
      logs.push({ target: d.target, at: base + dt, level, message, deployment: d.id, source });
    add(0, "info", `Cloning commit ${d.commitSha.slice(0, 7)}`, "build");
    add(5, "info", "Installing dependencies", "build");
    if (d.result === "error") return add(10, "error", "Build failed: Type error in src/refund.ts", "build");
    add(10, "info", "Build completed", "build");
    add(20, "info", "Server listening on :3000");
    add(30, "info", "POST /api/login user=hong@example.com ok");
    add(40, "warn", "slow query 1200ms: select * from orders where phone='010-1234-5678'");
    add(50, "error", "payment failed card=4111-1111-1111-1111 token=sk_live_abcdef123456 Authorization: Bearer eyJhbGciOiJIUzI1NiJ9.eyJzdWIiOiIxMjMifQ.sig12345");
    add(60, "info", "GET /health 200");
  };
  const status = (d: Fake) => (Date.now() < d.readyAt ? "building" : d.result);
  const body = (req: IncomingMessage) =>
    new Promise<any>((res) => {
      let b = "";
      req.on("data", (c) => (b += c));
      req.on("end", () => {
        try {
          res(JSON.parse(b || "{}"));
        } catch {
          res({});
        }
      });
    });
  const server: Server = createServer(async (req, res) => {
    const u = new URL(req.url ?? "/", "http://x");
    const send = (code: number, j: unknown) => res.writeHead(code, { "content-type": "application/json" }).end(JSON.stringify(j));
    const authed = !opts.token || req.headers.authorization === `Bearer ${opts.token}`;
    const of = (target: string) => deploys.filter((d) => d.target === target).sort((a, b) => b.startedAt - a.startedAt);

    if (req.method === "POST" && u.pathname === "/_mock/deploy") {
      const b = await body(req);
      if (!b.target || !b.commitSha) return send(400, { message: "target, commitSha가 필요합니다" });
      const now = Date.now();
      const d: Fake = {
        id: `dpl_${randomUUID().slice(0, 8)}`,
        target: String(b.target),
        commitSha: String(b.commitSha),
        branch: b.branch ?? null,
        result: b.result ?? "ready",
        readyAt: now + Number(b.buildMs ?? 0),
        startedAt: now,
      };
      deploys.push(d);
      sampleLogs(d);
      return send(201, { id: d.id });
    }
    if (req.method === "POST" && u.pathname === "/_mock/log") {
      const b = await body(req);
      if (!b.target || !b.message) return send(400, { message: "target, message가 필요합니다" });
      logs.push({ target: String(b.target), at: Date.now(), level: String(b.level ?? "info"), message: String(b.message), deployment: null, source: "runtime" });
      return send(201, {});
    }
    const inRange = (l: FakeLog, since: string | null, until: string | null) =>
      (!since || l.at >= new Date(since).getTime()) && (!until || l.at <= new Date(until).getTime());
    if (req.method === "GET" && u.pathname === "/logs") {
      const t = u.searchParams.get("target") ?? "";
      const lim = Number(u.searchParams.get("limit") ?? 200);
      return send(
        200,
        logs
          .filter((l) => l.target === t && inRange(l, u.searchParams.get("since"), u.searchParams.get("until")))
          .sort((a, b) => a.at - b.at)
          .slice(-lim)
          .map((l) => ({ at: new Date(l.at).toISOString(), level: l.level, message: l.message, deployment: l.deployment, source: l.source })),
      );
    }
    if (req.method === "GET" && u.pathname === "/v1/logs") {
      if (!authed) return send(401, { message: "unauthorized" });
      const t = u.searchParams.get("resource") ?? "";
      return send(200, {
        hasMore: false,
        logs: logs
          .filter((l) => l.target === t && inRange(l, u.searchParams.get("startTime"), u.searchParams.get("endTime")))
          .sort((a, b) => b.at - a.at)
          .slice(0, Number(u.searchParams.get("limit") ?? 100))
          .map((l, i) => ({
            id: `log_${i}`,
            timestamp: new Date(l.at).toISOString(),
            message: l.message,
            labels: [
              { name: "level", value: l.level },
              { name: "type", value: l.source === "build" ? "build" : "app" },
            ],
          })),
      });
    }
    const vEvents = /^\/v3\/deployments\/([^/]+)\/events$/.exec(u.pathname);
    if (req.method === "GET" && vEvents) {
      if (!authed) return send(403, { error: { code: "forbidden" } });
      const id = decodeURIComponent(vEvents[1]!);
      return send(
        200,
        logs
          .filter((l) => l.deployment === id && l.source === "build")
          .map((l) => ({ created: l.at, type: l.level === "error" ? "stderr" : "stdout", payload: { text: l.message } })),
      );
    }
    if (req.method === "GET" && u.pathname === "/deployments") {
      return send(
        200,
        of(u.searchParams.get("target") ?? "").map((d) => ({
          id: d.id,
          status: status(d),
          commitSha: d.commitSha,
          branch: d.branch,
          url: `https://${d.target}-${d.id}.fake.app`,
          startedAt: new Date(d.startedAt).toISOString(),
        })),
      );
    }
    if (req.method === "GET" && u.pathname === "/v6/deployments") {
      if (!authed) return send(403, { error: { code: "forbidden" } });
      const map = { building: "BUILDING", ready: "READY", error: "ERROR", canceled: "CANCELED" } as const;
      return send(200, {
        deployments: of(u.searchParams.get("projectId") ?? "").map((d) => ({
          uid: d.id,
          url: `${d.target}-${d.id}.vercel.app`,
          state: map[status(d)],
          created: d.startedAt,
          meta: { githubCommitSha: d.commitSha, githubCommitRef: d.branch ?? "main" },
        })),
      });
    }
    // Netlify 모양: 사이트 목록과 사이트의 배포 (production=true 면 main 의 배포만)
    if (req.method === "GET" && u.pathname === "/api/v1/sites") {
      if (!authed) return send(401, { code: 401, message: "Access Denied" });
      return send(200, [
        { id: "site-mock-web", name: "shop-web", ssl_url: "https://shop-web.netlify.app" },
        { id: "site-mock-docs", name: "shop-docs", ssl_url: "https://shop-docs.netlify.app" },
      ]);
    }
    const nf = /^\/api\/v1\/sites\/([^/]+)\/deploys$/.exec(u.pathname);
    if (req.method === "GET" && nf) {
      if (!authed) return send(401, { code: 401, message: "Access Denied" });
      const prod = u.searchParams.get("production") === "true";
      const map = { building: "building", ready: "ready", error: "error", canceled: "error" } as const;
      return send(
        200,
        of(decodeURIComponent(nf[1]!))
          .filter((d) => !prod || !d.branch || d.branch === "main")
          .map((d) => ({
            id: d.id,
            state: map[status(d)],
            error_message: status(d) === "canceled" ? "Canceled build" : status(d) === "error" ? "Build script returned non-zero exit code: 2" : null,
            commit_ref: d.commitSha,
            branch: d.branch ?? "main",
            context: !d.branch || d.branch === "main" ? "production" : "branch-deploy",
            deploy_ssl_url: `https://${d.id}--${d.target}.netlify.app`,
            created_at: new Date(d.startedAt).toISOString(),
          })),
      );
    }
    // Vercel Integration: 설치 화면 → Redirect URL로 code·teamId·configurationId (with_next=1 이면 next도)
    const install = /^\/integrations\/([^/]+)\/new$/.exec(u.pathname);
    if (req.method === "GET" && install) {
      const code = `vc_${randomUUID().slice(0, 8)}`;
      const team = u.searchParams.get("personal") === "1" ? null : "team_mock";
      vercelCodes.set(code, team);
      const back = new URL(opts.vercelRedirect ?? process.env.MOCK_VERCEL_REDIRECT ?? "http://localhost:4310/vercel/callback");
      back.searchParams.set("code", code);
      back.searchParams.set("configurationId", "icfg_mock");
      if (team) back.searchParams.set("teamId", team);
      back.searchParams.set("state", u.searchParams.get("state") ?? "");
      if (u.searchParams.get("with_next") === "1") back.searchParams.set("next", "https://vercel.com/dashboard/integrations");
      res.writeHead(302, { location: back.toString() }).end();
      return;
    }
    if (req.method === "POST" && u.pathname === "/v2/oauth/access_token") {
      let raw = "";
      for await (const c of req) raw += c;
      const f = new URLSearchParams(raw);
      if (f.get("client_id") !== MOCK_VERCEL_CLIENT_ID || f.get("client_secret") !== MOCK_VERCEL_CLIENT_SECRET) return send(400, { error: "invalid_client" });
      const code = f.get("code") ?? "";
      if (!vercelCodes.has(code)) return send(400, { error: "invalid_grant" });
      const team = vercelCodes.get(code)!;
      vercelCodes.delete(code);
      return send(200, { token_type: "Bearer", access_token: opts.token ?? "mock-token", installation_id: "icfg_mock", user_id: "u_mock", team_id: team });
    }
    const teamOne = /^\/v2\/teams\/([^/]+)$/.exec(u.pathname);
    if (req.method === "GET" && teamOne) {
      if (!authed) return send(403, { error: { code: "forbidden" } });
      return send(200, { id: decodeURIComponent(teamOne[1]!), slug: "mock-team", name: "Mock Team" });
    }
    // 키만 넣으면 고르기: 목록
    if (req.method === "GET" && u.pathname === "/targets") return send(200, [...new Set(deploys.map((d) => d.target))]);
    if (req.method === "GET" && u.pathname === "/v1/services") {
      if (!authed) return send(401, { message: "unauthorized" });
      return send(200, [
        { service: { id: "srv-mock-api", name: "Shop API", type: "web_service" }, cursor: "a" },
        { service: { id: "srv-mock-worker", name: "worker", type: "background_worker" }, cursor: "b" },
      ]);
    }
    if (req.method === "GET" && u.pathname === "/v2/teams") {
      if (!authed) return send(403, { error: { code: "forbidden" } });
      return send(200, { teams: [{ id: "team_mock", slug: "mock-team", name: "Mock Team" }] });
    }
    if (req.method === "GET" && u.pathname === "/v9/projects") {
      if (!authed) return send(403, { error: { code: "forbidden" } });
      const team = u.searchParams.get("teamId") ?? u.searchParams.get("slug");
      return send(200, { projects: team ? [{ id: "prj_mock_web", name: "shop-web", framework: "vite" }] : [] });
    }
    const svc = /^\/v1\/services\/([^/]+)$/.exec(u.pathname);
    if (req.method === "GET" && svc) {
      if (!authed) return send(401, { message: "unauthorized" });
      return send(200, { id: decodeURIComponent(svc[1]!), name: "mock", ownerId: "tea-mock" });
    }
    const render = /^\/v1\/services\/([^/]+)\/deploys$/.exec(u.pathname);
    if (req.method === "GET" && render) {
      if (!authed) return send(401, { message: "unauthorized" });
      const map = { building: "build_in_progress", ready: "live", error: "build_failed", canceled: "canceled" } as const;
      return send(
        200,
        of(decodeURIComponent(render[1]!)).map((d) => ({
          deploy: { id: d.id, status: map[status(d)], commit: { id: d.commitSha }, createdAt: new Date(d.startedAt).toISOString() },
          cursor: d.id,
        })),
      );
    }
    send(404, { message: "Not Found" });
  });
  await new Promise<void>((r) => server.listen(port, r));
  const addr = server.address();
  const url = `http://localhost:${typeof addr === "object" && addr ? addr.port : port}`;
  return {
    url,
    deploys,
    logs,
    async deploy(input: { target: string; commitSha: string; branch?: string; result?: Fake["result"]; buildMs?: number }) {
      const r = await fetch(`${url}/_mock/deploy`, { method: "POST", headers: { "content-type": "application/json" }, body: JSON.stringify(input) });
      return ((await r.json()) as { id: string }).id;
    },
    close: () => new Promise<void>((r) => server.close(() => r())),
  };
}

if (process.argv[1] && fileURLToPath(import.meta.url) === process.argv[1]) {
  const port = Number(process.env.FAKE_DEPLOY_PORT ?? 4397);
  void startMockDeploy(port, { token: process.env.MOCK_DEPLOY_TOKEN }).then((m) =>
    console.log(`가짜 배포 서버: ${m.url}  (배포 만들기: POST /_mock/deploy {target, commitSha, result, buildMs})`),
  );
}
