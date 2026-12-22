/**
 * «이 PC를 팀 서버로» (docs/specs/team-server.md §4.4~4.6).
 * 서버 묶음(apps/api/bundle, 설치본은 resources/team-server)을 Electron 자신을 node 로 써서(ELECTRON_RUN_AS_NODE=1) 자식 프로세스로 띄운다.
 * - 데이터 폴더: 앱 사용자 폴더/team-server (내장 DB pg/, master.key, setup-code.txt, server.log)
 * - 종료 코드 0(처음 설정 뒤 다시 시작)이면 다시 띄우고, 그 밖은 3번까지 다시 띄운 뒤 멈춘다
 * - 새 마이그레이션이 든 판으로 처음 켤 때 DB 폴더를 backups/ 에 복사한다 (최근 3개)
 */
import { type ChildProcess, execFile, spawn } from "node:child_process";
import { appendFileSync, cpSync, createWriteStream, existsSync, mkdirSync, readdirSync, readFileSync, rmSync, writeFileSync } from "node:fs";
import { mkdir, readFile, writeFile } from "node:fs/promises";
import type { NetworkInterfaceInfo } from "node:os";
import { dirname, join } from "node:path";
import { Transform } from "node:stream";
import { freePort, killTree } from "./servers";

export type TeamServerState =
  | { state: "off" }
  | { state: "starting"; url: string }
  | { state: "setup"; url: string; setupCode: string }
  | { state: "on"; url: string }
  | { state: "failed"; message: string; logFile: string };

export type AddressCandidate = { url: string; kind: "private" | "hostname" | "public"; label: string };

/** 팀 서버 설정 (앱 사용자 폴더/team-server.json) */
export interface TeamServerConfig {
  /** 앱을 켤 때 팀 서버도 켠다 */
  enabled: boolean;
  /** 팀원이 붙는 주소 (= API_PUBLIC_URL). GitHub App 의 로그인 주소가 이것으로 정해진다 */
  publicUrl: string;
  port: number;
  /** 처음 설정(GitHub App 만들기)을 마쳤을 때의 주소. 지금 주소와 다르면 로그인이 깨지므로 알린다 */
  githubUrl?: string;
  /** Windows 시작 때 자동 실행 (트레이로) */
  autoStart?: boolean;
  /** 창을 처음 닫을 때 한 번 알렸는지 */
  closeNoticeShown?: boolean;
}

export const TEAM_PORT = 4320;
export const TEAM_PORT_SPAN = 10;

export async function loadTeamConfig(file: string): Promise<TeamServerConfig | null> {
  try {
    const j = JSON.parse(await readFile(file, "utf8")) as Partial<TeamServerConfig>;
    if (typeof j.publicUrl !== "string" || typeof j.port !== "number") return null;
    return { enabled: !!j.enabled, publicUrl: j.publicUrl, port: j.port, githubUrl: j.githubUrl, autoStart: !!j.autoStart, closeNoticeShown: !!j.closeNoticeShown };
  } catch {
    return null;
  }
}

export async function saveTeamConfig(file: string, c: TeamServerConfig) {
  await mkdir(dirname(file), { recursive: true });
  await writeFile(file, `${JSON.stringify(c, null, 2)}\n`);
}

/** 사설(사내망) IPv4 인지: 10/8, 172.16/12, 192.168/16, Tailscale 100.64/10 */
export function isPrivateIPv4(ip: string): boolean {
  const m = /^(\d+)\.(\d+)\.\d+\.\d+$/.exec(ip);
  if (!m) return false;
  const [a, b] = [Number(m[1]), Number(m[2])];
  return a === 10 || (a === 172 && b >= 16 && b <= 31) || (a === 192 && b === 168) || (a === 100 && b >= 64 && b <= 127);
}

/** 주소가 공인 IP 인지 (경고용). 이름이면 false */
/**
 * Windows 네트워크 프로필 중 «공용»인 연결 이름. 공용이면 방화벽이 팀원의 접속을 막거나(«개인»만 허용했을 때),
 * 같은 망의 모르는 기기에도 열린다. Get-NetConnectionProfile 의 NetworkCategory: 0 공용, 1 개인, 2 도메인
 */
