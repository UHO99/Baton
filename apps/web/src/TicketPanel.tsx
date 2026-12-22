import { can, canViewLogs, type TicketStatus } from "@cp/shared";
import { useMutation, useQuery, useQueryClient } from "@tanstack/react-query";
import { useEffect, useMemo, useState } from "react";
import { AGENT_LABEL, ApiError, client, type Member, type Project, type Spec, type Ticket, type TicketSpec } from "./api";
import { ReportView } from "./Reports";
import { Submissions } from "./Submissions";
import { TicketTimeline } from "./TicketTimeline";
import { openLogs } from "./Logs";
import { HerdrTerminal } from "./HerdrTerminal";
import { Portal } from "./ui";
import { TicketNotionRow } from "./NotionTickets";

export const EVENT_LABEL: Record<string, string> = {
  created: "생성",
  assigned: "할당",
  claimed: "가져감",
  status_changed: "상태 변경",
  branch_created: "브랜치 생성",
  branch_linked: "기존 브랜치 연결",
  main_merged: "main 변경 합침",
  deployed: "배포됨",
  pushed: "첫 푸시",
  pr_draft_opened: "초안 PR 열림",
  pr_opened: "PR 열림",
  pr_merged: "PR 머지",
  pr_closed: "PR 닫힘 (머지 안 함)",
  submitted: "제출",
  submission_accepted: "제출 수락 (커밋)",
  submission_rejected: "제출 반려",
  log_attached: "로그 첨부",
  agent_blocked: "AI가 입력을 기다림",
  agent_done: "AI 작업 끝남",
  moved: "옮김",
  edited: "내용 고침",
  spec_linked: "기획서 연결",
};

export const STATUS_LABEL: Record<TicketStatus, string> = {
  backlog: "백로그",
  assigned: "할당됨",
  in_progress: "진행 중",
  review: "리뷰",
  done: "완료",
  on_hold: "보류",
  cancelled: "취소",
};

/** 역할별로 고를 수 있는 다음 상태. 서버가 최종 판단하고, 화면은 가능한 것만 보여 준다. */
export function statusOptions(me: Member, t: Ticket, parentAssignee: string | null): TicketStatus[] {
  const isOwner = t.assigneeId === me.userId;
  const isParentOwner = parentAssignee === me.userId;
  if (me.role === "lead") return ["backlog", "assigned", "in_progress", "review", "done", "on_hold", "cancelled"];
  if (me.role === "developer" && (isOwner || isParentOwner)) {
    return ["backlog", "in_progress", "review", "done", "on_hold"];
  }
  if (me.role === "planner" && isOwner) return ["in_progress", "review", "on_hold"];
  return [];
}

/**
 * 티켓 상세 서랍. body 바로 아래에 그린다: 본문(<main>)은 화면 전환 애니메이션 중에 transform 이 걸려
 * position:fixed 의 기준이 되므로, 그 안에 두면 서랍이 본문 크기로 잘렸다.
 */
/**
 * 티켓 상세 서랍. ticketId 가 비면 바로 없애지 않고 오른쪽으로 빠지는 움직임을 보여 준 뒤 없앤다.
 * 빠지는 동안 다시 티켓을 누르면(ticketId 가 다시 생기면) 닫기를 멈추고 그 티켓을 보여 준다.
 */
