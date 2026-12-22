/**
 * 도우미 패널 (Electron 쪽): 앱 창 오른쪽 아래에 펼치는 로컬 화면(WebContentsView)과 그 안의 터미널·채팅 프로세스.
 *
 * 보안 경계
 * - 앱 창의 웹 화면은 팀 서버가 내려 준다. 그 화면에는 "패널 열기·닫기"와 맥락 데이터(sanitizeInfo)만 허용한다.
 * - 셸 입력·Claude 대화는 앱에 들어 있는 로컬 화면(assistant/index.html)만 보낼 수 있다. IPC 는 그 화면의 webContents 인지 확인한다.
 * - 셸에 앱이 직접 쳐 넣는 것은 "Claude 시작" 한 줄뿐이고, 그 줄의 경로도 앱이 만든 임시 파일이다.
 */
import { type ChildProcessWithoutNullStreams, spawn } from "node:child_process";
import { randomUUID } from "node:crypto";
import { existsSync, readFileSync } from "node:fs";
import { mkdir, writeFile } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { type BrowserWindow, ipcMain, type IpcMainEvent, type IpcMainInvokeEvent, shell, WebContentsView } from "electron";
import { type AssistantInfo, buildPrompt, chatArgs, claudeStartLine, parseChatLine, sanitizeInfo, shellCommand, situationLine, userLine } from "./assistant";

interface Pty {
  onData(cb: (d: string) => void): void;
  onExit(cb: (e: { exitCode: number }) => void): void;
  write(d: string): void;
  resize(cols: number, rows: number): void;
  kill(): void;
}
type Spawn = (file: string, args: string[], opts: { name: string; cols: number; rows: number; cwd: string; env: NodeJS.ProcessEnv }) => Pty;

export interface AssistantDeps {
  /** main.js 가 있는 폴더 (그 옆 assistant/index.html 을 연다. scripts/copy-panel.mjs 가 복사) */
  appDir: string;
  /** 사용 안내서 파일 */
  guideFile: string;
  loadPty: () => Spawn | null;
  /** 터미널을 열 폴더 */
  cwd: () => string;
  /** 앱 창의 웹 화면이 보낸 호출인지 (팀 서버 화면만 허용) */
  assertWebSender: (e: IpcMainInvokeEvent) => void;
  /** 붙일 앱 창 */
  window: () => BrowserWindow | undefined;
}

interface ChatProc {
  proc: ChildProcessWithoutNullStreams;
  sessionId?: string;
  buf: string;
  busy: boolean;
  timer?: NodeJS.Timeout;
}

/**
 * 패널 크기. 보이는 상자 둘레에 그림자 자리(shadow)를 두고 그 자리는 투명하게 그린다 (panel.css body 여백과 같은 값).
 * 터미널 탭은 Claude Code 가 80칸 넘게 쓰도록 넓게(wide)
 */
const PANEL = { width: 560, wide: 760, height: 520, margin: 16, bottom: 84, top: 56, shadow: 14 };
const clampDim = (n: unknown, lo: number, hi: number, d: number) => (typeof n === "number" && Number.isFinite(n) ? Math.min(hi, Math.max(lo, Math.floor(n))) : d);
const promptDir = () => join(tmpdir(), "control-plane-assistant");

