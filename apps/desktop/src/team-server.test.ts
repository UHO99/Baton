/**
 * «이 PC를 팀 서버로» (team-server.ts): 주소 후보, 공인 IP, 버전 비교, 마이그레이션 전 백업,
 * 그리고 자식 프로세스 지켜보기 (가짜 서버로 빠르게 + 실제 서버 묶음이 있으면 실제로).
 */
import { existsSync, mkdirSync, mkdtempSync, readdirSync, rmSync, writeFileSync } from "node:fs";
import type { NetworkInterfaceInfo } from "node:os";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { afterAll, describe, expect, it } from "vitest";
import { compareVersions } from "./server-config";
import { addressCandidates, backupBeforeMigrations, isPublicAddress, loadTeamConfig, markMigrations, parsePublicNetworks, publicNetworks, saveTeamConfig, TeamServer, type TeamServerState } from "./team-server";

const tmp = mkdtempSync(join(tmpdir(), "cp-team-"));
afterAll(() => rmSync(tmp, { recursive: true, force: true }));
const NODE = { path: process.execPath, env: {} };

const nic = (address: string, internal = false) => ({ address, family: "IPv4", internal }) as NetworkInterfaceInfo;

describe("주소 후보", () => {
  it("사설 IPv4 → PC 이름 → 공인 순, 루프백·링크 로컬은 빠진다", () => {
    const c = addressCandidates(
      { Ethernet: [nic("192.168.0.10"), { address: "fe80::1", family: "IPv6", internal: false } as NetworkInterfaceInfo], Loopback: [nic("127.0.0.1", true)], Wifi: [nic("169.254.3.3"), nic("203.0.113.7")], Tailscale: [nic("100.101.1.2")] },
      "OFFICE-PC",
      4320,
    );
    expect(c.map((x) => [x.url, x.kind])).toEqual([
      ["http://192.168.0.10:4320", "private"],
      ["http://100.101.1.2:4320", "private"],
      ["http://office-pc:4320", "hostname"],
      ["http://203.0.113.7:4320", "public"],
    ]);
    expect(c[0]!.label).toBe("192.168.0.10 (Ethernet)");
  });
  it("공인 IP 만 경고한다", () => {
    expect(isPublicAddress("http://203.0.113.7:4320")).toBe(true);
    expect(isPublicAddress("http://8.8.8.8")).toBe(true);
    for (const u of ["http://192.168.0.10:4320", "http://10.0.0.1", "http://172.20.1.1", "http://100.64.0.1", "http://office-pc:4320", "http://127.0.0.1:4320"]) {
      expect(isPublicAddress(u), u).toBe(false);
    }
  });
});

describe("Windows 네트워크 프로필", () => {
  it("«공용»(0)인 연결 이름만 고른다. 하나뿐이면 객체로 오고, 깨졌으면 빈 목록", () => {
    expect(parsePublicNetworks('[{"alias":"이더넷 2","c":0},{"alias":"Wi-Fi","c":1},{"alias":"회사","c":2}]')).toEqual(["이더넷 2"]);
    expect(parsePublicNetworks('{"alias":"Wi-Fi","c":0}')).toEqual(["Wi-Fi"]);
    expect(parsePublicNetworks('{"alias":"Wi-Fi","c":1}')).toEqual([]);
    expect(parsePublicNetworks("")).toEqual([]);
  });
  it.runIf(process.platform === "win32")("이 PC 에서 실제로 읽힌다 (목록이 오고, 한글 이름이 깨지지 않는다)", async () => {
    const n = await publicNetworks();
    expect(Array.isArray(n)).toBe(true);
    for (const x of n) expect(x).not.toMatch(/\uFFFD|\?\?/);
    console.log("공용 네트워크:", n);
  });
});

describe("버전 비교", () => {
  it.each([
    ["0.2.0", "0.2.0", "same"],
    ["0.2.1", "0.2.0", "warn"],
    ["0.3.0", "0.2.5", "block"],
    ["1.4.0", "1.2.0", "warn"],
    ["2.0.0", "1.9.9", "block"],
    [null, "0.2.0", "unknown"],
    ["0.2.0", null, "unknown"],
    ["dev", "0.2.0", "unknown"],
  ] as const)("서버 %s · 앱 %s → %s", (a, b, want) => expect(compareVersions(a, b)).toBe(want));
});

describe("설정 파일", () => {
  it("저장하고 읽는다. 깨졌으면 null", async () => {
    const f = join(tmp, "cfg", "team-server.json");
    expect(await loadTeamConfig(f)).toBeNull();
    await saveTeamConfig(f, { enabled: true, publicUrl: "http://192.168.0.10:4320", port: 4320 });
    expect(await loadTeamConfig(f)).toMatchObject({ enabled: true, publicUrl: "http://192.168.0.10:4320", port: 4320, autoStart: false });
    writeFileSync(f, "{");
    expect(await loadTeamConfig(f)).toBeNull();
  });
});

