// 데모 서버 상태 보기: 티켓·제출 목록 (개발자 계정으로 조회)
const API = "http://localhost:4320", WEB = "http://localhost:5176";
async function login(who) {
  const s = await fetch(`${API}/auth/github/start?redirect=${encodeURIComponent(`${WEB}/`)}&login=${who}`, { redirect: "manual" });
  const state = s.headers.getSetCookie().find((c) => c.startsWith("cp_oauth_state=")).split(";")[0];
  const atGh = await fetch(s.headers.get("location"), { redirect: "manual" });
  const done = await fetch(atGh.headers.get("location"), { redirect: "manual", headers: { cookie: state } });
  return done.headers.getSetCookie().find((c) => c.startsWith("cp_session=")).split(";")[0];
}
const cookie = await login("demo-dev");
const get = async (p) => (await fetch(`${API}${p}`, { headers: { cookie } })).json();
const me = await get("/me");
const P = me.projects[0].id;
for (const t of await get(`/projects/${P}/tickets`)) {
  console.log(`${t.key} [${t.status}] ${t.title} ${t.branch ?? ""}`);
  for (const s of await get(`/projects/${P}/tickets/${t.id}/submissions`))
    console.log(`   제출 #${s.number} ${s.status} "${s.message}" ${s.files.map((f) => `${f.action}:${f.path}(+${f.additions}-${f.deletions})`).join(", ")} ${s.createdAt ?? ""}`);
  const ev = await get(`/projects/${P}/tickets/${t.id}`);
  const events = ev.events ?? ev.ticket?.events ?? [];
  for (const e of events.slice(-6)) console.log(`   · ${e.createdAt ?? ""} ${e.type ?? e.kind ?? ""} ${JSON.stringify(e.payload ?? e.data ?? "").slice(0, 120)}`);
}
