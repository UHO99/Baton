// 도우미 패널 (앱에 들어 있는 로컬 화면). window.assistant 는 assistant-preload.ts 가 준다.
// 답은 innerHTML 을 쓰지 않고 DOM 을 직접 만들어 그린다 (Claude 의 답에 HTML 이 섞여도 실행되지 않게).
/* global Terminal, FitAddon, WebLinksAddon */
"use strict";
const api = window.assistant;
const $ = (id) => document.getElementById(id);

// ── 탭 ──
const tabs = { chat: $("tab-chat"), term: $("tab-term") };
const panes = { chat: $("pane-chat"), term: $("pane-term") };
let current = "chat";
/**
 * 패널 크기를 바꾸고, 창이 실제로 그 크기가 될 때까지 기다린다.
 * 셸을 좁은 폭으로 연 직후 넓히면 Windows 콘솔이 첫 줄을 다시 그리다 잘라 먹는다. 그래서 다 넓어진 뒤에 셸을 연다
 */
async function resizePanel(opts) {
  const before = window.innerWidth;
  await api.size(opts);
  await new Promise((done) => {
    const t = setTimeout(finish, 400);
    function finish() {
      clearTimeout(t);
      window.removeEventListener("resize", finish);
      requestAnimationFrame(() => done());
    }
    if (window.innerWidth !== before) finish();
    else window.addEventListener("resize", finish);
  });
}
async function show(name) {
  current = name;
  for (const k of Object.keys(tabs)) {
    tabs[k].setAttribute("aria-selected", String(k === name));
    panes[k].hidden = k !== name;
  }
  // 터미널 탭은 Claude Code 가 80칸 넘게 쓰도록 넓게
  await resizePanel({ big, wide: name === "term" });
  fitSoon();
  if (name === "term" && current === "term") await openTerm();
  else if (name === "chat") $("q").focus();
}
tabs.chat.onclick = () => void show("chat");
tabs.term.onclick = () => void show("term");

let big = false;
$("big").onclick = async () => {
  big = !big;
  await resizePanel({ big, wide: current === "term" });
  $("big").title = big ? "작게 보기" : "크게 보기";
  $("big").setAttribute("aria-label", $("big").title);
  fitSoon();
};
$("hide").onclick = () => api.hide();
document.addEventListener("keydown", (e) => {
  if (e.key === "Escape" && current === "chat") void api.hide();
});

// ── 지금 상황 (웹 화면이 넘긴 것) ──
let motion = "full";
function setInfo(info) {
  motion = info?.motion === "reduce" ? "reduce" : "full";
  const parts = [info?.project?.key, info?.view, info?.ticket?.key].filter(Boolean);
  $("where").textContent = parts.join(" · ");
}
api.onInfo(setInfo);
// 들어오고 나가는 움직임: 오른쪽 아래 버튼 쪽에서 용수철로 자라고, 나갈 때는 짧게 줄며 사라진다
const frame = document.querySelector(".frame");
function animate(kind) {
  frame.classList.remove("anim-in", "anim-out", "shown");
  // 줄이기: 움직이지 않고 바로 보이거나 숨는다
  if (motion === "reduce") {
    if (kind === "in") frame.classList.add("shown");
    return;
  }
  void frame.offsetWidth; // 같은 움직임을 다시 시작하게
  frame.classList.add(kind === "in" ? "anim-in" : "anim-out");
}
api.onAnim(animate);
animate("in");
void api.info().then(setInfo);