export function parsePublicNetworks(json: string): string[] {
  let v: unknown;
  try {
    v = JSON.parse(json);
  } catch {
    return [];
  }
  const rows = (Array.isArray(v) ? v : [v]) as { alias?: unknown; c?: unknown }[];
  return rows.filter((r) => r && Number(r.c) === 0).map((r) => String(r.alias ?? "네트워크"));
}

/** 이 PC 의 «공용» 네트워크 (Windows 가 아니거나 알 수 없으면 빈 목록) */
export function publicNetworks(): Promise<string[]> {
  if (process.platform !== "win32") return Promise.resolve([]);
  const ps =
    "[Console]::OutputEncoding=[Text.Encoding]::UTF8; Get-NetConnectionProfile | Select-Object @{n='alias';e={$_.InterfaceAlias}}, @{n='c';e={[int]$_.NetworkCategory}} | ConvertTo-Json -Compress";
  return new Promise((resolve) =>
    execFile("powershell.exe", ["-NoProfile", "-NonInteractive", "-Command", ps], { timeout: 8000, windowsHide: true }, (err, out) => resolve(err ? [] : parsePublicNetworks(String(out).trim()))),
  );
}

export function isPublicAddress(url: string): boolean {
  let host: string;
  try {
    host = new URL(url).hostname;
  } catch {
    return false;
  }
  if (!/^\d+\.\d+\.\d+\.\d+$/.test(host)) return false;
  return !isPrivateIPv4(host) && !host.startsWith("127.") && !host.startsWith("169.254.");
}

/** 팀원이 붙을 수 있는 주소 후보: 사설 IPv4 → PC 이름 → 공인 IPv4 순. 루프백·링크 로컬은 뺀다 */
export function addressCandidates(ifaces: NodeJS.Dict<NetworkInterfaceInfo[]>, hostname: string, port: number): AddressCandidate[] {
  const out: AddressCandidate[] = [];
  const seen = new Set<string>();
  const add = (c: AddressCandidate) => {
    if (seen.has(c.url)) return;
    seen.add(c.url);
    out.push(c);
  };
  const v4 = Object.entries(ifaces).flatMap(([name, list]) =>
    (list ?? []).filter((i) => i.family === "IPv4" && !i.internal && !i.address.startsWith("169.254.")).map((i) => ({ name, ip: i.address })),
  );
  for (const { name, ip } of v4.filter((x) => isPrivateIPv4(x.ip))) add({ url: `http://${ip}:${port}`, kind: "private", label: `${ip} (${name})` });
  if (hostname) add({ url: `http://${hostname.toLowerCase()}:${port}`, kind: "hostname", label: `PC 이름 ${hostname}` });
  for (const { name, ip } of v4.filter((x) => !isPrivateIPv4(x.ip))) add({ url: `http://${ip}:${port}`, kind: "public", label: `${ip} (${name}, 공인)` });
  return out;
}

/** 묶음의 마이그레이션 수 (drizzle/meta/_journal.json) */
export function migrationCount(bundleDir: string): number {
  try {
    const j = JSON.parse(readFileSync(join(bundleDir, "drizzle", "meta", "_journal.json"), "utf8")) as { entries?: unknown[] };
    return j.entries?.length ?? 0;
  } catch {
    return 0;
  }
}

/**
 * 새 마이그레이션이 든 판으로 처음 켤 때 DB 폴더를 복사해 둔다. 최근 keep 개만 남긴다.
 * 반환: 만든 백업 폴더 (안 만들었으면 null)
 */
export function backupBeforeMigrations(dataDir: string, bundleDir: string, now = new Date(), keep = 3): string | null {
  const pg = join(dataDir, "pg");
  const mark = join(dataDir, "migrations.txt");
  const want = migrationCount(bundleDir);
  const had = existsSync(mark) ? Number(readFileSync(mark, "utf8").trim()) || 0 : 0;
  let made: string | null = null;
  if (existsSync(pg) && want > had) {
    const stamp = now.toISOString().replace(/[-:]/g, "").replace(/\..*$/, "").replace("T", "-");
    const backups = join(dataDir, "backups");
    made = join(backups, `pg-${stamp}`);
    mkdirSync(backups, { recursive: true });
    cpSync(pg, made, { recursive: true });
    const all = readdirSync(backups).filter((n) => n.startsWith("pg-")).sort();
    for (const old of all.slice(0, Math.max(0, all.length - keep))) rmSync(join(backups, old), { recursive: true, force: true });
  }
  return made;
}

