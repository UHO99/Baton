/**
 * 개발 실행에서 데스크톱 앱이 API·웹 서버를 직접 켜고 끈다. (창 하나로 시작: 서버 창을 따로 띄우지 않는다)
 * - 이미 떠 있는 서버(pnpm dev:lite 등)가 있으면 그대로 쓴다.
 * - 포트가 다른 프로그램에 잡혀 있으면 빈 포트를 고른다.
 * - 서버가 못 뜨면 출력에서 원인을 골라 화면에 알려 준다 (내장 DB 마이그레이션, 포트 등).
 */
import { type ChildProcess, spawn, spawnSync } from "node:child_process";
import { appendFileSync, existsSync, mkdirSync } from "node:fs";
import { createServer, Socket } from "node:net";
import { join } from "node:path";

export interface Ports {
  api: number;
  web: number;
}

export type Diagnosis =
  | { kind: "migration"; message: string }
  | { kind: "port"; message: string }
  | { kind: "missing"; message: string }
  | { kind: "unknown"; message: string };

/** 서버 출력의 끝부분에서 못 뜬 이유를 고른다 */
export function diagnose(output: string): Diagnosis {
  const tail = output.slice(-4000);
  const mig = /\[CP_DB_MIGRATION_FAILED\][^\n]*/.exec(tail);
  if (mig) return { kind: "migration", message: `내장 DB 의 마이그레이션 기록이 파일과 맞지 않습니다. (${mig[0].replace(/^\[CP_DB_MIGRATION_FAILED\]\s*/, "")})` };
  if (/already exists/.test(tail) && /migrat|Failed query/i.test(tail)) return { kind: "migration", message: "내장 DB 의 마이그레이션 기록이 파일과 맞지 않습니다." };
  if (/EADDRINUSE|포트를 이미/.test(tail)) return { kind: "port", message: "포트를 다른 프로그램이 쓰고 있습니다." };
  if (/EACCES|예약해 두어/.test(tail)) return { kind: "port", message: "Windows 가 이 포트를 예약해 두어 열 수 없습니다." };
  if (/Cannot find (module|package)|ERR_MODULE_NOT_FOUND/.test(tail)) return { kind: "missing", message: "필요한 패키지가 없습니다. 저장소 폴더에서 pnpm install 을 한 번 실행하세요." };
  const last = tail.trim().split("\n").filter(Boolean).slice(-3).join(" / ");
  return { kind: "unknown", message: last ? `서버가 멈췄습니다: ${last.slice(0, 300)}` : "서버가 응답하지 않습니다." };
}

/** 주소가 응답하면 null, 아니면 이유 */
export async function probe(url: string, ms = 1500): Promise<string | null> {
  try {
    const res = await fetch(url, { signal: AbortSignal.timeout(ms) });
    return res.status < 500 ? null : `HTTP ${res.status}`;
  } catch (e) {
    return (e as { cause?: { code?: string } }).cause?.code ?? (e as Error).name;
  }
}

/** 우리 API 인지: /health 가 { ok: true } */
export async function isOurApi(port: number) {
  try {
    const res = await fetch(`http://localhost:${port}/health`, { signal: AbortSignal.timeout(1500) });
    return res.ok && ((await res.json()) as { ok?: unknown }).ok === true;
  } catch {
    return false;
  }
}

/** 아무도 듣고 있지 않고, 우리가 열 수도 있는 포트인지 (Windows 예약 범위도 걸러진다) */
export async function isFree(port: number): Promise<boolean> {
  const taken = await new Promise<boolean>((done) => {
    const s = new Socket();
    s.setTimeout(500);
    s.once("connect", () => (s.destroy(), done(true)));
    s.once("timeout", () => (s.destroy(), done(false)));
    s.once("error", () => done(false));
    s.connect(port, "127.0.0.1");
  });
  if (taken) return false;
  return new Promise((done) => {
    const srv = createServer();
    srv.once("error", () => done(false));
    srv.listen(port, "0.0.0.0", () => srv.close(() => done(true)));
  });
}

export async function freePort(preferred: number, span = 30): Promise<number> {
  for (let p = preferred; p < preferred + span; p++) if (await isFree(p)) return p;
  throw new Error(`${preferred}~${preferred + span - 1} 사이에 빈 포트가 없습니다`);
}