export function setupAssistant(deps: AssistantDeps) {
  let view: WebContentsView | null = null;
  let host: BrowserWindow | null = null;
  let visible = false;
  let big = false;
  let wide = false;
  let info: AssistantInfo = {};
  let term: Pty | null = null;
  let chat: ChatProc | null = null;

  const guide = () => {
    try {
      return readFileSync(deps.guideFile, "utf8");
    } catch {
      return null;
    }
  };
  const writePrompt = async (mode: "chat" | "terminal") => {
    await mkdir(promptDir(), { recursive: true });
    const file = join(promptDir(), `${mode}-${randomUUID()}.md`);
    await writeFile(file, buildPrompt(mode, guide(), info), "utf8");
    return file;
  };
  const send = (channel: string, ...args: unknown[]) => {
    if (view && !view.webContents.isDestroyed()) view.webContents.send(channel, ...args);
  };
  /** 웹 화면의 떠 있는 버튼이 열림·닫힘을 알도록 */
  const tellHost = () => {
    if (host && !host.isDestroyed()) host.webContents.send("assistant:visible", visible);
  };
  const isPanel = (e: IpcMainEvent | IpcMainInvokeEvent) => !!view && e.sender === view.webContents;
  const assertPanel = (e: IpcMainInvokeEvent) => {
    if (!isPanel(e)) throw new Error("허용되지 않은 호출입니다");
  };

  const layout = () => {
    if (!view || !host || host.isDestroyed()) return;
    const [w, h] = host.getContentSize() as [number, number];
    const width = Math.max(320, Math.min(big ? Math.round(w * 0.62) : wide ? PANEL.wide : PANEL.width, w - PANEL.margin * 2));
    const height = Math.max(240, Math.min(big ? h - PANEL.top - PANEL.bottom : PANEL.height, h - PANEL.top - PANEL.bottom));
    const s = PANEL.shadow;
    view.setBounds({ x: w - width - PANEL.margin - s, y: h - height - PANEL.bottom - s, width: width + s * 2, height: height + s * 2 });
  };

  const stopTerm = () => {
    term?.kill();
    term = null;
  };
  const stopChat = () => {
    if (chat) {
      clearTimeout(chat.timer);
      chat.proc.kill();
    }
    chat = null;
  };
  const destroy = () => {
    stopTerm();
    stopChat();
    if (view && host && !host.isDestroyed()) host.contentView.removeChildView(view);
    if (view && !view.webContents.isDestroyed()) view.webContents.close();
    view = null;
    host = null;
    visible = false;
  };

  const create = (win: BrowserWindow) => {
    host = win;
    view = new WebContentsView({
      webPreferences: { preload: join(__dirname, "assistant-preload.js"), contextIsolation: true, sandbox: true, nodeIntegration: false },
    });
    // 투명: 둥근 모서리와 그림자는 panel.css 가 그린다
    view.setBackgroundColor("#00000000");
    const wc = view.webContents;
    // 로컬 화면 밖으로는 가지 않는다. 링크는 기본 브라우저로
    wc.on("will-navigate", (e, url) => {
      e.preventDefault();
      if (/^https?:\/\//.test(url)) void shell.openExternal(url);
    });
    wc.setWindowOpenHandler(({ url }) => {
      if (/^https?:\/\//.test(url)) void shell.openExternal(url);
      return { action: "deny" };
    });
    void wc.loadFile(join(deps.appDir, "assistant", "index.html"));
    win.contentView.addChildView(view);
    win.on("resize", layout);
    win.once("closed", destroy);
    // 앱 창이 다른 화면(서버 주소 등)으로 다시 열리면 패널을 닫는다
    win.webContents.on("did-start-navigation", (_e, _url, _inPlace, isMainFrame) => {
      if (isMainFrame && visible) setVisible(false);
    });
  };

  let hideTimer: NodeJS.Timeout | undefined;
  /** 보이기·숨기기. 패널 화면이 들어오고 나가는 움직임(panel.css)을 보이고, 숨길 때는 움직임이 끝난 뒤 숨긴다 */
  const setVisible = (on: boolean) => {
    visible = on;
    clearTimeout(hideTimer);
    if (on) {
      // 움직임을 먼저 시작해 두고 보인다. 거꾸로 하면 숨기 전 마지막 화면이 한두 프레임 번쩍인다
      send("assistant:anim", "in");
      view?.setVisible(true);
      layout();
      view?.webContents.focus();
    } else if (view) {
      send("assistant:anim", "out");
      const v = view;
      // 나가는 움직임(150ms)의 마지막 투명한 화면이 그려진 뒤에 숨긴다. 다시 열 때 그 화면부터 보인다
      hideTimer = setTimeout(() => !visible && v.setVisible(false), info.motion === "reduce" ? 0 : 200);
    }
    tellHost();
  };

  // ── 앱 창의 웹 화면(팀 서버)에서: 열기·닫기·맥락만 ──
  ipcMain.handle("assistant:toggle", (e, raw: unknown, open?: unknown) => {
    deps.assertWebSender(e);
    const win = deps.window();
    if (!win) return { visible: false };
    info = sanitizeInfo(raw);
    if (!view || host !== win) {
      if (view) destroy();
      create(win);
    }
    send("assistant:info", info);
    setVisible(typeof open === "boolean" ? open : !visible);
    return { visible };
  });

  // ── 로컬 패널 화면에서 ──
  ipcMain.handle("assistant:hide", (e) => {
    assertPanel(e);
    setVisible(false);
    return { visible };
  });
  ipcMain.handle("assistant:size", (e, want: unknown) => {
    assertPanel(e);
    const o = (want && typeof want === "object" ? want : {}) as { big?: unknown; wide?: unknown };
    big = o.big === true;
    wide = o.wide === true;
    layout();
    return { big, wide };
  });
  ipcMain.handle("assistant:info", (e) => {
    assertPanel(e);
    return info;
  });

  ipcMain.handle("assistant:term:available", (e) => {
    assertPanel(e);
    return { available: !!deps.loadPty() };
  });
  /** 셸을 연다 (이미 있으면 그것을 쓴다) */
  ipcMain.handle("assistant:term:open", (e, cols: unknown, rows: unknown) => {
    assertPanel(e);
    if (term) return { reused: true };
    const spawnPty = deps.loadPty();
    if (!spawnPty) throw new Error("이 PC 에서 터미널 모듈을 불러오지 못했습니다");
    const sh = shellCommand(process.platform, process.env);
    const cwd = deps.cwd();
    const p = spawnPty(sh.file, sh.args, { name: "xterm-256color", cols: clampDim(cols, 20, 400, 100), rows: clampDim(rows, 5, 200, 24), cwd, env: process.env });
    term = p;
    p.onData((d) => send("assistant:term:data", d));
    p.onExit(({ exitCode }) => {
      if (term === p) term = null;
      send("assistant:term:exit", exitCode);
    });
    return { reused: false, cwd };
  });
  ipcMain.on("assistant:term:write", (e, data: unknown) => {
    if (isPanel(e) && term && typeof data === "string" && data.length <= 64 * 1024) term.write(data);
  });
  ipcMain.on("assistant:term:resize", (e, cols: unknown, rows: unknown) => {
    if (isPanel(e) && term) term.resize(clampDim(cols, 20, 400, 100), clampDim(rows, 5, 200, 24));
  });
  /** 셸에 Claude 시작 줄을 쳐 넣는다 (안내서와 지금 상황을 덧붙인 대화형 Claude Code) */
  ipcMain.handle("assistant:term:claude", async (e) => {
    assertPanel(e);
    if (!term) throw new Error("터미널이 열려 있지 않습니다");
    const file = await writePrompt("terminal");
    term.write(claudeStartLine(process.platform, file));
    return { ok: true };
  });
  ipcMain.handle("assistant:term:close", (e) => {
    assertPanel(e);
    stopTerm();
    return { closed: true };
  });

  /** 도우미 채팅: 메시지 하나를 보낸다. 처음이면 Claude Code 를 켠다 (한 프로세스로 계속 주고받는다) */
  ipcMain.handle("assistant:chat:send", async (e, text: unknown) => {
    assertPanel(e);
    if (typeof text !== "string" || !text.trim()) throw new Error("보낼 글이 없습니다");
    if (text.length > 8000) throw new Error("8000자까지 보낼 수 있습니다");
    if (chat?.busy) throw new Error("앞 질문에 답하는 중입니다");
    if (!chat) {
      const file = await writePrompt("chat");
      // 빈 임시 폴더에서 켠다: 프로젝트 파일이 맥락에 들어가지 않게
      const cwd = join(promptDir(), "cwd");
      await mkdir(cwd, { recursive: true });
      const proc = spawn("claude", chatArgs(file), { cwd, windowsHide: true, stdio: ["pipe", "pipe", "pipe"] });
      const c: ChatProc = { proc, buf: "", busy: false };
      chat = c;
      let err = "";
      proc.stderr.on("data", (d) => (err = (err + d).slice(-2000)));
      proc.stdout.on("data", (d: Buffer) => {
        c.buf += d.toString("utf8");
        let i: number;
        while ((i = c.buf.indexOf("\n")) >= 0) {
          const line = c.buf.slice(0, i).trim();
          c.buf = c.buf.slice(i + 1);
          const ev = line ? parseChatLine(line) : null;
          if (!ev) continue;
          if (ev.kind === "init") c.sessionId = ev.sessionId;
          if (ev.kind === "done") {
            c.busy = false;
            clearTimeout(c.timer);
          }
          if (chat === c) send("assistant:chat:event", ev);
        }
      });
      proc.on("error", (er) => {
        if (chat !== c) return;
        chat = null;
        send("assistant:chat:event", { kind: "done", ok: false, message: `claude 명령을 실행할 수 없습니다 (${er.message}). Claude Code 를 설치하고 로그인했는지 확인하세요` });
      });
      proc.on("close", (code) => {
        if (chat !== c) return;
        chat = null;
        clearTimeout(c.timer);
        if (c.busy) send("assistant:chat:event", { kind: "done", ok: false, message: `Claude Code 가 끝났습니다 (종료 코드 ${code}). ${err.trim().split("\n").at(-1) ?? ""}`.trim() });
      });
    }
    const c = chat as ChatProc;
    c.busy = true;
    // 답이 너무 오래 걸리면 끊는다
    c.timer = setTimeout(() => {
      if (chat === c && c.busy) {
        send("assistant:chat:event", { kind: "done", ok: false, message: "답이 2분 넘게 오지 않아 멈췄습니다. 다시 물어보세요" });
        stopChat();
      }
    }, 120_000);
    const line = situationLine(info);
    c.proc.stdin.write(userLine(line ? `${line}\n\n${text}` : text));
    return { ok: true };
  });
  /** 새 대화: 지금 대화를 끝낸다 (다음 질문 때 새 맥락으로 다시 켠다) */
  ipcMain.handle("assistant:chat:reset", (e) => {
    assertPanel(e);
    stopChat();
    return { ok: true };
  });

  return {
    /** 앱을 끝낼 때 */
    dispose: destroy,
    /** 시험·진단용 */
    guideFound: () => existsSync(deps.guideFile),
  };
}
