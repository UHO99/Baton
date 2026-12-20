// cplane CLI 호출 (실제 일은 CLI가 한다: 데스크톱 앱·VS Code·herdr TUI 플러그인과 같은 코드)
import { exec, readTextFile, appHome } from "herdr";

/** mods/control-plane/config.json: { "node": "node", "cplane": "C:/.../apps/cli/bin/cplane.js", "apiUrl": "http://localhost:4310" } */
export async function config() {
  // 매번 읽는다: 데모 스크립트처럼 실행 중에 설정이 바뀔 수 있다 (작은 파일이라 부담 없음)
  const text = await readTextFile(`${appHome()}/mods/control-plane/config.json`).catch(() => null);
  let c = {};
  try { c = text ? JSON.parse(text) : {}; } catch { c = {}; }
  return { node: c.node || "node", cplane: c.cplane || "cplane", apiUrl: c.apiUrl || "http://localhost:4310", demo: Boolean(c.demo) };
}

const viaNode = (c) => /\.[cm]?js$/.test(c.cplane);

/** cplane 실행. --json이면 풀어서 돌려준다. 실패하면 사람이 읽을 메시지로 던진다. */
export async function cplane(args, timeout = 120000) {
  const c = await config();
  const [cmd, argv] = viaNode(c) ? [c.node, [c.cplane, ...args]] : [c.cplane, args];
  const r = await exec(cmd, argv, { timeout });
  if (args.includes("--json")) {
    let data = null;
    try { data = JSON.parse(r.stdout || "null"); } catch { /* JSON이 아니면 아래에서 오류 */ }
    if (data && data.error) throw Object.assign(new Error(data.error), { code: r.code });
    if (r.code !== 0 || data === null) throw Object.assign(new Error((r.stderr || r.stdout).trim() || `cplane ${args[0]} 실패`), { code: r.code });
    return { data, notice: r.stderr.trim() };
  }
  if (r.code !== 0) throw Object.assign(new Error((r.stderr || r.stdout).trim() || `cplane ${args[0]} 실패 (${r.code})`), { code: r.code });
  return { out: r.stdout.trim(), notice: r.stderr.trim() };
}

export const STATUS = { backlog: "백로그", assigned: "할당됨", in_progress: "진행 중", review: "리뷰", done: "완료", on_hold: "보류", cancelled: "취소" };

/** 로그인이 필요한 오류인가 (종료 코드 3 = 401) */
export const needsLogin = (e) => e?.code === 3 || /로그인/.test(e?.message ?? "");

/** 작업 시작: 동기화 → 맥락 파일 → 새 탭에서 Claude Code (맥락은 --append-system-prompt-file) */
export async function startPlan(key) {
  const { data, notice } = await cplane(["start", key, "--no-claude", "--json"]);
  return {
    notice,
    tab: { name: key, folder: data.dir, argv: ["claude", "--append-system-prompt-file", data.contextFile] },
  };
}

/** 이미 열린 티켓 탭 (탭 이름 = 티켓 키, mod가 작업 시작 때 붙인다). 같은 티켓을 탭 두 개에서 동시에 고치지 않게 한다. */
export function findTicketTab(spaceList, key) {
  for (const space of spaceList ?? []) {
    const tab = (space.tabs ?? []).find((t) => t.named && t.name === key);
    if (tab) return { space, tab };
  }
  return null;
}
