/**
 * 테스트·로컬 시연용 가짜 GitHub.
 * OAuth 웹 흐름의 세 지점(authorize, access_token, /user)만 흉내 낸다. 실제 GitHub 계정이나 OAuth 앱 없이
 * 로그인 전체 흐름을 자동 테스트할 수 있다.
 * - authorize?login=<아이디> 로 어느 사용자로 로그인할지 고른다 (기본 demo-lead). login=deny 면 사용자가 거부한 것으로 처리.
 * 직접 실행: MOCK_GITHUB_PORT=4999 tsx src/dev/mock-github.ts
 */
import { createHash, createVerify, generateKeyPairSync, randomBytes } from "node:crypto";
import { createServer, type Server } from "node:http";
import { pathToFileURL } from "node:url";

export const MOCK_CLIENT_ID = "mock-client";
export const MOCK_CLIENT_SECRET = "mock-secret";
export const MOCK_APP_CLIENT_ID = "mock-app-client";
export const MOCK_APP_CLIENT_SECRET = "mock-app-secret";
export const MOCK_APP_SLUG = "control-plane-mock";

/** 가짜 GitHub App 설치. demo-lead는 777(demo-org)에, stranger는 888(other-org)에 접근할 수 있다. */
export const MOCK_INSTALLATIONS = [
  {
    id: 777,
    account: "demo-org",
    users: ["demo-lead", "multi-admin"],
    repos: [
      { id: 9001, full_name: "demo-org/shop", default_branch: "main", private: true },
      { id: 9002, full_name: "demo-org/admin", default_branch: "develop", private: true },
    ],
  },
  {
    id: 888,
    account: "other-org",
    users: ["stranger"],
    repos: [{ id: 9100, full_name: "other-org/secret", default_branch: "main", private: true }],
  },
  {
    id: 999,
    account: "multi-admin",
    users: ["multi-admin"],
    repos: [{ id: 9200, full_name: "multi-admin/notes", default_branch: "main", private: false }],
  },
];

const KNOWN: Record<string, { id: number; name: string }> = {
  "demo-lead": { id: 1001, name: "김팀장" },
  "demo-dev": { id: 1002, name: "박개발" },
  "demo-planner": { id: 1003, name: "이기획" },
  newbie: { id: 1004, name: "신입사원" },
};

export function mockUser(login: string) {
  const k = KNOWN[login];
  // 모르는 아이디도 로그인할 수 있게 아이디에서 번호를 만든다.
  const id = k?.id ?? 5000 + [...login].reduce((a, c) => a + c.charCodeAt(0), 0);
  return { id, login, name: k?.name ?? null };
}

type Perms = Record<string, string>;
interface MockState {
  refs: Record<string, Record<string, string>>;
  rulesets: Record<string, { id: number; name: string; enforcement: string; rules: unknown[]; conditions: unknown; bypass_actors?: unknown[]; source_type?: string }[]>;
  /** 예전 방식의 브랜치 보호 (저장소 → 보호된 브랜치 이름들) */
  branchProtection: Record<string, string[]>;
  tokens: { token: string; installationId: number; repositoryIds?: number[]; permissions?: Perms }[];
  /** Git 데이터: 커밋 → 트리(경로 → blob), blob → 내용(base64) */
  commits: Record<string, { tree: string; parents: string[]; message: string; author?: { name: string; email: string } }>;
  trees: Record<string, Record<string, string>>;
  /** 트리별 파일 모드 (없으면 100644) */
  treeModes: Record<string, Record<string, string>>;
  /** 큰 저장소 흉내: recursive 목록을 잘라서(truncated) 준다 */
  truncateTrees: boolean;
  blobs: Record<string, string>;
  /** 환경(Environments)과 그 환경의 사용자 지정 배포 보호 규칙(앱) */
  environments: Record<string, Record<string, { id: number; rules: { id: number; appId: number }[] }>>;
  /** 배포 보호 규칙 콜백으로 받은 결정 */
  callbacks: { runId: string; body: any }[];
  /** Manifest 흐름으로 만든 App */
  createdApps: { name: string; manifest: unknown }[];
  /** App이 받은 권한 (정하면, 그보다 넓은 설치 토큰 요청은 422 — 실제 GitHub처럼) */
  granted?: Perms;
  /** Actions 비밀 (봉인을 풀어 본 값: 테스트 확인용) · 변수 · PR */
  secrets: Record<string, Record<string, string>>;
  variables: Record<string, Record<string, string>>;
  pulls: { repo: string; number: number; head: string; base: string; title: string; body?: string; state: "open" | "closed"; merged?: boolean; draft?: boolean; createdAt?: string }[];
  /** 이슈 (가져오기 시험용). pull 이 있으면 PR 이 목록에 섞여 나오는 것을 흉내 낸다 */
  issues: { repo: string; number: number; title: string; body?: string | null; state: "open" | "closed"; labels?: string[]; assignees?: string[]; pull?: boolean }[];
  /** Actions 워크플로 실행 (배포 대상 "GitHub Actions"): 저장소 → 실행들 (최신이 뒤) */
  workflowRuns: Record<string, { id: number; workflow: string; status: string; conclusion: string | null; head_sha: string; head_branch: string; created_at: string }[]>;
}

