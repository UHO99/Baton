/**
 * «이 PC를 팀 서버로» 화면 (data: 주소로 연다, preload 없음).
 * 버튼은 제목을 cp:<동작>:<값>:<시각> 으로 바꿔 메인 프로세스에 알리고, 메인은 render(상태) 를 불러 화면을 바꾼다.
 */
export interface TeamScreenModel {
  state: "off" | "starting" | "setup" | "on" | "failed";
  url: string;
  setupCode?: string;
  message?: string;
  candidates: { url: string; kind: "private" | "hostname" | "public"; label: string }[];
  /** 고른 주소 */
  chosen: string;
  /** 처음 설정 때 GitHub App 에 등록된 주소 (다르면 경고) */
  githubUrl?: string;
  /** 서버 주소 화면으로 돌아갈 수 있는지 (붙을 서버가 이미 있음) */
  canBack: boolean;
  /** Windows 네트워크 프로필이 «공용»인 연결 이름 */
  publicNets?: string[];
}

export const TEAM_SCREEN = `<!doctype html><html lang="ko"><head><meta charset="utf-8"><title>Control Plane</title><style>
html{color-scheme:dark} ::-webkit-scrollbar{width:10px} ::-webkit-scrollbar-thumb{background:#2a2c31;border-radius:5px;border:2px solid #0d0e10} ::-webkit-scrollbar-track{background:transparent}
body{margin:0;min-height:100vh;display:grid;place-items:center;background:#0d0e10;color:#e6e7ea;font:14px/1.6 system-ui,"Malgun Gothic",sans-serif}
html::before{content:"";position:fixed;inset:0 0 auto 0;height:48px;-webkit-app-region:drag}
main{width:min(620px,92vw);padding:56px 0 32px} h1{font-size:18px;margin:0 0 4px} p{margin:0 0 12px;color:#b6b8be}
fieldset{border:1px solid #33363c;border-radius:8px;padding:10px 14px;margin:12px 0} legend{font-weight:600;padding:0 4px}
label.opt{display:flex;gap:8px;align-items:center;padding:3px 0;cursor:pointer} input[type=radio]{appearance:none;margin:0;flex:none;width:14px;height:14px;border-radius:50%;border:1.5px solid #5f626a;background:transparent;cursor:pointer} input[type=radio]:checked{border-color:#76a8ff;background:radial-gradient(circle,#76a8ff 0 3.5px,transparent 4px)} input[type=radio]:focus-visible{outline:2px solid #76a8ff;outline-offset:2px} label.opt small{color:#8b8e95}
input[type=text]{box-sizing:border-box;width:100%;background:#16171a;color:#e6e7ea;border:1px solid #33363c;border-radius:6px;padding:6px 10px;font:inherit}
.row{display:flex;gap:8px;flex-wrap:wrap;margin-top:12px}
button{background:#1c1e22;color:#e6e7ea;border:1px solid #33363c;border-radius:6px;padding:6px 12px;font:inherit;cursor:pointer}
button.primary{background:#e8eaee;color:#111215;border-color:#e8eaee} button:disabled{opacity:.5;cursor:default}
#status{font-weight:600;margin:12px 0 4px} #status.on{color:#7fd19b} #status.failed{color:#ff8a80} #status.setup{color:#e0b25c}
.warn{display:none;border:1px solid #5c4a1f;background:#2a2312;border-radius:8px;padding:8px 12px;margin:8px 0;color:#e6e7ea}
#setup{display:none;border:1px solid #33363c;background:#16171a;border-radius:8px;padding:10px 14px;margin:8px 0}
#setup code{font-size:18px;letter-spacing:.12em;color:#fff} #err{display:none;border:1px solid #5a2a2a;background:#2a1517;border-radius:8px;padding:8px 12px;margin:8px 0}
ul.hint{color:#8b8e95;font-size:12px;margin:16px 0 0;padding-left:18px} #copied{color:#7fd19b;font-size:12px;margin-left:4px}
</style></head><body><main><h1>이 PC를 팀 서버로</h1>
<p>같은 사내망·VPN 의 팀원만 붙을 수 있습니다. 이 PC 가 켜져 있어야 팀원이 보드·제출·알림을 씁니다.</p>
<div id="status" role="status">팀 서버 꺼짐</div>
<fieldset id="addr"><legend>팀원이 붙을 주소</legend><div id="cands"></div>
<label class="opt"><input type="radio" name="u" value="custom" id="customR"> 직접 넣기</label>
<input type="text" id="custom" aria-label="직접 넣을 주소" placeholder="예: http://192.168.0.10:4320"></fieldset>
<div class="warn" id="loopWarn" role="note">이 주소(이 PC 자신)로는 팀원이 붙을 수 없습니다. 팀원은 사내망에서 보이는 주소(예: 192.168.x.x)로 붙어야 합니다. 이 주소는 혼자 시험할 때만 쓰세요.</div>
<div class="warn" id="pubWarn" role="note">이 주소는 인터넷에서 보일 수 있습니다. 팀 서버는 사내망·VPN 안에서만 쓰세요.</div>
<div class="warn" id="ghWarn" role="note"></div>
<div class="warn" id="netWarn" role="note"></div>
<div id="setup" role="region" aria-label="처음 설정"><p>처음 설정 전입니다. 처음 설정 코드: <code id="code"></code></p>
<p>«브라우저에서 처음 설정 열기»를 누르고, 이 코드와 팀장의 GitHub 아이디를 넣어 GitHub App 을 만드세요. 끝나면 팀 서버가 다시 켜지고 «이 팀 서버로 작업하기»가 나옵니다.</p>
<p>사무실 PC 라면 팀장 PC 의 브라우저에서 팀 서버 주소를 열고 이 코드를 넣어도 됩니다.</p></div>
<div id="err" role="alert"></div>
<div class="row">
<button class="primary" id="startB" onclick="start()">팀 서버 켜기</button>
<button id="webB" class="primary" onclick="act('web','')">브라우저에서 처음 설정 열기</button>
<button id="useB" class="primary" onclick="act('use','')">이 팀 서버로 작업하기</button>
<button id="copyB" onclick="act('copy','')">팀원 안내 복사</button><span id="copied"></span>
</div><div class="row">
<button id="dataB" onclick="act('data','')">데이터 폴더 열기</button>
<button id="logB" onclick="act('log','')">로그 열기</button>
<button id="stopB" onclick="act('stop','')">팀 서버 끄기</button>
<button id="backB" onclick="act('back','')">돌아가기</button></div>
<ul class="hint"><li>처음 켤 때 Windows 가 허용할지 물으면 «개인 네트워크»를 허용하세요. 이 PC 의 네트워크가 «공용»이면 먼저 «개인»으로 바꾸세요.</li>
<li>이 PC 가 절전에 들어가면 팀원이 끊깁니다. 전원 설정에서 절전을 끄세요.</li>
<li>사내망 http 는 암호화되지 않습니다. 믿을 수 있는 사내망·VPN 에서만 쓰세요.</li>
<li>창을 닫아도 팀 서버는 트레이에서 계속 켜져 있습니다. 완전히 끄려면 트레이 아이콘에서 «팀 서버 끄고 종료».</li>
<li>DB 와 키는 데이터 폴더에 있습니다. 백업할 때는 팀 서버를 끄고 폴더를 통째로 복사하세요.</li></ul></main>
<script>
let busy=false;
function act(a,v){if(busy)return;busy=true;document.querySelectorAll('button').forEach(b=>b.disabled=true);document.title='cp:'+a+':'+v+':'+Date.now()}
function chosen(){const r=document.querySelector('input[name=u]:checked');if(!r)return'';return r.value==='custom'?document.getElementById('custom').value.trim():r.value}
function start(){const u=chosen();if(!u){showError('팀원이 붙을 주소를 고르세요');return}act('start',encodeURIComponent(u))}
function showError(m){const e=document.getElementById('err');e.style.display=m?'block':'none';e.textContent=m||''}
function copied(){document.getElementById('copied').textContent='복사했습니다';setTimeout(()=>document.getElementById('copied').textContent='',2500)}
function isPublic(u){const m=/^https?:\\/\\/(\\d+)\\.(\\d+)\\.\\d+\\.\\d+/.exec(u);if(!m)return false;const a=+m[1],b=+m[2];
return !(a===10||a===127||(a===172&&b>=16&&b<=31)||(a===192&&b===168)||(a===100&&b>=64&&b<=127)||(a===169&&b===254))}
function isLoop(u){return /^https?:\\/\\/(127\\.|localhost(:|\\/|$)|\\[::1\\])/i.test(u)}
function warns(m){const u=m.state==='off'||m.state==='failed'?chosen():m.url;document.getElementById('pubWarn').style.display=u&&isPublic(u)?'block':'none';document.getElementById('loopWarn').style.display=u&&isLoop(u)?'block':'none';
const gh=document.getElementById('ghWarn');const bad=m.githubUrl&&u&&m.githubUrl!==u;gh.style.display=bad?'block':'none';
gh.textContent=bad?'GitHub App 에 등록된 주소('+m.githubUrl+')와 다릅니다. 이 주소로는 GitHub 로그인이 되지 않습니다. PC 의 IP 를 고정하거나 GitHub App 설정에서 콜백 주소를 바꾸세요.':''}
let last=null;
function render(m){last=m;busy=false;document.querySelectorAll('button').forEach(b=>b.disabled=false);
const L={off:'팀 서버 꺼짐',starting:'팀 서버를 켜는 중… · '+m.url,setup:'처음 설정 전 · '+m.url,on:'팀 서버 켜짐 · '+m.url,failed:'팀 서버를 켜지 못했습니다'};
const s=document.getElementById('status');s.textContent=L[m.state];s.className=m.state;
const box=document.getElementById('cands');if(!box.dataset.done){box.dataset.done='1';
box.innerHTML='';for(const c of m.candidates){const l=document.createElement('label');l.className='opt';const i=document.createElement('input');i.type='radio';i.name='u';i.value=c.url;
const t=document.createElement('span');t.textContent=c.url+' ';const sm=document.createElement('small');sm.textContent=c.label;t.appendChild(sm);l.appendChild(i);l.appendChild(t);box.appendChild(l)}
const pick=[...document.querySelectorAll('input[name=u]')].find(i=>i.value===m.chosen);if(pick)pick.checked=true;else if(m.chosen){document.getElementById('customR').checked=true;document.getElementById('custom').value=m.chosen}
document.querySelectorAll('input[name=u]').forEach(i=>i.addEventListener('change',()=>warns(last)));document.getElementById('custom').addEventListener('input',()=>{document.getElementById('customR').checked=true;warns(last)})}
const running=m.state==='on'||m.state==='setup'||m.state==='starting';
document.querySelectorAll('#addr input').forEach(i=>i.disabled=running);
document.getElementById('startB').style.display=running?'none':'';document.getElementById('stopB').style.display=running?'':'none';
document.getElementById('useB').style.display=m.state==='on'?'':'none';document.getElementById('webB').style.display=m.state==='setup'?'':'none';document.getElementById('copyB').style.display=m.state==='on'||m.state==='setup'?'':'none';
document.getElementById('backB').style.display=m.canBack?'':'none';
document.getElementById('setup').style.display=m.state==='setup'?'block':'none';document.getElementById('code').textContent=m.setupCode||'(서버가 아직 만들지 않음)';
showError(m.state==='failed'?m.message:'');warns(m);const nw=document.getElementById('netWarn'),pn=m.publicNets||[];nw.style.display=pn.length?'block':'none';nw.textContent=pn.length?'이 PC 의 네트워크('+pn.join(', ')+')가 «공용»입니다. 공용이면 팀원이 붙지 못하거나, 같은 망의 모르는 기기에도 열립니다. Windows 설정 → 네트워크 및 인터넷 → 그 연결 → 네트워크 프로필을 «개인»으로 바꾸세요.':''}
</script></body></html>`;
