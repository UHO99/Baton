/**
 * GitHub 모드 데모 서버 (가짜 GitHub). 실제 GitHub 등록 없이 "작업 시작 → 제출 → 검토" 흐름을 손으로 해 볼 수 있다.
 *  - 가짜 GitHub :4398, API(GitHub 모드, 메모리 DB) :4320, 웹 :5176
 *  - 팀장이 저장소를 연결하고, 기획자(demo-planner)에게 draft 브랜치가 있는 티켓 2개를 맡겨 둔다
 *  - .demo/cplane-demo.mjs: 데모 서버용 cplane (로그인·작업 폴더를 평소 것과 분리, git 주소는 로컬 저장소로)
 *  - Herdr 앱 mod 설정을 데모로 바꾸고, 끝낼 때(Ctrl+C) 원래대로 돌린다
 * 사용: node scripts/demo-github.mjs [--check]   (--check: 준비 후 작업 시작 계획만 확인하고 끝낸다)
 */
import { execFileSync, spawn } from "node:child_process";
import { generateKeyPairSync } from "node:crypto";
import { existsSync, mkdirSync, readdirSync, readFileSync, rmSync, writeFileSync } from "node:fs";
import { homedir } from "node:os";
import { dirname, join, resolve } from "node:path";
import { fileURLToPath } from "node:url";
import { mirrorAccepted } from "./demo-mirror.mjs";

const root = resolve(dirname(fileURLToPath(import.meta.url)), "..");
const GH_PORT = 4398, API_PORT = 4320, WEB_PORT = 5176;
const GH = `http://127.0.0.1:${GH_PORT}`, API = `http://localhost:${API_PORT}`, WEB = `http://localhost:${WEB_PORT}`;
// 실행마다 새 폴더 (예전 실행의 폴더는 지워 보고, 열린 터미널·편집기가 붙잡고 있으면 남긴다)
const demoBase = join(root, ".demo");
const demo = join(demoBase, `run-${new Date().toISOString().replace(/[-:T]/g, "").slice(0, 14)}`);
const slash = (p) => p.replace(/\\/g, "/");
const win = process.platform === "win32";
const check = process.argv.includes("--check");

for (const [port, name] of [[GH_PORT, "가짜 GitHub"], [API_PORT, "API"], [WEB_PORT, "웹"]]) {
  try { await fetch(`http://127.0.0.1:${port}/`); throw new Error(`${port}번 포트를 이미 쓰고 있습니다 (${name}). 이전 데모 창을 닫으세요.`); }
  catch (e) { if (String(e.message).includes("포트")) throw e; }
}
mkdirSync(demoBase, { recursive: true });
for (const old of readdirSync(demoBase)) {
  try { rmSync(join(demoBase, old), { recursive: true, force: true }); } catch { /* 사용 중이면 남긴다 */ }
}
mkdirSync(demo, { recursive: true });
// 늘 같은 경로로 부를 수 있게: .demo/cplane-demo.mjs 는 이번 실행의 것을 부른다
writeFileSync(join(demoBase, "cplane-demo.mjs"), `import { spawnSync } from "node:child_process";\nconst r = spawnSync(process.execPath, [${JSON.stringify(join(demo, "cplane-demo.mjs"))}, ...process.argv.slice(2)], { stdio: "inherit" });\nprocess.exit(r.status ?? 1);\n`);

// ── 서버 띄우기 ─────────────────────────────────────────────
const keys = generateKeyPairSync("rsa", { modulusLength: 2048 });
const pem = (k) => k.replace(/\n/g, "\\n");
const children = [];
function start(name, args, env) {
  const log = join(demo, `${name}.log`);
  // detached(리눅스·맥): 프로세스 묶음을 통째로 끝낼 수 있게
  const p = spawn("pnpm", args, { cwd: root, env: { ...process.env, ...env }, shell: win, detached: !win, stdio: ["ignore", "pipe", "pipe"] });
  const out = [];
  p.stdout.on("data", (d) => out.push(d)); p.stderr.on("data", (d) => out.push(d));
  p.on("exit", () => writeFileSync(log, Buffer.concat(out)));
  children.push({ name, p, out, log });
  return p;
}
async function waitFor(url, name) {
  for (let i = 0; i < 240; i++) {
    try { if ((await fetch(url)).ok) return; } catch {}
    await new Promise((r) => setTimeout(r, 500));
  }
  const c = children.find((x) => x.name === name);
  throw new Error(`${name} 서버가 뜨지 않았습니다 (${url})\n${c ? Buffer.concat(c.out).toString().slice(-2000) : ""}`);
}
console.log("가짜 GitHub·API·웹 서버를 띄우는 중…");
start("mock-github", ["--filter", "@cp/api", "mock:github"], {
  MOCK_GITHUB_PORT: String(GH_PORT),
  MOCK_APP_PUBLIC_KEY: pem(keys.publicKey.export({ type: "spki", format: "pem" }).toString()),
  MOCK_APP_SETUP_URL: `${API}/github/setup`,
});
start("api", ["--filter", "@cp/api", "start:e2e"], {
  DATABASE_URL: "pglite:memory", DEV_SEED: "1", API_PORT: String(API_PORT), AUTH_MODE: "github",
  GITHUB_CLIENT_ID: "mock-client", GITHUB_CLIENT_SECRET: "mock-secret",
  GITHUB_OAUTH_BASE: GH, GITHUB_API_BASE: GH, API_PUBLIC_URL: API, CORS_ORIGINS: WEB,
  GITHUB_APP_ID: "12345", GITHUB_APP_SLUG: "control-plane-mock",
  GITHUB_APP_PRIVATE_KEY: pem(keys.privateKey.export({ type: "pkcs8", format: "pem" }).toString()),
  GITHUB_WEBHOOK_SECRET: "demo-webhook-secret", GITHUB_APP_CLIENT_ID: "mock-app-client", GITHUB_APP_CLIENT_SECRET: "mock-app-secret",
});
start("web", ["--filter", "@cp/web", "exec", "vite", "--port", String(WEB_PORT), "--strictPort"], { VITE_API_URL: API });