/** 묶음이 켜진 뒤 부른다: 이번 판의 마이그레이션 수를 남긴다 */
export function markMigrations(dataDir: string, bundleDir: string) {
  writeFileSync(join(dataDir, "migrations.txt"), String(migrationCount(bundleDir)));
}

interface StartOptions {
  bundleDir: string;
  dataDir: string;
  publicUrl: string;
  port: number;
  /** 묶음을 돌릴 프로그램. 기본: Electron 자신 (ELECTRON_RUN_AS_NODE=1) */
  node?: { path: string; env?: NodeJS.ProcessEnv };
  /** 서버에 더 줄 환경 변수 (시험: 가짜 GitHub 주소 등) */
  env?: NodeJS.ProcessEnv;
  onState?: (s: TeamServerState) => void;
  /** 다시 띄우기 전 기다림 (시험에서 줄인다) */
  restartDelayMs?: number;
  healthTimeoutMs?: number;
}

/** 팀 서버 한 벌을 띄우고 지켜본다 */
export class TeamServer {
  private child?: ChildProcess;
  private stopping = false;
  private failures = 0;
  private _state: TeamServerState = { state: "off" };
  private opts?: StartOptions;

  get state() {
    return this._state;
  }
  get logFile() {
    return this.opts ? join(this.opts.dataDir, "server.log") : "";
  }

  private set(s: TeamServerState) {
    this._state = s;
    this.opts?.onState?.(s);
  }

  /** 켜고 /health 가 답할 때까지 기다린다. 이미 켜져 있으면 그대로 */
  async start(o: StartOptions): Promise<TeamServerState> {
    if (this.child && this.child.exitCode === null) return this._state;
    this.opts = o;
    this.stopping = false;
    this.failures = 0;
    mkdirSync(o.dataDir, { recursive: true });
    if (!existsSync(join(o.bundleDir, "main.mjs"))) {
      this.set({ state: "failed", message: `서버 묶음이 없습니다: ${o.bundleDir}`, logFile: this.logFile });
      return this._state;
    }
    backupBeforeMigrations(o.dataDir, o.bundleDir);
    return this.spawnOnce();
  }

  private async spawnOnce(): Promise<TeamServerState> {
    const o = this.opts!;
    this.set({ state: "starting", url: o.publicUrl });
    const log = createWriteStream(this.logFile, { flags: "a" });
    log.write(`\n===== ${new Date().toISOString()} 팀 서버 시작 (포트 ${o.port}, ${o.publicUrl}) =====\n`);
    const node = o.node ?? { path: process.execPath, env: { ELECTRON_RUN_AS_NODE: "1" } };
    const child = spawn(node.path, [join(o.bundleDir, "main.mjs"), "--lite"], {
      cwd: o.dataDir,
      env: {
        ...process.env,
        ...node.env,
        CP_TEAM_SERVER: "1",
        NODE_ENV: "production",
        CP_DATA_DIR: o.dataDir,
        API_PORT: String(o.port),
        API_PUBLIC_URL: o.publicUrl,
        ...o.env,
      },
      windowsHide: true,
      stdio: ["ignore", "pipe", "pipe", "ipc"],
    });
    this.child = child;
    // 로그에는 색 코드(ANSI)를 빼고 남긴다 (메모장으로 «로그 열기» 할 때 깨진 글자가 없게)
    child.stdout?.pipe(stripAnsi()).pipe(log, { end: false });
    child.stderr?.pipe(stripAnsi()).pipe(log, { end: false });
    child.once("exit", (code) => {
      log.write(`===== 종료 (코드 ${code}) =====\n`);
      log.end();
      if (this.child === child) this.child = undefined;
      if (this.stopping) return this.set({ state: "off" });
      // 0: 처음 설정을 마치고 다시 시작해 달라는 것. 그 밖은 3번까지 다시
      if (code !== 0 && ++this.failures > 3) {
        return this.set({ state: "failed", message: `팀 서버가 계속 멈춥니다 (종료 코드 ${code}). 로그를 확인하세요`, logFile: this.logFile });
      }
      setTimeout(() => void this.spawnOnce(), o.restartDelayMs ?? 1000);
    });
    const ok = await this.waitHealthy(child, o.healthTimeoutMs ?? 90_000);
    if (!ok) {
      if (this.child === child && !this.stopping && child.exitCode === null) {
        this.set({ state: "failed", message: "팀 서버가 제때 켜지지 않았습니다. 로그를 확인하세요", logFile: this.logFile });
      }
      return this._state;
    }
    markMigrations(o.dataDir, o.bundleDir);
    await this.refresh();
    return this._state;
  }

