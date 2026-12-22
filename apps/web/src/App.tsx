import { can, canViewLogs, TICKET_STATUSES, type TicketStatus } from "@cp/shared";
import { useMutation, useQuery, useQueryClient } from "@tanstack/react-query";
import { type ReactNode, useCallback, useEffect, useMemo, useRef, useState } from "react";
import {
  type AppNotification,
  authConfig,
  client,
  devProjects,
  fetchMe,
  loginUrl,
  logout,
  type Member,
  type Project,
  setAuthMode,
  type Spec,
  type SpecDraft,
  type Ticket,
  AGENT_LABEL,
} from "./api";
import { DecisionBar } from "./DraftReview";
import { GithubAppSetup, Settings, type SettingsGroup, settingsGroupOf } from "./TemplateSettings";
import { ApprovalBadge, Deploys } from "./Deploy";
import { DevAccounts } from "./DevAccounts";
import { DbCopies } from "./DbCopies";
import { Onboarding } from "./Onboarding";
import { Icon } from "./Icon";
import { Palette } from "./Palette";
import { Erd, type ErdPreset } from "./Erd";
import { Mindmap } from "./Mindmap";
import { Logs, type LogsPreset } from "./Logs";
import { Bell, useRealtime, useToasts } from "./Realtime";
import { AssistantFab } from "./Assistant";
import { Modal } from "./ui";
import { IssueImportDialog } from "./IssueImport";
import { Reports } from "./Reports";
import { NewProjectDialog, rememberedProject, rememberProject } from "./Projects";
import { getMotionPref, type MotionPref, setMotionPref, systemReduces } from "./motion";
import { STATUS_LABEL, TicketPanel } from "./TicketPanel";
const BOARD: TicketStatus[] = ["backlog", "assigned", "in_progress", "review", "done"];
/** 보드 오른쪽 끝의 접힌 칸 */
const HOLD: TicketStatus[] = ["on_hold", "cancelled"];
/** 우선순위가 높은 카드가 위로 (같으면 최근에 그 칸에 온 것이 위로) */
const PRIO_RANK: Record<Ticket["priority"], number> = { urgent: 0, high: 1, medium: 2, low: 3 };
/** 완료 칸은 이만큼 최근에 끝난 것만 먼저 보인다 */
const RECENT_DONE_DAYS = 14;

/** 보드 필터: 화면(탭)을 오가도 남도록 이 창(sessionStorage)에 기억한다 */
interface BoardView {
  topic: string;
  mine: boolean;
  q: string;
  /** "" 모두 · "none" 미할당 · 사용자 ID */
  assignee: string;
  /** "" 모두 · "urgent" 긴급만 · "high" 높음 이상 */
  prio: "" | "urgent" | "high";
  holdOpen: boolean;
}
const NO_FILTER: BoardView = { topic: "", mine: false, q: "", assignee: "", prio: "", holdOpen: false };
function useBoardView(key: string) {
  const [v, setV] = useState<BoardView>(() => {
    try {
      return { ...NO_FILTER, ...(JSON.parse(sessionStorage.getItem(key) ?? "{}") as Partial<BoardView>) };
    } catch {
      return NO_FILTER;
    }
  });
  const set = (patch: Partial<BoardView>) =>
    setV((old) => {
      const next = { ...old, ...patch };
      sessionStorage.setItem(key, JSON.stringify(next));
      return next;
    });
  return [v, set] as const;
}
/** 카드를 촘촘하게: 사람마다 취향이라 이 PC(localStorage)에 기억한다 */
const COMPACT_KEY = "cp.board.compact";
const NEXT: Partial<Record<TicketStatus, TicketStatus>> = {
  assigned: "in_progress",
  in_progress: "review",
  review: "done",
};
const ROLE_LABEL = { lead: "팀장", developer: "개발자", planner: "기획자" } as const;

/** GitHub App 을 만들고 돌아왔다 (서버가 곧 다시 켜져 GitHub 로그인으로 바뀐다) */
const justCreatedApp = () => /[?&]setup=github_app(&|$)/.test(location.search);

export function App() {
  const restarting = justCreatedApp();
  const cfg = useQuery({
    queryKey: ["auth-config"],
    queryFn: authConfig,
    // 서버는 돌려보낸 뒤에 다시 켜진다: 아직 처음 설정 모드이거나 꺼져 있는 동안 1.5초마다 다시 묻는다
    refetchInterval: (q) => (restarting && (q.state.error || q.state.data?.mode === "setup") ? 1500 : false),
    retry: restarting ? true : 3,
    retryDelay: restarting ? 1500 : undefined,
  });
  if (restarting && (cfg.error || !cfg.data || cfg.data.mode === "setup")) return <RestartingAfterSetup />;
  if (cfg.error) return <Unreachable message={cfg.error.message} retry={() => cfg.refetch()} />;
  if (!cfg.data) return <p className="loading" role="status">불러오는 중…</p>;
  setAuthMode(cfg.data.mode);
  if (cfg.data.mode === "setup") return <TeamSetupPage />;
  return cfg.data.mode === "dev" ? <DevApp /> : <GithubApp />;
}

/** 데스크톱 앱: 팀 서버와 버전이 조금 다르면 머리말에 알린다 (크게 다르면 앱이 아예 붙지 않는다) */
function VersionNotice() {
  const info = useQuery({ queryKey: ["desktop-server"], queryFn: () => window.cp!.server!.info(), enabled: !!window.cp?.server });
  const text = info.data?.versionNotice;
  if (!text) return null;
  return (
    <span className="version-notice" role="status" title="둘 중 오래된 쪽을 업데이트하세요">
      {text}
    </span>
  );
}

/** 팀 서버의 처음 설정 전: 로그인이 아직 없으니 GitHub App 만들기만 보여 준다 */
function TeamSetupPage() {
  return (
    <div className="app">
      <header>
        <strong>Control Plane</strong>
      </header>
      <main className="specs">
        <section className="card" aria-label="팀 서버 처음 설정">
          <h3>팀 서버 처음 설정</h3>
          <p>
            이 팀 서버는 아직 GitHub 과 연결되지 않았습니다. 팀장이 아래에서 GitHub App 을 만들면 서버가 다시 시작되고, 그때부터 팀원 모두 GitHub 으로 로그인합니다.
            팀장으로 적은 GitHub 아이디가 첫 프로젝트의 팀장이 됩니다.
          </p>
          <GithubAppSetup />
        </section>
      </main>
    </div>
  );
}

function RestartingAfterSetup() {
  return (
    <div className="app">
      <header>
        <strong>Control Plane</strong>
      </header>
      <main className="specs">
        <section className="card" aria-label="팀 서버 다시 켜는 중">
          <h3>GitHub App 을 만들었습니다</h3>
          <p role="status">서버를 다시 켜는 중입니다. 잠시 뒤 GitHub 로그인 화면으로 저절로 바뀝니다.</p>
          <p className="hint">1분이 넘게 이대로면 서버를 켠 PC 의 팀 서버 화면에서 «로그 열기»로 원인을 확인하세요.</p>
        </section>
      </main>
    </div>
  );
}