let cleaned = false;
function cleanup() {
  if (cleaned) return;
  cleaned = true;
  restoreHerdrConfig();
  for (const c of children) {
    try { win ? execFileSync("taskkill", ["/pid", String(c.p.pid), "/T", "/F"], { stdio: "ignore" }) : process.kill(-c.p.pid, "SIGTERM"); } catch {}
  }
}
process.on("SIGINT", () => { cleanup(); process.exit(0); });
process.on("SIGTERM", () => { cleanup(); process.exit(0); });
process.on("exit", cleanup);

await waitFor(`${GH}/health`, "mock-github");
await waitFor(`${API}/health`, "api");
await waitFor(WEB, "web");

// ── 팀장 준비: 저장소 연결 · 티켓 · draft 브랜치 ─────────────────
async function login(who) {
  const s = await fetch(`${API}/auth/github/start?redirect=${encodeURIComponent(`${WEB}/`)}&login=${who}`, { redirect: "manual" });
  const state = s.headers.getSetCookie().find((c) => c.startsWith("cp_oauth_state=")).split(";")[0];
  const atGh = await fetch(s.headers.get("location"), { redirect: "manual" });
  const done = await fetch(atGh.headers.get("location"), { redirect: "manual", headers: { cookie: state } });
  return done.headers.getSetCookie().find((c) => c.startsWith("cp_session=")).split(";")[0];
}
async function api(cookie, method, path, body) {
  const r = await fetch(`${API}${path}`, {
    method,
    headers: { cookie, "x-cp-csrf": "1", ...(body !== undefined ? { "content-type": "application/json" } : {}) },
    body: body !== undefined ? JSON.stringify(body) : undefined,
  });
  const j = await r.json();
  if (!r.ok) throw new Error(`${method} ${path}: ${JSON.stringify(j)}`);
  return j;
}
const git = (cwd, ...a) => execFileSync("git", ["-c", "user.name=demo", "-c", "user.email=demo@example.com", ...a], { cwd, encoding: "utf8" }).trim();

const lead = await login("demo-lead");
const me = await api(lead, "GET", "/me");
const P = me.projects[0].id;
const { url } = await api(lead, "POST", `/projects/${P}/github/install`, { redirect: `${WEB}/` });
const atGh = await fetch(url, { redirect: "manual" });
await fetch(atGh.headers.get("location"), { redirect: "manual" });
await api(lead, "POST", `/projects/${P}/github/link`, { installationId: 777, repoId: 9001 });
const planner = me.projects[0].members.find((m) => m.login === "demo-planner");

const reposDir = join(demo, "github"), author = join(demo, "author");
mkdirSync(join(reposDir, "demo-org"), { recursive: true });
execFileSync("git", ["init", "--bare", "-b", "main", join(reposDir, "demo-org", "shop.git")]);
execFileSync("git", ["clone", "-q", join(reposDir, "demo-org", "shop.git"), author]);
const files = {
  "README.md": "# shop\n\n데모 쇼핑몰 저장소입니다.\n",
  "docs/checkout.md": "# 결제 화면\n\n- 결제 버튼 문구: 결제하기\n- 쿠폰 입력칸은 아직 없음\n",
};
for (const [f, text] of Object.entries(files)) { mkdirSync(dirname(join(author, f)), { recursive: true }); writeFileSync(join(author, f), text); }
git(author, "add", ".");
git(author, "commit", "-q", "-m", "init");

