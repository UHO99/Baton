import { app, BrowserWindow, ipcMain, session, shell } from "electron";
import { mkdir, writeFile } from "node:fs/promises";
import { join } from "node:path";
import { checkEnvironment, type DraftLineage, regenerationInput, runTicketSkill } from "./agent";
import {
  type AgentState,
  attachCommand,
  collectChanges,
  desktopLogin,
  type Exec,
  findHerdr,
  openTicketTab,
  pollStates,
  SyncBlocked,
  syncWorkspace,
  ticketContext,
  type TicketSpec,
  ticketDir,
  writeContextFile,
} from "@cp/agent";
import { execFile } from "node:child_process";
import { randomUUID } from "node:crypto";
import { readFileSync } from "node:fs";
import { type Launched, launchServers, repairDb, StartFailed } from "./servers";
import { deepLinkFromArgv, parseDeepLink, PROTOCOL, projectUrl } from "./deeplink";

/**
 * 개발 실행(패키징 전)에서는 앱이 API·웹 서버를 직접 켠다. CP_API_URL 을 주면 그 서버를 그대로 쓴다.
 * 서버 주소는 켠 뒤에 정해지므로 바뀔 수 있다.
 */
const MANAGE_SERVERS = !app.isPackaged && !process.env.CP_API_URL && process.env.CP_NO_SERVERS !== "1";
let API_URL = process.env.CP_API_URL ?? "http://localhost:4000";
let WEB_URL = process.env.CP_WEB_URL ?? "http://localhost:5173";
/** 저장소 폴더 (apps/desktop/dist 에서 세 단계 위) */
const REPO_ROOT = join(__dirname, "..", "..", "..");
let servers: Launched | undefined;
const SKILL_FILE =
  process.env.CP_SKILL_FILE ??
  join(__dirname, "..", "..", "..", "skills", "ticket-template", "SKILL.md");
const allowedOrigin = () => new URL(WEB_URL).origin;
/** 앱 아이콘. Windows는 작은 크기가 따로 들어 있는 .ico, 나머지는 1024px PNG */
const APP_ICON = join(__dirname, "..", "assets", process.platform === "win32" ? "icon.ico" : "icon.png");
/** 티켓 작업 폴더를 받는 곳. 기본값: 문서\Control Plane */
const workspaceRoot = () => process.env.CP_WORKSPACE_DIR ?? join(app.getPath("documents"), "Control Plane");

/**
 * 메인 프로세스에서 API를 부른다.
 * - GitHub 로그인 모드: 이 앱의 쿠키 저장소에 있는 세션 쿠키를 싣는다. (Node fetch는 Electron 쿠키를 자동으로 싣지 않는다)
 * - 개발 모드: 화면이 넘긴 사용자 ID를 x-user-id로 싣는다. (서버가 github 모드면 무시)
 * 상태를 바꾸는 요청을 위해 CSRF 헤더도 항상 붙인다.
 */
async function apiFetch(path: string, userId: string | undefined, init: { method?: string; body?: unknown } = {}) {
  const cookies = await session.defaultSession.cookies.get({ url: API_URL, name: "cp_session" });
  const res = await fetch(`${API_URL}${path}`, {
    method: init.method ?? "GET",
    headers: {
      "x-cp-csrf": "1",
      ...(userId ? { "x-user-id": userId } : {}),
      ...(cookies[0] ? { cookie: `cp_session=${cookies[0].value}` } : {}),
      ...(init.body !== undefined ? { "content-type": "application/json" } : {}),
    },
    body: init.body !== undefined ? JSON.stringify(init.body) : undefined,
  });
  const json = (await res.json().catch(() => ({}))) as Record<string, unknown> & { message?: string };
  if (!res.ok) throw new Error(json.message ?? `API 오류 (${res.status})`);
  return json;
}

