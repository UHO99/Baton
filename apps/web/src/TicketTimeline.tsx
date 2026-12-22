import type { TicketStatus } from "@cp/shared";
import { useQuery } from "@tanstack/react-query";
import { useMemo, useState } from "react";
import { client, type Member, type Project, type Ticket, type TimelineItem } from "./api";
import { tablesInTicket } from "./erd-model";
import { EVENT_LABEL, STATUS_LABEL } from "./TicketPanel";

const GROUPS = [
  ["all", "전체"],
  ["plan", "기획"],
  ["work", "작업"],
  ["deploy", "배포"],
] as const;
const DECISION: Record<string, string> = { approved: "승인", changes_requested: "수정 요청", rejected: "반려", superseded: "대체됨" };
const SPEC_STATUS: Record<string, string> = { submitted: "제출됨", drafted: "초안 있음", approved: "승인됨", rejected: "반려됨" };

/** 한 줄 문구. 기존 이력과 같은 "때 · 누가 · 무엇" 형식을 지킨다 */
function line(i: TimelineItem, nameOf: (id: string | null) => string): { what: string; detail?: string } {
  const p = i.payload;
  switch (i.type) {
    case "spec":
      return p.hidden ? { what: "기획서에서 만들어짐" } : { what: "기획서 제출", detail: `${String(p.title)} (${SPEC_STATUS[String(p.status)] ?? p.status})` };
    case "draft":
      return {
        what: `AI 초안 ${String(p.n)}`,
        detail: `${p.generatedBy === "skill" ? `스킬${p.skillVersion ? ` ${String(p.skillVersion)}` : ""}` : "수동 입력"}${p.decision === "superseded" ? " · 새 초안으로 대체됨" : ""}`,
      };
    case "draft_decided":
      return { what: `초안 ${String(p.n)} ${DECISION[String(p.decision)] ?? p.decision}`, detail: p.note ? String(p.note) : undefined };
    case "child":
      return { what: "하위 티켓", detail: `${String(p.key)} ${String(p.title)} (${STATUS_LABEL[p.status as TicketStatus] ?? p.status})` };
    case "approval_requested":
      return { what: "배포 승인 요청", detail: `${String(p.environment)}${p.requestedBy ? ` · ${String(p.requestedBy)}` : ""}` };
    case "approval_decided":
      return {
        what: `배포 ${p.status === "approved" ? "승인" : p.status === "rejected" ? "거절" : "승인 실패"}`,
        detail: `${String(p.environment)}${p.comment ? ` · ${String(p.comment)}` : ""}`,
      };
    case "log_attached":
      return {
        what: `로그 첨부 (${String(p.target)} ${String(p.environment)}, ${(p.lines as unknown[]).length}줄)`,
        detail: p.note ? String(p.note) : undefined,
      };
    case "moved":
      return {
        what: "옮김",
        detail: [
          p.toParent !== undefined ? (p.toParent ? `상위 티켓 → ${String(p.toParentKey ?? "")}` : "상위 티켓에서 꺼냄") : "",
          p.toTopic !== undefined ? `토픽 → ${p.toTopic ? String(p.toTopic).replace(/>/g, " › ") : "없음"}` : "",
        ]
          .filter(Boolean)
          .join(" · "),
      };
    case "status_changed":
      return { what: `${EVENT_LABEL.status_changed} (${STATUS_LABEL[p.from as TicketStatus]} → ${STATUS_LABEL[p.to as TicketStatus]})` };
    case "assigned":
      return { what: `${EVENT_LABEL.assigned} → ${nameOf(p.assigneeId as string)}` };
    case "deployed":
      return { what: `${EVENT_LABEL.deployed} (${String(p.target)} ${String(p.environment)})` };
    case "submitted":
    case "submission_accepted":
    case "submission_rejected":
      return { what: `${EVENT_LABEL[i.type]}${p.number ? ` #${String(p.number)}` : ""}` };
    case "pr_opened":
    case "pr_merged":
    case "pr_closed":
    case "pr_draft_opened":
      return p.via === "gitlab"
        ? { what: `${EVENT_LABEL[i.type]!.replace("PR", "MR")}${p.number ? ` !${String(p.number)}` : ""}` }
        : { what: `${EVENT_LABEL[i.type]}${p.number ? ` #${String(p.number)}` : ""}` };
    case "created": {
      const FROM: Record<string, string> = { github: "GitHub 이슈", gitlab: "GitLab 이슈", azure: "Azure Boards 작업 항목", jira: "Jira 이슈", notion: "Notion" };
      return FROM[String(p.via)] ? { what: EVENT_LABEL.created!, detail: `${FROM[String(p.via)]}에서 가져옴` } : { what: EVENT_LABEL.created! };
    }
    case "edited": {
      const NAME: Record<string, string> = { title: "제목", description: "설명", acceptanceCriteria: "완료 조건" };
      return { what: EVENT_LABEL.edited!, detail: ((p.fields as string[]) ?? []).map((f) => NAME[f] ?? f).join("·") };
    }
    case "spec_linked":
      return p.specId ? { what: EVENT_LABEL.spec_linked!, detail: String(p.title ?? "") } : { what: "기획서 연결 풂" };
    default:
      return { what: EVENT_LABEL[i.type] ?? i.type };
  }
}

/** 티켓 통합 타임라인 (9단계): 기획서·초안·이력·하위 티켓·제출·PR·배포·승인을 한 줄기로. 이 티켓이 언급한 ERD 테이블도 함께 */
export function TicketTimeline({
  project,
  me,
  ticket,
  revision,
  nameOf,
}: {
  project: Project;
  me: Member;
  ticket: Ticket;
  /** 이력이 늘면 다시 불러온다 */
  revision: number;
  nameOf: (id: string | null) => string;
}) {
  const api = useMemo(() => client(me.userId), [me.userId]);
  const [group, setGroup] = useState<(typeof GROUPS)[number][0]>("all");
  const q = useQuery({ queryKey: ["timeline", project.id, ticket.id, me.userId, revision, ticket.version], queryFn: () => api.timeline(project.id, ticket.id) });
  // dev 구조가 올라와 있을 때만 읽는다 (없으면 404 가 콘솔에 남는다)
  const devSnaps = useQuery({ queryKey: ["db-snapshots", project.id, me.userId, "dev"], queryFn: () => api.dbSnapshots(project.id, "dev"), retry: false, staleTime: 60_000 });
  const schema = useQuery({ queryKey: ["db-schema", project.id, me.userId], queryFn: () => api.dbSchema(project.id), retry: false, staleTime: 60_000, enabled: !!devSnaps.data?.length });
  const tables = schema.data ? tablesInTicket(ticket, schema.data.snapshot.tables.map((t) => t.name)) : [];
  const items = (q.data?.items ?? []).filter((i) => group === "all" || i.group === group);

  return (
    <section aria-label="타임라인">
      {tables.length > 0 && (
        <p className="tl-tables" aria-label="관련 ERD 테이블">
          관련 테이블: {tables.map((t) => <code key={t}>{t}</code>)}
        </p>
      )}
      <h4>
        타임라인{" "}
        <span className="tl-filter" role="group" aria-label="타임라인 묶음">
          {GROUPS.map(([g, l]) => (
            <button key={g} className={group === g ? "on" : ""} onClick={() => setGroup(g)}>
              {l}
            </button>
          ))}
        </span>
      </h4>
      {q.error && <p className="error">{(q.error as Error).message}</p>}
      <ol className="events timeline">
        {items.map((i, n) => {
          const l = line(i, nameOf);
          return (
            <li key={`${i.type}-${i.at}-${n}`} className={`tl-${i.group}`}>
              {new Date(i.at).toLocaleString("ko-KR")} · {i.actor?.name ?? ((i.payload as { via?: string }).via === "notion" ? "Notion" : (i.payload as { via?: string }).via === "gitlab" ? "GitLab" : (i.payload as { via?: string }).via === "azure" ? "Azure DevOps" : (i.payload as { via?: string }).via === "bitbucket" ? "Bitbucket" : i.type === "draft" || i.type === "child" ? "Control Plane" : "GitHub")} · {l.what}
              {l.detail && <div className="hint">{l.detail}</div>}
              {i.type === "log_attached" && (
                <details>
                  <summary className="hint">로그 보기</summary>
                  <div className="log-lines-attached">
                    {(i.payload.lines as { at: string; level: string; message: string }[]).map((x) => `${new Date(x.at).toLocaleTimeString("ko-KR")} [${x.level}] ${x.message}`).join("\n")}
                  </div>
                </details>
              )}
            </li>
          );
        })}
        {q.data && items.length === 0 && <li className="hint">해당하는 기록이 없습니다.</li>}
      </ol>
    </section>
  );
}