export function TicketPanel(props: Omit<Parameters<typeof TicketPanelBody>[0], "ticketId"> & { ticketId: string | undefined }) {
  const [shown, setShown] = useState(props.ticketId);
  const closing = !props.ticketId && !!shown;
  useEffect(() => {
    if (props.ticketId) {
      setShown(props.ticketId);
      return;
    }
    const t = window.setTimeout(() => setShown(undefined), document.documentElement.dataset.motionUser === "reduce" ? 140 : 300);
    return () => window.clearTimeout(t);
  }, [props.ticketId]);
  useEffect(() => {
    if (!props.ticketId) return;
    const onKey = (e: KeyboardEvent) => {
      if (e.key === "Escape" && !document.querySelector(".modal:not(.leaving *), .select-pop:not(.leaving), .palette:not(.leaving *)")) props.onClose();
    };
    // 서랍 밖의 빈 곳을 누르면 닫는다. 버튼·링크·입력처럼 할 일이 있는 곳(다른 카드, 사이드바 메뉴 등)은 닫지 않고 그 일을 한다.
    // 서랍이 띄운 창(선택 목록·겹창)과 글을 고르려고 끈 경우도 닫지 않는다
    const ACTIVE = "a, button, input, select, textarea, label, summary, [role=button], [role=option], [role=menuitem], [role=tab], [contenteditable=true], svg, canvas";
    const LAYER = ".panel-wrap, .modal, .select-pop, .palette, .palette-back, .bell-list, .toast, [role=dialog], .term-overlay";
    let downAt: EventTarget | null = null;
    const onDown = (e: PointerEvent) => {
      downAt = e.target;
    };
    const onClick = (e: MouseEvent) => {
      const t = e.target as Element | null;
      if (!t?.closest || e.button !== 0 || downAt !== e.target) return;
      if (t.closest(LAYER) || t.closest(ACTIVE)) return;
      if (!document.body.contains(t)) return;
      if (window.getSelection()?.toString()) return;
      props.onClose();
    };
    document.addEventListener("keydown", onKey);
    document.addEventListener("pointerdown", onDown, true);
    document.addEventListener("click", onClick);
    return () => {
      document.removeEventListener("keydown", onKey);
      document.removeEventListener("pointerdown", onDown, true);
      document.removeEventListener("click", onClick);
    };
  }, [props.ticketId, props.onClose]);
  const id = props.ticketId ?? shown;
  if (!id) return null;
  return (
    <Portal>
      <div className={`panel-wrap${closing ? " closing" : ""}`} aria-hidden={closing || undefined}>
        <TicketPanelBody {...props} ticketId={id} />
      </div>
    </Portal>
  );
}