function createWindow() {
  const win = new BrowserWindow({
    width: 1400,
    height: 900,
    title: "Control Plane",
    icon: APP_ICON,
    // 다크 테마: 창이 뜰 때 흰 화면이 번쩍이지 않게, 제목 표시줄도 어둡게
    backgroundColor: "#0d0e10", // styles.css --chrome
    titleBarStyle: "hidden",
    titleBarOverlay: { color: "#111215", symbolColor: "#b6b8be", height: 48 }, // 위쪽 띠 = styles.css --canvas
    webPreferences: {
      preload: join(__dirname, "preload.js"),
      contextIsolation: true,
      sandbox: true,
      nodeIntegration: false,
    },
  });
  // 자사 화면 외의 이동은 막고, 외부 링크는 기본 브라우저로 연다.
  win.webContents.on("will-navigate", (e, url) => {
    if (new URL(url).origin !== allowedOrigin()) {
      e.preventDefault();
      void shell.openExternal(url);
    }
  });
  win.webContents.setWindowOpenHandler(({ url }) => {
    void shell.openExternal(url);
    return { action: "deny" };
  });
  if (MANAGE_SERVERS) void startAndLoad(win);
  else openApp(win);
}

/** 초대 링크(controlplane://open?project=…)로 열린 프로젝트. 화면을 열 때 한 번 쓴다 */
let pendingProject = deepLinkFromArgv(process.argv)?.project;

function openApp(win: BrowserWindow) {
  const project = pendingProject;
  pendingProject = undefined;
  void win.loadURL(project ? projectUrl(WEB_URL, project) : WEB_URL);
  if (!app.isPackaged) win.webContents.once("did-finish-load", () => void writeStartupReport(win));
}

// ───────────── 서버 켜기 (시작 화면) ─────────────

const SPLASH = `<!doctype html><html lang="ko"><head><meta charset="utf-8"><title>Control Plane</title><style>
body{margin:0;height:100vh;display:grid;place-items:center;background:#0d0e10;color:#e6e7ea;font:14px/1.6 system-ui,"Malgun Gothic",sans-serif}
main{width:min(560px,90vw)} h1{font-size:18px;margin:0 0 12px} #s{color:#b6b8be} #notes{color:#e0b25c;font-size:13px}
#err{display:none;border:1px solid #5a2a2a;background:#2a1517;border-radius:8px;padding:14px 16px;margin-top:12px}
#err p{margin:0 0 10px} .row{display:flex;gap:8px;flex-wrap:wrap} button{background:#1c1e22;color:#e6e7ea;border:1px solid #33363c;border-radius:6px;padding:6px 12px;font:inherit;cursor:pointer}
button.primary{background:#e8eaee;color:#111215;border-color:#e8eaee} button:disabled{opacity:.5;cursor:default} #hint{color:#8b8e95;font-size:12px;margin-top:10px}
</style></head><body><main><h1>Control Plane</h1><div id="s" role="status">서버를 켜는 중…</div><div id="notes"></div>
<div id="err" role="alert"><p id="msg"></p><div class="row">
<button class="primary" id="repair" onclick="act('repair')">DB 백업하고 고치기</button>
<button onclick="act('retry')">다시 시도</button><button onclick="act('log')">로그 열기</button></div><div id="hint"></div></div></main>
<script>
function act(a){document.querySelectorAll('button').forEach(b=>b.disabled=true);document.title='cp:'+a+':'+Date.now()}
function setStatus(t){document.getElementById('s').textContent=t}
function setNotes(n){document.getElementById('notes').textContent=n.join(' ')}
function showError(m,repair,hint){setStatus('서버를 켜지 못했습니다');const e=document.getElementById('err');e.style.display='block';document.getElementById('msg').textContent=m;
document.getElementById('repair').style.display=repair?'':'none';document.getElementById('hint').textContent=hint||'';document.querySelectorAll('button').forEach(b=>b.disabled=false)}
</script></body></html>`;

