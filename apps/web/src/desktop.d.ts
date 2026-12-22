// Electron preload가 노출하는 API. 브라우저에서는 undefined.
interface CpDesktopApi {
  isDesktop: true;
  /** GitHub 로그인 모드에서만: 시스템 브라우저로 로그인하고 세션을 앱에 저장한다. */
  auth?: { login(): Promise<void> };
  /** 붙은 서버. local: 이 PC에서 켠 서버(개발 실행), remote: 서버 주소 화면에서 넣은 팀 서버 */
  server?: {
    info(): Promise<{ kind: "local" | "remote"; api: string; web: string; canLocal: boolean; versionNotice?: string | null }>;
    change(): Promise<void>;
  };
  /** 티켓 draft 브랜치를 내 PC 작업 폴더로 가져오기·최신으로 맞추기 */
  workspace?: {
    sync(args: { projectId: string; ticketId: string; userId?: string }): Promise<{
      dir: string;
      branch: string;
      head: string;
      action: "clone" | "updated" | "unchanged";
      notice?: string;
    }>;
    open(args: { projectId: string; ticketId: string; userId?: string }): Promise<void>;
    changes(args: { projectId: string; ticketId: string; userId?: string }): Promise<{
      baseSha: string;
      changes: { path: string; action: "add" | "modify" | "delete"; bytes: number }[];
    }>;
    submit(args: { projectId: string; ticketId: string; userId?: string; message: string }): Promise<unknown>;
  };
  /** Control Plane 안에서 보기: 티켓의 Herdr 터미널 (hc attach) */
  term?: {
    available(): Promise<{ available: boolean }>;
    open(args: { projectId: string; ticketId: string; userId?: string; cols?: number; rows?: number }): Promise<{ id: string; terminal: string; key: string }>;
    write(id: string, data: string): void;
    resize(id: string, cols: number, rows: number): void;
    close(id: string): Promise<unknown>;
    onData(cb: (id: string, data: string) => void): () => void;
    onExit(cb: (id: string, code: number) => void): () => void;
  };
  /** Herdr 연동: 티켓 작업을 Herdr 탭(작업 폴더 + Claude Code)으로 시작하고, 에이전트 상태를 티켓에 알린다 */
  herdr?: {
    available(): Promise<{ available: boolean }>;
    start(args: { projectId: string; ticketId: string; userId?: string }): Promise<{ tab: string; terminal: string | null; reused: boolean; dir: string }>;
  };
  agent: {
    checkEnvironment(): Promise<{ name: string; ok: boolean; severity?: "error" | "warning"; version?: string; hint?: string }[]>;
    runTicketSkill(args: {
      projectId: string;
      specId: string;
      userId: string;
      title: string;
      body: string;
      /** 질문에 답한 뒤 다시 만들 때, 답변이 달린 이전 초안 */
      basedOnDraftId?: string;
    }): Promise<unknown>;
  };
}

interface CpDesktopApi {
  /** 도우미 패널: 열기·닫기와 맥락만 넘긴다 */
  assistant?: {
    toggle(
      info: {
        project: { key: string; name: string };
        me: { name: string; role: string };
        view: string;
        ticket?: { key: string; title: string; status: string };
        myTickets: { key: string; title: string; status: string }[];
        motion?: "full" | "reduce";
      },
      open?: boolean,
    ): Promise<{ visible: boolean }>;
    onVisible(cb: (visible: boolean) => void): () => void;
  };
}

interface Window {
  cp?: CpDesktopApi;
}
