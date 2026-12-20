/**
 * Herdr 연동 (Control Plane이 Herdr를 조종한다).
 * PC에 깔린 Herdr 데스크톱 앱의 명령(herdr-app ls · do tab.new · do tab.select)으로 티켓마다 탭을 열고 Claude Code를 띄우며,
 * 탭의 에이전트 상태(작업 중·입력 대기·끝남)를 읽어 Control Plane 티켓에 알린다.
 * Herdr 화면을 Control Plane 안에 그리지는 않는다 (Herdr가 그 방법을 공식으로 열어 두지 않았다).
 */
import { existsSync } from "node:fs";
import { join } from "node:path";

export type AgentState = "working" | "idle" | "blocked" | "done" | "stopped" | "unknown";

export interface HerdrBins {
  app: string;
  /** herdr-core(hc): 에이전트 상태(done 포함)와 끝난 차례 수(turn)를 준다. 없으면 창 목록의 상태만 쓴다 */
  hc?: string;
}

/** Herdr 데스크톱 앱 위치: HERDR_APP_BIN 또는 기본 설치 위치(Windows) */
export function findHerdr(env: NodeJS.ProcessEnv = process.env): HerdrBins | null {
  const cands = [
    env.HERDR_APP_BIN,
    env.LOCALAPPDATA ? join(env.LOCALAPPDATA, "Programs", "herdr-app", "herdr-app.exe") : undefined,
  ].filter((x): x is string => !!x);
  const app = cands.find((p) => existsSync(p));
  if (!app) return null;
  const hc = [env.HERDR_HC_BIN, env.LOCALAPPDATA ? join(env.LOCALAPPDATA, "Programs", "herdr-core", "hc.exe") : undefined]
    .filter((x): x is string => !!x)
    .find((p) => existsSync(p));
  return hc ? { app, hc } : { app };
}

/** 명령 실행기 (테스트에서 바꿔 끼운다) */
export type Exec = (bin: string, args: string[]) => Promise<{ ok: boolean; out: string; err: string }>;

export interface HerdrTab {
  tab: string;
  terminal: string | null;
  state: AgentState;
  raw: string | null;
  /** 끝난 차례 수 (hc가 있을 때) */
  turn?: number;
}

/** hc ls: 터미널 주소 → {status, turn} */
async function coreStates(exec: Exec, bins: HerdrBins): Promise<Map<string, { status: string; turn?: number }>> {
  const m = new Map<string, { status: string; turn?: number }>();
  if (!bins.hc) return m;
  const r = await exec(bins.hc, ["ls", "--json"]);
  if (!r.ok) return m;
  try {
    const j = JSON.parse(r.out) as { terminals?: { address?: string; status?: string; turn?: number }[] };
    for (const t of j.terminals ?? []) if (t.address) m.set(t.address, { status: t.status ?? "", turn: typeof t.turn === "number" ? t.turn : undefined });
  } catch {
    /* 형식이 바뀌면 창 목록의 상태만 쓴다 */
  }
  return m;
}

/** Herdr가 주는 상태 글을 Control Plane 상태로 */
export function normalizeState(s: unknown): AgentState {
  const v = String(s ?? "").toLowerCase();
  if (!v) return "unknown";
  if (/(work|busy|running|think)/.test(v)) return "working";
  if (/(block|wait|input|permission|ask|attention)/.test(v)) return "blocked";
  if (/(done|finish|complete)/.test(v)) return "done";
  if (/(idle|ready)/.test(v)) return "idle";
  if (/(exit|stop|dead|closed)/.test(v)) return "stopped";
  return "unknown";
}

/** 열린 탭 (이름 → 탭). 이름은 티켓 키를 쓴다 */
export async function listTabs(exec: Exec, bins: HerdrBins): Promise<Map<string, HerdrTab>> {
  const r = await exec(bins.app, ["ls"]);
  if (!r.ok) throw new Error(`Herdr 목록을 읽지 못했습니다: ${(r.err || r.out).trim().slice(0, 200)} (Herdr 앱이 켜져 있는지 확인하세요)`);
  let j: { spaces?: { tabs?: { id: string; name?: string; terminals?: { terminal?: string; status?: string }[] }[] }[] };
  try {
    j = JSON.parse(r.out);
  } catch {
    throw new Error("Herdr 목록 형식을 읽지 못했습니다");
  }
  const core = await coreStates(exec, bins);
  const m = new Map<string, HerdrTab>();
  for (const sp of j.spaces ?? [])
    for (const t of sp.tabs ?? []) {
      if (!t.name) continue;
      const term = t.terminals?.[0];
      const c = term?.terminal ? core.get(term.terminal) : undefined;
      const raw = c?.status || term?.status || null;
      m.set(t.name, { tab: t.id, terminal: term?.terminal ?? null, state: term ? normalizeState(raw) : "stopped", raw, ...(c?.turn !== undefined ? { turn: c.turn } : {}) });
    }
  return m;
}

