/**
 * herdr 플러그인 공통 기능. 실제 일은 baton CLI가 하고, 여기서는 herdr 창과 잇는다.
 * herdr가 넣어 주는 환경변수: HERDR_BIN_PATH, HERDR_PLUGIN_ROOT, HERDR_PLUGIN_CONFIG_DIR, HERDR_PLUGIN_STATE_DIR, HERDR_PANE_ID …
 */
import { execFile } from "node:child_process";
import { existsSync, mkdirSync, readFileSync, writeFileSync } from "node:fs";
import { dirname, join, resolve } from "node:path";
import { fileURLToPath } from "node:url";

const here = dirname(fileURLToPath(import.meta.url));

/** 스크립트 경로(.js/.mjs/.cjs)면 node로, 아니면 그대로 실행 */
const viaNode = (p) => (/\.[cm]?js$/.test(p) ? [process.execPath, p] : [p]);

/**
 * baton 실행 방법을 찾는다.
 * 1) 플러그인 설정 폴더의 config.json {"baton": "경로"}  2) BATON_BIN  3) 이 저장소의 apps/cli (plugin link로 쓸 때)  4) PATH의 baton
 */
export function resolveCplane(env = process.env) {
  const cfgFile = env.HERDR_PLUGIN_CONFIG_DIR ? join(env.HERDR_PLUGIN_CONFIG_DIR, "config.json") : null;
  if (cfgFile && existsSync(cfgFile)) {
    const c = JSON.parse(readFileSync(cfgFile, "utf8"));
    if (c.baton || c.cplane) return viaNode(c.baton || c.cplane);
  }
  if (env.BATON_BIN || env.CPLANE_BIN) return viaNode(env.BATON_BIN || env.CPLANE_BIN);
  const repoCli = resolve(env.HERDR_PLUGIN_ROOT ?? here, "..", "..", "apps", "cli", "bin", "baton.js");
  if (existsSync(repoCli)) return [process.execPath, repoCli];
  return [process.platform === "win32" ? "baton.cmd" : "baton"];
}

function run(argv, env = process.env) {
  return new Promise((ok) => {
    execFile(argv[0], argv.slice(1), { env, windowsHide: true, maxBuffer: 16 << 20 }, (e, out, err) =>
      ok({ code: e ? (typeof e.code === "number" ? e.code : 1) : 0, out: out.toString(), err: err.toString() }),
    );
  });
}

/** baton 실행. --json 결과를 풀어 준다. 실패하면 사람이 읽을 메시지로 던진다. */
export async function baton(args, env = process.env) {
  const r = await run([...resolveCplane(env), ...args], env);
  if (args.includes("--json")) {
    const data = JSON.parse(r.out || "{}");
    if (data && data.error) throw new Error(data.error);
    return { ...r, data };
  }
  if (r.code !== 0) throw new Error((r.err || r.out).trim() || `baton ${args[0]} 실패 (${r.code})`);
  return r;
}

/** herdr CLI 실행 (JSON 응답) */
export async function herdr(args, env = process.env) {
  const bin = env.HERDR_BIN_PATH || "herdr";
  const r = await run([...(/\.m?js$/.test(bin) ? [process.execPath] : []), bin, ...args], env);
  if (r.code !== 0) throw new Error(`herdr ${args.slice(0, 2).join(" ")} 실패: ${(r.err || r.out).trim()}`);
  try {
    return JSON.parse(r.out);
  } catch {
    return {};
  }
}

/**
 * 티켓 작업 시작: 동기화(로컬 변경이 있으면 건너뜀) → 맥락 파일 → 옆 창을 작업 폴더에서 열고 Claude Code 실행.
 * Claude에는 --append-system-prompt-file로 티켓 맥락을 넘긴다. (작업 폴더 밖 임시 파일)
 */
export async function startTicket(key, env = process.env) {
  const started = await baton(["start", key, "--no-claude"], env); // 표준 출력 = 작업 폴더
  const dir = started.out.trim().split(/\r?\n/).pop();
  const ctx = await baton(["context", key], env);
  const stateDir = env.HERDR_PLUGIN_STATE_DIR || join(here, ".state");
  mkdirSync(stateDir, { recursive: true });
  const ctxFile = join(stateDir, `${key.replace(/[^A-Za-z0-9-]/g, "_")}.md`);
  writeFileSync(ctxFile, ctx.out);
  writeFileSync(join(stateDir, "last.json"), JSON.stringify({ key }));
  const split = await herdr(
    ["pane", "split", ...(env.HERDR_PANE_ID ? ["--pane", env.HERDR_PANE_ID] : []), "--direction", "right", "--cwd", dir, "--focus"],
    env,
  );
  const paneId = split?.result?.pane?.pane_id;
  if (!paneId) throw new Error("herdr가 새 창 번호를 돌려주지 않았습니다");
  await herdr(["pane", "rename", paneId, `${key} · Claude`], env).catch(() => {});
  await herdr(["pane", "run", paneId, `claude --append-system-prompt-file "${ctxFile}"`], env);
  return { dir, paneId, ctxFile, notice: started.err.trim() };
}

export function lastTicket(env = process.env) {
  const f = join(env.HERDR_PLUGIN_STATE_DIR || join(here, ".state"), "last.json");
  return existsSync(f) ? JSON.parse(readFileSync(f, "utf8")).key : null;
}
