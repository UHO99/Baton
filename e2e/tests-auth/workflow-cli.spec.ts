/**
 * 7단계 공통 CLI(cplane) QA: 실제 CLI 실행 파일을 띄워 기획자 흐름을 따라간다. (GitHub 로그인 모드, 가짜 GitHub)
 * login → whoami → tickets → sync → changes → submit → context → start(--no-claude) → logout
 */
import { execFile, execFileSync } from "node:child_process";
import { existsSync, mkdirSync, mkdtempSync, readFileSync, statSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { dirname, join, resolve } from "node:path";
import { fileURLToPath, pathToFileURL } from "node:url";
import { expect, test } from "@playwright/test";

test.describe.configure({ mode: "serial" });

const API = "http://localhost:4200";
const WEB = "http://localhost:5175";
const GH = "http://127.0.0.1:4998";
const here = dirname(fileURLToPath(import.meta.url));
const CLI = join(resolve(here, "..", ".."), "apps", "cli", "bin", "cplane.js");
const base = mkdtempSync(join(tmpdir(), "cp-cli-"));
const reposDir = join(base, "github");
const author = join(base, "author");
const slash = (p: string) => p.replace(/\\/g, "/");
const git = (cwd: string, ...args: string[]) =>
  execFileSync("git", ["-c", "user.name=qa", "-c", "user.email=qa@example.com", ...args], { cwd, encoding: "utf8" }).trim();
let key = "";

const env = {
  ...process.env,
  CPLANE_CONFIG_DIR: join(base, "config"),
  CP_WORKSPACE_DIR: join(base, "workspaces"),
  CPLANE_QA_LOGIN_AS: "demo-planner",
  GIT_CONFIG_COUNT: "1",
  GIT_CONFIG_KEY_0: `url.${slash(reposDir)}/.insteadOf`,
  GIT_CONFIG_VALUE_0: `${GH}/`,
};
/** cplane 실행. 종료 코드와 표준 출력·오류를 돌려준다. */
function cplane(...args: string[]): Promise<{ code: number; out: string; err: string }> {
  return new Promise((ok) => {
    execFile(process.execPath, [CLI, ...args], { env, timeout: 60_000 }, (e, out, err) =>
      ok({ code: e ? (typeof e.code === "number" ? e.code : 1) : 0, out: out.trim(), err: err.trim() }),
    );
  });
}

async function nodeLogin(login: string): Promise<string> {
  const start = await fetch(`${API}/auth/github/start?redirect=${encodeURIComponent(`${WEB}/`)}&login=${login}`, { redirect: "manual" });
  const state = start.headers.getSetCookie().find((c) => c.startsWith("cp_oauth_state="))!.split(";")[0]!;
  const atGh = await fetch(start.headers.get("location")!, { redirect: "manual" });
  const done = await fetch(atGh.headers.get("location")!, { redirect: "manual", headers: { cookie: state } });
  return done.headers.getSetCookie().find((c) => c.startsWith("cp_session="))!.split(";")[0]!;
}
async function api(cookie: string, method: string, path: string, body?: unknown) {
  const res = await fetch(`${API}${path}`, {
    method,
    headers: { cookie, "x-cp-csrf": "1", ...(body !== undefined ? { "content-type": "application/json" } : {}) },
    body: body !== undefined ? JSON.stringify(body) : undefined,
  });
  const json = await res.json();
  expect(res.ok, `${method} ${path}: ${JSON.stringify(json)}`).toBe(true);
  return json;
}

test.beforeAll(async () => {
  // 팀장 준비: (아직이면) App 설치·저장소 연결 → 티켓을 기획자에게 → draft 브랜치
  const lead = await nodeLogin("demo-lead");
  const me = await api(lead, "GET", "/me");
  const P = me.projects[0].id as string;
  if (!(await api(lead, "GET", `/projects/${P}/github`)).link) {
    const { url } = await api(lead, "POST", `/projects/${P}/github/install`, { redirect: `${WEB}/` });
    const atGh = await fetch(url, { redirect: "manual" });
    await fetch(atGh.headers.get("location")!, { redirect: "manual" });
    await api(lead, "POST", `/projects/${P}/github/link`, { installationId: 777, repoId: 9001 });
  }
  const t = await api(lead, "POST", `/projects/${P}/tickets`, { title: "CLI 흐름 QA" });
  key = t.key;
  const planner = me.projects[0].members.find((m: { login: string }) => m.login === "demo-planner");
  await api(lead, "POST", `/projects/${P}/tickets/${t.id}/assign`, { assigneeId: planner.userId });
  const { branch } = await api(lead, "POST", `/projects/${P}/tickets/${t.id}/branch`);

  // 실제 git 저장소(가짜 GitHub 주소로 접근)와 가짜 GitHub API의 브랜치를 같은 커밋으로 맞춘다
  mkdirSync(join(reposDir, "demo-org"), { recursive: true });
  execFileSync("git", ["init", "--bare", "-b", "main", join(reposDir, "demo-org", "shop.git")]);
  execFileSync("git", ["clone", join(reposDir, "demo-org", "shop.git"), author]);
  writeFileSync(join(author, "README.md"), "shop\n");
  git(author, "add", ".");
  git(author, "commit", "-m", "init");
  git(author, "push", "origin", `HEAD:refs/heads/${branch}`);
  await fetch(`${GH}/_mock/commit`, {
    method: "POST",
    headers: { "content-type": "application/json" },
    body: JSON.stringify({ fullName: "demo-org/shop", sha: git(author, "rev-parse", "HEAD"), files: { "README.md": "shop\n" }, branch, parents: ["a".repeat(40)] }),
  });
});

test("로그인 전에는 로그인하라고 알려 주고, 종료 코드 3", async () => {
  const r = await cplane("whoami");
  expect(r.code).toBe(3);
  expect(r.err).toContain("cplane login");
});

test("cplane login: 브라우저 로그인(가짜 GitHub)으로 토큰을 받아 저장한다", async () => {
  const r = await cplane("login", "--api", API);
  expect(r.code, r.err).toBe(0);
  expect(r.out).toContain("이기획 (@demo-planner) 로 로그인했습니다");
  // 토큰은 OS 자격 증명 저장소에, 없으면 본인만 읽을 수 있는 파일에 (Windows는 DPAPI 암호화)
  if (process.platform === "linux" && existsSync(join(env.CPLANE_CONFIG_DIR, "token"))) {
    expect(statSync(join(env.CPLANE_CONFIG_DIR, "token")).mode & 0o777).toBe(0o600);
  }
  if (process.platform === "win32") {
    expect(readFileSync(join(env.CPLANE_CONFIG_DIR, "token.dpapi"), "utf8")).not.toContain("cpat_");
  }
  const who = await cplane("whoami");
  expect(who.out).toContain("PRJ 데모 프로젝트 · planner");
});

test("cplane tickets: 내 티켓에 방금 맡은 티켓이 보인다", async () => {
  const r = await cplane("tickets", "--json");
  const rows = JSON.parse(r.out) as { key: string; status: string; branch: string }[];
  // draft 브랜치를 만들었으니 진행 중 (직접 push 하지 않으므로 브랜치가 작업 시작)
  expect(rows.find((x) => x.key === key)).toMatchObject({ status: "in_progress", branch: `draft/${key}-demo-planner` });
  expect((await cplane("tickets")).out).toContain(`${key}`);
});

test("cplane sync → changes → submit: 내 PC로 가져와 고친 뒤 제출한다", async () => {
  const s = await cplane("sync", key);
  expect(s.code, s.err).toBe(0);
  expect(s.out).toContain("처음 받음");
  const dir = (await cplane("path", key)).out;
  expect(readFileSync(join(dir, "README.md"), "utf8").replace(/\r\n/g, "\n")).toBe("shop\n");

  writeFileSync(join(dir, "README.md"), "shop\nCLI에서 고침\n");
  writeFileSync(join(dir, "notes.md"), "메모\n");
  const ch = await cplane("changes", key);
  expect(ch.out.split("\n").sort()).toEqual(["수정  README.md", "추가  notes.md"]);

  expect((await cplane("submit", key)).err).toContain("설명이 필요합니다");
  const sub = await cplane("submit", key, "-m", "CLI로 제출");
  expect(sub.code, sub.err).toBe(0);
  expect(sub.out).toContain(`${key} 제출 #1 (파일 2개)`);
});

test("cplane context / start --no-claude: AI 에이전트용 맥락과 작업 폴더", async () => {
  const ctx = await cplane("context", key);
  expect(ctx.out).toContain(`# 작업 중인 티켓: ${key} CLI 흐름 QA`);
  expect(ctx.out).toContain("git commit·push는 하지 않는다");
  // 제출하고 아직 검토 전이라 폴더에 변경이 남아 있지만, 새로 받을 커밋이 없으니 동기화가 막히지 않는다
  const st = await cplane("start", key, "--no-claude");
  expect(st.code, st.err).toBe(0);
  expect(st.err).toContain("이미 최신");
  expect(readFileSync(join(st.out, "notes.md"), "utf8")).toBe("메모\n"); // 내 변경은 그대로
  expect(st.out).toBe((await cplane("path", key)).out);
  // Herdr 앱 mod가 쓰는 형식: 작업 폴더 + 맥락 파일(저장소 밖)
  const js = await cplane("start", key, "--no-claude", "--json");
  const plan = JSON.parse(js.out) as { dir: string; contextFile: string; ticket: string };
  expect(plan.dir).toBe(st.out);
  expect(plan.ticket).toBe(key);
  expect(readFileSync(plan.contextFile, "utf8")).toContain("git commit·push는 하지 않는다");
  expect(plan.contextFile.startsWith(plan.dir)).toBe(false);
});

test("cplane status / catchup: main과 비교하고, 검토 대기 중이면 합치지 않는다", async () => {
  const s = await cplane("status", key);
  expect(s.code, s.err).toBe(0);
  expect(s.out).toContain("main의 최신 변경이 들어 있습니다");
  expect(s.out).toMatch(/이 티켓이 고친 파일: .*notes\.md/); // 검토 대기 중인 제출 파일도 포함
  const c = await cplane("catchup", key);
  expect(c.code).not.toBe(0);
  expect(c.err).toContain("검토 대기 중인 제출 #1");
});

test("잘못된 티켓 키·남의 프로젝트는 이유를 알려 준다", async () => {
  expect((await cplane("show", "엉터리")).err).toContain("티켓 키 형식");
  expect((await cplane("show", "XYZ-1")).err).toContain("XYZ");
  expect((await cplane("show", "PRJ-99999")).err).toContain("티켓이 없습니다");
});

test("herdr 플러그인: 실제 cplane으로 티켓을 골라 옆 창에서 Claude 작업을 시작한다 (herdr는 가짜)", async () => {
  const plugin = join(resolve(here, "..", ".."), "plugins", "herdr", "lib.mjs");
  const fake = join(base, "herdr-fake.mjs");
  writeFileSync(
    fake,
    `import { appendFileSync } from "node:fs";
appendFileSync(${JSON.stringify(join(base, "herdr.log"))}, JSON.stringify(process.argv.slice(2)) + "\\n");
if (process.argv[3] === "split") console.log(JSON.stringify({ result: { pane: { pane_id: "w1:p9" } } })); else console.log("{}");`,
  );
  const lib = (await import(pathToFileURL(plugin).href)) as {
    cplane: (a: string[], e: NodeJS.ProcessEnv) => Promise<{ data: { key: string }[] }>;
    startTicket: (k: string, e: NodeJS.ProcessEnv) => Promise<{ dir: string; ctxFile: string }>;
  };
  const henv = { ...env, CPLANE_BIN: CLI, HERDR_BIN_PATH: fake, HERDR_PLUGIN_STATE_DIR: join(base, "herdr-state") };
  // 창의 티켓 목록과 같은 호출
  expect((await lib.cplane(["tickets", "--json"], henv)).data.map((t) => t.key)).toContain(key);
  const r = await lib.startTicket(key, henv);
  expect(r.dir).toBe(join(base, "workspaces", `demo-org__shop__${key}`));
  expect(readFileSync(r.ctxFile, "utf8")).toContain(`작업 중인 티켓: ${key}`);
  const h = readFileSync(join(base, "herdr.log"), "utf8").trim().split("\n").map((l) => JSON.parse(l) as string[]);
  expect(h[0]).toEqual(["pane", "split", "--direction", "right", "--cwd", r.dir, "--focus"]);
  expect(h.at(-1)).toEqual(["pane", "run", "w1:p9", `claude --append-system-prompt-file "${r.ctxFile}"`]);
});

test("동시 작업: 같은 저장소의 티켓 두 개를 각자 폴더에서 동시에 받고·고치고·제출하고, 끝난 폴더는 정리한다", async () => {
  // 팀장이 티켓 두 개를 기획자에게 맡기고 draft 브랜치를 만든다
  const lead = await nodeLogin("demo-lead");
  const me = await api(lead, "GET", "/me");
  const P = me.projects[0].id as string;
  const planner = me.projects[0].members.find((m: { login: string }) => m.login === "demo-planner");
  const files = Object.fromEntries(git(author, "ls-files").split("\n").map((f) => [f, readFileSync(join(author, f), "utf8")]));
  const make = async (title: string) => {
    const t = await api(lead, "POST", `/projects/${P}/tickets`, { title });
    await api(lead, "POST", `/projects/${P}/tickets/${t.id}/assign`, { assigneeId: planner.userId });
    const { branch } = await api(lead, "POST", `/projects/${P}/tickets/${t.id}/branch`);
    git(author, "push", "origin", `HEAD:refs/heads/${branch}`);
    await fetch(`${GH}/_mock/commit`, {
      method: "POST",
      headers: { "content-type": "application/json" },
      body: JSON.stringify({ fullName: "demo-org/shop", sha: git(author, "rev-parse", "HEAD"), files, branch, parents: ["a".repeat(40)] }),
    });
    return { ...t, branch } as { id: string; key: string; branch: string };
  };
  const t1 = await make("동시 작업 QA 1");
  const t2 = await make("동시 작업 QA 2");
  const key = t1.key, key2 = t2.key, b2 = t2.branch;

  // 1) 두 티켓을 동시에 받는다 → 폴더가 따로
  const [s1, s2] = await Promise.all([cplane("sync", key, "--json"), cplane("sync", key2, "--json")]);
  expect(s1.code, s1.out).toBe(0);
  expect(s2.code, s2.out).toBe(0);
  const d1 = JSON.parse(s1.out).dir as string, d2 = JSON.parse(s2.out).dir as string;
  expect(d1).toBe(join(base, "workspaces", `demo-org__shop__${key}`));
  expect(d2).toBe(join(base, "workspaces", `demo-org__shop__${key2}`));

  // 2) 각자 고친다 (두 Claude 탭이 동시에 일하는 상황)
  writeFileSync(join(d1, "one.md"), `${key} 작업\n`);
  writeFileSync(join(d2, "two.md"), `${key2} 작업\n`);
  const [c1, c2] = await Promise.all([cplane("changes", key, "--json"), cplane("changes", key2, "--json")]);
  expect(JSON.parse(c1.out).changes.map((c: { path: string }) => c.path)).toContain("one.md");
  expect(JSON.parse(c1.out).changes.map((c: { path: string }) => c.path)).not.toContain("two.md");
  expect(JSON.parse(c2.out).changes.map((c: { path: string }) => c.path)).toEqual(["two.md"]);

  // 3) 동시에 제출 → 개발자가 동시에 수락 → 각 브랜치에 자기 파일만
  const [p1, p2] = await Promise.all([cplane("submit", key, "-m", "동시 1", "--json"), cplane("submit", key2, "-m", "동시 2", "--json")]);
  expect(p1.code, p1.out).toBe(0);
  expect(p2.code, p2.out).toBe(0);
  const dev = await nodeLogin("demo-dev");
  await Promise.all(
    [JSON.parse(p1.out).id, JSON.parse(p2.out).id].map((id: string) => api(dev, "POST", `/projects/${P}/submissions/${id}/review`, { decision: "accept" })),
  );
  const st = await (await fetch(`${GH}/_mock/state`)).json();
  const filesOf = (b: string) => Object.keys(st.trees[st.commits[st.refs["demo-org/shop"][b]].tree]);
  expect(filesOf(b2)).toContain("two.md");
  expect(filesOf(b2)).not.toContain("one.md");

  // 4) 수락된 커밋을 git 저장소에도 반영(가짜 GitHub 전용) → 두 폴더 동시 재동기화가 막히지 않는다
  const { mirrorAccepted } = (await import(pathToFileURL(join(resolve(here, "..", ".."), "scripts", "demo-mirror.mjs")).href)) as {
    mirrorAccepted: (o: { GH: string; author: string; log?: (s: string) => void; branches?: string[] }) => Promise<unknown>;
  };
  await mirrorAccepted({ GH, author, log: () => {}, branches: [t1.branch, b2] });
  const [r1, r2] = await Promise.all([cplane("sync", key, "--json"), cplane("sync", key2, "--json")]);
  expect(r1.code, r1.out).toBe(0);
  expect(r2.code, r2.out).toBe(0);
  expect(git(d1, "status", "--porcelain")).toBe("");
  expect(git(d2, "status", "--porcelain")).toBe("");

  // 5) 두 번째 티켓을 완료 → cplane clean 이 그 폴더만 지운다
  const cur = (await api(lead, "GET", `/projects/${P}/tickets`)).find((x: { id: string }) => x.id === t2.id);
  await api(lead, "PATCH", `/projects/${P}/tickets/${t2.id}/status`, { status: "done", version: cur.version });
  const dry = await cplane("clean", "--dry-run");
  expect(dry.out).toContain(key2);
  const cl = await cplane("clean");
  expect(cl.code, cl.err).toBe(0);
  expect(cl.out).toContain(`${key2}`);
  expect(cl.out).toContain("지움");
  expect(existsSync(d2)).toBe(false);
  expect(existsSync(d1)).toBe(true);
});

test("cplane logout: 서버의 토큰도 폐기되고, 저장된 토큰은 지워진다", async () => {
  expect((await cplane("logout")).out).toContain("로그아웃");
  expect(existsSync(join(env.CPLANE_CONFIG_DIR, "login.json"))).toBe(false);
  expect((await cplane("whoami")).code).toBe(3);
});