function TicketPanelBody({
  project,
  me,
  ticketId,
  onClose,
  onOpen,
  onError,
  onOk,
}: {
  project: Project;
  me: Member;
  ticketId: string;
  onClose: () => void;
  /** 하위·상위 티켓을 누르면 서랍을 그 티켓으로 바꾼다 */
  onOpen?: (id: string) => void;
  onError: (e: Error) => void;
  /** 작업이 성공하면 이전 오류 표시를 지운다 */
  onOk?: () => void;
}) {
  const api = useMemo(() => client(me.userId), [me.userId]);
  const qc = useQueryClient();
  const [childTitle, setChildTitle] = useState("");
  const detail = useQuery({
    queryKey: ["ticket", ticketId, me.userId],
    queryFn: () => api.ticket(project.id, ticketId),
  });
  const parentId = detail.data?.ticket.parentId ?? null;
  const parent = useQuery({
    queryKey: ["ticket", parentId, me.userId],
    queryFn: () => api.ticket(project.id, parentId!),
    enabled: !!parentId,
  });
  const refresh = () => {
    onOk?.();
    qc.invalidateQueries({ queryKey: ["ticket"] });
    qc.invalidateQueries({ queryKey: ["tickets", project.id] });
  };
  const assign = useMutation({
    mutationFn: ({ id, userId }: { id: string; userId: string }) => api.assign(project.id, id, userId),
    onSuccess: refresh,
    onError,
  });
  const setStatus = useMutation({
    mutationFn: ({ t, s }: { t: Ticket; s: TicketStatus }) => api.setStatus(project.id, t, s),
    onSuccess: refresh,
    onError,
  });
  const [editing, setEditing] = useState(false);
  // 다른 티켓으로 바꾸면 고치던 것을 닫는다 (서랍은 그대로 남아 있다)
  useEffect(() => setEditing(false), [ticketId]);
  const edit = useMutation({
    mutationFn: (body: Parameters<typeof api.editTicket>[2]) => api.editTicket(project.id, detail.data!.ticket, body),
    onSuccess: () => {
      setEditing(false);
      refresh();
    },
    onError: (e: Error) => {
      // 그새 다른 사람이 고쳤다: 최신 버전을 불러오고, 쓰던 글은 그대로 둔다
      if (e instanceof ApiError && e.status === 409) {
        void qc.invalidateQueries({ queryKey: ["ticket", ticketId] });
        onError(new Error("그새 다른 사람이 이 티켓 내용을 고쳤습니다. 쓰던 글은 그대로 두었습니다. 다시 «저장»하면 지금 글로 덮어쓰고, «취소»하면 바뀐 내용을 봅니다"));
        return;
      }
      onError(e);
    },
  });
  // 기획서 연결 후보: 팀장이 고치는 중일 때만 읽는다
  const specList = useQuery({ queryKey: ["specs", project.id, me.userId], queryFn: () => api.specs(project.id), enabled: editing && me.role === "lead" });
  const addChild = useMutation({
    mutationFn: () => api.createChild(project.id, ticketId, { title: childTitle }),
    onSuccess: () => {
      setChildTitle("");
      refresh();
    },
    onError,
  });

  // 저장소가 연결된 프로젝트에서만 브랜치를 만들 수 있다. (설정 화면과 같은 캐시를 쓴다)
  const github = useQuery({ queryKey: ["github", project.id, me.userId], queryFn: () => api.github(project.id) });
  const gitlab = useQuery({ queryKey: ["gitlab", project.id, me.userId], queryFn: () => api.gitlab(project.id) });
  const azure = useQuery({ queryKey: ["azure", project.id, me.userId], queryFn: () => api.azure(project.id) });
  const bitbucket = useQuery({ queryKey: ["bitbucket", project.id, me.userId], queryFn: () => api.bitbucket(project.id) });
  // GitHub·GitLab·Azure DevOps·Bitbucket 중 연결된 저장소
  const githubRepo = github.data?.configured ? github.data.link?.fullName : undefined;
  const linkedRepo = githubRepo ?? gitlab.data?.link?.fullName ?? azure.data?.link?.fullName ?? bitbucket.data?.link?.fullName;
  /** 저장소 칸 이름 (GitLab·Azure DevOps·Bitbucket 저장소면 그 이름) */
  const hostLabel = githubRepo ? "GitHub" : gitlab.data?.link ? "GitLab" : azure.data?.link ? "Azure DevOps" : bitbucket.data?.link ? "Bitbucket" : "GitHub";
  const repoLinked = !!linkedRepo;
  const branch = useMutation({
    mutationFn: () => api.createBranch(project.id, ticketId),
    onSuccess: refresh,
    onError,
  });
  const [existingBranch, setExistingBranch] = useState("");
  const linkBranch = useMutation({
    mutationFn: () => api.linkBranch(project.id, ticketId, existingBranch.trim()),
    onSuccess: () => {
      setExistingBranch("");
      refresh();
    },
    onError,
  });

  // draft가 main보다 뒤처졌는지, 겹치는 파일이 있는지 (브랜치가 있을 때만)
  const hasBranch = !!detail.data?.ticket.branch && repoLinked;
  const branchStatus = useQuery({
    queryKey: ["branch-status", project.id, ticketId, me.userId],
    queryFn: () => api.branchStatus(project.id, ticketId),
    enabled: hasBranch,
    retry: false,
    staleTime: 30_000,
  });
  const [caughtUp, setCaughtUp] = useState<string>();
  const agents = useQuery({ queryKey: ["agents", project.id, me.userId], queryFn: () => api.agents(project.id), refetchInterval: 5000 });
  const agent = agents.data?.find((a) => a.ticketId === ticketId);
  const herdrOk = useQuery({ queryKey: ["herdr-available"], queryFn: () => window.cp!.herdr!.available(), enabled: !!window.cp?.herdr, staleTime: 60_000 });
  const [herdrMsg, setHerdrMsg] = useState<string>();
  const termOk = useQuery({ queryKey: ["term-available"], queryFn: () => window.cp!.term!.available(), enabled: !!window.cp?.term, staleTime: 60_000 });
  const [showTerm, setShowTerm] = useState(false);
  const herdr = useMutation({
    mutationFn: () => window.cp!.herdr!.start({ projectId: project.id, ticketId, userId: me.userId }),
    onSuccess: (r) => {
      setHerdrMsg(r.reused ? "Herdr에 열려 있던 탭으로 이동했습니다" : `Herdr에 탭을 열고 Claude Code를 시작했습니다 (작업 폴더: ${r.dir})`);
      void qc.invalidateQueries({ queryKey: ["agents", project.id] });
      onOk?.();
    },
    onError: (e: Error) => onError(e),
  });
  const deploys = useQuery({
    queryKey: ["ticket-deploys", ticketId, project.id, me.userId],
    queryFn: () => api.ticketDeployments(project.id, ticketId),
  });
  const catchUp = useMutation({
    mutationFn: () => api.catchUp(project.id, ticketId),
    onSuccess: (r) => {
      setCaughtUp(
        r.result === "merged"
          ? `main 변경을 draft에 합쳤습니다 (커밋 ${r.sha.slice(0, 7)}).${window.cp?.workspace ? " '다시 동기화'로 내 PC에도 받으세요" : ""}`
          : "이미 main의 최신 변경이 들어 있습니다",
      );
      void branchStatus.refetch();
      refresh();
    },
    onError,
  });

  // 데스크톱 앱에서만: draft 브랜치를 내 PC 작업 폴더로 가져오기
  // 실패해도 직전에 성공한 결과(작업 폴더 위치)는 계속 보여 준다.
  const [lastSync, setLastSync] = useState<Awaited<ReturnType<NonNullable<NonNullable<typeof window.cp>["workspace"]>["sync"]>>>();
  const sync = useMutation({
    mutationFn: () => window.cp!.workspace!.sync({ projectId: project.id, ticketId, userId: me.userId }),
    onSuccess: (r) => {
      setLastSync(r);
      onOk?.();
    },
    onError: (e: Error) => onError(new Error(e.message.replace(/^Error invoking remote method '[^']+': (Error: )?/, ""))),
  });
  const ACTION_LABEL = { clone: "처음 받음", updated: "새 커밋을 받음", unchanged: "이미 최신" } as const;

  const nameOf = (id: string | null) => project.members.find((m) => m.userId === id)?.name ?? "미할당";
  const planners = project.members.filter((m) => m.role === "planner");

  if (detail.isLoading) return <aside className="panel" aria-label="티켓 상세"><p className="loading" role="status">불러오는 중…</p></aside>;
  if (detail.error) {
    return (
      <aside className="panel">
        <p className="error">{detail.error.message}</p>
        <button onClick={onClose}>닫기</button>
      </aside>
    );
  }
  const { ticket: t, events, children, spec } = detail.data!;
  const options = statusOptions(me, t, parent.data?.ticket.assigneeId ?? null);
  const canAddChild =
    !t.parentId &&
    t.status !== "done" &&
    t.status !== "cancelled" &&
    (me.role === "lead" || (can(me.role, "ticket.createChild") && t.assigneeId === me.userId));
  const canDelegate = me.role === "lead" || (me.role === "developer" && t.assigneeId === me.userId);
  // 내용 고치기: 팀장과 그 티켓의 담당자 (기획서 연결은 팀장만, API 도 같다)
  const canEdit = me.role === "lead" || t.assigneeId === me.userId;

  return (
    <aside className="panel" aria-label="티켓 상세">
      <div className="panel-head">
        <small>
          {t.key} · {STATUS_LABEL[t.status]}
        </small>
        <button onClick={onClose} aria-label="닫기">
          ✕
        </button>
      </div>
      <h3>{t.title}</h3>
      {parent.data && (
        <p className="hint ticket-parent">
          상위 티켓{" "}
          {onOpen ? (
            <button className="link" onClick={() => onOpen(parent.data!.ticket.id)}>
              {parent.data.ticket.key} {parent.data.ticket.title}
            </button>
          ) : (
            `${parent.data.ticket.key} ${parent.data.ticket.title}`
          )}
        </p>
      )}
      {t.assigneeId === me.userId && (t.status === "assigned" || t.status === "in_progress") && <WorkGuide ticket={t} spec={spec ?? null} host={hostLabel} repo={github.isPending || gitlab.isPending || azure.isPending || bitbucket.isPending ? null : repoLinked} />}
      {editing ? (
        <ContentForm
          // 다른 사람이 티켓을 바꿔(상태·담당자·AI 이력) 다시 불러와도 쓰던 글이 지워지지 않게 티켓 번호에만 묶는다
          key={t.id}
          ticket={t}
          specs={me.role === "lead" ? (specList.data ?? []) : null}
          saving={edit.isPending}
          onCancel={() => setEditing(false)}
          onSave={(body) => edit.mutate(body)}
        />
      ) : (
        <>
          {t.description && <p className="ticket-desc">{linkify(t.description)}</p>}
          {t.acceptanceCriteria.length > 0 && (
            <>
              <h4>완료 조건</h4>
              <ul aria-label="완료 조건">
                {t.acceptanceCriteria.map((c) => (
                  <li key={c}>{c}</li>
                ))}
              </ul>
            </>
          )}
          {!t.description && !t.acceptanceCriteria.length && !spec && (
            <p className="hint">
              설명·완료 조건·기획서가 없는 티켓입니다.
              {canEdit ? (me.role === "lead" ? " «내용 고치기»로 설명을 쓰거나 기획서를 연결하세요." : " «내용 고치기»로 설명을 쓰세요.") : " 팀장에게 내용을 채워 달라고 하세요."}
            </p>
          )}
          {canEdit && (
            <button className="link" onClick={() => setEditing(true)}>
              {me.role === "lead" ? "내용 고치기·기획서 연결" : "내용 고치기"}
            </button>
          )}
        </>
      )}
      {spec && <SpecSource key={spec.id} spec={spec} />}

      <h4>담당자</h4>
      {me.role === "lead" ? (
        <select
          aria-label="담당자 지정"
          value={t.assigneeId ?? ""}
          onChange={(e) => e.target.value && assign.mutate({ id: t.id, userId: e.target.value })}
        >
          <option value="">미할당</option>
          {project.members.map((m) => (
            <option key={m.userId} value={m.userId}>
              {m.name}
            </option>
          ))}
        </select>
      ) : (
        <p>{nameOf(t.assigneeId)}</p>
      )}

      {options.length > 0 && (
        <>
          <h4>상태</h4>
          <select aria-label="상태 변경" value={t.status} onChange={(e) => setStatus.mutate({ t, s: e.target.value as TicketStatus })}>
            {!options.includes(t.status) && <option value={t.status}>{STATUS_LABEL[t.status]}</option>}
            {options.map((s) => (
              <option key={s} value={s}>
                {STATUS_LABEL[s]}
                {s === "backlog" ? " (담당 해제)" : ""}
              </option>
            ))}
          </select>
        </>
      )}

      {!t.parentId && (
        <>
          <h4>하위 티켓 ({children.length})</h4>
          <ul className="children">
            {children.map((c) => (
              <li key={c.id}>
                <span>
                  {onOpen ? (
                    <button className="link" onClick={() => onOpen(c.id)}>
                      {c.key} {c.title}
                    </button>
                  ) : (
                    <>
                      {c.key} {c.title}
                    </>
                  )}{" "}
                  · {STATUS_LABEL[c.status]}
                </span>
                {canDelegate ? (
                  <select
                    aria-label={`${c.key} 위임`}
                    value={c.assigneeId ?? ""}
                    onChange={(e) => e.target.value && assign.mutate({ id: c.id, userId: e.target.value })}
                  >
                    <option value="">위임할 기획자 선택</option>
                    {(me.role === "lead" ? project.members : planners).map((m) => (
                      <option key={m.userId} value={m.userId}>
                        {m.name}
                      </option>
                    ))}
                  </select>
                ) : (
                  <small>{nameOf(c.assigneeId)}</small>
                )}
              </li>
            ))}
          </ul>
          {canAddChild && (
            <form
              onSubmit={(e) => {
                e.preventDefault();
                if (childTitle.trim()) addChild.mutate();
              }}
            >
              <input value={childTitle} onChange={(e) => setChildTitle(e.target.value)} placeholder="하위 티켓 제목" />
              <button>하위 추가</button>
            </form>
          )}
        </>
      )}

      <TicketNotionRow project={project} me={me} ticketId={t.id} />
      <h4>{hostLabel}</h4>
      {t.branch ? (
        <p className="branch">
          브랜치 <code>{t.branch}</code>
          {t.prUrl && (
            <>
              {" "}
              · <a href={t.prUrl} target="_blank" rel="noreferrer">{t.prUrl.includes("/-/merge_requests/") ? `MR !${t.prNumber}` : `PR #${t.prNumber}`}</a>
            </>
          )}
        </p>
      ) : t.prUrl ? (
        <p className="branch">
          <a href={t.prUrl} target="_blank" rel="noreferrer">PR #{t.prNumber}</a>
        </p>
      ) : repoLinked ? (
        <p className="hint">아직 브랜치가 없습니다.</p>
      ) : (
        <p className="hint">프로젝트에 저장소(GitHub·GitLab·Azure DevOps·Bitbucket)가 연결되지 않았습니다. 팀장이 설정에서 연결하면 브랜치를 만들 수 있습니다.</p>
      )}
      {repoLinked &&
        !t.branch &&
        t.assigneeId &&
        t.status !== "done" &&
        t.status !== "cancelled" &&
        (me.role !== "planner" || t.assigneeId === me.userId) && (
          <button disabled={branch.isPending} onClick={() => branch.mutate()}>
            {branch.isPending ? "브랜치 만드는 중…" : "draft 브랜치 만들기"}
          </button>
        )}
      {repoLinked && !t.branch && t.status !== "done" && t.status !== "cancelled" && me.role !== "planner" && (
        <form
          className="row link-branch"
          aria-label="기존 브랜치 연결"
          onSubmit={(e) => {
            e.preventDefault();
            linkBranch.mutate();
          }}
        >
          <input
            aria-label="연결할 브랜치"
            placeholder="기존 브랜치 연결 (예: feature/login)"
            value={existingBranch}
            onChange={(e) => setExistingBranch(e.target.value)}
          />
          <button disabled={!existingBranch.trim() || linkBranch.isPending}>연결</button>
        </form>
      )}

      {t.branch && repoLinked && branchStatus.data && (
        <BranchHealth
          s={branchStatus.data}
          canCatchUp={hostLabel === "GitHub" && (me.role !== "planner" || t.assigneeId === me.userId) && t.status !== "done" && t.status !== "cancelled"}
          pending={catchUp.isPending}
          onCatchUp={() => catchUp.mutate()}
          done={caughtUp}
        />
      )}
      {t.branch && repoLinked && branchStatus.isLoading && <p className="hint">{"main과 비교하는 중…"}</p>}
      {t.branch && repoLinked && branchStatus.error && !branchStatus.data && <p className="hint">main과 비교하지 못했습니다: {(branchStatus.error as Error).message}</p>}

      {agent && (
        <p className="hint">
          <span className={`agent agent-${agent.state}`} aria-label="AI 에이전트 상태">
            {AGENT_LABEL[agent.state]}
          </span>{" "}
          {agent.user} · {new Date(agent.updatedAt).toLocaleString("ko-KR")}
        </p>
      )}
      {showTerm && <HerdrTerminal projectId={project.id} ticketId={ticketId} userId={me.userId} ticketKey={t.key} onClose={() => setShowTerm(false)} />}
      {herdrOk.data?.available && t.branch && repoLinked && t.assigneeId === me.userId && t.status !== "done" && t.status !== "cancelled" && (
        <div className="workspace">
          <button disabled={herdr.isPending} onClick={() => herdr.mutate()}>
            {herdr.isPending ? "Herdr 여는 중…" : "Herdr에서 작업 시작"}
          </button>{" "}
          {termOk.data?.available && agent && agent.state !== "stopped" && <button onClick={() => setShowTerm(true)}>여기서 보기</button>}
          {herdrMsg && (
            <p className="hint" role="status">
              {herdrMsg}
            </p>
          )}
        </div>
      )}
      {window.cp?.workspace && t.branch && repoLinked && (me.role !== "planner" || t.assigneeId === me.userId) && (
        <div className="workspace">
          <button disabled={sync.isPending} onClick={() => sync.mutate()}>
            {sync.isPending ? "가져오는 중…" : lastSync ? "다시 동기화" : "내 PC로 가져오기"}
          </button>
          {lastSync && (
            <p className="hint" role="status">
              {ACTION_LABEL[lastSync.action]} · 커밋 <code>{lastSync.head.slice(0, 7)}</code>
              <br />
              작업 폴더: <code>{lastSync.dir}</code>{" "}
              <button onClick={() => void window.cp!.workspace!.open({ projectId: project.id, ticketId, userId: me.userId })}>폴더 열기</button>
              {lastSync.notice && (
                <>
                  <br />
                  {lastSync.notice}
                </>
              )}
            </p>
          )}
        </div>
      )}

      {t.branch && repoLinked && <Submissions project={project} me={me} ticket={t} onChanged={refresh} onError={onError} />}

      {!!deploys.data?.targets.length && (
        <>
          <h4>배포</h4>
          <ul className="deploys" aria-label="배포 상태">
            {deploys.data.targets.map((d) => (
              <li key={d.id}>
                {d.name} <span className={`env env-${d.environment}`}>{d.environment}</span>{" "}
                {d.deployedAt ? (
                  <>
                    ✓ {new Date(d.deployedAt).toLocaleString("ko-KR")}
                    {/* 로그는 Vercel·Render 만 읽는다 (Netlify·GitHub Actions 는 배포 기록만) */}
                    {canViewLogs(me.role, d.environment as "dev" | "prod") && d.provider !== "github" && d.provider !== "netlify" && (
                      <>
                        {" "}
                        <button className="link" onClick={() => openLogs(d.id, d.deployedAt!)}>
                          이후 로그
                        </button>
                      </>
                    )}
                    {d.url && (
                      <>
                        {" "}
                        <a href={d.url} target="_blank" rel="noreferrer">
                          열기
                        </a>
                      </>
                    )}
                  </>
                ) : (
                  <span className="hint">{deploys.data.merged ? "아직 배포 안 됨" : "PR 머지 후 배포되면 표시"}</span>
                )}
              </li>
            ))}
          </ul>
        </>
      )}

      <TicketTimeline project={project} me={me} ticket={t} revision={events.length + children.length} nameOf={nameOf} />
    </aside>
  );
}

const fileList = (fs: string[]) => fs.slice(0, 5).join(", ") + (fs.length > 5 ? ` 외 ${fs.length - 5}개` : "");

/** draft 브랜치 상태: main보다 뒤처짐, 겹치는 파일, 같은 파일을 고치는 다른 티켓 */
function BranchHealth(props: {
  s: import("./api").BranchStatus;
  canCatchUp: boolean;
  pending: boolean;
  onCatchUp: () => void;
  done?: string;
}) {
  const { s } = props;
  return (
    <div className="branch-health" role="group" aria-label="main과 비교">
      {s.behindBy === 0 ? (
        <p className="hint">{s.defaultBranch}의 최신 변경이 들어 있습니다.</p>
      ) : (
        <p>
          <span className="badge">{s.defaultBranch}보다 {s.behindBy}커밋 뒤처짐</span> {s.defaultBranch}에서 바뀐 파일: {fileList(s.mainFiles)}
        </p>
      )}
      {s.overlap.length > 0 && (
        <p className="error" role="alert">
          충돌 주의: {s.defaultBranch}와 이 티켓이 같은 파일을 고쳤습니다: {fileList(s.overlap)}. 자동으로 합칠 수 없으면 개발자가 저장소에서 직접 정리해야 합니다.
        </p>
      )}
      {s.others.length > 0 && (
        <p className="warn" role="note">
          같은 파일을 고치는 다른 티켓:{" "}
          {s.others.map((o) => `${o.key} ${o.title} (${fileList(o.files)})`).join(" · ")}. 먼저 끝나는 쪽이 머지되면 나머지는 main을 다시 합쳐야 합니다.
        </p>
      )}
      {s.behindBy > 0 && props.canCatchUp && (
        <button disabled={props.pending} onClick={props.onCatchUp}>
          {props.pending ? "합치는 중…" : `${s.defaultBranch} 변경 가져오기`}
        </button>
      )}
      {props.done && (
        <p className="hint" role="status">
          {props.done}
        </p>
      )}
    </div>
  );
}

/** 티켓을 만든 기획서 원문. 길면 접어 두고 펼쳐 본다 */
/** 설명 속 주소(원본 이슈 링크 등)는 눌러서 연다 */
function linkify(text: string) {
  return text.split(/(https?:\/\/[^\s<>"')\]]+)/g).map((part, i) =>
    i % 2 ? (
      <a key={i} href={part} target="_blank" rel="noreferrer">
        {part}
      </a>
    ) : (
      part
    ),
  );
}

/** 티켓 내용 고치기: 제목·설명·완료 조건(한 줄에 하나). 팀장이면 기획서 연결도 */
function ContentForm({
  ticket: t,
  specs,
  saving,
  onSave,
  onCancel,
}: {
  ticket: Ticket & { acceptanceCriteria: string[]; sourceSpecId?: string | null };
  specs: Spec[] | null;
  saving: boolean;
  onSave: (body: { title?: string; description?: string; acceptanceCriteria?: string[]; sourceSpecId?: string | null }) => void;
  onCancel: () => void;
}) {
  const [title, setTitle] = useState(t.title);
  const [desc, setDesc] = useState(t.description ?? "");
  const [crit, setCrit] = useState(t.acceptanceCriteria.join("\n"));
  const [specId, setSpecId] = useState(t.sourceSpecId ?? "");
  return (
    <form
      className="ticket-edit"
      aria-label="티켓 내용 고치기"
      onSubmit={(e) => {
        e.preventDefault();
        onSave({
          title,
          description: desc,
          acceptanceCriteria: crit.split("\n").map((c) => c.trim()).filter(Boolean),
          ...(specs ? { sourceSpecId: specId || null } : {}),
        });
      }}
    >
      <label>
        제목
        <input value={title} onChange={(e) => setTitle(e.target.value)} required maxLength={300} />
      </label>
      <label>
        설명
        <textarea value={desc} onChange={(e) => setDesc(e.target.value)} rows={5} maxLength={20000} placeholder="무엇을 왜 하는지. 기획서의 핵심을 옮겨 적어도 됩니다" />
      </label>
      <label>
        완료 조건 (한 줄에 하나)
        <textarea value={crit} onChange={(e) => setCrit(e.target.value)} rows={4} placeholder={"예: 상태 배지 4종이 보인다\n새로 고침 없이 바뀐다"} />
      </label>
      {specs && (
        <label>
          기획서 연결
          <select value={specId} onChange={(e) => setSpecId(e.target.value)}>
            <option value="">연결 안 함</option>
            {specs.map((s) => (
              <option key={s.id} value={s.id}>
                {s.title}
              </option>
            ))}
          </select>
          <span className="hint">연결하면 담당자가 서랍에서 기획서 원문을 함께 봅니다. 하위 티켓도 이 기획서를 따릅니다.</span>
        </label>
      )}
      <div className="row">
        <button className="primary" type="submit" disabled={saving}>
          {saving ? "저장하는 중…" : "저장"}
        </button>
        <button type="button" onClick={onCancel} disabled={saving}>
          취소
        </button>
      </div>
    </form>
  );
}

function SpecSource({ spec }: { spec: TicketSpec }) {
  const [open, setOpen] = useState(false);
  if (spec.hidden)
    return (
      <>
        <h4>기획서</h4>
        <p className="hint">기획서에서 나온 티켓이지만 볼 권한이 없습니다. 필요하면 팀장에게 요청하세요.</p>
      </>
    );
  const long = spec.body.length > 600 || spec.body.split("\n").length > 12;
  return (
    <section className="spec-src" aria-label="출처 기획서" id="spec-src">
      <div className="spec-src-head">
        <h4>기획서</h4>
        <span className="hint">
          {spec.author} · {new Date(spec.createdAt).toLocaleDateString("ko-KR")}
        </span>
      </div>
      <div className="spec-src-title">{spec.title}</div>
      <div className={`spec-src-body${long && !open ? " folded" : ""}`}>
        <ReportView md={spec.body} className="report-doc spec-doc" />
      </div>
      {long && (
        <button className="link" onClick={() => setOpen((v) => !v)} aria-expanded={open}>
          {open ? "접기" : "기획서 전체 보기"}
        </button>
      )}
    </section>
  );
}

/** 내가 맡은 티켓을 열면 맨 위에: 무엇을 먼저 보고 어떻게 시작하는지 */
function WorkGuide({
  ticket: t,
  spec,
  host,
  repo,
}: {
  ticket: Ticket & { acceptanceCriteria: string[] };
  spec: TicketSpec | null;
  host: string;
  /** 저장소가 연결됐는지 (불러오는 중이면 null) */
  repo: boolean | null;
}) {
  const [copied, setCopied] = useState(false);
  const cmd = `cplane start ${t.key}`;
  const readable = spec && !spec.hidden ? spec : null;
  return (
    <div className="work-guide" role="note" aria-label="작업 안내">
      <b>작업 안내</b>
      <ol>
        {readable ? (
          <li>
            <a
              href="#spec-src"
              onClick={(e) => {
                e.preventDefault();
                document.getElementById("spec-src")?.scrollIntoView({ behavior: "smooth", block: "start" });
              }}
            >
              기획서 «{readable.title}»
            </a>
            를 먼저 읽으세요.{t.parentId ? " 이 티켓은 그 기획서의 일부라 이 티켓 범위만 합니다." : ""}
          </li>
        ) : spec?.hidden ? (
          <li>기획서에서 나온 티켓입니다. 원문은 팀장에게 요청하세요.</li>
        ) : null}
        {t.acceptanceCriteria.length > 0 && <li>완료 조건 {t.acceptanceCriteria.length}개를 모두 채우면 끝입니다.</li>}
        <li>
          {!t.branch && repo === false ? (
            <>아직 이 프로젝트에 저장소가 연결되지 않아 브랜치를 만들 수 없습니다. 팀장에게 설정에서 저장소를 연결해 달라고 하세요.</>
          ) : !t.branch ? (
            <>아래 {host} 칸에서 draft 브랜치를 만든 뒤 시작합니다.</>
          ) : window.cp ? (
            <>아래 «내 PC로 가져오기» 또는 «Herdr에서 작업 시작»으로 시작합니다.</>
          ) : (
            <>
              터미널에서{" "}
              <button className="link mono" title="눌러서 복사" onClick={() => void navigator.clipboard?.writeText(cmd).then(() => setCopied(true))}>
                {cmd}
              </button>
              {copied ? " (복사됨)" : ""} 로 시작합니다.
            </>
          )}{" "}
          {readable ? "AI에게는 기획서 원문과 완료 조건이 함께 전달됩니다." : "AI에게는 완료 조건이 함께 전달됩니다."}
        </li>
      </ol>
    </div>
  );
}
