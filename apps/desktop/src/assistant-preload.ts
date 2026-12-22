import { contextBridge, ipcRenderer } from "electron";

/** 도우미 패널(앱에 들어 있는 로컬 화면) 전용. 팀 서버의 웹 화면에는 이 함수들이 없다 */
const on = <A extends unknown[]>(channel: string, cb: (...a: A) => void) => {
  const h = (_: unknown, ...a: A) => cb(...a);
  ipcRenderer.on(channel, h as never);
  return () => ipcRenderer.removeListener(channel, h as never);
};

contextBridge.exposeInMainWorld("assistant", {
  /** 터미널이 Windows 콘솔(ConPTY)에 맞춰 줄을 다루도록: 운영체제와 빌드 번호 (예: 10.0.26300 → 26300) */
  os: { platform: process.platform, build: Number(process.getSystemVersion().split(".")[2]) || 0 },
  info: () => ipcRenderer.invoke("assistant:info"),
  onInfo: (cb: (info: unknown) => void) => on("assistant:info", cb),
  /** 패널이 들어오고("in") 나갈("out") 때 */
  onAnim: (cb: (kind: "in" | "out") => void) => on("assistant:anim", cb),
  hide: () => ipcRenderer.invoke("assistant:hide"),
  /** big: 크게 보기, wide: 터미널 탭의 넓은 폭 */
  size: (s: { big: boolean; wide: boolean }) => ipcRenderer.invoke("assistant:size", s),
  term: {
    available: () => ipcRenderer.invoke("assistant:term:available"),
    open: (cols: number, rows: number) => ipcRenderer.invoke("assistant:term:open", cols, rows),
    write: (data: string) => ipcRenderer.send("assistant:term:write", data),
    resize: (cols: number, rows: number) => ipcRenderer.send("assistant:term:resize", cols, rows),
    claude: () => ipcRenderer.invoke("assistant:term:claude"),
    close: () => ipcRenderer.invoke("assistant:term:close"),
    onData: (cb: (d: string) => void) => on("assistant:term:data", cb),
    onExit: (cb: (code: number) => void) => on("assistant:term:exit", cb),
  },
  chat: {
    send: (text: string) => ipcRenderer.invoke("assistant:chat:send", text),
    reset: () => ipcRenderer.invoke("assistant:chat:reset"),
    onEvent: (cb: (ev: unknown) => void) => on("assistant:chat:event", cb),
  },
});