// ── 마크다운 조금: 문단·목록·코드·제목·굵게·`코드` ──
function inline(parent, text) {
  const re = /(\*\*[^*]+\*\*|`[^`]+`)/g;
  let last = 0;
  for (const m of text.matchAll(re)) {
    if (m.index > last) parent.append(text.slice(last, m.index));
    const tok = m[0];
    const el = document.createElement(tok.startsWith("**") ? "b" : "code");
    el.textContent = tok.startsWith("**") ? tok.slice(2, -2) : tok.slice(1, -1);
    parent.append(el);
    last = m.index + tok.length;
  }
  if (last < text.length) parent.append(text.slice(last));
}
function render(box, md) {
  box.replaceChildren();
  const lines = md.replace(/\r/g, "").split("\n");
  let list = null;
  let para = null;
  for (let i = 0; i < lines.length; i++) {
    const line = lines[i];
    if (line.startsWith("```")) {
      list = para = null;
      const pre = document.createElement("pre");
      const code = document.createElement("code");
      const body = [];
      while (++i < lines.length && !lines[i].startsWith("```")) body.push(lines[i]);
      code.textContent = body.join("\n");
      pre.append(code);
      box.append(pre);
      continue;
    }
    const ul = /^\s*[-*]\s+(.*)$/.exec(line);
    const ol = /^\s*\d+[.)]\s+(.*)$/.exec(line);
    const h = /^#{1,6}\s+(.*)$/.exec(line);
    if (ul || ol) {
      para = null;
      const tag = ul ? "UL" : "OL";
      if (!list || list.tagName !== tag) {
        list = document.createElement(tag);
        box.append(list);
      }
      const li = document.createElement("li");
      inline(li, (ul ?? ol)[1]);
      list.append(li);
    } else if (h) {
      list = para = null;
      const el = document.createElement("h4");
      inline(el, h[1]);
      box.append(el);
    } else if (!line.trim()) {
      list = para = null;
    } else {
      list = null;
      if (!para) {
        para = document.createElement("p");
        box.append(para);
      } else para.append(document.createElement("br"));
      inline(para, line);
    }
  }
}

