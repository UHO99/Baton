/**
 * VS Code 확장의 화면 로직 (vscode 모듈에 의존하지 않아 따로 테스트한다).
 */
import { STATUS_LABEL, type Submission, type Ticket } from "@cp/agent";

export interface TicketRow extends Ticket {
  projectId: string;
  projectKey: string;
  mine: boolean;
}

/** 트리의 상태 묶음 순서. 지금 손댈 것이 위로 온다. */
export const GROUP_ORDER = ["in_progress", "review", "assigned", "backlog", "on_hold", "done", "cancelled"] as const;

export function groupTickets(rows: TicketRow[], opts: { hideClosed?: boolean } = {}) {
  const groups = GROUP_ORDER.filter((s) => !(opts.hideClosed && (s === "done" || s === "cancelled")))
    .map((status) => ({
      status,
      label: STATUS_LABEL[status] ?? status,
      tickets: rows
        .filter((t) => t.status === status)
        .sort((a, b) => a.key.localeCompare(b.key, undefined, { numeric: true })),
    }))
    .filter((g) => g.tickets.length > 0);
  return groups;
}

/** 트리 항목의 contextValue. 메뉴 표시 조건(when)에서 쓴다. 예: "ticket mine withBranch" */
export function contextValue(t: TicketRow): string {
  return ["ticket", t.mine ? "mine" : "", t.branch ? "withBranch" : ""].filter(Boolean).join(" ");
}

export function ticketTooltip(t: TicketRow): string {
  return [
    `${t.key} ${t.title}`,
    `상태: ${STATUS_LABEL[t.status] ?? t.status}`,
    t.topics.length ? `토픽: ${t.topics.join(", ")}` : "",
    t.branch ? `브랜치: ${t.branch}` : "브랜치 없음 (웹 화면에서 만들기)",
    t.prUrl ? `PR: ${t.prUrl}` : "",
  ]
    .filter(Boolean)
    .join("\n");
}

const SUB_STATUS: Record<Submission["status"], string> = {
  pending: "검토 대기",
  accepted: "수락됨",
  rejected: "반려됨",
  superseded: "새 제출로 대체",
};

/** 제출 목록을 diff 문서(언어: diff)로 만든다. VS Code가 색을 입혀 보여 준다. */
export function submissionsDocument(ticket: Pick<Ticket, "key" | "title">, subs: Submission[], nameOf: (id: string) => string): string {
  if (subs.length === 0) return `# ${ticket.key} ${ticket.title}\n# 아직 제출이 없습니다.\n`;
  const out: string[] = [`# ${ticket.key} ${ticket.title} — 제출 ${subs.length}건`, ""];
  for (const s of subs) {
    const add = s.files.reduce((n, f) => n + f.additions, 0);
    const del = s.files.reduce((n, f) => n + f.deletions, 0);
    out.push(`# ───── #${s.number} ${s.message} · ${SUB_STATUS[s.status]} · ${nameOf(s.authorId)} · 파일 ${s.files.length}개 (+${add} -${del})`);
    if (s.commitSha) out.push(`# 커밋 ${s.commitSha.slice(0, 7)}`);
    if (s.reviewNote) out.push(`# 검토 의견: ${s.reviewNote}`);
    for (const f of s.files) {
      if (f.binary) out.push(`# ${f.path}: 바이너리 파일 (${f.action})`);
      else out.push(f.patch.replace(/^Index: .*\n=+\n/, "").trimEnd());
    }
    out.push("");
  }
  return out.join("\n");
}
