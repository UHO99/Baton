// 개발 모드 서버(:4310)에서 팀장(demo-lead)으로 GitHub 아이디를 팀장으로 초대한다. 결과: invite-log.txt
// 사용: node scripts/invite-lead.mjs <GitHub 아이디> [서버 주소]
import { writeFileSync } from "node:fs";
import { join, resolve, dirname } from "node:path";
import { fileURLToPath } from "node:url";
const [login, API = "http://localhost:4310"] = process.argv.slice(2);
const out = [];
const say = (s) => { out.push(s); console.log(s); };
try {
  const cfg = await (await fetch(`${API}/auth/config`)).json();
  if (cfg.mode !== "dev") throw new Error(`서버가 개발 모드가 아닙니다 (${cfg.mode}). .env를 넣기 전에 해야 합니다`);
  const { token } = await (await fetch(`${API}/auth/dev/token`, { method: "POST", headers: { "content-type": "application/json" }, body: JSON.stringify({ login: "demo-lead", name: "invite-lead" }) })).json();
  const h = { authorization: `Bearer ${token}`, "content-type": "application/json" };
  const me = await (await fetch(`${API}/me`, { headers: h })).json();
  for (const p of me.projects) {
    const r = await fetch(`${API}/projects/${p.id}/members`, { method: "POST", headers: h, body: JSON.stringify({ login, role: "lead" }) });
    const j = await r.json();
    say(`${p.key} ${p.name}: ${r.ok ? `${login} 팀장으로 초대됨` : `실패 ${r.status} ${j.message ?? JSON.stringify(j)}`}`);
    const list = await (await fetch(`${API}/projects/${p.id}/members`, { headers: h })).json();
    say(`  멤버: ${list.map((m) => `${m.login}(${m.role})`).join(", ")}`);
  }
  await fetch(`${API}/auth/tokens/revoke`, { method: "POST", headers: h, body: "{}" });
} catch (e) {
  say(`오류: ${e.message}`);
}
writeFileSync(join(resolve(dirname(fileURLToPath(import.meta.url)), ".."), "invite-log.txt"), out.join("\n") + "\n");