// ── 채팅 ──
const log = $("log");
let answer = null; // { box, text }
let busy = false;
function bubble(cls, text) {
  const d = document.createElement("div");
  d.className = cls;
  if (text !== undefined) d.textContent = text;
  log.append(d);
  log.scrollTop = log.scrollHeight;
  return d;
}
function setBusy(on) {
  busy = on;
  $("send").disabled = on;
  $("send").textContent = on ? "답하는 중" : "보내기";
}
async function ask(text) {
  text = text.trim();
  if (!text || busy) return;
  log.querySelector(".hello")?.remove();
  bubble("msg-me", text);
  const box = bubble("msg-ai typing");
  answer = { box, text: "" };
  setBusy(true);
  try {
    await api.chat.send(text);
  } catch (e) {
    done({ ok: false, message: String(e?.message ?? e).replace(/^Error invoking remote method '[^']+': (Error: )?/, "") });
  }
}
function done(ev) {
  if (answer) {
    answer.box.classList.remove("typing");
    if (!ev.ok) {
      const err = document.createElement("p");
      err.className = "msg-err";
      err.textContent = ev.message || "답을 받지 못했습니다";
      answer.box.append(err);
    } else if (!answer.text) answer.box.textContent = "(빈 답)";
  }
  answer = null;
  setBusy(false);
  log.scrollTop = log.scrollHeight;
  $("q").focus();
}
api.chat.onEvent((ev) => {
  if (ev?.kind === "text" && answer) {
    answer.text += (answer.text ? "\n\n" : "") + ev.text;
    answer.box.classList.remove("typing");
    render(answer.box, answer.text);
    log.scrollTop = log.scrollHeight;
  } else if (ev?.kind === "done") done(ev);
});
$("ask").onsubmit = (e) => {
  e.preventDefault();
  const q = $("q");
  const text = q.value;
  q.value = "";
  void ask(text);
};
$("q").addEventListener("keydown", (e) => {
  if (e.key === "Enter" && !e.shiftKey && !e.isComposing) {
    e.preventDefault();
    $("ask").requestSubmit();
  }
});
for (const chip of document.querySelectorAll(".chip")) chip.onclick = () => void ask(chip.textContent);
$("reset").onclick = async () => {
  await api.chat.reset();
  answer = null;
  setBusy(false);
  log.replaceChildren();
  bubble("hello", "새 대화를 시작합니다. 지금 화면 상황을 새로 읽어 답합니다.");
  $("q").focus();
};

// ── 터미널 ──
// 앱 색으로 맞춘 ANSI 16색 (styles.css: --green·--yellow·--red·--accent·--purple)
const THEME = {
  background: "#0f1013",
  foreground: "#d9dade",
  cursor: "#76a8ff",
  cursorAccent: "#0f1013",
  selectionBackground: "#76a8ff40",
  black: "#1e1f23",
  red: "#f07178",
  green: "#5cc98a",
  yellow: "#e3b341",
  blue: "#76a8ff",
  magenta: "#b392f0",
  cyan: "#5ec4c8",
  white: "#c9cbd0",
  brightBlack: "#5f626a",
  brightRed: "#ff8f95",
  brightGreen: "#7ad9a1",
  brightYellow: "#f0c860",
  brightBlue: "#9cc0ff",
  brightMagenta: "#c9adf7",
  brightCyan: "#82d6d9",
  brightWhite: "#f4f5f7",
};
let term = null;
let fit = null;
let opened = false;
function termMsg(text) {
  $("term-msg").hidden = !text;
  $("term-msg").textContent = text ?? "";
}
function fitSoon() {
  if (!fit) return;
  requestAnimationFrame(() => {
    try {
      fit.fit();
      if (opened) api.term.resize(term.cols, term.rows);
    } catch {
      /* 숨겨진 동안은 크기를 잴 수 없다 */
    }
  });
}
async function openTerm() {
  if (!term) {
    const { available } = await api.term.available();
    if (!available) {
      $("claude").disabled = true;
      termMsg("이 PC 에서 터미널 모듈을 불러오지 못했습니다. 앱을 다시 설치해 보세요.");
      return;
    }
    term = new Terminal({
      fontFamily: '"Cascadia Mono", Consolas, "Malgun Gothic", monospace',
      fontSize: 13,
      lineHeight: 1.2,
      cursorBlink: true,
      cursorStyle: "bar",
      cursorWidth: 2,
      cursorInactiveStyle: "outline",
      scrollback: 5000,
      theme: THEME,
      // Windows 셸은 ConPTY 가 줄을 다시 그린다. 알려 주지 않으면 크기를 바꿀 때 xterm 과 이중으로 줄을 옮겨 앞 줄이 사라진다
      ...(api.os?.platform === "win32" ? { windowsPty: { backend: "conpty", buildNumber: api.os.build } } : {}),
    });
    fit = new FitAddon.FitAddon();
    term.loadAddon(fit);
    // 주소를 누르면 기본 브라우저로 (창 열기는 main 이 막고 shell.openExternal 로 넘긴다)
    term.loadAddon(new WebLinksAddon.WebLinksAddon((_e, uri) => window.open(uri)));
    term.open($("term"));
    // Windows 습관: Ctrl+V 붙여넣기, 고른 글이 있으면 Ctrl+C 복사 (없으면 중단)
    term.attachCustomKeyEventHandler((ev) => {
      if (ev.type !== "keydown" || !(ev.ctrlKey || ev.metaKey) || ev.altKey) return true;
      const k = ev.key.toLowerCase();
      if (k === "v") return false;
      if (k === "c" && term.hasSelection()) {
        void navigator.clipboard.writeText(term.getSelection());
        return false;
      }
      return true;
    });
    term.onData((d) => opened && api.term.write(d));
    api.term.onData((d) => term.write(d));
    api.term.onExit((code) => {
      opened = false;
      term.write(`\r\n[셸이 끝났습니다 (종료 코드 ${code})]\r\n`);
      $("reopen").hidden = false;
    });
    new ResizeObserver(fitSoon).observe($("term"));
  }
  fit.fit();
  // 아직 자리를 못 잡아 너무 좁게 재졌으면(패널이 막 펼쳐진 순간) 몇 프레임 기다렸다 다시 잰다
  for (let i = 0; i < 10 && term.cols < 40; i++) {
    await new Promise((r) => requestAnimationFrame(() => r()));
    fit.fit();
  }
  if (!opened) {
    try {
      const r = await api.term.open(term.cols, term.rows);
      opened = true;
      $("reopen").hidden = true;
      termMsg(null);
      if (r.cwd) $("cwd").textContent = r.cwd;
    } catch (e) {
      termMsg(String(e?.message ?? e).replace(/^Error invoking remote method '[^']+': (Error: )?/, ""));
    }
  }
  term.focus();
}
$("reopen").onclick = () => void openTerm();
$("claude").onclick = async () => {
  await openTerm();
  if (!opened) return;
  await api.term.claude();
  term.focus();
};
window.addEventListener("resize", fitSoon);
$("q").focus();