const tickets = [];
for (const title of ["결제 화면에 쿠폰 입력칸 기획 추가", "결제 버튼 문구 다듬기"]) {
  const t = await api(lead, "POST", `/projects/${P}/tickets`, {
    title,
    description: "docs/checkout.md 를 고쳐서 제출해 주세요.",
    acceptanceCriteria: ["docs/checkout.md 에 변경 내용이 반영되어 있다"],
  });
  await api(lead, "POST", `/projects/${P}/tickets/${t.id}/assign`, { assigneeId: planner.userId });
  const { branch } = await api(lead, "POST", `/projects/${P}/tickets/${t.id}/branch`);
  git(author, "push", "-q", "origin", `HEAD:refs/heads/${branch}`);
  await fetch(`${GH}/_mock/commit`, {
    method: "POST",
    headers: { "content-type": "application/json" },
    body: JSON.stringify({ fullName: "demo-org/shop", sha: git(author, "rev-parse", "HEAD"), files, branch }),
  });
  tickets.push({ key: t.key, title, branch });
}
// ── 수락된 제출을 로컬 git 저장소에도 반영 (scripts/demo-mirror.mjs) ─────────
let mirroring = false;
async function mirror() {
  if (mirroring) return;
  mirroring = true;
  try { await mirrorAccepted({ GH, author }); }
  catch (e) { console.error(`[데모] 반영 실패: ${e.message}`); }
  finally { mirroring = false; }
}
const mirrorTimer = setInterval(mirror, 1500);

// ── 데모용 cplane: 평소 로그인·작업 폴더와 분리, git 주소는 로컬 저장소로 ─────
const wrapper = join(demo, "cplane-demo.mjs");
writeFileSync(wrapper, `// 데모 서버(:${API_PORT})용 cplane. scripts/demo-github.mjs 가 만든다.
import { spawnSync } from "node:child_process";
const env = {
  ...process.env,
  CPLANE_CONFIG_DIR: ${JSON.stringify(join(demo, "config"))},
  CP_WORKSPACE_DIR: ${JSON.stringify(join(demo, "workspaces"))},
  CPLANE_QA_LOGIN_AS: "demo-planner",
  GIT_CONFIG_COUNT: "1",
  GIT_CONFIG_KEY_0: ${JSON.stringify(`url.${slash(reposDir)}/.insteadOf`)},
  GIT_CONFIG_VALUE_0: ${JSON.stringify(`${GH}/`)},
};
const r = spawnSync(process.execPath, [${JSON.stringify(join(root, "apps", "cli", "bin", "cplane.js"))}, ...process.argv.slice(2)], { env, stdio: "inherit" });
process.exit(r.status ?? 1);
`);
const cplane = (...a) => execFileSync(process.execPath, [wrapper, ...a], { encoding: "utf8" }).trim();
console.log(cplane("login", "--api", API));

// ── Herdr 앱 mod 설정을 데모로 (끝나면 원래대로) ───────────────────
const modCfg = join(process.env.HERDR_APP_HOME_DIR ?? join(homedir(), ".config", "herdr-app"), "mods", "control-plane", "config.json");
let savedCfg = null;
if (!check && existsSync(dirname(modCfg))) {
  savedCfg = existsSync(modCfg) ? readFileSync(modCfg, "utf8") : null;
  writeFileSync(modCfg, JSON.stringify({ node: "node", cplane: slash(wrapper), apiUrl: API, demo: true }, null, 2) + "\n");
}
function restoreHerdrConfig() {
  if (savedCfg !== null) { try { writeFileSync(modCfg, savedCfg); } catch {} savedCfg = null; }
}

if (check) {
  const plan = JSON.parse(cplane("start", tickets[0].key, "--no-claude", "--json"));
  console.log(JSON.stringify({ tickets, plan }, null, 2));
  clearInterval(mirrorTimer);
  cleanup();
  process.exit(0);
}

console.log(`
──────────────────────────────────────────────
 데모 준비 완료 (가짜 GitHub · 메모리 DB, 창을 닫으면 사라집니다)
   기획자 demo-planner 에게 맡긴 티켓:
${tickets.map((t) => `     ${t.key}  ${t.title}   [${t.branch}]`).join("\n")}

 1) Herdr 앱: Ctrl+Shift+P → "Control Plane: 내 티켓" → 티켓 → "Claude로 작업 시작"
    (작업 폴더: ${join(demo, "workspaces")})
 2) 고친 뒤 같은 창에서 제출 설명을 적고 "제출"
 3) 웹 ${WEB} 에서 개발자(demo-dev)로 로그인해 제출을 검토·수락
    (가짜 GitHub 로그인 화면에서 아이디를 고릅니다)
 터미널에서도: node .demo\\cplane-demo.mjs tickets   (작업 폴더: 티켓마다 따로)

 끝내려면 이 창에서 Ctrl+C (Herdr mod 설정이 원래대로 돌아갑니다)
──────────────────────────────────────────────`);