const call = (win: BrowserWindow, fn: string, ...args: unknown[]) =>
  win.isDestroyed() ? Promise.resolve() : win.webContents.executeJavaScript(`${fn}(${args.map((a) => JSON.stringify(a)).join(",")})`).catch(() => {});

async function startAndLoad(win: BrowserWindow) {
  await win.loadURL(`data:text/html;charset=utf-8,${encodeURIComponent(SPLASH)}`);
  // 시작 화면의 버튼은 제목을 바꿔 알린다 (이 화면에는 preload 가 없다)
  const onTitle = (_e: Electron.Event, title: string) => {
    const action = /^cp:(\w+):/.exec(title)?.[1];
    if (!action) return;
    if (action === "log") {
      void shell.openPath(join(__dirname, "..", ".dev", "servers.log"));
      void call(win, "showError", lastError?.message ?? "", lastError?.kind === "migration", "");
    } else if (action === "retry") void boot();
    else if (action === "repair") {
      void call(win, "setStatus", "DB 를 백업하고 고치는 중…");
      const r = repairDb({ root: REPO_ROOT, pgliteDir: process.env.CP_PGLITE_DIR });
      if (!r.ok) void call(win, "showError", `DB 를 고치지 못했습니다: ${r.message}`, false, "아무것도 바뀌지 않았습니다. 로그를 열어 원인을 확인하세요.");
      else {
        repaired = `DB 를 고쳤습니다. ${r.message}.${r.backup ? ` 고치기 전 DB 는 ${r.backup} 에 남겼습니다.` : ""}`;
        void call(win, "setNotes", [repaired]);
        void boot();
      }
    }
  };
  win.webContents.on("page-title-updated", onTitle);
  let lastError: { kind: string; message: string } | undefined;
  let repaired: string | undefined;
  const boot = async () => {
    void call(win, "setStatus", "서버를 켜는 중…");
    let started: Launched;
    try {
      // CP_SERVER_PORTS=4391,5191: 그 포트로만 켜고, 떠 있는 다른 서버는 쓰지 않는다 (서버 여러 벌을 나란히 돌릴 때)
      const fixed = /^(\d+),(\d+)$/.exec(process.env.CP_SERVER_PORTS ?? "");
      const prefer = fixed ? { api: Number(fixed[1]), web: Number(fixed[2]) } : undefined;
      started = await launchServers({
        root: REPO_ROOT,
        ...(prefer ? { prefer, reuse: [prefer] } : {}),
        logDir: join(__dirname, "..", ".dev"),
        pgliteDir: process.env.CP_PGLITE_DIR,
        onStatus: (t) => void call(win, "setStatus", t),
      });
    } catch (e) {
      const d = e instanceof StartFailed ? e.diagnosis : { kind: "unknown", message: (e as Error).message };
      lastError = d;
      const hint =
        d.kind === "migration"
          ? "고치기는 DB 폴더를 먼저 통째로 복사해 두고, 이미 있는 표·칸은 건너뛰며 기록만 맞춥니다. 데이터는 지우지 않습니다."
          : d.kind === "port"
            ? "이전에 띄운 서버 창이 남아 있으면 닫고 다시 시도하세요."
            : "";
      void call(win, "showError", d.message, d.kind === "migration", hint);
      return;
    }
    servers = started;
    API_URL = `http://localhost:${started.ports.api}`;
    WEB_URL = `http://localhost:${started.ports.web}`;
    win.webContents.off("page-title-updated", onTitle);
    const notes = [...(repaired ? [repaired] : []), ...started.notes];
    if (notes.length) {
      // 고친 결과나 기본 포트가 아닌 것을 잠깐 알려 주고 넘어간다
      void call(win, "setNotes", notes);
      await new Promise((r) => setTimeout(r, 4000));
    }
    openApp(win);
  };
  await boot();
}

/**
 * 개발 모드 전용: 창이 뜬 직후의 화면과 상태를 apps/desktop/.dev 에 남긴다.
 * 원격 지원이나 CI처럼 창을 직접 볼 수 없는 상황에서 "앱이 제대로 떴는지"를 확인하는 용도.
 */
