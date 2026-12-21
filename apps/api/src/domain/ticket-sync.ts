/**
 * 저장소 이벤트(PR·MR 열림·머지·닫힘, 푸시) → 티켓 상태. GitHub 웹훅·GitLab 웹훅·웹훅 없는 확인이 모두 이것을 쓴다.
 * 이벤트 본문은 GitHub 모양으로 받는다 (GitLab 은 부르기 전에 바꿔 넣는다).
 */
import { and, eq, sql } from "drizzle-orm";
import type { Db } from "../db/client.js";
import { projects, ticketEvents, tickets } from "../db/schema.js";

/** 어느 프로젝트에 언제 연결된 저장소인가 */
export interface LinkRef {
  projectId: string;
  orgId: string;
  createdAt: Date;
}

export class TicketSync {
  constructor(
    private readonly db: Db,
    /** 기록에 남길 출처 (GitLab 이면 화면이 "GitLab"·"MR !번호", Azure DevOps 면 "Azure DevOps"·"PR #번호"로 보인다) */
    private readonly via?: "gitlab" | "azure" | "bitbucket",
  ) {}

  /**
   * 브랜치·제목의 티켓 키 → 티켓.
   * 이미 쓰던 저장소에는 다른 도구(Jira 등)가 남긴 같은 모양의 키(PRJ-3)가 PR 제목·브랜치에 있을 수 있다. 잘못 붙이지 않도록:
   * - 티켓에 draft 브랜치가 있으면 그 브랜치의 PR·푸시만 그 티켓의 것이다
   * - 저장소를 연결하기 전, 또는 티켓을 만들기 전에 열린 PR 은 그 티켓의 것이 아니다 (openedAt 이 있을 때)
   */
  async findTicket(link: LinkRef, branch: string, title = "", openedAt?: unknown) {
    // 티켓에 연결된 브랜치와 이름이 같으면 그 티켓 (기존 브랜치를 연결한 경우 키가 이름에 없을 수 있다)
    if (branch) {
      const [own] = await this.db
        .select()
        .from(tickets)
        .where(and(eq(tickets.projectId, link.projectId), eq(tickets.branch, branch)));
      if (own) return { ticket: own, orgId: link.orgId };
    }
    const [p] = await this.db.select({ key: projects.key }).from(projects).where(eq(projects.id, link.projectId));
    const re = new RegExp(`(?:^|[^A-Za-z0-9])(${p!.key}-\\d+)(?![0-9])`);
    const key = re.exec(branch.replace(/^draft\//, " "))?.[1] ?? re.exec(` ${title}`)?.[1];
    if (!key) return null;
    const [t] = await this.db
      .select()
      .from(tickets)
      .where(and(eq(tickets.projectId, link.projectId), eq(tickets.key, key)));
    if (!t) return null;
    if (t.branch && t.branch !== branch) return null;
    const at = typeof openedAt === "string" ? Date.parse(openedAt) : NaN;
    // 저장소 서버와 이 서버의 시계가 조금 어긋나도 막 만든 티켓의 PR 을 놓치지 않게 1분 여유를 둔다
    if (!Number.isNaN(at) && at + 60_000 < Math.max(link.createdAt.getTime(), t.createdAt.getTime())) return null;
    return { ticket: t, orgId: link.orgId };
  }

  private async move(
    found: { ticket: typeof tickets.$inferSelect; orgId: string },
    to: (typeof tickets.$inferSelect)["status"] | null,
    type: string,
    payload: Record<string, unknown>,
    extra: Partial<typeof tickets.$inferInsert> = {},
  ) {
    const t = found.ticket;
    await this.db
      .update(tickets)
      .set({ ...(to ? { status: to } : {}), ...extra, version: sql`${tickets.version} + 1` })
      .where(eq(tickets.id, t.id));
    // 저장소 서버가 바꾼 것이므로 actorId는 비운다. (화면에는 "GitHub"·"GitLab"으로 표시)
    await this.db.insert(ticketEvents).values({
      orgId: found.orgId,
      ticketId: t.id,
      type,
      actorId: null,
      payload: { ...payload, ...(this.via ? { via: this.via } : {}), ...(to && to !== t.status ? { from: t.status, to } : {}) },
    });
    return { handled: type, ticket: t.key, status: to ?? t.status };
  }

  async pullRequest(link: LinkRef, body: Record<string, any>) {
    const pr = body.pull_request;
    const found = await this.findTicket(link, String(pr?.head?.ref ?? ""), String(pr?.title ?? ""), pr?.created_at);
    if (!found) return { handled: "no_ticket" };
    const status = found.ticket.status;
    const info = { number: pr.number, url: pr.html_url, title: pr.title };
    const prCols = { prNumber: pr.number as number, prUrl: pr.html_url as string };
    const closed = status === "done" || status === "cancelled";
    switch (body.action) {
      case "opened":
      case "reopened":
      case "ready_for_review":
        if (pr.draft) return this.move(found, null, "pr_draft_opened", info, prCols);
        return this.move(found, !closed && status !== "on_hold" ? "review" : null, "pr_opened", info, prCols);
      case "closed":
        if (pr.merged) {
          const mergeSha = typeof pr.merge_commit_sha === "string" ? pr.merge_commit_sha : null;
          return this.move(found, status === "cancelled" ? null : "done", "pr_merged", { ...info, mergeSha }, { ...prCols, mergeSha });
        }
        return this.move(found, status === "review" ? "in_progress" : null, "pr_closed", info, prCols);
      default:
        return { handled: "ignored" };
    }
  }

  async push(link: LinkRef, body: Record<string, any>) {
    const ref = String(body.ref ?? "");
    if (!ref.startsWith("refs/heads/") || body.deleted) return { handled: "ignored" };
    const branch = ref.slice("refs/heads/".length);
    const found = await this.findTicket(link, branch);
    if (!found) return { handled: "no_ticket" };
    // draft 가 아닌 브랜치의 푸시는 티켓에 연결된 그 브랜치일 때만 (기능 브랜치 이름의 키로 짐작하지 않는다)
    if (!branch.startsWith("draft/") && found.ticket.branch !== branch) return { handled: "no_ticket" };
    // 담당자가 처음 푸시하면 "진행 중"으로. 그 밖의 상태는 건드리지 않는다.
    if (found.ticket.status !== "assigned") return { handled: "push_noop", ticket: found.ticket.key };
    return this.move(found, "in_progress", "pushed", { commits: (body.commits ?? []).length });
  }
}