export interface Launched {
  ports: Ports;
  /** 이미 떠 있던 서버를 썼는지 */
  reused: boolean;
  /** 기본 포트가 아니어서 알려 줄 것 (GitHub 로그인 주소 등) */
  notes: string[];
  stop: () => void;
}

export class StartFailed extends Error {
  constructor(
    readonly diagnosis: Diagnosis,
    readonly logFile: string,
  ) {
    super(diagnosis.message);
  }
}

interface Options {
  root: string;
  /** 기본 포트 (start-desktop.cmd 와 같다) */
  prefer?: Ports;
  /** 이미 떠 있으면 그대로 쓸 서버 (기본: 내장 DB 4310, pnpm dev 4000) */
  reuse?: Ports[];
  onStatus?: (line: string) => void;
  timeoutMs?: number;
  /** 시험용: 내장 DB 폴더 */
  pgliteDir?: string;
  /** GitHub 웹훅 중계(smee)를 켤지. 시험에서는 끈다 (외부 서비스를 부르지 않게) */
  relay?: boolean;
  /** 서버에 더 줄 환경 변수 (.env 보다 앞선다) */
  env?: NodeJS.ProcessEnv;
  /** 서버를 돌릴 node. 기본은 Electron 자신을 node 로 쓴다 (따로 설치할 것 없음) */
  node?: { path: string; env?: NodeJS.ProcessEnv };
  logDir: string;
}

const tsxCli = (root: string) => join(root, "apps", "api", "node_modules", "tsx", "dist", "cli.mjs");
const viteCli = (root: string) => join(root, "apps", "web", "node_modules", "vite", "bin", "vite.js");

/** 자식 프로세스를 그 아래 프로세스까지 끈다 (tsx·vite 는 자식을 또 띄운다) */
export function killTree(child: ChildProcess) {
  if (child.exitCode !== null || child.pid === undefined) return;
  if (process.platform === "win32") spawnSync("taskkill", ["/pid", String(child.pid), "/T", "/F"], { windowsHide: true });
  else {
    try {
      process.kill(-child.pid, "SIGTERM");
    } catch {
      child.kill("SIGTERM");
    }
  }
}