async function writeStartupReport(win: BrowserWindow) {
  await new Promise((r) => setTimeout(r, 4000));
  const dir = join(__dirname, "..", ".dev");
  await mkdir(dir, { recursive: true });
  const image = await win.webContents.capturePage();
  await writeFile(join(dir, "last-start.png"), image.toPNG());
  const page = await win.webContents.executeJavaScript(
    `({ hasDesktopApi: !!window.cp, title: document.title, text: document.body.innerText.slice(0, 500) })`,
  );
  const report = { at: new Date().toISOString(), webUrl: WEB_URL, apiUrl: API_URL, platform: process.platform, ...page };
  await writeFile(join(dir, "last-start.json"), JSON.stringify(report, null, 2));
}

/** IPC 호출이 자사 화면에서 온 것인지 확인한다. */
function assertSender(e: Electron.IpcMainInvokeEvent) {
  const origin = e.senderFrame ? new URL(e.senderFrame.url).origin : "";
  if (origin !== allowedOrigin()) throw new Error("허용되지 않은 호출입니다");
}

ipcMain.handle("agent:checkEnvironment", async (e) => {
  assertSender(e);
  return checkEnvironment();
});

/**
 * 기획서 → 티켓 초안: 템플릿을 받아 로컬 Claude Code 스킬로 변환하고 서버에 업로드한다.
 * userId는 개발용 인증(x-user-id)이며 GitHub OAuth 도입 시 토큰으로 바뀐다.
 */
ipcMain.handle(
  "agent:runTicketSkill",
  async (
    e,
    args: { projectId: string; specId: string; userId: string; title: string; body: string; basedOnDraftId?: string },
  ) => {
    assertSender(e);
    const { jsonSchema } = (await apiFetch(`/projects/${args.projectId}/ticket-template`, args.userId).catch((err: Error) => {
      throw new Error(`티켓 템플릿을 받을 수 없습니다: ${err.message}`);
    })) as { jsonSchema: Record<string, unknown> };

    // 다시 만들기: 답변은 화면이 넘긴 값이 아니라 서버에 저장된 값을 쓴다. 팀장이 보는 답변과 Claude가 받은 답변이 같게.
    // 다시 만들기: 답변·팀장 의견은 화면이 넘긴 값이 아니라 서버에 저장된 값을 쓴다. 팀장이 보는 내용과 Claude가 받는 내용이 같게.
    let extra: ReturnType<typeof regenerationInput> | undefined;
    if (args.basedOnDraftId) {
      const drafts = await apiFetch(`/projects/${args.projectId}/specs/${args.specId}/drafts`, args.userId);
      extra = regenerationInput(drafts as unknown as DraftLineage[], args.basedOnDraftId);
    }

    const { output } = await runTicketSkill({
      specTitle: args.title,
      specBody: args.body,
      ...extra,
      jsonSchema,
      skillFile: SKILL_FILE,
      // 개발 모드에서만 실패 원인 확인용 기록을 apps/desktop/.dev 에 남긴다.
      debug: app.isPackaged ? undefined : { dir: join(__dirname, "..", ".dev") },
    });

    return apiFetch(`/projects/${args.projectId}/specs/${args.specId}/drafts`, args.userId, {
      method: "POST",
      body: { output, generatedBy: "skill", skillVersion: "ticket-template@2", basedOnDraftId: args.basedOnDraftId },
    }).catch((err: Error) => {
      throw new Error(`초안 업로드 실패: ${err.message}`);
    });
  },
);

/**
 * GitHub 로그인: 시스템 브라우저로 로그인하고, 받은 세션 토큰을 이 앱의 쿠키 저장소에 넣는다.
 * 쿠키는 HttpOnly라 화면(렌더러)의 스크립트는 읽을 수 없고, API 호출에만 실린다.
 */