function Unreachable({ message, retry }: { message: string; retry: () => void }) {
  return (
    <div className="unreachable">
      <p className="error" role="alert">{message}</p>
      <button onClick={retry}>다시 연결</button>
    </div>
  );
}

/** 개발 모드: 로그인 없이 사용자를 바꿔 가며 쓴다. */
function DevApp() {
  const projects = useQuery({ queryKey: ["dev-projects"], queryFn: devProjects });
  const [userId, setUserId] = useState<string>();
  if (projects.error) return <Unreachable message={projects.error.message} retry={() => projects.refetch()} />;
  if (!projects.data) return <p className="loading" role="status">불러오는 중…</p>;
  if (projects.data.length === 0) return <p className="unreachable">프로젝트가 없습니다. pnpm db:seed를 먼저 실행하세요.</p>;
  return (
    <Shell
      projects={projects.data}
      meFor={(p) => p.members.find((m) => m.userId === userId) ?? p.members[0]!}
      right={(p, me) => (
        <label className="who" htmlFor="dev-user">
          개발용 사용자 전환
          <select id="dev-user" value={me.userId} onChange={(e) => setUserId(e.target.value)}>
            {p.members.map((m) => (
              <option key={m.userId} value={m.userId}>
                {m.name} ({ROLE_LABEL[m.role]})
              </option>
            ))}
          </select>
        </label>
      )}
    />
  );
}

/** GitHub 로그인 모드 */
function GithubApp() {
  const qc = useQueryClient();
  const me = useQuery({ queryKey: ["me"], queryFn: fetchMe });
  const out = useMutation({
    mutationFn: logout,
    onSuccess: () => qc.resetQueries(),
  });
  if (me.error) return <Unreachable message={me.error.message} retry={() => me.refetch()} />;
  if (me.data === undefined) return <p className="loading" role="status">불러오는 중…</p>;
  if (me.data === null) return <LoginPage onLoggedIn={() => void me.refetch()} />;
  const user = me.data.user;
  const userBox = (
    <div className="who">
      <span>
        {user.name} (@{user.login})
      </span>
      <button onClick={() => out.mutate()}>로그아웃</button>
    </div>
  );
  if (me.data.projects.length === 0) {
    return (
      <div className="app">
        <header>
          <strong>Control Plane</strong>
          {userBox}
        </header>
        <main className="specs">
          <section className="card" aria-label="참여 중인 프로젝트 없음">
            <h3>아직 참여 중인 프로젝트가 없습니다</h3>
            <p>
              팀장에게 GitHub 아이디 <strong>{user.login}</strong> 로 초대를 요청하세요. 초대되면 이 화면을 새로 고치면 됩니다.
            </p>
            <div className="actions">
              <button onClick={() => void me.refetch()}>새로 고침</button>
            </div>
          </section>
        </main>
      </div>
    );
  }
  return (
    <Shell
      projects={me.data.projects}
      meFor={(p) => p.members.find((m) => m.userId === user.id)!}
      right={() => userBox}
    />
  );
}

