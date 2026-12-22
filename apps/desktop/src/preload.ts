import { contextBridge, ipcRenderer } from "electron";

// 화면에는 정해진 함수만 노출한다. Node API나 ipcRenderer 자체는 노출하지 않는다.
contextBridge.exposeInMainWorld("cp", {
  isDesktop: true,
  auth: {
    login: () => ipcRenderer.invoke("auth:login"),
  },
  /** 붙은 서버 보기·바꾸기 */
  server: {
    info: () => ipcRenderer.invoke("server:info"),
    change: () => ipcRenderer.invoke("server:change"),
  },
  workspace: {
    sync: (args: { projectId: string; ticketId: string; userId?: string }) => ipcRenderer.invoke("workspace:sync", args),
    open: (args: { projectId: string; ticketId: string; userId?: string }) => ipcRenderer.invoke("workspace:open", args),
    changes: (args: { projectId: string; ticketId: string; userId?: string }) => ipcRenderer.invoke("workspace:changes", args),
    submit: (args: { projectId: string; ticketId: string; userId?: string; message: string }) =>
      ipcRenderer.invoke("workspace:submit", args),
  },
  /** Control Plane 안에서 보기: 티켓의 Herdr 터미널 */
  term: {
    available: () => ipcRenderer.invoke("term:available"),
    open: (args: { projectId: string; ticketId: string; userId?: string; cols?: number; rows?: number }) => ipcRenderer.invoke("term:open", args),
    write: (id: string, data: string) => ipcRenderer.send("term:write", id, data),
    resize: (id: string, cols: number, rows: number) => ipcRenderer.send("term:resize", id, cols, rows),
    close: (id: string) => ipcRenderer.invoke("term:close", id),
    /** 반환한 함수를 부르면 구독을 끊는다 */
    onData: (cb: (id: string, data: string) => void) => {
      const h = (_: unknown, id: string, d: string) => cb(id, d);
      ipcRenderer.on("term:data", h);
      return () => ipcRenderer.removeListener("term:data", h);
    },
    onExit: (cb: (id: string, code: number) => void) => {
      const h = (_: unknown, id: string, c: number) => cb(id, c);
      ipcRenderer.on("term:exit", h);
      return () => ipcRenderer.removeListener("term:exit", h);
    },
  },
  /** 도우미 패널: 열기·닫기와 맥락(이름·역할·화면·티켓)만 넘긴다. 셸·대화는 패널의 로컬 화면에서만 */
  assistant: {
    toggle: (info: unknown, open?: boolean) => ipcRenderer.invoke("assistant:toggle", info, open),
    onVisible: (cb: (visible: boolean) => void) => {
      const h = (_: unknown, v: boolean) => cb(v);
      ipcRenderer.on("assistant:visible", h);
      return () => ipcRenderer.removeListener("assistant:visible", h);
    },
  },
  herdr: {
    available: () => ipcRenderer.invoke("herdr:available"),
    start: (args: { projectId: string; ticketId: string; userId?: string }) => ipcRenderer.invoke("herdr:start", args),
  },
  agent: {
    checkEnvironment: () => ipcRenderer.invoke("agent:checkEnvironment"),
    runTicketSkill: (args: {
      projectId: string;
      specId: string;
      userId: string;
      title: string;
      body: string;
      basedOnDraftId?: string;
    }) =>
      ipcRenderer.invoke("agent:runTicketSkill", args),
  },
});