ipcMain.handle("auth:login", async (e) => {
  assertSender(e);
  const qaLogin = !app.isPackaged ? process.env.CP_QA_LOGIN_AS : undefined;
  const result = await desktopLogin({
    apiUrl: API_URL,
    open: async (url) => {
      if (!url.startsWith(`${API_URL}/auth/github/start?`)) throw new Error("허용되지 않은 로그인 주소입니다");
      if (qaLogin) {
        // 자동 QA 전용(개발 빌드에서만): 브라우저 대신 리다이렉트를 따라가 가짜 GitHub 로그인을 끝낸다.
        await fetch(`${url}&login=${encodeURIComponent(qaLogin)}`);
        return;
      }
      await shell.openExternal(url);
    },
  });
  await session.defaultSession.cookies.set({
    url: API_URL,
    name: result.cookieName ?? "cp_session",
    value: result.token,
    httpOnly: true,
    sameSite: "lax",
    secure: API_URL.startsWith("https://"),
    expirationDate: Math.floor(Date.parse(result.expiresAt) / 1000),
  });
});

/**
 * 티켓의 draft 브랜치를 내 PC 작업 폴더로 가져오거나 최신으로 맞춘다.
 * 서버에서 읽기 전용 토큰(이 저장소 하나, 1시간)을 받아 그때만 git에 넘기고 저장하지 않는다.
 */
ipcMain.handle("workspace:sync", async (e, args: { projectId: string; ticketId: string; userId?: string }) => {
  assertSender(e);
  return syncTicket(args);
});

async function syncTicket(args: { projectId: string; ticketId: string; userId?: string }) {
  const detail = (await apiFetch(`/projects/${args.projectId}/tickets/${args.ticketId}`, args.userId)) as {
    ticket: { branch: string | null; key: string };
  };
  if (!detail.ticket.branch) throw new Error("이 티켓에는 아직 draft 브랜치가 없습니다");
  const t = (await apiFetch(`/projects/${args.projectId}/github/read-token`, args.userId, { method: "POST" })) as {
    /** Azure DevOps·Bitbucket 은 null (이 PC 의 Git 로그인으로 받는다) */
    token: string | null;
    cloneUrl: string;
    fullName: string;
    username?: string;
    note?: string;
  };
  try {
    return await syncWorkspace({
      root: workspaceRoot(),
      fullName: t.fullName,
      cloneUrl: t.cloneUrl,
      branch: detail.ticket.branch,
      token: t.token ?? undefined,
      username: t.username,
    });
  } catch (err) {
    // 로컬 변경 보호로 멈춘 것은 사용자가 바로 이해할 수 있게 그대로 보여 준다.
    if (err instanceof SyncBlocked) throw new Error(err.message);
    // 토큰 없이 받는 저장소(Azure DevOps·Bitbucket)는 로그인 안내를 붙인다
    if (!t.token && t.note) throw new Error(`${(err as Error).message}\n${t.note}`);
    throw err;
  }
}

// ───────────── Herdr 연동: Control Plane이 Herdr 탭을 열고, 에이전트 상태를 티켓에 알린다 ─────────────

const herdrExec: Exec = (bin, args) =>
  new Promise((ok) =>
    execFile(bin, args, { windowsHide: true, maxBuffer: 16 << 20, timeout: 20_000 }, (err, out, errOut) => ok({ ok: !err, out: String(out), err: String(errOut) })),
  );
type Watch = { projectId: string; ticketId: string; userId?: string; key: string; last: AgentState | null; turn?: number };
const watchFile = () => join(app.getPath("userData"), "herdr-watch.json");
let watches: Watch[] = [];
try {
  watches = JSON.parse(readFileSync(watchFile(), "utf8")) as Watch[];
} catch {
  watches = [];
}
const saveWatches = () => void writeFile(watchFile(), JSON.stringify(watches)).catch(() => undefined);