  private async waitHealthy(child: ChildProcess, timeoutMs: number) {
    const until = Date.now() + timeoutMs;
    while (Date.now() < until) {
      if (child.exitCode !== null || this.child !== child) return false;
      try {
        const r = await fetch(`http://127.0.0.1:${this.opts!.port}/health`, { signal: AbortSignal.timeout(1500) });
        if (r.ok) return true;
      } catch {
        /* 아직 */
      }
      await new Promise((r) => setTimeout(r, 300));
    }
    return false;
  }

  /** 처음 설정 전인지 다시 본다 (처음 설정 뒤 다시 시작하면 바뀐다) */
  async refresh(): Promise<TeamServerState> {
    const o = this.opts;
    if (!o || !this.child) return this._state;
    try {
      const r = await fetch(`http://127.0.0.1:${o.port}/auth/config`, { signal: AbortSignal.timeout(3000) });
      const j = (await r.json()) as { mode?: string };
      if (j.mode === "setup") {
        let code = "";
        try {
          code = readFileSync(join(o.dataDir, "setup-code.txt"), "utf8").trim();
        } catch {
          /* 서버가 아직 쓰지 않음 */
        }
        this.set({ state: "setup", url: o.publicUrl, setupCode: code });
      } else this.set({ state: "on", url: o.publicUrl });
    } catch {
      /* 다시 시작하는 중 */
    }
    return this._state;
  }

  /** 끈다: 먼저 정상 종료를 부탁하고(내장 DB 를 닫게), 5초 안에 안 끝나면 강제로 */
  async stop(): Promise<void> {
    this.stopping = true;
    const child = this.child;
    if (!child || child.exitCode !== null) {
      this.set({ state: "off" });
      return;
    }
    const done = new Promise<void>((r) => child.once("exit", () => r()));
    try {
      child.send({ type: "cp:stop" });
    } catch {
      killTree(child);
    }
    const t = setTimeout(() => killTree(child), 5000);
    await done;
    clearTimeout(t);
  }

  /** 앱이 끝날 때: 기다리지 않고 정상 종료를 부탁한 뒤 잠시 뒤 강제로 */
  stopNow() {
    this.stopping = true;
    const child = this.child;
    if (!child || child.exitCode !== null) return;
    // 앱이 먼저 끝나 exit 이벤트의 «종료» 줄을 못 남기므로 여기서 바로 남긴다
    try {
      appendFileSync(this.logFile, `===== ${new Date().toISOString()} 앱을 끝내며 팀 서버를 끕니다 =====\n`);
    } catch {
      /* 로그를 못 써도 끄기는 계속 */
    }
    try {
      child.send({ type: "cp:stop" });
    } catch {
      /* 이미 끊김 */
    }
    setTimeout(() => killTree(child), 3000).unref();
  }
}

/** 흐르는 글에서 ANSI 색·커서 코드를 뺀다 */
export function stripAnsi() {
  // 조각 경계에서 한글(여러 바이트)이 잘리지 않게 이어서 읽는다
  const dec = new TextDecoder("utf-8");
  // eslint-disable-next-line no-control-regex
  const strip = (t: string) => t.replace(/\x1b\[[0-9;?]*[ -/]*[@-~]/g, "");
  return new Transform({
    transform(chunk: Buffer, _enc, cb) {
      cb(null, strip(dec.decode(chunk, { stream: true })));
    },
    flush(cb) {
      cb(null, strip(dec.decode()));
    },
  });
}

/** 쓸 포트: 저장한 포트가 비어 있으면 그것, 아니면 4320~4329 중 빈 곳 */
export async function choosePort(saved?: number): Promise<number> {
  if (saved) {
    try {
      return await freePort(saved, 1);
    } catch {
      /* 다른 프로그램이 씀 */
    }
  }
  return freePort(TEAM_PORT, TEAM_PORT_SPAN);
}