describe("새 마이그레이션 전 DB 백업", () => {
  it("마이그레이션이 늘었을 때만, 최근 3개만 남긴다", () => {
    const data = join(tmp, "bk-data");
    const bundle = join(tmp, "bk-bundle");
    mkdirSync(join(bundle, "drizzle", "meta"), { recursive: true });
    const journal = (n: number) => writeFileSync(join(bundle, "drizzle", "meta", "_journal.json"), JSON.stringify({ entries: Array.from({ length: n }, (_, i) => ({ idx: i })) }));
    // 처음(DB 없음): 백업 없음
    journal(27);
    expect(backupBeforeMigrations(data, bundle)).toBeNull();
    mkdirSync(join(data, "pg"), { recursive: true });
    writeFileSync(join(data, "pg", "PG_VERSION"), "17");
    // 켜진 뒤 표시 → 같은 판으로 다시 켜면 백업 없음
    markMigrations(data, bundle);
    expect(backupBeforeMigrations(data, bundle)).toBeNull();
    // 새 판(마이그레이션 +1) → 백업
    for (let i = 0; i < 4; i++) {
      journal(28 + i);
      const b = backupBeforeMigrations(data, bundle, new Date(Date.UTC(2026, 11, 22, 10, 0, i)));
      expect(b && existsSync(join(b, "PG_VERSION"))).toBe(true);
      markMigrations(data, bundle);
    }
    expect(readdirSync(join(data, "backups"))).toEqual(["pg-20261222-100001", "pg-20261222-100002", "pg-20261222-100003"]);
  });
});

/** 가짜 서버 묶음: /health, /auth/config 에 답하고, /restart 를 받으면 종료 코드 0, /crash 면 1 로 끝난다. cp:stop 을 받으면 정상 종료 */
function fakeBundle(dir: string) {
  mkdirSync(join(dir, "drizzle", "meta"), { recursive: true });
  writeFileSync(join(dir, "drizzle", "meta", "_journal.json"), JSON.stringify({ entries: [{}] }));
  writeFileSync(
    join(dir, "main.mjs"),
    `import { createServer } from "node:http";
import { appendFileSync, existsSync, readFileSync, writeFileSync } from "node:fs";
const port = Number(process.env.API_PORT);
const runs = existsSync("runs.txt") ? Number(readFileSync("runs.txt", "utf8")) + 1 : 1;
writeFileSync("runs.txt", String(runs));
writeFileSync("env.json", JSON.stringify({ team: process.env.CP_TEAM_SERVER, data: process.env.CP_DATA_DIR, url: process.env.API_PUBLIC_URL, args: process.argv.slice(2) }));
// 처음에는 처음 설정 전, 한 번 다시 켜진 뒤에는 GitHub 로그인
const mode = runs > 1 ? "github" : "setup";
if (mode === "setup") writeFileSync("setup-code.txt", "ABCDE12345");
const srv = createServer((req, res) => {
  if (req.url === "/restart") { res.end("ok"); setTimeout(() => process.exit(0), 50); return; }
  if (req.url === "/crash") { res.end("ok"); setTimeout(() => process.exit(1), 50); return; }
  res.setHeader("content-type", "application/json");
  res.end(JSON.stringify(req.url === "/auth/config" ? { mode } : { ok: true, version: "0.1.0" }));
}).listen(port, "127.0.0.1");
process.on("message", (m) => { if (m && m.type === "cp:stop") { appendFileSync("stopped.txt", "graceful\\n"); srv.close(() => process.exit(0)); } });
`,
  );
}