/** Herdr가 이 PC에 있는가 (화면에 "Herdr에서 작업 시작" 버튼을 보일지) */
ipcMain.handle("herdr:available", (e) => {
  assertSender(e);
  return { available: !!findHerdr() };
});

/** 티켓 작업을 Herdr에서 시작: 동기화 → 티켓 맥락 파일 → Herdr 탭(작업 폴더, Claude Code) → 상태 지켜보기 */
ipcMain.handle("herdr:start", async (e, args: { projectId: string; ticketId: string; userId?: string }) => {
  assertSender(e);
  const bins = findHerdr();
  if (!bins) throw new Error("이 PC에서 Herdr 앱을 찾지 못했습니다. Herdr를 설치하거나 HERDR_APP_BIN에 위치를 알려 주세요");
  const synced = await syncTicket(args);
  const detail = (await apiFetch(`/projects/${args.projectId}/tickets/${args.ticketId}`, args.userId)) as {
    ticket: Parameters<typeof ticketContext>[0];
    spec?: TicketSpec | null;
  };
  const t = detail.ticket;
  const ctxFile = writeContextFile(t.key, ticketContext(t, { dir: synced.dir, spec: detail.spec }));
  const tab = await openTicketTab(herdrExec, bins, { key: t.key, folder: synced.dir, contextFile: ctxFile });
  if (!watches.some((w) => w.ticketId === args.ticketId)) watches.push({ ...args, key: t.key, last: null });
  saveWatches();
  void herdrTick();
  return { ...tab, dir: synced.dir, action: synced.action };
});

let ticking = false;
async function herdrTick() {
  if (ticking || !watches.length) return;
  const bins = findHerdr();
  if (!bins) return;
  ticking = true;
  try {
    const changes = await pollStates(herdrExec, bins, watches);
    for (const c of changes) {
      const w = watches.find((x) => x.key === c.key)!;
      try {
        await apiFetch(`/projects/${w.projectId}/tickets/${w.ticketId}/agent`, w.userId, { method: "POST", body: { state: c.state, tool: "herdr" } });
        w.last = c.state;
        if (c.turn !== undefined) w.turn = c.turn;
      } catch {
        /* 서버가 잠깐 꺼져 있으면 다음에 다시 */
      }
    }
    // 탭이 닫혀 멈춘 티켓은 그만 지켜본다
    watches = watches.filter((w) => w.last !== "stopped");
    if (changes.length) saveWatches();
  } catch {
    /* Herdr가 꺼져 있으면 다음에 다시 */
  } finally {
    ticking = false;
  }
}
setInterval(() => void herdrTick(), 5000).unref();

// ───────────── Control Plane 안에서 보기 (선택안 C): 티켓의 Herdr 터미널에 붙어 화면에 그린다 ─────────────
// node-pty(Windows용 미리 빌드된 파일 포함)로 `hc attach <터미널>`을 돌린다. 창을 닫으면 붙기만 끝나고 에이전트는 Herdr에서 계속 돈다.

interface Pty {
  onData(cb: (d: string) => void): void;
  onExit(cb: (e: { exitCode: number }) => void): void;
  write(d: string): void;
  resize(cols: number, rows: number): void;
  kill(): void;
}
type Spawn = (file: string, args: string[], opts: { name: string; cols: number; rows: number; cwd: string; env: NodeJS.ProcessEnv }) => Pty;
let ptySpawn: Spawn | null | undefined;
function loadPty(): Spawn | null {
  if (ptySpawn !== undefined) return ptySpawn;
  try {
    // eslint-disable-next-line @typescript-eslint/no-require-imports
    ptySpawn = (require("node-pty") as { spawn: Spawn }).spawn;
  } catch {
    ptySpawn = null;
  }
  return ptySpawn;
}
const terms = new Map<string, { pty: Pty; owner: Electron.WebContents }>();
const clampDim = (n: unknown, lo: number, hi: number, d: number) => (typeof n === "number" && Number.isFinite(n) ? Math.min(hi, Math.max(lo, Math.floor(n))) : d);