export async function launchServers(o: Options): Promise<Launched> {
  const prefer = o.prefer ?? { api: 4310, web: 5173 };
  const status = o.onStatus ?? (() => {});
  // 이미 떠 있으면 그대로 (예전 방식으로 서버 창을 띄워 둔 경우)
  for (const p of o.reuse ?? [prefer, { api: 4000, web: 5173 }]) {
    if ((await isOurApi(p.api)) && (await probe(`http://localhost:${p.web}`)) === null) {
      status("이미 켜져 있는 서버를 씁니다");
      return { ports: p, reused: true, notes: [], stop: () => {} };
    }
  }
  for (const f of [tsxCli(o.root), viteCli(o.root)]) {
    if (!existsSync(f)) throw new StartFailed({ kind: "missing", message: "필요한 패키지가 없습니다. 저장소 폴더에서 pnpm install 을 한 번 실행하세요." }, "");
  }
  const notes: string[] = [];
  const api = (await isOurApi(prefer.api)) ? prefer.api : await freePort(prefer.api);
  const web = await freePort(prefer.web);
  if (api !== prefer.api) notes.push(`API 가 ${prefer.api} 대신 ${api} 포트를 씁니다. GitHub 로그인·웹훅 주소가 ${prefer.api} 로 등록돼 있으면 그동안은 동작하지 않습니다.`);
  if (web !== prefer.web) notes.push(`웹 화면이 ${prefer.web} 대신 ${web} 포트를 씁니다.`);

  mkdirSync(o.logDir, { recursive: true });
  const logFile = join(o.logDir, "servers.log");
  let output = "";
  const log = (tag: string) => (chunk: Buffer) => {
    const text = chunk.toString("utf8");
    output = (output + text).slice(-20000);
    try {
      appendFileSync(logFile, text.replace(/^/gm, `[${tag}] `));
    } catch {
      /* 로그 실패는 무시 */
    }
  };
  appendFileSync(logFile, `\n==== ${new Date().toISOString()} api=${api} web=${web}\n`);

  const node = o.node ?? { path: process.execPath, env: { ELECTRON_RUN_AS_NODE: "1" } };
  const baseEnv = { ...process.env, ...node.env, FORCE_COLOR: "0", ...o.env };
  const children: ChildProcess[] = [];
  const run = (tag: string, args: string[], cwd: string, env: NodeJS.ProcessEnv) => {
    const c = spawn(node.path, args, { cwd, env: { ...baseEnv, ...env }, windowsHide: true, stdio: ["ignore", "pipe", "pipe"], detached: process.platform !== "win32" });
    c.stdout!.on("data", log(tag));
    c.stderr!.on("data", log(tag));
    children.push(c);
    return c;
  };
  const stop = () => children.forEach(killTree);

  const apiUrl = `http://localhost:${api}`;
  const webUrl = `http://localhost:${web}`;
  let apiProc: ChildProcess | undefined;
  if (!(await isOurApi(api))) {
    status("API 서버를 켜는 중…");
    apiProc = run("api", [tsxCli(o.root), "--env-file-if-exists=../../.env", "src/main.ts", "--lite"], join(o.root, "apps", "api"), {
      API_PORT: String(api),
      // 기본 포트가 아니면 이 웹 주소를 허용해야 로그인·요청이 된다 (.env 값보다 앞선다)
      ...(web !== 5173 ? { CORS_ORIGINS: `${webUrl},http://localhost:5173` } : {}),
      ...(o.pgliteDir ? { CP_PGLITE_DIR: o.pgliteDir } : {}),
    });
  }
  status("웹 화면을 준비하는 중…");
  const webProc = run("web", [viteCli(o.root), "--port", String(web), "--strictPort"], join(o.root, "apps", "web"), { VITE_API_URL: apiUrl });
  // GitHub 웹훅 중계: .env 에 WEBHOOK_PROXY_URL 이 없으면 스스로 끝난다 (코드 2)
  if (o.relay !== false) run("relay", [join(o.root, "scripts", "webhook-relay.mjs"), "--target", `${apiUrl}/github/webhook`], o.root, {});

  const deadline = Date.now() + (o.timeoutMs ?? 120_000);
  const exited = (c?: ChildProcess) => c !== undefined && c.exitCode !== null;
  for (;;) {
    if (exited(apiProc) || exited(webProc)) {
      await new Promise((r) => setTimeout(r, 300)); // 남은 출력을 마저 받는다
      stop();
      throw new StartFailed(diagnose(output), logFile);
    }
    const [a, w] = await Promise.all([isOurApi(api), probe(webUrl)]);
    if (a && w === null) break;
    if (Date.now() > deadline) {
      stop();
      throw new StartFailed(diagnose(output), logFile);
    }
    if (a) status("웹 화면을 준비하는 중…");
    await new Promise((r) => setTimeout(r, 400));
  }
  status("다 켜졌습니다");
  return { ports: { api, web }, reused: false, notes, stop };
}

/** 개발용 내장 DB 고치기 (API 를 끈 뒤). 백업을 먼저 만든다 */
export function repairDb(o: Pick<Options, "root" | "node" | "pgliteDir">): { ok: boolean; message: string; backup?: string } {
  const node = o.node ?? { path: process.execPath, env: { ELECTRON_RUN_AS_NODE: "1" } };
  const r = spawnSync(node.path, [tsxCli(o.root), "src/db/repair-cli.ts", ...(o.pgliteDir ? [o.pgliteDir] : [])], {
    cwd: join(o.root, "apps", "api"),
    env: { ...process.env, ...node.env, FORCE_COLOR: "0" },
    encoding: "utf8",
    windowsHide: true,
    timeout: 120_000,
  });
  const last = (r.stdout ?? "").trim().split("\n").pop() ?? "";
  try {
    const j = JSON.parse(last) as { ok: boolean; message?: string; backup?: string; applied?: { tag: string }[] };
    if (!j.ok) return { ok: false, message: j.message ?? "고치지 못했습니다" };
    const tags = (j.applied ?? []).map((a) => a.tag).join(", ");
    return { ok: true, backup: j.backup, message: tags ? `맞춘 마이그레이션: ${tags}` : "고칠 것이 없었습니다" };
  } catch {
    return { ok: false, message: (r.stderr || r.stdout || "DB 고치기를 실행하지 못했습니다").trim().slice(-400) };
  }
}
