/**
 * 데모: Herdr 앱에서 같은 저장소의 티켓 두 개를 동시에 작업한다.
 * mod의 "Claude로 작업 시작"과 같은 순서(cplane start → tab.new)로 탭 두 개를 열고,
 * 두 Claude에게 동시에 일을 맡긴 뒤, 각자 제출 → 개발자 수락 → 다시 받기까지 확인한다. (결과: herdr-parallel-log.txt)
 */
import { execFile, execFileSync } from "node:child_process";
import { appendFileSync, writeFileSync } from "node:fs";
import { join, resolve, dirname } from "node:path";
import { fileURLToPath } from "node:url";

const root = resolve(dirname(fileURLToPath(import.meta.url)), "..");
const log = join(root, "herdr-parallel-log.txt");
writeFileSync(log, "");
const say = (...a) => { const s = a.join(" "); console.log(s); appendFileSync(log, s + "\n"); };
const L = process.env.LOCALAPPDATA;
const APP = join(L, "Programs", "herdr-app", "herdr-app.exe"), HC = join(L, "Programs", "herdr-core", "hc.exe");
const W = join(root, ".demo", "cplane-demo.mjs");
const run = (cmd, args) => new Promise((ok) => execFile(cmd, args, { maxBuffer: 16 << 20, windowsHide: true }, (e, so, se) => ok({ ok: !e, out: String(so).trim(), err: String(se).trim() })));
const cp = (...a) => run(process.execPath, [W, ...a]);

const TASKS = {
  "PRJ-1": "티켓 PRJ-1 작업을 해줘. docs/checkout.md 에 '## 쿠폰 입력칸' 섹션을 추가해: 위치(결제 금액 위), 입력 규칙(영문 대문자·숫자 8~12자), 오류 문구(없는 쿠폰·기간 만료·최소 주문 금액 미달). 다른 내용은 건드리지 말고, git commit·push는 하지 마.",
  "PRJ-2": "티켓 PRJ-2 작업을 해줘. docs/checkout.md 의 '결제 버튼 문구' 줄을 '결제 버튼 문구: {최종 금액}원 결제하기' 로 바꾸고, 그 아래에 금액이 0원일 때 문구('무료로 주문하기')를 한 줄 추가해. 다른 내용은 건드리지 말고, git commit·push는 하지 마.",
};

say("== 1) 두 티켓의 작업 폴더를 동시에 준비 (cplane start, mod 버튼과 같은 순서). 이미 열린 탭이 있으면 그대로 쓴다");
const tabs = {};
const lsTabs = async () => {
  const ls = JSON.parse((await run(APP, ["ls"])).out);
  const m = {};
  for (const sp of ls.spaces) for (const t of sp.tabs) if (t.terminals?.[0]) m[t.name] = { tab: t.id, terminal: t.terminals[0].terminal, status: t.terminals[0].status };
  return m;
};
const existing = await lsTabs();
for (const k of Object.keys(TASKS)) {
  const r = await cp("start", k, "--no-claude", "--json");
  if (!r.ok) { say(`${k} 준비 실패: ${r.out || r.err}`); process.exit(1); }
  const p = JSON.parse(r.out);
  say(`${k}: ${p.dir}`);
  if (existing[k]) { tabs[k] = existing[k]; say(`  이미 열린 탭 사용 · 터미널 ${tabs[k].terminal}`); continue; }
  const t = await run(APP, ["do", "tab.new", "--name", k, "--folder", p.dir, "--argv", JSON.stringify(["claude", "--append-system-prompt-file", p.contextFile])]);
  if (!t.ok) { say(`${k} 탭 실패: ${t.out} ${t.err}`); process.exit(1); }
  tabs[k] = JSON.parse(t.out);
  say(`  탭 ${tabs[k].tab} · 터미널 ${tabs[k].terminal}`);
}

say("== 2) 두 Claude가 모두 준비(idle)될 때까지 기다린 뒤, 동시에 일을 맡김 (신뢰 확인 창은 사람이 답한다)");
for (let i = 0; ; i++) {
  const now = await lsTabs();
  const st = Object.keys(TASKS).map((k) => `${k}=${now[k]?.status ?? "?"}`);
  if (Object.keys(TASKS).every((k) => now[k]?.status === "idle")) { say(`  준비됨: ${st.join(", ")}`); break; }
  if (i % 10 === 0) say(`  기다리는 중: ${st.join(", ")}`);
  if (i > 200) { say("  10분 동안 준비되지 않아 멈춥니다"); process.exit(1); }
  await new Promise((r) => setTimeout(r, 3000));
}
const started = Date.now();
const sends = await Promise.all(Object.entries(TASKS).map(async ([k, task]) => {
  const r = await run(HC, ["send", tabs[k].terminal, task, "--if", "idle", "--wait", "--timeout", "240"]);
  return { k, r, secs: Math.round((Date.now() - started) / 1000) };
}));
for (const { k, r, secs } of sends) say(`${k}: ${r.ok ? "끝남" : "실패"} (${secs}초) ${r.ok ? "" : r.out + r.err}`);

say("== 3) 바뀐 파일은 자기 티켓으로만");
for (const k of Object.keys(TASKS)) say(`${k}:`, (await cp("changes", k)).out.replace(/\n/g, " | "));
for (const k of Object.keys(TASKS)) say(`${k} 폴더의 결제 버튼 줄:`, execFileSync("git", ["diff", "--", "docs/checkout.md"], { cwd: JSON.parse((await cp("start", k, "--no-claude", "--json")).out).dir, encoding: "utf8" }).split("\n").filter((l) => /^[+-][^+-]/.test(l)).slice(0, 6).join(" ⏎ "));

say("== 4) 동시에 제출 → 개발자 수락 → 다시 받기");
const subs = await Promise.all(Object.keys(TASKS).map((k) => cp("submit", k, "-m", `${k} Herdr 병렬 작업`)));
subs.forEach((s, i) => say(`${Object.keys(TASKS)[i]}: ${s.out || s.err}`));
for (const k of Object.keys(TASKS)) say((await run(process.execPath, [join(root, "scripts", "demo-review.mjs"), k, "accept"])).out.split("\n").slice(-3).join(" | "));
for (const k of Object.keys(TASKS)) say(`${k}:`, ((await cp("sync", k)).out || "").split("\n")[0]);
say("== 5) 티켓 목록");
say((await cp("tickets")).out);
await run(APP, ["shot", join(root, "herdr-shot-parallel.png")]);
say("끝");