ipcMain.handle("term:available", (e) => {
  assertSender(e);
  const bins = findHerdr();
  return { available: !!bins?.hc && !!loadPty() };
});

/** 티켓의 Herdr 터미널에 붙는다. 반환한 id로 쓰기·크기·닫기 */
ipcMain.handle("term:open", async (e, args: { projectId: string; ticketId: string; userId?: string; cols?: number; rows?: number }) => {
  assertSender(e);
  const bins = findHerdr();
  const spawn = loadPty();
  if (!bins?.hc || !spawn) throw new Error("이 PC에서 Herdr 코어(hc)나 터미널 모듈을 찾지 못했습니다");
  const detail = (await apiFetch(`/projects/${args.projectId}/tickets/${args.ticketId}`, args.userId)) as { ticket: { key: string } };
  const cmd = await attachCommand(herdrExec, bins, detail.ticket.key);
  if (!cmd) throw new Error(`Herdr에 ${detail.ticket.key} 탭이 없습니다. 먼저 "Herdr에서 작업 시작"을 누르세요`);
  const id = randomUUID();
  const pty = spawn(cmd.file, cmd.args, {
    name: "xterm-256color",
    cols: clampDim(args.cols, 20, 400, 120),
    rows: clampDim(args.rows, 5, 200, 32),
    cwd: app.getPath("home"),
    env: process.env,
  });
  const owner = e.sender;
  terms.set(id, { pty, owner });
  pty.onData((d) => {
    if (!owner.isDestroyed()) owner.send("term:data", id, d);
  });
  pty.onExit(({ exitCode }) => {
    terms.delete(id);
    if (!owner.isDestroyed()) owner.send("term:exit", id, exitCode);
  });
  owner.once("destroyed", () => {
    terms.get(id)?.pty.kill();
    terms.delete(id);
  });
  return { id, terminal: cmd.terminal, key: detail.ticket.key };
});

ipcMain.on("term:write", (e, id: string, data: string) => {
  const t = terms.get(id);
  if (t && t.owner === e.sender && typeof data === "string" && data.length <= 64 * 1024) t.pty.write(data);
});
ipcMain.on("term:resize", (e, id: string, cols: number, rows: number) => {
  const t = terms.get(id);
  if (t && t.owner === e.sender) t.pty.resize(clampDim(cols, 20, 400, 120), clampDim(rows, 5, 200, 32));
});
ipcMain.handle("term:close", (e, id: string) => {
  assertSender(e);
  const t = terms.get(id);
  if (t && t.owner === e.sender) {
    t.pty.kill();
    terms.delete(id);
  }
  return { closed: true };
});

/** 제출 대상: 티켓의 draft 브랜치와 연결된 저장소 이름 */
async function submitTarget(args: { projectId: string; ticketId: string; userId?: string }) {
  const detail = (await apiFetch(`/projects/${args.projectId}/tickets/${args.ticketId}`, args.userId)) as {
    ticket: { branch: string | null };
  };
  if (!detail.ticket.branch) throw new Error("이 티켓에는 아직 draft 브랜치가 없습니다");
  const gh = (await apiFetch(`/projects/${args.projectId}/github`, args.userId)) as { link?: { fullName: string } | null };
  // GitHub 저장소가 없으면 GitLab, Azure DevOps, Bitbucket 저장소 순서
  const link =
    gh.link ??
    ((await apiFetch(`/projects/${args.projectId}/gitlab`, args.userId)) as { link?: { fullName: string } | null }).link ??
    ((await apiFetch(`/projects/${args.projectId}/azure`, args.userId)) as { link?: { fullName: string } | null }).link ??
    ((await apiFetch(`/projects/${args.projectId}/bitbucket`, args.userId)) as { link?: { fullName: string } | null }).link;
  if (!link) throw new Error("프로젝트에 연결된 저장소가 없습니다");
  return { branch: detail.ticket.branch, fullName: link.fullName };
}

