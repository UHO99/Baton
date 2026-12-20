/**
 * 데모(scripts/demo-github.mjs)에서 개발자(demo-dev)로 로그인해 티켓의 검토 대기 제출을 수락한다.
 * 사용: node scripts/demo-review.mjs PRJ-1 [accept|reject] [의견]
 */
import { dirname, join, resolve } from "node:path";
import { fileURLToPath } from "node:url";
import { mirrorAccepted } from "./demo-mirror.mjs";

const API = "http://localhost:4320", WEB = "http://localhost:5176", GH = "http://127.0.0.1:4398";
import { readdirSync } from "node:fs";
const demoBase = join(resolve(dirname(fileURLToPath(import.meta.url)), ".."), ".demo");
const run = readdirSync(demoBase).filter((d) => d.startsWith("run-")).sort().pop();
const author = join(demoBase, run, "author");
const [key = "PRJ-1", decision = "accept", note] = process.argv.slice(2);

async function login(who) {
  const s = await fetch(`${API}/auth/github/start?redirect=${encodeURIComponent(`${WEB}/`)}&login=${who}`, { redirect: "manual" });
  const state = s.headers.getSetCookie().find((c) => c.startsWith("cp_oauth_state=")).split(";")[0];
  const atGh = await fetch(s.headers.get("location"), { redirect: "manual" });
  const done = await fetch(atGh.headers.get("location"), { redirect: "manual", headers: { cookie: state } });
  return done.headers.getSetCookie().find((c) => c.startsWith("cp_session=")).split(";")[0];
}
const cookie = await login("demo-dev");
async function api(method, path, body) {
  const r = await fetch(`${API}${path}`, {
    method,
    headers: { cookie, "x-cp-csrf": "1", ...(body !== undefined ? { "content-type": "application/json" } : {}) },
    body: body !== undefined ? JSON.stringify(body) : undefined,
  });
  const j = await r.json();
  if (!r.ok) throw new Error(`${method} ${path}: ${JSON.stringify(j)}`);
  return j;
}
const me = await api("GET", "/me");
const P = me.projects[0].id;
const t = (await api("GET", `/projects/${P}/tickets`)).find((x) => x.key === key);
if (!t) throw new Error(`${key} 티켓이 없습니다`);
const pending = (await api("GET", `/projects/${P}/tickets/${t.id}/submissions`)).filter((s) => s.status === "pending");
if (!pending.length) { console.log(`${key}: 검토 대기 중인 제출이 없습니다`); process.exit(0); }
const s = pending[pending.length - 1];
console.log(`${me.user.name}(@${me.user.login}) 가 ${key} 제출 #${s.number} "${s.message}" 검토`);
for (const f of s.files) console.log(`  ${f.action} ${f.path} (+${f.additions} -${f.deletions})`);
const r = await api("POST", `/projects/${P}/submissions/${s.id}/review`, { decision, ...(note ? { note } : {}) });
console.log(`→ ${r.status}${r.commitSha ? ` · draft 브랜치에 커밋 ${r.commitSha.slice(0, 7)}` : ""}`);
if (r.status === "accepted") await mirrorAccepted({ GH, author });
const after = (await api("GET", `/projects/${P}/tickets`)).find((x) => x.key === key);
console.log(`티켓 상태: ${after.status}`);
