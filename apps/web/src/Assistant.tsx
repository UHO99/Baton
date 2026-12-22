import { useQueryClient } from "@tanstack/react-query";
import { useEffect, useState } from "react";
import { client, type Member, type Project, type Ticket } from "./api";
import { STATUS_LABEL } from "./TicketPanel";

const ROLE_LABEL = { lead: "팀장", developer: "개발자", planner: "기획자" } as const;

/**
 * 오른쪽 아래 떠 있는 «도우미» 버튼.
 * 데스크톱 앱: 앱에 들어 있는 패널(도우미 채팅·터미널)을 펼친다. 이 화면은 맥락(프로젝트·나·화면·티켓)만 넘긴다.
 * 브라우저: 데스크톱 앱에서만 된다고 알린다.
 */
export function AssistantFab({ project, me, view, ticketId }: { project: Project; me: Member; view: string; ticketId?: string }) {
  const qc = useQueryClient();
  const desk = window.cp?.assistant;
  const [open, setOpen] = useState(false);
  const [note, setNote] = useState(false);
  useEffect(() => desk?.onVisible(setOpen), [desk]);
  useEffect(() => {
    if (!note) return;
    const t = setTimeout(() => setNote(false), 6000);
    return () => clearTimeout(t);
  }, [note]);

  const toggle = async () => {
    if (!desk) return setNote((v) => !v);
    // 맥락: 내가 맡은 티켓과 열린 티켓 (못 읽으면 빼고 연다)
    const tickets = await qc
      .fetchQuery({ queryKey: ["tickets", project.id, me.userId, "assistant"], queryFn: () => client(me.userId).tickets(project.id), staleTime: 30_000 })
      .catch((): Ticket[] => []);
    const brief = (t: Ticket) => ({ key: t.key, title: t.title, status: STATUS_LABEL[t.status] });
    const ticket = ticketId ? tickets.find((t) => t.id === ticketId) : undefined;
    const r = await desk.toggle({
      project: { key: project.key, name: project.name },
      me: { name: me.name, role: ROLE_LABEL[me.role] },
      view,
      ticket: ticket && brief(ticket),
      myTickets: tickets.filter((t) => t.assigneeId === me.userId && t.status !== "done" && t.status !== "cancelled").map(brief),
      // 패널도 사이드바의 «움직임» 설정을 따른다
      motion: document.documentElement.dataset.motion === "reduce" ? "reduce" : "full",
    });
    setOpen(r.visible);
  };

  return (
    <>
      {note && (
        <div className="fab-note" role="status">
          도우미(사용법 채팅·터미널)는 데스크톱 앱에서 쓸 수 있습니다.
        </div>
      )}
      <button className={`fab${open ? " on" : ""}`} onClick={() => void toggle()} aria-label={open ? "도우미 닫기" : "도우미 열기"} aria-expanded={open} title="도우미">
        {/* 바뀔 때 살짝 돌며 나타난다 */}
        <span key={open ? "x" : "q"} className="fab-ico" aria-hidden="true">
          {open ? "✕" : "?"}
        </span>
      </button>
    </>
  );
}
