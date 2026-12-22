import { useMutation, useQuery, useQueryClient } from "@tanstack/react-query";
import type { TicketStatus } from "@cp/shared";
import { useEffect, useMemo, useRef, useState } from "react";
import { Leave } from "./exit";
import { Icon } from "./Icon";
import { type AppNotification, client, type Member, type Project, readStream } from "./api";
import { STATUS_LABEL } from "./TicketPanel";

/** 이 변경 뒤에는 GitHub과 다시 비교해야 한다 (main 따라잡기 표시) */
const BRANCH_TYPES = new Set(["branch_created", "branch_linked", "main_merged", "submission_accepted", "pushed", "pr_merged"]);

/** 알림 한 줄 문장 */
export function notificationText(n: AppNotification): string {
  const who = n.actorName ?? "GitHub";
  const p = n.payload;
  const k = n.ticketKey;
  switch (n.type) {
    case "draft_ready":
      return `${who}님이 기획서 "${n.ticketTitle}"의 티켓 초안을 올렸습니다. 결정해 주세요`;
    case "draft_approved":
      return `기획서 "${n.ticketTitle}"이 승인되어 티켓 ${Number(p.tickets ?? 0)}개가 만들어졌습니다`;
    case "draft_changes_requested":
      return `기획서 "${n.ticketTitle}"에 수정 요청이 왔습니다${p.note ? `: ${String(p.note)}` : ""}`;
    case "draft_rejected":
      return `기획서 "${n.ticketTitle}"이 반려됐습니다${p.note ? `: ${String(p.note)}` : ""}`;
    case "assigned":
      return `${who}님이 ${k}의 담당자로 지정했습니다`;
    case "submitted":
      return `${who}님이 ${k}에 제출 #${p.number}을 올렸습니다. 검토해 주세요`;
    case "submission_accepted":
      return `${k} 제출 #${p.number}이 수락되어 커밋됐습니다`;
    case "submission_rejected":
      return `${k} 제출 #${p.number}이 반려됐습니다${p.note ? `: ${String(p.note)}` : ""}`;
    case "status_changed":
      return `${who}님이 ${k} 상태를 ${STATUS_LABEL[p.from as TicketStatus] ?? p.from} → ${STATUS_LABEL[p.to as TicketStatus] ?? p.to}로 바꿨습니다`;
    case "pr_opened":
      return `${k} PR #${p.number}이 열려 리뷰로 옮겼습니다`;
    case "pr_draft_opened":
      return `${k} 초안 PR #${p.number}이 열렸습니다`;
    case "pr_merged":
      return `${k} PR #${p.number}이 머지되어 완료됐습니다`;
    case "pr_closed":
      return `${k} PR #${p.number}이 머지 없이 닫혔습니다`;
    case "pushed":
      return `${k} draft 브랜치에 첫 푸시가 올라와 진행 중으로 옮겼습니다`;
    case "deployed":
      return `${k}이 ${String(p.target)} ${String(p.environment)}에 배포됐습니다`;
    case "main_merged":
      return `${who}님이 ${k}에 main의 최신 변경을 합쳤습니다`;
    case "agent_blocked":
      return `${k}의 AI가 입력을 기다립니다 (Herdr)`;
    case "agent_done":
      return `${k}의 AI가 작업을 마쳤습니다 (Herdr)`;
    case "edited":
      return `${who}님이 ${k}의 내용을 고쳤습니다`;
    case "spec_linked":
      return p.specId ? `${who}님이 ${k}에 기획서 "${String(p.title ?? "")}"를 연결했습니다` : `${who}님이 ${k}의 기획서 연결을 풀었습니다`;
    default:
      return `${k}: ${n.type}`;
  }
}

const ago = (iso: string) => {
  const m = Math.round((Date.now() - new Date(iso).getTime()) / 60_000);
  return m < 1 ? "방금" : m < 60 ? `${m}분 전` : m < 1440 ? `${Math.round(m / 60)}시간 전` : `${Math.round(m / 1440)}일 전`;
};

/**
 * 이 프로젝트의 변경·내 알림을 서버에서 바로 받는다.
 * 변경이 오면 화면의 목록·상세를 다시 불러오고, 알림이 오면 onNotification을 부른다. 끊기면 점점 늦춰 다시 연결한다.
 */
export function useRealtime(project: Project, me: Member, onNotification: (n: AppNotification) => void) {
  const qc = useQueryClient();
  const [connected, setConnected] = useState(false);
  const cb = useRef(onNotification);
  cb.current = onNotification;
  useEffect(() => {
    const ctrl = new AbortController();
    let wait = 1000;
    void (async () => {
      while (!ctrl.signal.aborted) {
        try {
          await readStream(
            me.userId,
            project.id,
            (e) => {
              if (e.event === "hello") {
                setConnected(true);
                wait = 1000;
                // 끊겨 있던 사이의 변경을 놓치지 않도록 한 번 다시 불러온다
                void qc.invalidateQueries({ predicate: (q) => q.queryKey[0] !== "branch-status" && q.queryKey[0] !== "github-repos" });
              } else if (e.event === "change" && e.data.type === "spec") {
                void qc.invalidateQueries({ queryKey: ["specs", project.id] });
                void qc.invalidateQueries({ queryKey: ["onboarding", project.id] });
              } else if (e.event === "change" && e.data.type.startsWith("approval_")) {
                void qc.invalidateQueries({ queryKey: ["approvals", project.id] });
              } else if (e.event === "change") {
                void qc.invalidateQueries({ queryKey: ["tickets", project.id] });
                void qc.invalidateQueries({ queryKey: ["ticket", e.data.ticketId] });
                void qc.invalidateQueries({ queryKey: ["submissions", e.data.ticketId] });
                if (BRANCH_TYPES.has(e.data.type)) void qc.invalidateQueries({ queryKey: ["branch-status", project.id, e.data.ticketId] });
                if (e.data.type === "deployed" || e.data.type === "pr_merged") {
                  void qc.invalidateQueries({ queryKey: ["deploy-board", project.id] });
                  void qc.invalidateQueries({ queryKey: ["deployments", project.id] });
                  void qc.invalidateQueries({ queryKey: ["ticket-deploys", e.data.ticketId] });
                }
              } else if (e.event === "notification") {
                void qc.invalidateQueries({ queryKey: ["notifications", project.id] });
                cb.current(e.data);
              }
            },
            ctrl.signal,
          );
        } catch {
          /* 아래에서 다시 연결 */
        }
        setConnected(false);
        if (ctrl.signal.aborted) return;
        await new Promise((r) => setTimeout(r, wait));
        wait = Math.min(wait * 2, 30_000);
      }
    })();
    return () => ctrl.abort();
  }, [project.id, me.userId, qc]);
  return connected;
}

