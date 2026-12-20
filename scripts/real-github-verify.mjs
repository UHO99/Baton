/**
 * 실제 GitHub 저장소로 전체 흐름 검증 (로컬 서버 :4310, GitHub 로그인 모드)
 * 로그인 → 티켓 만들기·나에게 할당 → GitHub에 draft 브랜치 → 작업 폴더 받기(GitHub에서 clone) → 파일 고치기 → 제출
 * 결과: real-github-log.txt
 */
import { execFile } from "node:child_process";
import { appendFileSync, mkdirSync, writeFileSync } from "node:fs";
import { createRequire } from "node:module";
import { dirname, join, resolve } from "node:path";
import { fileURLToPath } from "node:url";

const root = resolve(dirname(fileURLToPath(import.meta.url)), "..");
const require = createRequire(import.meta.url);
const { CredentialStore, CpClient } = require(join(root, "packages", "agent", "dist", "index.js"));
const API = "http://localhost:4310";
const CLI = join(root, "apps", "cli", "bin", "cplane.js");
const log = join(root, "real-github-log.txt");
writeFileSync(log, "");
const say = (...a) => { const s = a.join(" "); console.log(s); appendFileSync(log, s + "\n"); };
const cp = (...a) => new Promise((ok) => execFile(process.execPath, [CLI, ...a], { maxBuffer: 16 << 20, windowsHide: true }, (e, so, se) => ok({ ok: !e, out: String(so).trim(), err: String(se).trim() })));
const gh = async (path) => { const r = await fetch(`https://api.github.com${path}`, { headers: { accept: "application/vnd.github+json", "user-agent": "control-plane-verify" } }); return { status: r.status, json: await r.json().catch(() => null) }; };

try {
  say("== 1) cplane 로그인 (브라우저가 열리고, 이미 승인한 GitHub OAuth App이면 바로 돌아온다)");
  let who = await cp("whoami");
  if (!who.ok || !/UHO99/i.test(who.out)) {
    const l = await cp("login", "--api", API);
    say(l.out || l.err);
    who = await cp("whoami");
  }
  say(who.out.split("\n")[0]);
  const login = await new CredentialStore().load();
  const c = new CpClient(login.apiUrl, login.token);
  const me = await c.me();
  const P = me.projects[0];
  const call = (m, p, b) => c.call(m, p, b);

  say("== 2) 티켓 만들기 → 나에게 할당 → draft 브랜치 (GitHub에 실제로 생성)");
  const t = await call("POST", `/projects/${P.id}/tickets`, { title: "실제 GitHub 연동 검증", description: "docs/verify.md 를 추가해 제출한다." });
  await call("POST", `/projects/${P.id}/tickets/${t.id}/assign`, { assigneeId: me.user.id });
  const { branch } = await call("POST", `/projects/${P.id}/tickets/${t.id}/branch`);
  say(`티켓 ${t.key}, 브랜치 ${branch}`);
  const link = (await c.github(P.id)).link;
  const b = await gh(`/repos/${link.fullName}/branches/${encodeURIComponent(branch)}`);
  say(`GitHub에서 확인: ${b.status === 200 ? `브랜치 있음 (커밋 ${b.json.commit.sha.slice(0, 7)})` : `없음 (${b.status})`}`);
  const rs = await gh(`/repos/${link.fullName}/rulesets`);
  say(`GitHub 보호 규칙: ${rs.status === 200 ? rs.json.map((r) => `${r.name}(${r.enforcement})`).join(", ") || "없음" : `조회 ${rs.status}`}`);

  say("== 3) 작업 폴더 받기 (GitHub에서 읽기 전용 토큰으로 clone)");
  const s = await cp("sync", t.key);
  say(s.out || s.err);
  const dir = (await cp("path", t.key)).out;
  mkdirSync(join(dir, "docs"), { recursive: true });
  writeFileSync(join(dir, "docs", "verify.md"), `# 실제 GitHub 연동 검증\n\n- 티켓: ${t.key}\n- 이 파일은 Control Plane 제출·수락으로 draft 브랜치에 커밋된다.\n`);
  say("바뀐 파일:", (await cp("changes", t.key)).out.replace(/\n/g, " | "));

  say("== 4) 제출");
  const sub = await cp("submit", t.key, "-m", "docs/verify.md 추가 (실제 GitHub 검증)");
  say(sub.out || sub.err);
  const subs = await c.submissions(P.id, t.id);
  const last = subs[subs.length - 1];
  say(`제출 #${last.number} ${last.status} · 파일 ${last.files.map((f) => `${f.action} ${f.path} (+${f.additions})`).join(", ")} · 기준 커밋 ${last.baseSha.slice(0, 7)}`);
  say(`OK ticket=${t.key} id=${t.id} project=${P.id} submission=${last.id}`);
} catch (e) {
  say(`오류: ${e.message}`);
}