/** 티켓 탭 열기: 이미 있으면 그 탭으로 가고, 없으면 작업 폴더에서 Claude Code를 띄운 새 탭을 만든다 */
export async function openTicketTab(
  exec: Exec,
  bins: HerdrBins,
  t: { key: string; folder: string; contextFile: string; agent?: string[] },
): Promise<{ tab: string; terminal: string | null; reused: boolean }> {
  const tabs = await listTabs(exec, bins);
  const hit = tabs.get(t.key);
  if (hit) {
    await exec(bins.app, ["do", "tab.select", "--id", hit.tab]);
    return { tab: hit.tab, terminal: hit.terminal, reused: true };
  }
  const argv = t.agent ?? ["claude", "--append-system-prompt-file", t.contextFile];
  const r = await exec(bins.app, ["do", "tab.new", "--name", t.key, "--folder", t.folder, "--argv", JSON.stringify(argv)]);
  if (!r.ok) throw new Error(`Herdr에 탭을 만들지 못했습니다: ${(r.err || r.out).trim().slice(0, 200)}`);
  let j: { tab?: string; terminal?: string } = {};
  try {
    j = JSON.parse(r.out);
  } catch {
    /* 오래된 Herdr: 결과 없이 성공 */
  }
  return { tab: j.tab ?? "", terminal: j.terminal ?? null, reused: false };
}

/**
 * 지켜보는 티켓들의 상태를 한 번 살핀다. 알릴 것만 순서대로 돌려준다.
 * 탭이 사라졌으면 stopped. 5초 사이에 끝난 짧은 차례도 놓치지 않도록, 끝난 차례 수(turn)가 늘었으면
 * 상태가 같아 보여도 "작업 중 → 끝남"을 차례로 알린다 (담당자에게 끝남 알림이 가게).
 */
export async function pollStates(
  exec: Exec,
  bins: HerdrBins,
  watched: { key: string; last: AgentState | null; turn?: number }[],
): Promise<{ key: string; state: AgentState; turn?: number }[]> {
  const res: { key: string; state: AgentState; turn?: number }[] = [];
  const out = { push: (r: { key: string; state: AgentState; turn?: number }) => res.push(r.turn === undefined ? { key: r.key, state: r.state } : r) };
  const tabs = await listTabs(exec, bins);
  for (const w of watched) {
    const tab = tabs.get(w.key);
    let state: AgentState = tab?.state ?? "stopped";
    const turn = tab?.turn;
    const advanced = turn !== undefined && w.turn !== undefined && turn > w.turn;
    // 창 목록만 쓸 때(hc 없음): 작업 중 → 대기는 끝남
    if (state === "idle" && w.last === "working") state = "done";
    if (advanced && (state === "done" || state === "idle")) {
      if (w.last !== "working") out.push({ key: w.key, state: "working", turn });
      out.push({ key: w.key, state: "done", turn });
    } else if (state === "idle" && w.last === "done") {
      // 끝난 뒤 대기는 그대로 "끝남"으로 둔다
      if (turn !== undefined && turn !== w.turn) out.push({ key: w.key, state: "done", turn });
    } else if (state !== w.last || (turn !== undefined && turn !== w.turn)) {
      out.push({ key: w.key, state, turn });
    }
  }
  return res;
}

/**
 * Control Plane 안에서 보기 (선택안 C): 티켓 탭의 터미널에 붙는 명령. Herdr 코어(hc)가 터미널을 살려 두므로
 * 이 명령(붙기)만 끝내면 에이전트는 계속 돈다. 붙을 터미널이 없으면 null.
 */
export async function attachCommand(exec: Exec, bins: HerdrBins, key: string): Promise<{ file: string; args: string[]; terminal: string } | null> {
  if (!bins.hc) return null;
  const tab = (await listTabs(exec, bins)).get(key);
  if (!tab?.terminal || !/^[A-Za-z0-9_-]{1,40}$/.test(tab.terminal)) return null;
  return { file: bins.hc, args: ["attach", tab.terminal], terminal: tab.terminal };
}