/** 머리말의 알림 버튼과 목록 */
export function Bell({ project, me, onOpen }: { project: Project; me: Member; onOpen: (n: AppNotification) => void }) {
  const api = useMemo(() => client(me.userId), [me.userId]);
  const qc = useQueryClient();
  const [open, setOpen] = useState(false);
  const list = useQuery({ queryKey: ["notifications", project.id, me.userId], queryFn: () => api.notifications(project.id) });
  const read = useMutation({
    mutationFn: (ids?: string[]) => api.markRead(project.id, ids),
    onSuccess: (d) => qc.setQueryData(["notifications", project.id, me.userId], d),
  });
  const unread = list.data?.unread ?? 0;
  const wrap = useRef<HTMLDivElement>(null);
  const btn = useRef<HTMLButtonElement>(null);
  // 열린 동안: Esc 나 바깥을 누르면 닫는다 (Esc 는 알림 버튼으로 초점을 돌려준다)
  useEffect(() => {
    if (!open) return;
    const onKey = (e: KeyboardEvent) => {
      if (e.key !== "Escape") return;
      e.stopPropagation();
      setOpen(false);
      btn.current?.focus();
    };
    const onDown = (e: MouseEvent) => {
      if (!wrap.current?.contains(e.target as Node)) setOpen(false);
    };
    document.addEventListener("keydown", onKey, true);
    document.addEventListener("mousedown", onDown, true);
    return () => {
      document.removeEventListener("keydown", onKey, true);
      document.removeEventListener("mousedown", onDown, true);
    };
  }, [open]);
  return (
    <div className="bell" ref={wrap}>
      <button
        ref={btn}
        aria-label={`알림 ${unread}개 안 읽음`}
        aria-expanded={open}
        onClick={() => {
          setOpen(!open);
          // 브라우저는 처음 한 번 허락을 받아야 창 밖 알림을 띄울 수 있다 (데스크톱 앱은 필요 없음)
          if (typeof Notification !== "undefined" && Notification.permission === "default") void Notification.requestPermission();
        }}
      >
        <Icon name="bell" />
        알림{unread > 0 && <span className="count">{unread > 99 ? "99+" : unread}</span>}
      </button>
      {open && (
        <Leave>
        <div className="bell-list" role="dialog" aria-label="알림 목록">
          <div className="row">
            <strong>알림</strong>
            <button disabled={!unread || read.isPending} onClick={() => read.mutate(undefined)}>
              모두 읽음
            </button>
          </div>
          {!list.data?.items.length && <p className="hint">아직 알림이 없습니다.</p>}
          <ul>
            {list.data?.items.map((n) => (
              <li key={n.id} className={n.readAt ? "" : "unread"}>
                <button
                  onClick={() => {
                    if (!n.readAt) read.mutate([n.id]);
                    setOpen(false);
                    onOpen(n);
                  }}
                >
                  {notificationText(n)}
                  <small>
                    {" "}
                    · {n.specId ? "기획서" : n.ticketTitle} · {ago(n.createdAt)}
                  </small>
                </button>
              </li>
            ))}
          </ul>
        </div>
        </Leave>
      )}
    </div>
  );
}

/** 새 알림을 잠깐 보여 준다. 창이 뒤에 있으면 OS 알림도 띄운다 */
export function useToasts(onOpen: (n: AppNotification) => void) {
  const [toast, setToast] = useState<AppNotification>();
  const timer = useRef<ReturnType<typeof setTimeout> | undefined>(undefined);
  const show = (n: AppNotification) => {
    setToast(n);
    clearTimeout(timer.current);
    timer.current = setTimeout(() => setToast(undefined), 8000);
    const away = document.visibilityState !== "visible" || !document.hasFocus();
    if (away && typeof Notification !== "undefined" && Notification.permission === "granted") {
      const os = new Notification(`Control Plane · ${n.ticketKey}`, { body: notificationText(n), tag: n.id });
      os.onclick = () => {
        window.focus();
        onOpen(n);
      };
    }
  };
  const view = toast ? (
    <Leave>
    <div className="toast" role="status">
      <button
        onClick={() => {
          onOpen(toast);
          setToast(undefined);
        }}
      >
        {notificationText(toast)}
      </button>
      <button aria-label="알림 닫기" onClick={() => setToast(undefined)}>
        ×
      </button>
    </div>
    </Leave>
  ) : null;
  return { show, view };
}