export async function startMockGithub(
  port = 0,
  opts: { appPublicKey?: string; setupUrl?: string } = {},
): Promise<{ url: string; close: () => Promise<void>; server: Server; state: MockState }> {
  const codes = new Map<string, string>();
  const manifests = new Map<string, Record<string, unknown> & { org: string | null }>();
  const state: MockState = {
    refs: { "demo-org/shop": { main: "a".repeat(40) }, "demo-org/admin": { develop: "b".repeat(40) }, "other-org/secret": { main: "c".repeat(40) } },
    rulesets: {},
    branchProtection: {},
    tokens: [],
    commits: {},
    trees: {},
    treeModes: {},
    truncateTrees: false,
    blobs: {},
    environments: {},
    callbacks: [],
    createdApps: [],
    secrets: {},
    variables: {},
    pulls: [],
    issues: [],
    workflowRuns: {},
  };
  /** 저장소 비밀 봉인용 키쌍 (진짜 sealed box) */
  const sodium = (await import("libsodium-wrappers")).default;
  await sodium.ready;
  const repoKey = sodium.crypto_box_keypair();
  const sha = () => randomBytes(20).toString("hex");
  /** blob은 실제 git처럼 내용으로 이름을 정한다 (같은 내용 = 같은 blob → 비교가 정확해진다) */
  const blobSha = (base64: string) => createHash("sha1").update(`blob:${base64}`).digest("hex");
  /** 파일 묶음으로 커밋을 만들어 등록한다 (커밋 sha를 정할 수 있다) */
  const registerCommit = (files: Record<string, string>, opts: { sha?: string; parents?: string[]; message?: string; modes?: Record<string, string> } = {}) => {
    const tree: Record<string, string> = {};
    for (const [path, text] of Object.entries(files)) {
      const content = Buffer.from(text).toString("base64");
      const b = blobSha(content);
      state.blobs[b] = content;
      tree[path] = b;
    }
    const t = sha();
    state.trees[t] = tree;
    if (opts.modes) state.treeModes[t] = { ...opts.modes };
    const c = opts.sha ?? sha();
    state.commits[c] = { tree: t, parents: opts.parents ?? [], message: opts.message ?? "init" };
    return c;
  };
  /** 커밋과 그 조상 전부 */
  const ancestors = (c: string) => {
    const seen = new Set<string>();
    const stack = [c];
    while (stack.length) {
      const x = stack.pop()!;
      if (seen.has(x) || !state.commits[x]) continue;
      seen.add(x);
      stack.push(...state.commits[x].parents);
    }
    return seen;
  };
  const mergeBase = (a: string, b: string) => {
    const A = ancestors(a);
    // b에서 거슬러 올라가며 처음 만나는 공통 조상 (테스트 규모에서는 충분)
    const queue = [b];
    const seen = new Set<string>();
    while (queue.length) {
      const x = queue.shift()!;
      if (seen.has(x)) continue;
      seen.add(x);
      if (A.has(x)) return x;
      queue.push(...(state.commits[x]?.parents ?? []));
    }
    return undefined;
  };
  const changedFiles = (from: string, to: string) => {
    const a = state.trees[state.commits[from]!.tree]!;
    const b = state.trees[state.commits[to]!.tree]!;
    return [...new Set([...Object.keys(a), ...Object.keys(b)])].filter((f) => a[f] !== b[f]).sort();
  };
  registerCommit({ "README.md": "shop\n", "docs/guide.md": "안내\n" }, { sha: "a".repeat(40) });
  registerCommit({ "README.md": "admin\n" }, { sha: "b".repeat(40) });
  registerCommit({ "SECRET.md": "x\n" }, { sha: "c".repeat(40) });
  let nextRuleset = 100;
  const send = (res: import("node:http").ServerResponse, status: number, body: unknown) => {
    res.writeHead(status, { "content-type": "application/json" }).end(JSON.stringify(body));
  };
  const readBody = async (req: import("node:http").IncomingMessage) => {
    let raw = "";
    for await (const c of req) raw += c;
    return JSON.parse(raw || "{}") as Record<string, any>;
  };
  /** App JWT 검사: 형식, 만료, (공개 키가 있으면) RS256 서명 */
  const jwtOk = (auth: string | undefined) => {
    const m = /^Bearer ([\w-]+)\.([\w-]+)\.([\w-]+)$/.exec(auth ?? "");
    if (!m) return false;
    const payload = JSON.parse(Buffer.from(m[2]!, "base64url").toString()) as { exp: number; iss: string };
    if (!payload.iss || payload.exp * 1000 < Date.now()) return false;
    if (opts.appPublicKey) {
      return createVerify("RSA-SHA256").update(`${m[1]}.${m[2]}`).verify(opts.appPublicKey, Buffer.from(m[3]!, "base64url"));
    }
    return true;
  };
  /** 설치 토큰 검사: 이 저장소에 쓸 수 있는 토큰인지, 필요한 권한이 있는지 */
  const tokenFor = (auth: string | undefined, fullName: string | null, need?: [string, "read" | "write"]) => {
    const t = state.tokens.find((x) => `Bearer ${x.token}` === auth);
    if (!t) return { error: 401 as const };
    const inst = MOCK_INSTALLATIONS.find((i) => i.id === t.installationId)!;
    if (fullName) {
      const repo = inst.repos.find((r) => r.full_name === fullName);
      if (!repo || (t.repositoryIds && !t.repositoryIds.includes(repo.id))) return { error: 404 as const };
    }
    if (need && t.permissions) {
      const have = t.permissions[need[0]];
      if (!have || (need[1] === "write" && have !== "write")) return { error: 403 as const };
    }
    return { t, inst };
  };
  const lookedUp = new Map<number, string>();
  /** 한 단계 목록에서 내준 폴더 번호 → (트리, 경로 앞부분) */
  const subtrees = new Map<string, { tree: string; prefix: string }>();
  const server = createServer(async (req, res) => {
    const u = new URL(req.url ?? "/", "http://x");
    const auth = req.headers.authorization;
    // ── GitHub App ──
    if (req.method === "GET" && /^\/apps\/[^/]+\/installations\/new$/.test(u.pathname)) {
      // 설치 화면: 사용자가 설치를 마치고 App의 Setup URL로 돌아가는 것을 흉내 낸다.
      const login = u.searchParams.get("login") || "demo-lead";
      const inst = MOCK_INSTALLATIONS.find((i) => i.users.includes(login)) ?? MOCK_INSTALLATIONS[0]!;
      const code = randomBytes(8).toString("hex");
      codes.set(code, login);
      const back = new URL(opts.setupUrl ?? process.env.MOCK_APP_SETUP_URL ?? "http://localhost:4000/github/setup");
      back.searchParams.set("installation_id", u.searchParams.get("installation_id") ?? String(inst.id));
      back.searchParams.set("setup_action", "install");
      back.searchParams.set("state", u.searchParams.get("state") ?? "");
      if (u.searchParams.get("no_code") !== "1") back.searchParams.set("code", code);
      res.writeHead(302, { location: back.toString() }).end();
      return;
    }
    const instMatch = /^\/app\/installations\/(\d+)(\/access_tokens)?$/.exec(u.pathname);
    if (instMatch) {
      if (!jwtOk(auth)) return send(res, 401, { message: "A JSON web token could not be decoded" });
      const inst = MOCK_INSTALLATIONS.find((i) => i.id === Number(instMatch[1]));
      if (!inst) return send(res, 404, { message: "Not Found" });
      if (!instMatch[2]) return send(res, 200, { id: inst.id, account: { login: inst.account } });
      const body = await readBody(req);
      if (state.granted && body.permissions) {
        const level = (x?: string) => (x === "write" ? 2 : x === "read" ? 1 : 0);
        const over = Object.entries(body.permissions as Perms).filter(([k, v]) => level(state.granted![k]) < level(v));
        if (over.length) return send(res, 422, { message: "The permissions requested are not granted to this installation." });
      }
      const token = `ghs_${inst.id}_${randomBytes(6).toString("hex")}`;
      state.tokens.push({ token, installationId: inst.id, repositoryIds: body.repository_ids, permissions: body.permissions });
      return send(res, 201, { token, expires_at: new Date(Date.now() + 3600_000).toISOString(), permissions: body.permissions });
    }
    const byId = /^\/repositories\/(\d+)$/.exec(u.pathname);
    if (req.method === "GET" && byId) {
      const t = state.tokens.find((x) => `Bearer ${x.token}` === auth);
      if (!t) return send(res, 401, { message: "Bad credentials" });
      const repo = MOCK_INSTALLATIONS.find((i) => i.id === t.installationId)?.repos.find((r) => r.id === Number(byId[1]));
      return repo ? send(res, 200, repo) : send(res, 404, { message: "Not Found" });
    }
    if (req.method === "GET" && u.pathname === "/installation/repositories") {
      const r = tokenFor(auth, null);
      if (r.error) return send(res, r.error, { message: "Bad credentials" });
      const repos = r.inst.repos.filter((x) => !r.t.repositoryIds || r.t.repositoryIds.includes(x.id));
      return send(res, 200, { total_count: repos.length, repositories: repos });
    }
    if (req.method === "GET" && u.pathname === "/user/installations") {
      const m = /^Bearer tok-(.+)$/.exec(auth ?? "");
      if (!m) return send(res, 401, { message: "Bad credentials" });
      const mine = MOCK_INSTALLATIONS.filter((i) => i.users.includes(m[1]!)).map((i) => ({ id: i.id, account: { login: i.account } }));
      return send(res, 200, { total_count: mine.length, installations: mine });
    }
    // ── 파일(contents) · PR · Actions 비밀·변수 (DB 파이프라인 원클릭 설치) ──
    const contents = /^\/repos\/([^/]+\/[^/]+)\/contents\/(.+)$/.exec(u.pathname);
    if (contents) {
      const [, fullName, rawPath] = contents as unknown as [string, string, string];
      const path = decodeURIComponent(rawPath);
      const write = req.method === "PUT";
      const r = tokenFor(auth, fullName, ["contents", write ? "write" : "read"]);
      if (r.error) return send(res, r.error, { message: "Resource not accessible by integration" });
      if (write && path.startsWith(".github/workflows/") && r.t.permissions && r.t.permissions.workflows !== "write")
        return send(res, 403, { message: "refusing to allow a GitHub App to create or update workflow without `workflows` permission" });
      const body = write ? await readBody(req) : {};
      const branch = write ? String(body.branch) : (u.searchParams.get("ref") ?? "main");
      const head = state.refs[fullName]?.[branch];
      if (!head) return send(res, 404, { message: "No commit found for the ref" });
      const tree = state.trees[state.commits[head]!.tree]!;
      if (!write) {
        const b = tree[path];
        if (!b) return send(res, 404, { message: "Not Found" });
        return send(res, 200, { sha: b, content: state.blobs[b], encoding: "base64" });
      }
      if (tree[path] && body.sha !== tree[path]) return send(res, 409, { message: "sha does not match" });
      const files: Record<string, string> = {};
      for (const [p, b] of Object.entries(tree)) files[p] = Buffer.from(state.blobs[b]!, "base64").toString();
      files[path] = Buffer.from(String(body.content), "base64").toString();
      const c = registerCommit(files, { parents: [head], message: String(body.message) });
      state.refs[fullName]![branch] = c;
      return send(res, tree[path] ? 200 : 201, { commit: { sha: c } });
    }
    const pulls = /^\/repos\/([^/]+\/[^/]+)\/pulls$/.exec(u.pathname);
    if (pulls) {
      const fullName = pulls[1]!;
      const r = tokenFor(auth, fullName, ["pull_requests", req.method === "POST" ? "write" : "read"]);
      if (r.error) return send(res, r.error, { message: "Resource not accessible by integration" });
      const view = (p: MockState["pulls"][number]) => ({
        number: p.number,
        html_url: `https://github.com/${fullName}/pull/${p.number}`,
        title: p.title,
        state: p.state,
        draft: !!p.draft,
        merged_at: p.merged ? (p.createdAt ?? new Date().toISOString()) : null,
        merge_commit_sha: p.merged ? "m".repeat(40) : null,
        created_at: p.createdAt ?? new Date().toISOString(),
        head: { ref: p.head },
      });
      if (req.method === "GET") {
        const head = (u.searchParams.get("head") ?? "").split(":").pop();
        const want = u.searchParams.get("state") ?? "open";
        return send(res, 200, state.pulls.filter((p) => p.repo === fullName && (want === "all" || p.state === want) && (!head || p.head === head)).map(view));
      }
      const body = await readBody(req);
      if (!state.refs[fullName]?.[body.head]) return send(res, 422, { message: "Validation Failed: head" });
      const p = { repo: fullName, number: 100 + state.pulls.length, head: String(body.head), base: String(body.base), title: String(body.title), body: String(body.body ?? ""), state: "open" as const };
      state.pulls.push(p);
      return send(res, 201, view(p));
    }
    // 이슈 목록: 실제 GitHub 처럼 PR 도 섞여 나오고, 한 쪽에 per_page 개씩
    const issues = req.method === "GET" ? /^\/repos\/([^/]+\/[^/]+)\/issues$/.exec(u.pathname) : null;
    if (issues) {
      const fullName = issues[1]!;
      const r = tokenFor(auth, fullName, ["issues", "read"]);
      if (r.error) return send(res, r.error, { message: "Resource not accessible by integration" });
      const want = u.searchParams.get("state") ?? "open";
      const per = Number(u.searchParams.get("per_page") ?? 30);
      const page = Number(u.searchParams.get("page") ?? 1);
      const all = state.issues.filter((i) => i.repo === fullName && (want === "all" || i.state === want)).sort((a, b) => b.number - a.number);
      return send(
        res,
        200,
        all.slice((page - 1) * per, page * per).map((i) => ({
          number: i.number,
          title: i.title,
          body: i.body ?? null,
          state: i.state,
          html_url: `https://github.com/${fullName}/${i.pull ? "pull" : "issues"}/${i.number}`,
          labels: (i.labels ?? []).map((name) => ({ name })),
          assignees: (i.assignees ?? []).map((login) => ({ login })),
          ...(i.pull ? { pull_request: { url: "x" } } : {}),
        })),
      );
    }
    // 테스트 전용: 워크플로 실행을 하나 만든다 (conclusion 이 없으면 아직 도는 중)
    if (req.method === "POST" && u.pathname === "/_mock/workflow-run") {
      const b = await readBody(req);
      const runs = (state.workflowRuns[b.fullName] ??= []);
      const run = {
        id: 5000 + Object.values(state.workflowRuns).flat().length,
        workflow: String(b.workflow),
        status: b.conclusion ? "completed" : String(b.status ?? "in_progress"),
        conclusion: b.conclusion ?? null,
        head_sha: String(b.sha),
        head_branch: String(b.branch ?? "main"),
        created_at: new Date(Date.now() + runs.length).toISOString(),
      };
      runs.push(run);
      return send(res, 201, run);
    }
    const wf = /^\/repos\/([^/]+\/[^/]+)\/actions\/workflows(?:\/([^/]+)\/runs)?$/.exec(u.pathname);
    if (wf && req.method === "GET") {
      const fullName = wf[1]!;
      const r = tokenFor(auth, fullName, ["actions", "read"]);
      if (r.error) return send(res, r.error, { message: "Resource not accessible by integration" });
      const runs = state.workflowRuns[fullName] ?? [];
      // 기본 브랜치의 .github/workflows 파일과 실행이 있는 워크플로
      const main = state.refs[fullName]?.main;
      const files = main && state.commits[main] ? Object.keys(state.trees[state.commits[main]!.tree] ?? {}).filter((p) => /^\.github\/workflows\/[^/]+\.ya?ml$/.test(p)) : [];
      const paths = [...new Set([...files, ...runs.map((x) => `.github/workflows/${x.workflow}`)])].sort();
      if (!wf[2]) {
        return send(res, 200, { total_count: paths.length, workflows: paths.map((p, i) => ({ id: 700 + i, name: p.split("/").pop()!.replace(/\.ya?ml$/, ""), path: p, state: "active" })) });
      }
      const file = decodeURIComponent(wf[2]);
      const branch = u.searchParams.get("branch");
      if (!paths.includes(`.github/workflows/${file}`)) return send(res, 404, { message: "Not Found" });
      const list = runs.filter((x) => x.workflow === file && (!branch || x.head_branch === branch)).slice().reverse().slice(0, Number(u.searchParams.get("per_page") ?? 30));
      return send(res, 200, {
        total_count: list.length,
        workflow_runs: list.map((x) => ({ ...x, html_url: `https://github.com/${fullName}/actions/runs/${x.id}`, run_started_at: x.created_at, path: `.github/workflows/${x.workflow}` })),
      });
    }
    const secretKey = /^\/repos\/([^/]+\/[^/]+)\/actions\/secrets(\/public-key|\/([^/]+))?$/.exec(u.pathname);
    if (secretKey) {
      const fullName = secretKey[1]!;
      const write = req.method === "PUT";
      const r = tokenFor(auth, fullName, ["secrets", write ? "write" : "read"]);
      if (r.error) return send(res, r.error, { message: "Resource not accessible by integration" });
      if (secretKey[2] === "/public-key") return send(res, 200, { key_id: "mock-key-1", key: sodium.to_base64(repoKey.publicKey, sodium.base64_variants.ORIGINAL) });
      if (!secretKey[3]) return send(res, 200, { total_count: 0, secrets: Object.keys(state.secrets[fullName] ?? {}).map((name) => ({ name })) });
      const body = await readBody(req);
      if (body.key_id !== "mock-key-1") return send(res, 422, { message: "bad key_id" });
      const plain = sodium.crypto_box_seal_open(sodium.from_base64(String(body.encrypted_value), sodium.base64_variants.ORIGINAL), repoKey.publicKey, repoKey.privateKey);
      (state.secrets[fullName] ??= {})[decodeURIComponent(secretKey[3])] = sodium.to_string(plain);
      return send(res, 201, {});
    }
    const vars = /^\/repos\/([^/]+\/[^/]+)\/actions\/variables(?:\/([^/]+))?$/.exec(u.pathname);
    if (vars) {
      const fullName = vars[1]!;
      const write = req.method !== "GET";
      const r = tokenFor(auth, fullName, ["actions_variables", write ? "write" : "read"]);
      if (r.error) return send(res, r.error, { message: "Resource not accessible by integration" });
      const mine = (state.variables[fullName] ??= {});
      const name = vars[2] ? decodeURIComponent(vars[2]) : null;
      if (req.method === "GET") return send(res, 200, { total_count: 0, variables: Object.entries(mine).map(([n, value]) => ({ name: n, value })) });
      if (req.method === "DELETE") {
        if (!name || !(name in mine)) return send(res, 404, { message: "Not Found" });
        delete mine[name];
        return res.writeHead(204).end();
      }
      const body = await readBody(req);
      if (req.method === "PATCH") {
        if (!name || !(name in mine)) return send(res, 404, { message: "Not Found" });
        mine[name] = String(body.value);
        return res.writeHead(204).end();
      }
      if (body.name in mine) return send(res, 409, { message: "Already exists" });
      mine[String(body.name)] = String(body.value);
      return send(res, 201, {});
    }
    // ── Git Data API (커밋·트리·blob, 브랜치 이동) ──
    const gitData = /^\/repos\/([^/]+\/[^/]+)\/git\/(commits|trees|blobs)(?:\/([0-9a-f]{40}))?$/.exec(u.pathname);
    if (gitData) {
      const [, fullName, kind, id] = gitData as unknown as [string, string, string, string | undefined];
      const write = req.method === "POST";
      const r = tokenFor(auth, fullName, ["contents", write ? "write" : "read"]);
      if (r.error) return send(res, r.error, { message: "Resource not accessible by integration" });
      if (!write) {
        if (kind === "commits" && id && state.commits[id]) {
          const c = state.commits[id];
          return send(res, 200, { sha: id, tree: { sha: c.tree }, parents: c.parents.map((p) => ({ sha: p })), message: c.message });
        }
        if (kind === "trees" && id && (state.trees[id] || subtrees.has(id))) {
          const at = subtrees.get(id) ?? { tree: id, prefix: "" };
          const flat = state.trees[at.tree]!;
          const modeOf = (path: string) => state.treeModes[at.tree]?.[path] ?? "100644";
          if (u.searchParams.get("recursive") === "1" && !at.prefix) {
            // 실제 GitHub 처럼 폴더(tree)도 함께 준다
            const folders = new Set(Object.keys(flat).flatMap((path) => path.split("/").slice(0, -1).map((_, i, a) => a.slice(0, i + 1).join("/"))));
            const tree = [
              ...[...folders].sort().map((path) => ({ path, mode: "040000", type: "tree", sha: createHash("sha1").update(`${at.tree}:${path}/`).digest("hex") })),
              ...Object.entries(flat).map(([path, s]) => ({ path, mode: modeOf(path), type: "blob", sha: s })),
            ];
            return send(res, 200, { sha: id, tree: state.truncateTrees ? tree.filter((e) => e.type === "blob").slice(0, 1) : tree, truncated: state.truncateTrees });
          }
          // 한 단계만: 바로 아래 파일과 폴더(폴더는 가짜 트리 번호)
          const seen = new Map<string, { path: string; mode: string; type: string; sha: string }>();
          for (const [path, s] of Object.entries(flat)) {
            if (!path.startsWith(at.prefix)) continue;
            const rest = path.slice(at.prefix.length);
            const cut = rest.indexOf("/");
            if (cut < 0) seen.set(rest, { path: rest, mode: modeOf(path), type: "blob", sha: s });
            else {
              const name = rest.slice(0, cut);
              const sub = createHash("sha1").update(`${at.tree}:${at.prefix}${name}/`).digest("hex");
              subtrees.set(sub, { tree: at.tree, prefix: `${at.prefix}${name}/` });
              seen.set(name, { path: name, mode: "040000", type: "tree", sha: sub });
            }
          }
          return send(res, 200, { sha: id, tree: [...seen.values()], truncated: false });
        }
        if (kind === "blobs" && id && state.blobs[id] !== undefined) {
          return send(res, 200, { sha: id, content: state.blobs[id], encoding: "base64" });
        }
        return send(res, 404, { message: "Not Found" });
      }
      const body = await readBody(req);
      if (kind === "blobs") {
        const content = body.encoding === "base64" ? body.content : Buffer.from(String(body.content)).toString("base64");
        const b = blobSha(content);
        state.blobs[b] = content;
        return send(res, 201, { sha: b });
      }
      if (kind === "trees") {
        const base = body.base_tree ? state.trees[body.base_tree] : {};
        if (!base) return send(res, 422, { message: "base_tree not found" });
        const tree = { ...base };
        const modes = { ...(body.base_tree ? state.treeModes[body.base_tree] : {}) };
        for (const e of body.tree as { path: string; sha: string | null; mode?: string }[]) {
          if (e.sha === null) {
            delete tree[e.path];
            delete modes[e.path];
          } else {
            if (state.blobs[e.sha] === undefined) return send(res, 422, { message: `blob ${e.sha} not found` });
            tree[e.path] = e.sha;
            modes[e.path] = e.mode ?? "100644";
          }
        }
        const t = sha();
        state.trees[t] = tree;
        state.treeModes[t] = modes;
        return send(res, 201, { sha: t });
      }
      if (!state.trees[body.tree]) return send(res, 422, { message: "tree not found" });
      const c = sha();
      state.commits[c] = { tree: body.tree, parents: body.parents, message: body.message, author: body.author };
      return send(res, 201, { sha: c, tree: { sha: body.tree } });
    }
    const moveRef = /^\/repos\/([^/]+\/[^/]+)\/git\/refs\/heads\/(.+)$/.exec(u.pathname);
    if (moveRef && req.method === "PATCH") {
      const r = tokenFor(auth, moveRef[1]!, ["contents", "write"]);
      if (r.error) return send(res, r.error, { message: "Resource not accessible by integration" });
      const body = await readBody(req);
      const refs = state.refs[moveRef[1]!] ?? {};
      const name = decodeURIComponent(moveRef[2]!);
      const cur = refs[name];
      if (!cur) return send(res, 422, { message: "Reference does not exist" });
      // force가 아니면 앞으로 감기(fast-forward)만 허용한다. 실제 GitHub과 같다.
      if (!body.force && !(state.commits[body.sha]?.parents ?? []).includes(cur)) {
        return send(res, 422, { message: "Update is not a fast forward" });
      }
      refs[name] = body.sha;
      return send(res, 200, { ref: `refs/heads/${name}`, object: { sha: body.sha } });
    }
    // ── 환경(Environments)과 사용자 지정 배포 보호 규칙 ──
    const envMatch = /^\/repos\/([^/]+\/[^/]+)\/environments\/([^/]+)(\/deployment_protection_rules)?$/.exec(u.pathname);
    if (envMatch) {
      const fullName = envMatch[1]!;
      const name = decodeURIComponent(envMatch[2]!);
      const write = req.method !== "GET";
      const r = tokenFor(auth, fullName, ["administration", write ? "write" : "read"]);
      if (r.error) return send(res, r.error, { message: "Resource not accessible by integration" });
      const envs = (state.environments[fullName] ??= {});
      if (!envMatch[3]) {
        if (req.method === "PUT") envs[name] ??= { id: Math.floor(Math.random() * 1e6), rules: [] };
        const e = envs[name];
        if (!e) return send(res, 404, { message: "Not Found" });
        return send(res, 200, { id: e.id, name, protection_rules: e.rules.map((x) => ({ id: x.id, type: "custom" })) });
      }
      const e = envs[name];
      if (!e) return send(res, 404, { message: "Not Found" });
      if (req.method === "GET") {
        return send(res, 200, {
          total_count: e.rules.length,
          custom_deployment_protection_rules: e.rules.map((x) => ({ id: x.id, enabled: true, app: { id: x.appId, slug: MOCK_APP_SLUG } })),
        });
      }
      const body = await readBody(req);
      if (e.rules.some((x) => x.appId === Number(body.integration_id))) return send(res, 422, { message: "already exists" });
      const rule = { id: Math.floor(Math.random() * 1e6), appId: Number(body.integration_id) };
      e.rules.push(rule);
      return send(res, 201, { id: rule.id, enabled: true, app: { id: rule.appId, slug: MOCK_APP_SLUG } });
    }
    const cb = /^\/repos\/([^/]+\/[^/]+)\/actions\/runs\/(\d+)\/deployment_protection_rule$/.exec(u.pathname);
    if (cb && req.method === "POST") {
      const r = tokenFor(auth, cb[1]!, ["deployments", "write"]);
      if (r.error) return send(res, r.error, { message: "Resource not accessible by integration" });
      const body = await readBody(req);
      if (state.callbacks.some((c) => c.runId === cb[2] && c.body.environment_name === body.environment_name)) {
        return send(res, 422, { message: "already reviewed" });
      }
      state.callbacks.push({ runId: cb[2]!, body });
      return void res.writeHead(204).end();
    }
    // ── 브랜치 비교(compare)와 합치기(merges) ──
    const compare = /^\/repos\/([^/]+\/[^/]+)\/compare\/(.+)\.\.\.(.+)$/.exec(u.pathname);
    if (compare && req.method === "GET") {
      const r = tokenFor(auth, compare[1]!, ["contents", "read"]);
      if (r.error) return send(res, r.error, { message: "denied" });
      const resolve = (x: string) => state.refs[compare[1]!]?.[decodeURIComponent(x)] ?? (state.commits[x] ? x : undefined);
      const base = resolve(compare[2]!);
      const head = resolve(compare[3]!);
      if (!base || !head) return send(res, 404, { message: "Not Found" });
      const mb = mergeBase(base, head);
      if (!mb) return send(res, 404, { message: "No common ancestor" });
      const files = changedFiles(mb, head).map((filename) => ({ filename, status: "modified" }));
      const aheadBy = ancestors(head).size - ancestors(mb).size;
      const behindBy = ancestors(base).size - ancestors(mb).size;
      const status = aheadBy && behindBy ? "diverged" : aheadBy ? "ahead" : behindBy ? "behind" : "identical";
      return send(res, 200, { status, ahead_by: aheadBy, behind_by: behindBy, merge_base_commit: { sha: mb }, files });
    }
    const merges = /^\/repos\/([^/]+\/[^/]+)\/merges$/.exec(u.pathname);
    if (merges && req.method === "POST") {
      const r = tokenFor(auth, merges[1]!, ["contents", "write"]);
      if (r.error) return send(res, r.error, { message: "Resource not accessible by integration" });
      const body = await readBody(req);
      const refs = state.refs[merges[1]!] ?? {};
      const base = refs[body.base];
      const head = refs[body.head] ?? (state.commits[body.head] ? body.head : undefined);
      if (!base || !head) return send(res, 404, { message: "Base or head does not exist" });
      if (ancestors(base).has(head)) return void res.writeHead(204).end();
      const mb = mergeBase(base, head)!;
      const baseTree = state.trees[state.commits[base]!.tree]!;
      const headTree = state.trees[state.commits[head]!.tree]!;
      const ours = changedFiles(mb, base);
      const theirs = changedFiles(mb, head);
      const conflicts = theirs.filter((f) => ours.includes(f) && baseTree[f] !== headTree[f]);
      if (conflicts.length) return send(res, 409, { message: "Merge conflict" });
      const tree: Record<string, string> = { ...baseTree };
      for (const f of theirs) {
        if (headTree[f] === undefined) delete tree[f];
        else tree[f] = headTree[f]!;
      }
      const t = sha();
      state.trees[t] = tree;
      const c = sha();
      state.commits[c] = { tree: t, parents: [base, head], message: body.commit_message ?? `Merge ${body.head} into ${body.base}` };
      refs[body.base] = c;
      return send(res, 201, { sha: c, commit: { tree: { sha: t } } });
    }
    // 테스트 전용: 실제 git 저장소의 커밋을 가짜 GitHub에 등록하고 브랜치를 그 커밋으로 맞춘다.
    if (req.method === "POST" && u.pathname === "/_mock/commit") {
      const body = await readBody(req);
      const c = registerCommit(body.files, { sha: body.sha, parents: body.parents ?? [], modes: body.modes });
      if (body.branch) (state.refs[body.fullName] ??= {})[body.branch] = c;
      return send(res, 201, { sha: c });
    }
    // 예전 방식 브랜치 보호: 없으면 404 "Branch not protected"
    const bp = req.method === "GET" ? /^\/repos\/([^/]+\/[^/]+)\/branches\/([^/]+)\/protection$/.exec(u.pathname) : null;
    if (bp) {
      const r = tokenFor(auth, bp[1]!, ["administration", "read"]);
      if (r.error) return send(res, r.error, { message: "Resource not accessible by integration" });
      const on = state.branchProtection[bp[1]!]?.includes(decodeURIComponent(bp[2]!));
      return on ? send(res, 200, { url: u.pathname, required_pull_request_reviews: { required_approving_review_count: 1 } }) : send(res, 404, { message: "Branch not protected" });
    }
    const repoMatch = /^\/repos\/([^/]+\/[^/]+)\/(git\/ref\/heads\/(.+)|git\/refs|rulesets(?:\/(\d+))?)$/.exec(u.pathname);
    if (repoMatch) {
      const fullName = repoMatch[1]!;
      if (req.method === "GET" && repoMatch[3]) {
        const r = tokenFor(auth, fullName, ["contents", "read"]);
        if (r.error) return send(res, r.error, { message: "denied" });
        const sha = state.refs[fullName]?.[decodeURIComponent(repoMatch[3])];
        return sha ? send(res, 200, { ref: `refs/heads/${repoMatch[3]}`, object: { sha } }) : send(res, 404, { message: "Not Found" });
      }
      if (req.method === "POST" && repoMatch[2] === "git/refs") {
        const r = tokenFor(auth, fullName, ["contents", "write"]);
        if (r.error) return send(res, r.error, { message: "Resource not accessible by integration" });
        const body = await readBody(req);
        const name = String(body.ref).replace(/^refs\/heads\//, "");
        const refs = (state.refs[fullName] ??= {});
        if (refs[name]) return send(res, 422, { message: "Reference already exists" });
        refs[name] = body.sha;
        return send(res, 201, { ref: body.ref, object: { sha: body.sha } });
      }
      if (repoMatch[2]!.startsWith("rulesets")) {
        const write = req.method === "POST" || req.method === "PUT";
        const r = tokenFor(auth, fullName, ["administration", write ? "write" : "read"]);
        if (r.error) return send(res, r.error, { message: "Resource not accessible by integration" });
        const list = (state.rulesets[fullName] ??= []);
        if (req.method === "POST") {
          const body = await readBody(req);
          const rs = { id: nextRuleset++, name: body.name, enforcement: body.enforcement, rules: body.rules, conditions: body.conditions, bypass_actors: body.bypass_actors ?? [] };
          list.push(rs);
          return send(res, 201, rs);
        }
        if (req.method === "PUT") {
          const rs = list.find((x) => x.id === Number(repoMatch[4]));
          if (!rs) return send(res, 404, { message: "Not Found" });
          const body = await readBody(req);
          Object.assign(rs, { name: body.name, enforcement: body.enforcement, rules: body.rules, conditions: body.conditions, bypass_actors: body.bypass_actors ?? [] });
          return send(res, 200, rs);
        }
        if (!repoMatch[4]) return send(res, 200, list.map((x) => ({ id: x.id, name: x.name, target: "branch", enforcement: x.enforcement, source_type: x.source_type ?? "Repository" })));
        const rs = list.find((x) => x.id === Number(repoMatch[4]));
        return rs ? send(res, 200, rs) : send(res, 404, { message: "Not Found" });
      }
    }
    // GitHub App Manifest 흐름: 브라우저가 manifest를 폼으로 보내면 (사람이 "Create" 누른 것으로 치고) redirect_url?code&state 로 돌려보낸다
    if (req.method === "POST" && /^\/(organizations\/[^/]+\/)?settings\/apps\/new$/.test(u.pathname)) {
      let raw = "";
      for await (const c of req) raw += c;
      const form = new URLSearchParams(raw);
      const manifest = JSON.parse(form.get("manifest") ?? "{}") as { redirect_url?: string; name?: string };
      if (!manifest.redirect_url) return send(res, 400, { message: "manifest.redirect_url이 필요합니다" });
      const code = randomBytes(8).toString("hex");
      manifests.set(code, { ...manifest, org: /^\/organizations\/([^/]+)/.exec(u.pathname)?.[1] ?? null });
      const back = new URL(manifest.redirect_url);
      back.searchParams.set("code", code);
      back.searchParams.set("state", u.searchParams.get("state") ?? "");
      res.writeHead(302, { location: back.toString() }).end();
      return;
    }
    const conv = /^\/app-manifests\/([^/]+)\/conversions$/.exec(u.pathname);
    if (req.method === "POST" && conv) {
      const m = manifests.get(conv[1]!);
      if (!m) return send(res, 404, { message: "Not Found" });
      manifests.delete(conv[1]!);
      // 새 App의 키 쌍: 이후 App JWT를 이 공개 키로 검증한다
      const { publicKey, privateKey } = generateKeyPairSync("rsa", { modulusLength: 2048 });
      opts.appPublicKey = publicKey.export({ type: "spki", format: "pem" }).toString();
      state.createdApps.push({ name: String(m.name), manifest: m });
      return send(res, 201, {
        id: 12345,
        slug: MOCK_APP_SLUG,
        name: m.name,
        client_id: MOCK_APP_CLIENT_ID,
        client_secret: MOCK_APP_CLIENT_SECRET,
        webhook_secret: "mock-webhook-secret",
        pem: privateKey.export({ type: "pkcs8", format: "pem" }).toString(),
        html_url: `https://github.com/apps/${MOCK_APP_SLUG}`,
        owner: { login: m.org ?? "demo-lead" },
      });
    }
    if (req.method === "GET" && u.pathname === "/_mock/state") return send(res, 200, state);
    if (req.method === "GET" && u.pathname === "/login/oauth/authorize") {
      // GitHub App 사용자 인증(client_id가 App 것)은 redirect_uri 없이 App의 Callback URL로 돌아간다.
      const isApp = u.searchParams.get("client_id") === MOCK_APP_CLIENT_ID;
      const redirect = new URL(
        u.searchParams.get("redirect_uri") ?? (isApp ? (opts.setupUrl ?? process.env.MOCK_APP_SETUP_URL ?? "http://localhost:4000/github/setup") : ""),
      );
      redirect.searchParams.set("state", u.searchParams.get("state") ?? "");
      const login = u.searchParams.get("login") || "demo-lead";
      if (u.searchParams.get("client_id") !== MOCK_CLIENT_ID && !isApp) {
        res.writeHead(400).end("bad client_id");
        return;
      }
      if (login === "deny") {
        redirect.searchParams.set("error", "access_denied");
        redirect.searchParams.set("error_description", "사용자가 권한 요청을 거부했습니다");
      } else {
        const code = randomBytes(8).toString("hex");
        codes.set(code, login);
        redirect.searchParams.set("code", code);
      }
      res.writeHead(302, { location: redirect.toString() }).end();
      return;
    }
    if (req.method === "POST" && u.pathname === "/login/oauth/access_token") {
      let raw = "";
      for await (const c of req) raw += c;
      const body = JSON.parse(raw || "{}") as { client_id?: string; client_secret?: string; code?: string };
      const login = body.code ? codes.get(body.code) : undefined;
      res.setHeader("content-type", "application/json");
      const okClient =
        (body.client_id === MOCK_CLIENT_ID && body.client_secret === MOCK_CLIENT_SECRET) ||
        (body.client_id === MOCK_APP_CLIENT_ID && body.client_secret === MOCK_APP_CLIENT_SECRET);
      if (!okClient || !login) {
        res.end(JSON.stringify({ error: "bad_verification_code", error_description: "코드가 올바르지 않습니다" }));
        return;
      }
      codes.delete(body.code!); // 코드는 한 번만 쓸 수 있다 (실제 GitHub과 같게)
      res.end(JSON.stringify({ access_token: `tok-${login}`, token_type: "bearer", scope: "read:user" }));
      return;
    }
    // 사용자 찾기 (보호 규칙 예외). "no-such-user" 는 없는 사용자
    const userMatch = /^\/(users\/([^/]+)|user\/(\d+))$/.exec(u.pathname);
    if (req.method === "GET" && userMatch) {
      // 진짜 GitHub 처럼 /users/:login 은 토큰 없이도 읽힌다 (멤버 초대 때 아이디 확인)
      if (!userMatch[2] && !state.tokens.some((x) => `Bearer ${x.token}` === auth)) return send(res, 401, { message: "Bad credentials" });
      if (userMatch[2]) {
        const login = decodeURIComponent(userMatch[2]);
        if (login === "no-such-user") return send(res, 404, { message: "Not Found" });
        const user = mockUser(login);
        lookedUp.set(user.id, user.login);
        return send(res, 200, user);
      }
      const login = lookedUp.get(Number(userMatch[3]));
      return login ? send(res, 200, mockUser(login)) : send(res, 404, { message: "Not Found" });
    }
    if (req.method === "GET" && u.pathname === "/user") {
      const m = /^Bearer tok-(.+)$/.exec(req.headers.authorization ?? "");
      if (!m) {
        res.writeHead(401).end(JSON.stringify({ message: "Bad credentials" }));
        return;
      }
      res.setHeader("content-type", "application/json");
      res.end(JSON.stringify(mockUser(m[1]!)));
      return;
    }
    if (u.pathname === "/health") {
      res.end("ok");
      return;
    }
    res.writeHead(404).end();
  });
  await new Promise<void>((r) => server.listen(port, process.env.MOCK_GITHUB_HOST ?? "127.0.0.1", r));
  const addr = server.address() as { port: number };
  return { url: `http://127.0.0.1:${addr.port}`, server, state, close: () => new Promise((r) => server.close(() => r())) };
}

if (import.meta.url === pathToFileURL(process.argv[1] ?? "").href) {
  const m = await startMockGithub(Number(process.env.MOCK_GITHUB_PORT ?? 4999), {
    appPublicKey: process.env.MOCK_APP_PUBLIC_KEY?.replace(/\\n/g, "\n"),
  });
  console.log(`가짜 GitHub: ${m.url}`);
}