describe("팀 서버 지켜보기 (가짜 서버)", () => {
  const bundle = join(tmp, "fake-bundle");
  const data = join(tmp, "fake-data");
  fakeBundle(bundle);
  const states: TeamServerState["state"][] = [];
  const t = new TeamServer();
  const port = 4396;
  const until = async (want: TeamServerState["state"], ms = 15000) => {
    const end = Date.now() + ms;
    while (Date.now() < end) {
      if (t.state.state === want) return;
      await new Promise((r) => setTimeout(r, 100));
    }
    throw new Error(`${want} 가 되지 않음 (지금 ${t.state.state})`);
  };
  afterAll(() => t.stop());

  it("켜면 처음 설정 전 + 코드, 종료 코드 0 이면 다시 켜져 GitHub 로그인, 끄면 정상 종료", async () => {
    const s = await t.start({ bundleDir: bundle, dataDir: data, publicUrl: `http://192.168.0.10:${port}`, port, node: NODE, onState: (x) => states.push(x.state), restartDelayMs: 50 });
    expect(s).toEqual({ state: "setup", url: `http://192.168.0.10:${port}`, setupCode: "ABCDE12345" });
    const { readFileSync } = await import("node:fs");
    expect(JSON.parse(readFileSync(join(data, "env.json"), "utf8"))).toEqual({ team: "1", data, url: `http://192.168.0.10:${port}`, args: ["--lite"] });

    await fetch(`http://127.0.0.1:${port}/restart`);
    await until("on");
    expect(readFileSync(join(data, "runs.txt"), "utf8")).toBe("2");

    await t.stop();
    expect(t.state.state).toBe("off");
    expect(readFileSync(join(data, "stopped.txt"), "utf8")).toBe("graceful\n");
    expect(states).toEqual(["starting", "setup", "starting", "on", "off"]);
    expect(readFileSync(join(data, "server.log"), "utf8")).toContain("종료 (코드 0)");
  });

  it("계속 멈추면 3번까지 다시 켠 뒤 실패로 멈춘다", async () => {
    const crash = join(tmp, "crash-bundle");
    mkdirSync(crash, { recursive: true });
    writeFileSync(join(crash, "main.mjs"), "process.exit(1)");
    const c = new TeamServer();
    const got: string[] = [];
    await c.start({ bundleDir: crash, dataDir: join(tmp, "crash-data"), publicUrl: "http://192.168.0.10:4397", port: 4397, node: NODE, onState: (x) => got.push(x.state), restartDelayMs: 20, healthTimeoutMs: 3000 });
    const end = Date.now() + 15000;
    while (c.state.state !== "failed" && Date.now() < end) await new Promise((r) => setTimeout(r, 100));
    expect(c.state).toMatchObject({ state: "failed", message: expect.stringContaining("계속 멈춥니다") });
    expect(got.filter((x) => x === "starting")).toHaveLength(4);
  });

  it("서버 묶음이 없으면 실패로 알린다", async () => {
    const c = new TeamServer();
    const s = await c.start({ bundleDir: join(tmp, "nope"), dataDir: join(tmp, "nope-data"), publicUrl: "http://x:1", port: 1, node: NODE });
    expect(s).toMatchObject({ state: "failed", message: expect.stringContaining("서버 묶음이 없습니다") });
  });
});

const REAL = join(__dirname, "..", "..", "api", "bundle");
describe.skipIf(!existsSync(join(REAL, "main.mjs")))("실제 서버 묶음", () => {
  it("빈 데이터 폴더에서 켜져 처음 설정 전이 되고, 끄면 내장 DB 를 닫고 끝난다. 다시 켜면 같은 DB 를 연다", async () => {
    const data = join(tmp, "real-data");
    const t = new TeamServer();
    const port = 4398;
    const s = await t.start({ bundleDir: REAL, dataDir: data, publicUrl: `http://127.0.0.1:${port}`, port, node: NODE, env: { CP_POLL_SECONDS: "0", CP_RELAY_URL: "", WEBHOOK_PROXY_URL: "", GITHUB_CLIENT_ID: "", GITHUB_APP_ID: "" } });
    expect(s.state).toBe("setup");
    expect((s as { setupCode: string }).setupCode).toMatch(/^[0-9A-F]{10}$/);
    const page = await fetch(`http://127.0.0.1:${port}/`);
    expect(page.headers.get("content-type")).toContain("text/html");
    await t.stop();
    const { readFileSync } = await import("node:fs");
    expect(readFileSync(join(data, "server.log"), "utf8")).toContain("서버를 끕니다");
    expect(existsSync(join(data, "pg", "PG_VERSION"))).toBe(true);
    // 다시 켜도 같은 DB (마이그레이션 표시가 있으니 백업 없음)
    expect((await t.start({ bundleDir: REAL, dataDir: data, publicUrl: `http://127.0.0.1:${port}`, port, node: NODE, env: { CP_POLL_SECONDS: "0", GITHUB_CLIENT_ID: "", GITHUB_APP_ID: "" } })).state).toBe("setup");
    expect(existsSync(join(data, "backups"))).toBe(false);
    await t.stop();
  }, 120_000);
});

describe("stripAnsi", () => {
  it("색 코드를 빼고, 조각 경계에서 잘린 한글도 이어 붙인다", async () => {
    const { stripAnsi } = await import("./team-server");
    const t = stripAnsi();
    const out: string[] = [];
    t.on("data", (d) => out.push(String(d)));
    const done = new Promise((r) => t.on("end", r));
    const b = Buffer.from("\x1b[32m[Nest]\x1b[39m 팀 서버 \x1b[1m켜짐\x1b[22m\n", "utf8");
    // «팀» 한가운데서 자른다
    const cut = b.indexOf(Buffer.from("팀", "utf8")) + 1;
    t.write(b.subarray(0, cut));
    t.write(b.subarray(cut));
    t.end();
    await done;
    expect(out.join("")).toBe("[Nest] 팀 서버 켜짐\n");
  });
});