const blocked = (err: unknown): never => {
  if (err instanceof SyncBlocked) throw new Error(err.message);
  throw err;
};

/** 제출 전 미리보기: 바뀐 파일 목록 (내용은 보내지 않는다) */
ipcMain.handle("workspace:changes", async (e, args: { projectId: string; ticketId: string; userId?: string }) => {
  assertSender(e);
  const target = await submitTarget(args);
  const r = await collectChanges({ root: workspaceRoot(), ...target }).catch(blocked);
  return { baseSha: r.baseSha, changes: r.changes.map(({ path, action, bytes }) => ({ path, action, bytes })) };
});

/** 작업 폴더의 변경을 티켓에 제출한다. 서버가 GitHub 원본과 비교해 diff를 만든다. */
ipcMain.handle(
  "workspace:submit",
  async (e, args: { projectId: string; ticketId: string; userId?: string; message: string }) => {
    assertSender(e);
    const target = await submitTarget(args);
    const r = await collectChanges({ root: workspaceRoot(), ...target }).catch(blocked);
    if (r.changes.length === 0) throw new Error("바뀐 파일이 없습니다");
    return apiFetch(`/projects/${args.projectId}/tickets/${args.ticketId}/submissions`, args.userId, {
      method: "POST",
      body: {
        baseSha: r.baseSha,
        message: args.message,
        changes: r.changes.map(({ path, action, contentBase64, mode }) => ({ path, action, contentBase64, mode })),
      },
    });
  },
);

/** 티켓 작업 폴더를 탐색기(Finder)로 연다. 경로는 화면이 아니라 서버의 티켓·저장소 정보로 다시 계산한다. */
ipcMain.handle("workspace:open", async (e, args: { projectId: string; ticketId: string; userId?: string }) => {
  assertSender(e);
  const t = await submitTarget(args);
  const err = await shell.openPath(ticketDir(workspaceRoot(), t.fullName, t.branch));
  if (err) throw new Error(`폴더를 열 수 없습니다: ${err}`);
});

// 초대 링크: 설치된 앱만 controlplane:// 을 맡는다 (개발 실행은 레지스트리를 건드리지 않는다)
if (app.isPackaged) {
  if (!app.requestSingleInstanceLock()) app.quit();
  app.setAsDefaultProtocolClient(PROTOCOL);
}
/** 이미 떠 있는 앱에 링크가 오면 그 프로젝트로 */
function openLink(url: string | undefined) {
  const link = url ? parseDeepLink(url) : null;
  const win = BrowserWindow.getAllWindows()[0];
  if (!link) return win?.focus();
  if (!win) return void (pendingProject = link.project);
  if (win.isMinimized()) win.restore();
  win.focus();
  // 서버를 켜는 중이면 다 켠 뒤에 연다
  if (win.webContents.getURL().startsWith("data:")) pendingProject = link.project;
  else void win.loadURL(projectUrl(WEB_URL, link.project));
}
app.on("second-instance", (_e, argv) => openLink(argv.find((a) => a.startsWith(`${PROTOCOL}:`))));
app.on("open-url", (e, url) => {
  e.preventDefault();
  if (app.isReady()) openLink(url);
  else pendingProject = parseDeepLink(url)?.project;
});

void app.whenReady().then(() => {
  // macOS 개발 실행에서는 Dock에 Electron 기본 아이콘이 뜨므로 직접 바꾼다.
  app.dock?.setIcon(APP_ICON);
  createWindow();
});
// 앱이 켠 서버는 앱과 함께 끈다
app.on("will-quit", () => servers?.stop());
app.on("window-all-closed", () => {
  if (process.platform !== "darwin") app.quit();
});
app.on("activate", () => {
  if (BrowserWindow.getAllWindows().length === 0) createWindow();
});