function LoginPage({ onLoggedIn }: { onLoggedIn: () => void }) {
  const params = new URLSearchParams(location.search);
  const [error, setError] = useState(params.get("login_error") ?? undefined);
  const desktop = useMutation({
    mutationFn: () => window.cp!.auth!.login(),
    onSuccess: onLoggedIn,
    onError: (e: Error) => setError(e.message.replace(/^Error invoking remote method '[^']+': (Error: )?/, "")),
  });
  const start = () => {
    setError(undefined);
    if (window.cp?.auth) return desktop.mutate();
    // 로그인 후 지금 화면으로 돌아온다. (지난 실패 표시는 빼고)
    const back = new URL(location.href);
    back.searchParams.delete("login_error");
    location.href = loginUrl(back.toString());
  };
  return (
    <main className="login">
      <section className="card" aria-label="로그인">
        <h2>Control Plane</h2>
        {params.get("setup") === "github_app" && (
          <p className="hint" role="status">
            GitHub App({params.get("slug")})을 만들었습니다. GitHub으로 로그인한 뒤 설정에서 App을 저장소에 설치하세요.
          </p>
        )}
        <p>GitHub 계정으로 로그인합니다. 저장소 권한은 요청하지 않고, 아이디와 이름만 확인합니다.</p>
        {error && (
          <p className="error" role="alert">
            로그인하지 못했습니다: {error}
          </p>
        )}
        <button className="primary" disabled={desktop.isPending} onClick={start}>
          {desktop.isPending ? "브라우저에서 로그인을 마치세요…" : "GitHub으로 로그인"}
        </button>
        {window.cp?.auth && <p className="hint">기본 브라우저가 열립니다. 로그인을 마치면 이 앱으로 자동으로 돌아옵니다.</p>}
      </section>
    </main>
  );
}

type ShellProject = Project;
function Shell({
  projects,
  meFor,
  right,
}: {
  projects: ShellProject[];
  meFor: (p: ShellProject) => Member;
  right: (p: ShellProject, me: Member) => ReactNode;
}) {
  // 마지막으로 고른 프로젝트를 기억한다 (없거나 이제 멤버가 아니면 첫 프로젝트)
  // 초대 링크(?project=…)로 들어오면 그 프로젝트를 연다 (멤버일 때만). 아니면 마지막으로 고른 프로젝트
  const [projectId, setProjectIdRaw] = useState<string | undefined>(() => {
    const linked = new URLSearchParams(location.search).get("project");
    if (linked && projects.some((p) => p.id === linked)) {
      rememberProject(linked);
      return linked;
    }
    return rememberedProject();
  });
  const [notMember] = useState(() => {
    const linked = new URLSearchParams(location.search).get("project");
    return !!linked && !projects.some((p) => p.id === linked);
  });
  useEffect(() => {
    // 링크의 값은 한 번만 쓴다 (새로 고침해도 다른 프로젝트로 옮겨 다니지 않게)
    const u = new URL(location.href);
    if (u.searchParams.has("project")) {
      u.searchParams.delete("project");
      history.replaceState(null, "", u.toString());
    }
  }, []);
  const setProjectId = (id: string) => {
    setProjectIdRaw(id);
    rememberProject(id);
  };
  const [newProject, setNewProject] = useState(false);
  // GitHub App 설치에서 돌아오면 설정 탭을 연다.
  const [tab, setTab] = useState<"board" | "mindmap" | "erd" | "deploys" | "logs" | "accounts" | "db" | "reports" | "settings" | "start">(() =>
    /[?&](github|github_error|github_pick|setup_error|vercel|vercel_error)=/.test(location.search) ? "settings" : "board",
  );
  const project = projects.find((p) => p.id === projectId) ?? projects[0]!;
  const me = meFor(project);
  // 티켓 상세 서랍은 어느 화면에서나 같은 것을 쓴다. 마인드맵·배포·알림에서 티켓을 눌러도 지금 화면에 머문 채 열리고,
  // 서랍을 연 채 다른 화면으로 가도 그대로 남는다. 프로젝트나 사용자를 바꾸면 닫는다
  const [ticketId, setTicketId] = useState<string>();
  const openTicket = (id: string) => setTicketId(id);
  const closeTicket = useCallback(() => setTicketId(undefined), []);
  const panelErr = useErrorMessage();
  useEffect(() => {
    setTicketId(undefined);
    panelErr.clear();
    // eslint-disable-next-line react-hooks/exhaustive-deps
  }, [project.id, me.userId]);
  // 알림을 누르면: 티켓 알림은 서랍, 기획서 알림은 기획서 창
  const openNotice = (n: AppNotification) => (n.specId ? openSpecs() : openTicket(n.ticketId));
  const toasts = useToasts((n) => openNotice(n));
  // 티켓 상세의 "이후 로그" → 로그 탭
  const [logsPreset, setLogsPreset] = useState<LogsPreset>();
  const [erdPreset, setErdPreset] = useState<ErdPreset>();
  useEffect(() => {
    const on = (e: Event) => {
      setLogsPreset((e as CustomEvent<LogsPreset>).detail);
      setTab("logs");
    };
    const onErd = (e: Event) => {
      setErdPreset((e as CustomEvent<ErdPreset>).detail);
      setTab("erd");
    };
    window.addEventListener("cp:open-logs", on);
    window.addEventListener("cp:open-erd", onErd);
    return () => {
      window.removeEventListener("cp:open-logs", on);
      window.removeEventListener("cp:open-erd", onErd);
    };
  }, []);
  const live = useRealtime(project, me, toasts.show);
  const longOffline = useLongFalse(live, 5000);

  const [palette, setPalette] = useState(false);
  // 기획서 = 탭이 아니라 티켓 화면에서 여는 창. 사용자를 바꿔도 열린 채로 둔다 (예전 탭과 같게)
  const [specsOpen, setSpecsOpen] = useState(false);
  const openSpecs = () => {
    setTab("board");
    setSpecsOpen(true);
  };
  // 설정 화면에서 연 탭 묶음. GitHub·Vercel 설치에서 돌아오면 그 카드가 있는 묶음으로
  const [settingsGroup, setSettingsGroup] = useState<SettingsGroup>(() =>
    /[?&](vercel|vercel_error)=/.test(location.search) ? "deploy" : /[?&](github|github_error|github_pick|setup_error)=/.test(location.search) ? "repo" : "general",
  );
  const side = useSideCollapse();
  const showRun = useRef(0);
  type Tab = typeof tab;
  /** 탭을 바꾼 뒤 그 카드가 그려지면 (불러오는 데 시간이 걸려도 3초까지 기다려) 화면 가운데로 옮기고 잠깐 강조한다 */
  const showCard = (card: string) => {
    // 앞서 «가기»로 맞추던 카드가 있으면 그만 맞춘다 (두 카드가 서로 화면을 끌어당기지 않게)
    const run = ++showRun.current;
    const until = Date.now() + 3000;
    const find = () => {
      if (run !== showRun.current) return;
      const el = [...document.querySelectorAll<HTMLElement>("main section[aria-label], main [role=group][aria-label]")].find((e) => e.getAttribute("aria-label") === card);
      if (!el) {
        if (Date.now() < until) window.setTimeout(find, 60);
        return;
      }
      // 위에 붙은 머리줄(header) 아래로 오게 (card-flash 의 scroll-margin-top)
      el.classList.remove("card-flash");
      void el.offsetWidth;
      el.classList.add("card-flash");
      const want = parseFloat(getComputedStyle(el).scrollMarginTop) || 0;
      el.scrollIntoView({ block: "start", behavior: document.documentElement.dataset.motion === "reduce" ? "auto" : "smooth" });
      // 위쪽 카드가 늦게 불러와져 높이가 바뀌면 카드가 밀린다. 잠깐 동안 자리가 어긋나면 다시 맞춘다
      const settle = Date.now() + 1500;
      let last = -1;
      const align = () => {
        if (run !== showRun.current) return;
        const top = Math.round(el.getBoundingClientRect().top);
        if (top !== last) {
          last = top;
          if (Math.abs(top - want) > 4) el.scrollIntoView({ block: "start" });
        }
        if (Date.now() < settle) window.setTimeout(align, 250);
      };
      window.setTimeout(align, 450);
      window.setTimeout(() => el.classList.remove("card-flash"), 2200);
    };
    window.setTimeout(find, 0);
  };
  const views: { id: Tab; label: string; icon: string; show: boolean }[] = [
    { id: "board", label: "티켓", icon: "board", show: true },
    { id: "mindmap", label: "마인드맵", icon: "tree", show: true },
    { id: "erd", label: "ERD", icon: "erd", show: can(me.role, "erd.view") },
    { id: "deploys", label: "배포", icon: "rocket", show: true },
    { id: "logs", label: "로그", icon: "logs", show: canViewLogs(me.role, "dev") },
    { id: "accounts", label: "개발 계정", icon: "key", show: true },
    { id: "db", label: "DB", icon: "db", show: true },
    { id: "reports", label: "보고서", icon: "report", show: true },
    { id: "settings", label: "설정", icon: "gear", show: can(me.role, "topic.manage") },
  ];
  const shown = views.filter((v) => v.show);
  const title = tab === "start" ? "시작하기" : (views.find((v) => v.id === tab)?.label ?? "");

  return (
    <div className={`app shell${ticketId ? " drawer-open" : ""}${side.collapsed ? " side-collapsed" : ""}`}>
      <aside className="sidebar" aria-label="메뉴">
        <div className="brand">
          <span className="brand-dot" aria-hidden="true" />
          <span className="brand-name">Control Plane</span>
          <button className="side-toggle" aria-label={side.collapsed ? "메뉴 펼치기" : "메뉴 접기"} aria-expanded={!side.collapsed} title={side.collapsed ? "메뉴 펼치기" : "메뉴 접기 (아이콘만)"} onClick={side.toggle}>
            <Icon name="sidebar" />
          </button>
        </div>
        <button className="search-pill" onClick={() => setPalette(true)} aria-label="검색 또는 이동 (Ctrl+K)" title={side.collapsed ? "검색 또는 이동 (Ctrl+K)" : undefined}>
          <Icon name="search" />
          <span>검색 또는 이동</span>
          <kbd>Ctrl K</kbd>
        </button>
        <div className="side-head side-head-row">
          프로젝트
          {can(me.role, "project.manage") && (
            <button className="side-add" aria-label="새로 만들기" title="새 프로젝트 만들기" onClick={() => setNewProject(true)}>
              <Icon name="plus" />
            </button>
          )}
        </div>
        <select className="side-select" aria-label="프로젝트" value={project.id} onChange={(e) => setProjectId(e.target.value)}>
          {projects.map((p) => (
            <option key={p.id} value={p.id}>
              {p.key} · {p.name}
            </option>
          ))}
        </select>
        {newProject && (
          <NewProjectDialog
            project={project}
            me={me}
            onClose={() => setNewProject(false)}
            onCreated={(id) => {
              setNewProject(false);
              setProjectId(id);
              // 새 프로젝트는 할 일 순서가 보이는 시작하기로
              setTab("start");
            }}
          />
        )}
        <div className="side-head">보기</div>
        <nav>
          {shown.map((v) => (
            <button key={v.id} className={tab === v.id ? "on" : ""} title={side.collapsed ? v.label : undefined} onClick={() => setTab(v.id)}>
              <Icon name={v.icon} />
              <span className="nav-label">{v.label}</span>
            </button>
          ))}
          <StartTab key={me.userId + project.id} project={project} me={me} on={tab === "start"} onClick={() => setTab("start")} />
        </nav>
        <div className="side-foot">
          <span className={`live ${live ? "on" : "off"}`} role={live ? undefined : "status"} title={live ? "서버와 실시간 연결됨" : "서버와 실시간 연결이 끊겨 다시 연결하는 중입니다. 다시 이어지면 화면을 새로 읽습니다"}>
            {live ? "실시간 연결됨" : "실시간 끊김"}
          </span>
          <MotionSetting />
          {right(project, me)}
        </div>
      </aside>
      <Palette
        project={project}
        me={me}
        views={[
          ...shown,
          { id: "specs" as Tab, label: "기획서 제출·검토", icon: "doc", show: true },
          { id: "start" as Tab, label: "시작하기", icon: "flag", show: true },
        ]}
        onView={(id) => ((id as string) === "specs" ? openSpecs() : setTab(id as Tab))}
        onTicket={openTicket}
        open={palette}
        setOpen={setPalette}
      />
      <div className="main-col">
      <header className="topbar">
        <h1>{title}</h1>
        <span className="crumb">{project.key} · {project.name}</span>
        <div className="top-actions">
          {/* 본문이 아니라 제목 줄에: 보드가 창 높이에 맞춰져 있어 본문에 끼우면 보드가 밀린다 */}
          {longOffline && (
            <span
              className="version-notice offline-notice"
              role="status"
              title="서버 PC(팀 서버)가 켜져 있는지 확인하세요. 다시 이어지면 이 표시는 저절로 사라지고 화면도 새로 읽습니다."
            >
              서버와 연결이 끊겼습니다 · 서버 PC 를 확인하세요
            </span>
          )}
          <VersionNotice />
          <ApprovalBadge key={`ab${me.userId}${project.id}`} project={project} me={me} onClick={() => setTab("deploys")} />
          <Bell key={me.userId + project.id} project={project} me={me} onOpen={openNotice} />
        </div>
      </header>
      {toasts.view}
      <AssistantFab key={`fab${me.userId}${project.id}`} project={project} me={me} view={title === "티켓" ? "티켓 보드" : title} ticketId={ticketId} />
      {notMember && (
        <p className="error banner" role="alert">
          링크의 프로젝트에 아직 참여하지 않았습니다. 팀장에게 GitHub 아이디로 초대를 요청하세요. (지금은 {project.name} 을 엽니다)
        </p>
      )}
      {window.cp && <EnvCheck />}
      {tab === "board" ? (
        <Board key={me.userId + project.id} project={project} me={me} selected={ticketId} onSelect={openTicket} onSpecs={() => setSpecsOpen(true)} />
      ) : tab === "accounts" ? (
        <DevAccounts key={me.userId + project.id} project={project} me={me} />
      ) : tab === "mindmap" ? (
        <Mindmap key={me.userId + project.id} project={project} me={me} onOpenTicket={openTicket} />
      ) : tab === "erd" ? (
        <Erd key={me.userId + project.id} project={project} me={me} preset={erdPreset} />
      ) : tab === "reports" ? (
        <Reports key={me.userId + project.id} project={project} me={me} />
      ) : tab === "db" ? (
        <DbCopies key={me.userId + project.id} project={project} me={me} />
      ) : tab === "logs" && canViewLogs(me.role, "dev") ? (
        <Logs key={me.userId + project.id} project={project} me={me} preset={logsPreset} />
      ) : tab === "deploys" ? (
        <Deploys key={me.userId + project.id} project={project} me={me} onOpenTicket={openTicket} />
      ) : tab === "start" ? (
        <Onboarding
          key={me.userId + project.id}
          project={project}
          me={me}
          go={(t, card) => {
            if (t === "specs") return openSpecs();
            setTab(t);
            const g = t === "settings" && card ? settingsGroupOf(card) : undefined;
            if (g) setSettingsGroup(g);
            if (card) showCard(card);
          }}
        />
      ) : tab === "settings" && can(me.role, "topic.manage") ? (
        <Settings key={me.userId + project.id} project={project} me={me} group={settingsGroup} setGroup={setSettingsGroup} />
      ) : (
        <Board key={me.userId + project.id} project={project} me={me} selected={ticketId} onSelect={openTicket} onSpecs={() => setSpecsOpen(true)} />
      )}
      {panelErr.message && (
        <p className="error dismiss panel-error" role="alert" title="눌러서 닫기" onClick={panelErr.clear}>
          {panelErr.message}
        </p>
      )}
      <TicketPanel project={project} me={me} ticketId={ticketId} onClose={closeTicket} onOpen={openTicket} onError={panelErr.onError} onOk={panelErr.clear} />
      {specsOpen && <SpecsDialog key={`specs-${me.userId}${project.id}`} project={project} me={me} onClose={() => setSpecsOpen(false)} />}
      </div>
    </div>
  );
}

/** 화면 움직임: Windows 「애니메이션 효과」를 꺼 두면 앱도 움직임을 줄이는데, 여기서 따로 켤 수 있다 */
function MotionSetting() {
  const [pref, setPref] = useState<MotionPref>(getMotionPref);
  return (
    <label className="side-setting" title="창·목록이 나타나고 사라질 때의 움직임. 데스크톱 앱은 처음에 «항상 켜기»입니다. «시스템 설정 따름»은 Windows 애니메이션 효과가 꺼져 있으면 짧은 페이드로 줄입니다. 티켓 서랍은 «줄이기»를 고를 때만 줄입니다.">
      <span>움직임</span>
      <select
        aria-label="움직임"
        value={pref}
        onChange={(e) => {
          const v = e.target.value as MotionPref;
          setMotionPref(v);
          setPref(v);
        }}
      >
        <option value="system">시스템 설정 따름{systemReduces() ? " (줄임)" : ""}</option>
        <option value="full">항상 켜기</option>
        <option value="reduce">줄이기</option>
      </select>
    </label>
  );
}

/** 팀장 메뉴: 시작하기 (필수 단계가 남았으면 수를 보여 준다) */
function StartTab({ project, me, on, onClick }: { project: Project; me: Member; on: boolean; onClick: () => void }) {
  const api = useMemo(() => client(me.userId), [me.userId]);
  const q = useQuery({ queryKey: ["onboarding", project.id, me.userId], queryFn: () => api.onboarding(project.id), staleTime: 30_000 });
  const n = q.data?.remaining ?? 0;
  return (
    <button className={on ? "on" : ""} onClick={onClick} aria-label={n ? `시작하기 (${n}개 남음)` : "시작하기"} title={n ? `시작하기 (${n}개 남음)` : "시작하기"}>
      <Icon name="flag" />
      <span className="nav-label">시작하기</span>
      {n ? <span className="badge">{n}</span> : null}
    </button>
  );
}

/** 데스크톱 앱에서만: docker·git·claude 설치 상태 점검 */
function EnvCheck() {
  const env = useQuery({ queryKey: ["env"], queryFn: () => window.cp!.agent.checkEnvironment() });
  const problems = env.data?.filter((t) => !t.ok) ?? [];
  if (problems.length === 0) return null;
  const blocking = problems.some((t) => t.severity !== "warning");
  return (
    <div className={blocking ? "error" : "warning"} role="status">
      {problems.map((t) => (
        <div key={t.name}>
          {t.name}: {t.hint}
        </div>
      ))}
    </div>
  );
}

function useErrorMessage() {
  const [message, setMessage] = useState<string>();
  // Electron IPC 오류는 "Error invoking remote method '...': Error: " 접두어가 붙어 온다. 사용자에게는 본문만 보여 준다.
  const tidy = (m: string) => m.replace(/^Error invoking remote method '[^']+': (Error: )?/, "");
  return { message, onError: (e: Error) => setMessage(tidy(e.message)), clear: () => setMessage(undefined) };
}

function Board({
  project,
  me,
  selected,
  onSelect,
  onSpecs,
}: {
  project: Project;
  me: Member;
  /** 서랍에 열린 티켓 (카드에 표시) */
  selected?: string;
  onSelect: (id: string) => void;
  onSpecs: () => void;
}) {
  const api = useMemo(() => client(me.userId), [me.userId]);
  const qc = useQueryClient();
  const [view, setView] = useBoardView(`cp.board.${me.userId}.${project.id}`);
  const { topic, mine } = view;
  const [compact, setCompactState] = useState(() => localStorage.getItem(COMPACT_KEY) === "1");
  const setCompact = (on: boolean) => {
    if (on) localStorage.setItem(COMPACT_KEY, "1");
    else localStorage.removeItem(COMPACT_KEY);
    setCompactState(on);
  };
  const [olderDone, setOlderDone] = useState(false);
  const [title, setTitle] = useState("");
  const err = useErrorMessage();

  const q: Record<string, string> = {};
  if (topic) q.topic = topic;
  if (mine) q.assigneeId = me.userId;
  // 기획서 단추의 숫자: 팀장은 결정을 기다리는 초안, 다른 사람은 내 기획서 중 아직 끝나지 않은 것
  const specs = useQuery({ queryKey: ["specs", project.id, me.userId], queryFn: () => api.specs(project.id) });
  const specCount = can(me.role, "draft.decide")
    ? (specs.data?.filter((s) => s.status === "drafted").length ?? 0)
    : (specs.data?.filter((s) => s.authorId === me.userId && (s.status === "submitted" || s.status === "drafted")).length ?? 0);
  const tickets = useQuery({
    queryKey: ["tickets", project.id, me.userId, q],
    queryFn: () => api.tickets(project.id, q),
  });
  const template = useQuery({ queryKey: ["template", project.id, me.userId], queryFn: () => api.template(project.id) });
  const deployed = useQuery({ queryKey: ["deploy-board", project.id, me.userId], queryFn: () => api.deployBoard(project.id) });
  const agents = useQuery({ queryKey: ["agents", project.id, me.userId], queryFn: () => api.agents(project.id), refetchInterval: 5000 });
  const agentOf = (id: string) => agents.data?.find((a) => a.ticketId === id);
  const refresh = () => qc.invalidateQueries({ queryKey: ["tickets", project.id] });

  // 가져오면 그 티켓을 바로 열어 기획서와 작업 안내를 보여 준다
  const claim = useMutation({
    mutationFn: (t: Ticket) => api.claim(project.id, t.id),
    onSuccess: (_r, t) => {
      void refresh();
      void qc.invalidateQueries({ queryKey: ["ticket"] });
      onSelect(t.id);
    },
    onError: err.onError,
  });
  const move = useMutation({
    mutationFn: ({ t, s }: { t: Ticket; s: TicketStatus }) => api.setStatus(project.id, t, s),
    onSuccess: () => {
      refresh();
      qc.invalidateQueries({ queryKey: ["ticket"] });
    },
    onError: err.onError,
  });
  // 보낼 때 바로 칸을 비운다: 응답을 기다리는 사이 다음 제목을 치기 시작해도 지워지지 않게. 실패하면 칸이 비어 있을 때만 되돌린다
  const create = useMutation({
    mutationFn: (t: string) => api.createTicket(project.id, { title: t, topics: topic ? [topic] : [] }),
    onSuccess: () => refresh(),
    onError: (e: Error, t: string) => {
      setTitle((cur) => cur || t);
      err.onError(e);
    },
  });

  const nameOf = (id: string | null) => project.members.find((m) => m.userId === id)?.name ?? "미할당";
  const [importing, setImporting] = useState(false);

  // ── 거르기·정렬 (서버가 이미 토픽·내 티켓으로 거른 목록에서) ──
  const needle = view.q.trim().toLowerCase();
  const shown = (tickets.data ?? []).filter(
    (t) =>
      (!needle || t.key.toLowerCase().includes(needle) || t.title.toLowerCase().includes(needle)) &&
      (mine || !view.assignee || (view.assignee === "none" ? !t.assigneeId : t.assigneeId === view.assignee)) &&
      (!view.prio || t.priority === "urgent" || (view.prio === "high" && t.priority === "high")),
  );
  const at = (t: Ticket) => Date.parse(t.statusAt ?? "") || 0;
  const byPriority = (a: Ticket, b: Ticket) => PRIO_RANK[a.priority] - PRIO_RANK[b.priority] || at(b) - at(a);
  const byRecent = (a: Ticket, b: Ticket) => at(b) - at(a);
  const inColumn = (statuses: TicketStatus[], sort: (a: Ticket, b: Ticket) => number) => shown.filter((t) => statuses.includes(t.status)).sort(sort);
  const done = inColumn(["done"], byRecent);
  const cutoff = Date.now() - RECENT_DONE_DAYS * 86_400_000;
  // 찾는 중이면 오래된 완료도 보인다
  const doneShown = olderDone || needle ? done : done.filter((t) => at(t) >= cutoff);
  const hold = inColumn(HOLD, byRecent);
  const filtered = !!(topic || mine || needle || view.assignee || view.prio);

  // 서랍에 연 카드가 칸 안에서 가려져 있으면 보이게 한다
  useEffect(() => {
    if (selected) document.querySelector(".board article[aria-current]")?.scrollIntoView({ block: "nearest" });
  }, [selected]);

  const card = (t: Ticket) => {
    const status = t.status;
    const agent = agentOf(t.id);
    return (
      <article key={t.id} className={`${t.parentId ? "child" : ""}${selected === t.id ? " on" : ""}`.trim() || undefined} aria-current={selected === t.id || undefined}>
        <small>
          {t.key}
          {t.parentId ? " · 하위" : ""}
          {HOLD.includes(status) ? ` · ${STATUS_LABEL[status]}` : ""}
        </small>
        <button className="link" title={compact ? t.title : undefined} onClick={() => onSelect(t.id)}>
          {t.title}
        </button>
        <div className="chips">
          {(t.priority === "urgent" || t.priority === "high") && <span className={`prio p-${t.priority}`}>{t.priority === "urgent" ? "긴급" : "높음"}</span>}
          {t.topics.map((tp) => (
            <span key={tp}>{tp}</span>
          ))}
          {agent && agent.state !== "stopped" && (
            <span className={`agent agent-${agent.state}`} title={`${agent.tool} · ${agent.user}`}>
              {AGENT_LABEL[agent.state]}
            </span>
          )}
          {deployed.data?.[t.id]?.map((d) => (
            <span key={d.name + d.environment} className={`env env-${d.environment}`} title="배포됨">
              {d.name} {d.environment}
            </span>
          ))}
        </div>
        <small className="who">{nameOf(t.assigneeId)}</small>
        <div className="actions">
          {/* 하위 티켓은 상위 담당 개발자가 위임하는 것이라 공용 수집 대상이 아니다 (서버도 거부) */}
          {status === "backlog" && !t.assigneeId && !t.parentId && can(me.role, "ticket.claim") && (
            <button onClick={() => claim.mutate(t)}>가져오기</button>
          )}
          {NEXT[status] &&
            (t.assigneeId === me.userId || me.role === "lead") &&
            !(me.role === "planner" && NEXT[status] === "done") && (
            <button onClick={() => move.mutate({ t, s: NEXT[status]! })}>
              → {STATUS_LABEL[NEXT[status]!]}
            </button>
          )}
        </div>
      </article>
    );
  };

  return (
    <main className="board-page">
      {importing && <IssueImportDialog project={project} me={me} onClose={() => setImporting(false)} onOpen={onSelect} />}
      <div className="toolbar">
        <input
          type="search"
          className="board-search"
          aria-label="티켓 찾기"
          placeholder="키·제목으로 찾기"
          value={view.q}
          onChange={(e) => setView({ q: e.target.value })}
          onKeyDown={(e) => e.key === "Escape" && view.q && (e.stopPropagation(), setView({ q: "" }))}
        />
        <select aria-label="토픽 필터" value={topic} onChange={(e) => setView({ topic: e.target.value })}>
          <option value="">모든 토픽</option>
          {template.data?.template.topics.map((t) => (
            <option key={t}>{t}</option>
          ))}
        </select>
        <select aria-label="담당자 필터" value={mine ? "" : view.assignee} disabled={mine} title={mine ? "«내 티켓만»을 켜 두었습니다" : undefined} onChange={(e) => setView({ assignee: e.target.value })}>
          <option value="">모든 담당자</option>
          <option value="none">미할당</option>
          {project.members.map((m) => (
            <option key={m.userId} value={m.userId}>
              {m.name}
            </option>
          ))}
        </select>
        <select aria-label="우선순위 필터" value={view.prio} onChange={(e) => setView({ prio: e.target.value as BoardView["prio"] })}>
          <option value="">모든 우선순위</option>
          <option value="urgent">긴급만</option>
          <option value="high">높음 이상</option>
        </select>
        <label>
          <input type="checkbox" checked={mine} onChange={(e) => setView({ mine: e.target.checked })} /> 내 티켓만
        </label>
        {filtered && (
          <button className="link" onClick={() => setView({ topic: "", mine: false, q: "", assignee: "", prio: "" })}>
            필터 지우기
          </button>
        )}
        {filtered && tickets.data && (
          <span className="hint" role="status">
            {shown.length}개
          </span>
        )}
        <div className="toolbar-end">
          <button className={compact ? "on" : ""} aria-pressed={compact} title="카드를 촘촘하게 보여 줍니다. 버튼은 카드에 마우스를 올리면 나옵니다" onClick={() => setCompact(!compact)}>
            <Icon name="rows" />
            간단히
          </button>
          {can(me.role, "ticket.create") && (
            <button aria-label="이슈 가져오기" title="연결된 저장소(GitHub·GitLab·Azure Boards)나 Jira 의 열린 이슈를 티켓으로 가져옵니다" onClick={() => setImporting(true)}>
              <Icon name="import" />
              가져오기
            </button>
          )}
          <button
            className={can(me.role, "ticket.create") ? "" : "primary"}
            aria-label="기획서"
            title={specCount ? (can(me.role, "draft.decide") ? `결정을 기다리는 초안 ${specCount}개` : `진행 중인 내 기획서 ${specCount}개`) : "기획서를 제출하고 초안을 검토합니다"}
            onClick={onSpecs}
          >
            <Icon name="doc" />
            기획서
            {specCount > 0 && <span className="btn-count">{specCount}</span>}
          </button>
        </div>
      </div>
      {err.message && (
        <p className="error dismiss" role="alert" title="눌러서 닫기" onClick={err.clear}>
          {err.message}
        </p>
      )}
      <div className={`board${compact ? " compact" : ""}${view.holdOpen ? " hold-open" : ""}`}>
        {BOARD.map((status) => {
          const list = status === "done" ? doneShown : inColumn([status], byPriority);
          const total = status === "done" ? done.length : list.length;
          const older = done.length - doneShown.length;
          return (
            <section key={status}>
              <h3>
                {STATUS_LABEL[status]} <span className="col-count" aria-hidden="true">{total}</span>
              </h3>
              {status === "backlog" && can(me.role, "ticket.create") && (
                <form
                  className="col-add"
                  onSubmit={(e) => {
                    e.preventDefault();
                    if (!title.trim()) return;
                    create.mutate(title);
                    setTitle("");
                  }}
                >
                  <input value={title} onChange={(e) => setTitle(e.target.value)} placeholder="+ 새 티켓 (Enter)" aria-label="새 티켓 제목" />
                  {title.trim() && <button>추가</button>}
                </form>
              )}
              <div className="col-body">
                {list.map(card)}
                {status === "done" && older > 0 && (
                  <button className="more" onClick={() => setOlderDone(true)}>
                    이전 완료 {older}개 더 보기
                  </button>
                )}
                {status === "done" && olderDone && !needle && done.some((t) => at(t) < cutoff) && (
                  <button className="more" onClick={() => setOlderDone(false)}>
                    최근 {RECENT_DONE_DAYS}일만 보기
                  </button>
                )}
              </div>
            </section>
          );
        })}
        <section className={`hold${view.holdOpen ? "" : " collapsed"}`}>
          <h3>
            <button className="hold-toggle" aria-expanded={view.holdOpen} title={view.holdOpen ? "접기" : "보류·취소된 티켓 펼치기"} onClick={() => setView({ holdOpen: !view.holdOpen })}>
              보류·취소 <span className="col-count">{hold.length}</span>
            </button>
          </h3>
          {view.holdOpen && <div className="col-body">{hold.map(card)}</div>}
        </section>
      </div>
      <p className="hint">
        카드 제목을 누르면 상세(담당자·하위 티켓·위임·이력)가 열립니다. 우선순위가 높은 카드가 위에 오고, 완료는 최근 {RECENT_DONE_DAYS}일 것만 먼저 보입니다.
      </p>
    </main>
  );
}

const SPEC_STATUS = { submitted: "제출됨", drafted: "초안 검토 대기", approved: "승인됨", rejected: "반려됨" } as const;
const DECISION_LABEL: Record<string, string> = {
  approved: "승인",
  rejected: "반려",
  changes_requested: "수정 요청",
  superseded: "새 초안으로 대체",
};

/** 수동 양식의 처음 예시. 토픽은 이 프로젝트 템플릿의 첫 토픽을 쓴다 (업종마다 토픽이 다르다) */
const draftExample = (topics: string[] | undefined) =>
  JSON.stringify(
    {
      ticket: {
        title: "티켓 제목",
        background: "배경",
        acceptanceCriteria: ["완료 조건"],
        topics: [topics?.[0] ?? "토픽"],
        impact: ["front"],
        priority: "medium",
        children: [],
      },
      questions: [],
    },
    null,
    2,
  );

/** 기획서 창: 왼쪽 = 새 기획서, 오른쪽 = 제출한 기획서와 초안 검토. 창 크기는 내용과 상관없이 고정 (키트 §10) */
function SpecsDialog({ project, me, onClose }: { project: Project; me: Member; onClose: () => void }) {
  const api = useMemo(() => client(me.userId), [me.userId]);
  const qc = useQueryClient();
  const err = useErrorMessage();
  const [title, setTitle] = useState("");
  const [body, setBody] = useState("");
  const specs = useQuery({ queryKey: ["specs", project.id, me.userId], queryFn: () => api.specs(project.id) });
  const submit = useMutation({
    mutationFn: () => api.submitSpec(project.id, { title, body }),
    onSuccess: () => {
      setTitle("");
      setBody("");
      qc.invalidateQueries({ queryKey: ["specs", project.id] });
    },
    onError: err.onError,
  });

  const list = specs.data ?? [];
  return (
    <Modal title="기획서" onClose={onClose} width={1080} height="min(86vh, 820px)" className="specs-modal">
      <div className="specs-split">
        <form
          className="spec-new"
          aria-label="새 기획서"
          onSubmit={(e) => {
            e.preventDefault();
            submit.mutate();
          }}
        >
          <h3>새 기획서</h3>
          <label className="field">
            <span>제목</span>
            <input value={title} onChange={(e) => setTitle(e.target.value)} placeholder="예: 환불 사유를 선택형으로" />
          </label>
          <label className="field grow">
            <span>기획 내용</span>
            <textarea value={body} onChange={(e) => setBody(e.target.value)} placeholder="배경, 바라는 동작, 완료 조건을 적어 주세요" />
          </label>
          <p className="hint">{window.cp ? "제출하면 오른쪽 목록에서 Claude 스킬로 티켓 초안을 만들 수 있습니다." : "데스크톱 앱에서는 제출 후 Claude 스킬로 티켓 초안을 만들 수 있습니다."}</p>
          <button className="primary" disabled={!title.trim() || !body.trim() || submit.isPending}>
            {submit.isPending ? "제출하는 중…" : "제출"}
          </button>
        </form>
        <section className="spec-list" aria-label="제출한 기획서">
          <div className="spec-list-head">
            <h3>제출한 기획서</h3>
            <span className="col-count">{list.length}</span>
          </div>
          {err.message && (
            <p className="error dismiss" role="alert" title="눌러서 닫기" onClick={err.clear}>
              {err.message}
            </p>
          )}
          {specs.isLoading ? (
            <p className="hint">불러오는 중…</p>
          ) : specs.error ? (
            <p className="error" role="alert">기획서 목록을 불러오지 못했습니다. {(specs.error as Error).message}</p>
          ) : list.length === 0 ? (
            <div className="empty-state">아직 제출한 기획서가 없습니다. 왼쪽에서 첫 기획서를 제출하세요.</div>
          ) : (
            list.map((s) => <SpecRow key={s.id} spec={s} project={project} me={me} onError={err.onError} />)
          )}
        </section>
      </div>
    </Modal>
  );
}

function SpecRow({ spec, project, me, onError }: { spec: Spec; project: Project; me: Member; onError: (e: Error) => void }) {
  const api = useMemo(() => client(me.userId), [me.userId]);
  const qc = useQueryClient();
  const template = useQuery({ queryKey: ["template", project.id, me.userId], queryFn: () => api.template(project.id) });
  // 고치기 전까지는 이 프로젝트 토픽으로 채운 예시를 보인다
  const [edited, setManual] = useState<string | null>(null);
  const manual = edited ?? draftExample(template.data?.template.topics);
  const drafts = useQuery({ queryKey: ["drafts", spec.id, me.userId], queryFn: () => api.drafts(project.id, spec.id) });
  const refresh = () => {
    qc.invalidateQueries({ queryKey: ["drafts", spec.id] });
    qc.invalidateQueries({ queryKey: ["specs", project.id] });
    qc.invalidateQueries({ queryKey: ["tickets", project.id] });
  };
  const upload = useMutation({
    mutationFn: () => {
      let parsed: unknown;
      try {
        parsed = JSON.parse(manual);
      } catch {
        throw new Error("JSON 형식이 올바르지 않습니다. 따옴표와 쉼표를 확인하세요.");
      }
      return api.uploadDraft(project.id, spec.id, parsed, drafts.data?.[0]?.id);
    },
    onSuccess: refresh,
    onError,
  });
  const canDecide = can(me.role, "draft.decide");
  const skill = useMutation({
    mutationFn: async (basedOnDraftId?: string) => {
      if (!window.cp) throw new Error("Claude 스킬 실행은 데스크톱 앱에서만 가능합니다");
      return window.cp.agent.runTicketSkill({
        projectId: project.id,
        specId: spec.id,
        userId: me.userId,
        title: spec.title,
        body: spec.body,
        basedOnDraftId,
      });
    },
    onSuccess: refresh,
    onError,
  });
  const latest = drafts.data?.[0];
  const older = drafts.data?.slice(1) ?? [];
  // 앞선 초안에서 받은 답변(최근 것 우선). 다시 만들 때 Claude에게도 함께 넘어간다.
  const earlierAnswers = [
    ...new Map(
      older
        .flatMap((d) => d.answers ?? [])
        .reverse()
        .map((a) => [a.question, a.answer] as const),
    ),
  ].reverse();
  const isAuthor = spec.authorId === me.userId;
  const regenerating = skill.isPending && !!skill.variables;
  // 팀장 의견(수정 요청·반려 사유)이 있으면 질문에 답하지 않아도 다시 만들 수 있다.
  const hasLeadNote = !!latest?.decisionNote && (latest.decision === "changes_requested" || latest.decision === "rejected");
  const canRegenerate = isAuthor && spec.status !== "approved" && !!window.cp && !!latest;

  return (
    <div className="card">
      <h4>
        {spec.title} <span className="badge">{SPEC_STATUS[spec.status]}</span>
      </h4>
      <p className="spec-body">{spec.body}</p>
      {isAuthor && spec.status !== "approved" && window.cp && (
        <button disabled={skill.isPending} onClick={() => skill.mutate(undefined)}>
          {skill.isPending && !regenerating ? "Claude 스킬 실행 중…" : "Claude 스킬로 티켓 초안 만들기"}
        </button>
      )}
      {spec.authorId === me.userId && spec.status !== "approved" && (
        <details>
          <summary>수동 양식으로 티켓 초안 올리기 (스킬 대체 경로)</summary>
          <textarea value={manual} onChange={(e) => setManual(e.target.value)} rows={12} />
          <button onClick={() => upload.mutate()}>초안 업로드</button>
        </details>
      )}
      {latest && (
        <div className="draft">
          <strong>초안:</strong> {latest.outputJson.ticket.title} (하위 {latest.outputJson.ticket.children.length}개,{" "}
          {latest.generatedBy === "skill" ? "스킬" : "수동"}
          {latest.basedOnDraftId ? ", 답변 반영본" : ""})
          {latest.outputJson.questions.length > 0 && (
            <QuestionAnswers
              key={latest.id}
              draft={latest}
              editable={
                isAuthor &&
                spec.status !== "approved" &&
                (!latest.decision || latest.decision === "changes_requested" || latest.decision === "rejected")
              }
              leadNote={hasLeadNote}
              save={(answers) => api.answerDraft(project.id, latest.id, answers)}
              regenerate={
                window.cp
                  ? async (answers) => {
                      await api.answerDraft(project.id, latest.id, answers);
                      await skill.mutateAsync(latest.id);
                    }
                  : undefined
              }
              regenerating={regenerating}
              busy={skill.isPending}
              onSaved={refresh}
              onError={onError}
            />
          )}
          {!latest.decision && canDecide && (
            <DecisionBar
              key={latest.id}
              draft={latest}
              template={template.data?.template}
              decide={(body) => api.decide(project.id, latest.id, body)}
              onDone={refresh}
              onError={onError}
            />
          )}
          {latest.decision && (
            <div>
              결정: {DECISION_LABEL[latest.decision] ?? latest.decision}
              {latest.editedJson ? " (팀장이 고쳐서 승인)" : ""}
            </div>
          )}
          {latest.decisionNote && <div className="decision-note-view">팀장 의견: {latest.decisionNote}</div>}
          {hasLeadNote && canRegenerate && latest.outputJson.questions.length === 0 && (
            <button disabled={skill.isPending} onClick={() => skill.mutate(latest.id)}>
              {regenerating ? "답변 반영해서 다시 만드는 중…" : "팀장 의견 반영해서 초안 다시 만들기"}
            </button>
          )}
          {earlierAnswers.length > 0 && (
            <details className="earlier-answers">
              <summary>앞선 초안에서 받은 답변 {earlierAnswers.length}개</summary>
              <ul>
                {earlierAnswers.map(([q, a]) => (
                  <li key={q}>
                    {q} <span className="answer">→ {a}</span>
                  </li>
                ))}
              </ul>
            </details>
          )}
          {older.length > 0 && (
            <small className="hint">
              이전 초안 {older.length}개: {older.map((d) => (d.decision ? DECISION_LABEL[d.decision] : "결정 전")).join(", ")}
            </small>
          )}
        </div>
      )}
    </div>
  );
}

type Answer = { question: string; answer: string };

/**
 * 초안의 질문 목록. 작성자는 답을 달아 저장하거나, 답을 반영해 스킬로 초안을 다시 만든다.
 * 팀장 등 다른 사람에게는 질문과 저장된 답이 읽기 전용으로 보인다.
 */
function QuestionAnswers({
  draft,
  editable,
  save,
  regenerate,
  regenerating,
  busy,
  onSaved,
  onError,
  leadNote = false,
}: {
  draft: SpecDraft;
  editable: boolean;
  leadNote?: boolean;
  save: (a: Answer[]) => Promise<unknown>;
  regenerate?: (a: Answer[]) => Promise<unknown>;
  regenerating: boolean;
  busy: boolean;
  onSaved: () => void;
  onError: (e: Error) => void;
}) {
  const saved = new Map((draft.answers ?? []).map((a) => [a.question, a.answer]));
  const [values, setValues] = useState<string[]>(() => draft.outputJson.questions.map((q) => saved.get(q) ?? ""));
  const [savedAt, setSavedAt] = useState<string>();
  const answers = draft.outputJson.questions.map((question, i) => ({ question, answer: values[i] ?? "" }));
  const filled = answers.filter((a) => a.answer.trim()).length;
  const saveMut = useMutation({
    mutationFn: () => save(answers),
    onSuccess: () => {
      setSavedAt(new Date().toLocaleTimeString());
      onSaved();
    },
    onError,
  });

  return (
    <div className="questions">
      <div>질문 {draft.outputJson.questions.length}개{editable ? " · 답을 달면 다시 만들 때 반영됩니다" : ""}</div>
      <ol>
        {draft.outputJson.questions.map((q, i) => (
          <li key={q}>
            <span>{q}</span>
            {editable ? (
              <textarea
                aria-label={`질문 ${i + 1} 답변`}
                rows={2}
                maxLength={2000}
                value={values[i]}
                placeholder="답변 (모르면 비워 두세요)"
                onChange={(e) => setValues((v) => v.map((x, j) => (j === i ? e.target.value : x)))}
              />
            ) : (
              <p className={saved.get(q) ? "answer" : "answer none"}>{saved.get(q) ?? "답변 없음"}</p>
            )}
          </li>
        ))}
      </ol>
      {editable && (
        <div className="actions">
          <button disabled={saveMut.isPending || busy} onClick={() => saveMut.mutate()}>
            답변 저장
          </button>
          {regenerate && (
            <button
              disabled={busy || (filled === 0 && !leadNote)}
              title={filled === 0 && !leadNote ? "답을 하나 이상 적어야 합니다" : undefined}
              onClick={() => regenerate(answers).catch(onError)}
            >
              {regenerating
                ? "답변 반영해서 다시 만드는 중…"
                : filled === 0 && !leadNote
                  ? "답을 적으면 초안을 다시 만들 수 있습니다"
                  : [filled > 0 ? `답변 ${filled}개` : "", leadNote ? "팀장 의견" : ""].filter(Boolean).join("와 ") +
                    " 반영해서 초안 다시 만들기"}
            </button>
          )}
          {savedAt && <small className="hint">저장됨 {savedAt}</small>}
        </div>
      )}
    </div>
  );
}

/**
 * 사이드바 접기: 창이 1100px 보다 좁으면 아이콘만 보인다. 단추로 넓은 창에서도 접고 펼 수 있다 (고른 것은 기억).
 * 창 폭이 기준을 넘나들면 고른 것을 지우고 다시 폭에 따른다.
 */
const SIDE_KEY = "cp.sidebar";
function useSideCollapse() {
  const mq = useMemo(() => window.matchMedia("(max-width: 1099px)"), []);
  const [narrow, setNarrow] = useState(mq.matches);
  const [pref, setPref] = useState<"open" | "closed" | null>(() => {
    const v = localStorage.getItem(SIDE_KEY);
    return v === "open" || v === "closed" ? v : null;
  });
  useEffect(() => {
    const on = () => {
      setNarrow(mq.matches);
      setPref(null);
      localStorage.removeItem(SIDE_KEY);
    };
    mq.addEventListener("change", on);
    return () => mq.removeEventListener("change", on);
  }, [mq]);
  const collapsed = pref ? pref === "closed" : narrow;
  const toggle = () => {
    const next = collapsed ? "open" : "closed";
    setPref(next);
    localStorage.setItem(SIDE_KEY, next);
  };
  return { collapsed, toggle };
}

/** 값이 ms 넘게 false 로 머물면 true (처음 연결하는 짧은 순간이나 잠깐 끊긴 것은 알리지 않는다) */
function useLongFalse(v: boolean, ms: number) {
  const [long, setLong] = useState(false);
  useEffect(() => {
    if (v) return setLong(false);
    const t = setTimeout(() => setLong(true), ms);
    return () => clearTimeout(t);
  }, [v, ms]);
  return long;
}
