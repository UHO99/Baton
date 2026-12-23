/**
 * GitLab 연동 (gitlab.com · 사내 GitLab).
 * - 연결: 팀장이 GitLab 주소, 프로젝트 경로, 프로젝트(또는 그룹) 액세스 토큰을 넣는다. 토큰은 봉인해 둔다.
 * - 웹훅: 연결할 때 프로젝트 웹훅을 만들고(비밀 토큰 확인), 닿지 않는 PC 면 1분마다 GitLab 을 직접 확인한다.
 * - 기본 브랜치 보호(보호 브랜치 + Premium 이면 승인 수), clone 용 읽기 토큰(배포 토큰).
 * 브랜치·제출 커밋·비교·키트 MR 은 repo/host.ts 를 거쳐 GitHub 과 같은 코드로 돈다.
 */
import { randomBytes, timingSafeEqual } from "node:crypto";
import { and, eq, inArray, isNotNull } from "drizzle-orm";
import { z } from "zod";
import type { Db } from "../db/client.js";
import { azureLinks, bitbucketLinks, gitlabLinks, repoLinks, tickets, webhookDeliveries } from "../db/schema.js";
import { open, seal } from "../deploy/secrets.js";
import { HostError } from "../repo/errors.js";
import { GitlabClient, GitlabError, isOurApprovalRule, normalizeBaseUrl } from "../repo/gitlab-client.js";
import { gitlabClientOf } from "../repo/host.js";
import { type Actor, require } from "./access.js";
import { conflict, DomainError, invalid, notFound } from "./errors.js";
import { type Protection, wrap } from "./github.service.js";
import { TicketSync } from "./ticket-sync.js";

export const LinkGitlab = z.object({
  baseUrl: z.string().trim().min(1, "GitLab 주소를 넣으세요").max(300),
  /** group/sub/repo 또는 프로젝트 번호, 또는 프로젝트 주소 */
  project: z.string().trim().min(1, "프로젝트 경로를 넣으세요").max(300),
  token: z.string().trim().min(10, "액세스 토큰을 넣으세요").max(500),
});

type Link = typeof gitlabLinks.$inferSelect;
const ZERO = /^0+$/;
/** 읽기 토큰은 8시간짜리를 만들어, 1시간 넘게 남았으면 다시 쓴다 */
const READ_TTL = 8 * 3600_000;

/** 프로젝트 칸에 주소를 붙여 넣어도 경로만 남긴다 */
function projectRef(baseUrl: string, raw: string): string {
  let v = raw.trim();
  if (v.startsWith(baseUrl)) v = v.slice(baseUrl.length);
  v = v.replace(/^\/+|\/+$/g, "").replace(/\.git$/, "").replace(/\/-\/.*$/, "");
  const seg = v.split("/");
  const ok = /^\d+$/.test(v) || (seg.length >= 2 && seg.every((s) => /^[A-Za-z0-9_.][A-Za-z0-9_.-]*$/.test(s) && s !== "." && s !== ".."));
  if (!ok) {
    throw invalid("프로젝트는 group/repo 같은 경로나 프로젝트 번호로 넣으세요");
  }
  return v;
}

export class GitlabService {
  private readonly sync: TicketSync;
  constructor(
    private readonly db: Db,
    /** 웹훅을 받을 이 서버의 공개 주소 */
    private readonly publicUrl: string,
  ) {
    this.sync = new TicketSync(db, "gitlab");
  }

  private async row(projectId: string) {
    const [l] = await this.db.select().from(gitlabLinks).where(eq(gitlabLinks.projectId, projectId));
    return l ?? null;
  }

  private async linkOf(actor: Actor) {
    const l = await this.row(actor.projectId);
    if (!l) throw notFound("이 프로젝트에 연결된 GitLab 저장소가 없습니다");
    return l;
  }

  private view(l: Link) {
    return {
      baseUrl: l.baseUrl,
      fullName: l.fullName,
      webUrl: l.webUrl,
      defaultBranch: l.defaultBranch,
      protected: l.protected,
      webhook: l.hookId !== null,
      lastWebhookAt: l.lastWebhookAt,
    };
  }

  async status(actor: Actor) {
    const l = await this.row(actor.projectId);
    return { link: l ? this.view(l) : null };
  }

  /** 저장소를 연결한다 (다시 부르면 토큰·저장소를 바꾼다) */
  async link(actor: Actor, input: z.infer<typeof LinkGitlab>) {
    require(actor, "repo.manage");
    const [gh] = await this.db.select({ p: repoLinks.projectId }).from(repoLinks).where(eq(repoLinks.projectId, actor.projectId));
    if (gh) throw conflict("이 프로젝트에는 이미 GitHub 저장소가 연결되어 있습니다. 한 프로젝트에는 저장소 하나만 연결합니다");
    const [az] = await this.db.select({ p: azureLinks.projectId }).from(azureLinks).where(eq(azureLinks.projectId, actor.projectId));
    if (az) throw conflict("이 프로젝트에는 이미 Azure DevOps 저장소가 연결되어 있습니다. 한 프로젝트에는 저장소 하나만 연결합니다");
    const [bb] = await this.db.select({ p: bitbucketLinks.projectId }).from(bitbucketLinks).where(eq(bitbucketLinks.projectId, actor.projectId));
    if (bb) throw conflict("이 프로젝트에는 이미 Bitbucket 저장소가 연결되어 있습니다. 한 프로젝트에는 저장소 하나만 연결합니다");
    let baseUrl: string;
    try {
      baseUrl = normalizeBaseUrl(input.baseUrl);
    } catch (e) {
      throw invalid((e as Error).message);
    }
    const gl = new GitlabClient(baseUrl, input.token);
    let p;
    try {
      p = await gl.project(projectRef(baseUrl, input.project));
    } catch (e) {
      if (e instanceof DomainError) throw e;
      if (e instanceof HostError && e.status === 404) throw notFound("GitLab 에서 프로젝트를 찾을 수 없습니다. 경로와, 토큰이 그 프로젝트에 접근할 수 있는지 확인하세요");
      if (e instanceof HostError && e.status === 401) throw invalid("GitLab 이 토큰을 받지 않습니다. 만료되었거나 잘못된 토큰입니다");
      wrap(e);
    }
    if (!p.default_branch) throw invalid("빈 저장소입니다. GitLab 에서 첫 커밋을 올린 뒤 다시 연결하세요");
    const [taken] = await this.db
      .select({ projectId: gitlabLinks.projectId })
      .from(gitlabLinks)
      .where(and(eq(gitlabLinks.baseUrl, baseUrl), eq(gitlabLinks.glProjectId, p.id)));
    if (taken && taken.projectId !== actor.projectId) throw conflict("이 저장소는 이미 다른 프로젝트에 연결되어 있습니다");

    const prev = await this.row(actor.projectId);
    if (prev?.hookId) await gitlabClientOf(prev).deleteHook(prev.glProjectId, prev.hookId).catch(() => undefined);

    // 웹훅: 만들지 못하면(내 PC 주소라 GitLab 이 닿지 않음 등) 1분마다 직접 확인한다
    const secret = randomBytes(24).toString("base64url");
    let hookId: number | null = null;
    let hookNote: string | null = null;
    try {
      hookId = (await gl.createHook(p.id, `${this.publicUrl}/gitlab/webhook`, secret)).id;
    } catch (e) {
      hookNote =
        e instanceof HostError && (e.status === 401 || e.status === 403)
          ? "토큰 역할이 Maintainer 가 아니라 웹훅을 만들지 못했습니다. 1분마다 GitLab 을 직접 확인합니다"
          : `웹훅을 만들지 못했습니다 (${(e as Error).message}). 1분마다 GitLab 을 직접 확인합니다`;
    }
    const sameRepo = prev && prev.baseUrl === baseUrl && prev.glProjectId === p.id;
    const values = {
      projectId: actor.projectId,
      orgId: actor.orgId,
      baseUrl,
      tokenSealed: seal(input.token),
      glProjectId: p.id,
      fullName: p.path_with_namespace,
      webUrl: p.web_url,
      cloneUrl: p.http_url_to_repo,
      defaultBranch: p.default_branch,
      hookId,
      hookSecretSealed: hookId !== null ? seal(secret) : null,
      protected: sameRepo ? prev.protected : false,
      readTokenSealed: null,
      readTokenUser: null,
      readTokenExpiresAt: null,
      lastWebhookAt: null,
      linkedBy: actor.userId,
      // 연결 시각은 "연결 전에 열린 MR"을 거를 때 쓴다. 다른 저장소로 바꿀 때만 새로 잡는다
      createdAt: sameRepo ? prev.createdAt : new Date(),
    };
    const [row] = await this.db
      .insert(gitlabLinks)
      .values(values)
      .onConflictDoUpdate({ target: gitlabLinks.projectId, set: values })
      .returning();
    return { link: this.view(row!), note: hookNote };
  }

  async unlink(actor: Actor) {
    require(actor, "repo.manage");
    const l = await this.linkOf(actor);
    if (l.hookId) await gitlabClientOf(l).deleteHook(l.glProjectId, l.hookId).catch(() => undefined);
    await this.db.delete(gitlabLinks).where(eq(gitlabLinks.projectId, actor.projectId));
    return { ok: true };
  }

  // ───────────── 기본 브랜치 보호 ─────────────

  async protection(actor: Actor): Promise<Protection | null> {
    require(actor, "repo.manage");
    const l = await this.linkOf(actor);
    if (!l.protected) return null;
    const gl = gitlabClientOf(l);
    try {
      const b = await gl.protectedBranch(l.glProjectId, l.defaultBranch);
      if (!b) return null;
      const rules = await gl.approvalsRequired(l.glProjectId).catch(() => []);
      return {
        approvals: rules.find((r) => isOurApprovalRule(r.name))?.approvals_required ?? 0,
        bypass: { admins: b.push_access_levels.some((a) => a.access_level >= 40), actions: false, deployKeys: false, users: [] },
      };
    } catch (e) {
      wrap(e);
    }
  }

  /**
   * 기본 브랜치에 직접 push 를 막고(관리자 예외면 Maintainer 만), 머지는 Maintainer, 강제 push 금지.
   * 승인 수는 GitLab Premium 이상에서만 걸린다 (무료판이면 보호만 걸고 알려 준다).
   */
  async protect(actor: Actor, input: Protection) {
    require(actor, "repo.manage");
    if (input.bypass.actions || input.bypass.deployKeys || input.bypass.users.length) {
      throw invalid("GitLab 에서는 관리자(Maintainer) 예외만 고를 수 있습니다. CI·배포 키·사람별 예외는 GitLab 의 보호 브랜치 설정에서 직접 넣으세요");
    }
    const l = await this.linkOf(actor);
    const gl = gitlabClientOf(l);
    let note: string | null = null;
    try {
      const b = await gl.protectBranch(l.glProjectId, l.defaultBranch, { pushMaintainers: input.bypass.admins });
      if (input.approvals > 0) {
        try {
          await gl.setApprovals(l.glProjectId, b.id, input.approvals);
        } catch (e) {
          if (!(e instanceof HostError && [402, 403, 404].includes(e.status))) throw e;
          note = "승인 수는 GitLab Premium 이상에서만 걸 수 있어, 브랜치 보호만 걸었습니다";
        }
      }
    } catch (e) {
      wrap(e);
    }
    const created = !l.protected;
    await this.db.update(gitlabLinks).set({ protected: true }).where(eq(gitlabLinks.projectId, actor.projectId));
    return { protected: true, created, settings: input, note };
  }

  // ───────────── clone 용 읽기 토큰 ─────────────

  /** 데스크톱 clone 용. 이 저장소 읽기만 되는 배포 토큰 (8시간) */
  async readToken(actor: Actor) {
    const l = await this.linkOf(actor);
    const left = l.readTokenExpiresAt ? l.readTokenExpiresAt.getTime() - Date.now() : 0;
    if (l.readTokenSealed && l.readTokenUser && left > 3600_000) {
      return { token: open(l.readTokenSealed), expiresAt: l.readTokenExpiresAt!.toISOString(), cloneUrl: l.cloneUrl, fullName: l.fullName, username: l.readTokenUser };
    }
    const expiresAt = new Date(Date.now() + READ_TTL);
    let t;
    try {
      t = await gitlabClientOf(l).createReadToken(l.glProjectId, expiresAt);
    } catch (e) {
      wrap(e);
    }
    await this.db
      .update(gitlabLinks)
      .set({ readTokenSealed: seal(t.token), readTokenUser: t.username, readTokenExpiresAt: expiresAt })
      .where(eq(gitlabLinks.projectId, actor.projectId));
    return { token: t.token, expiresAt: expiresAt.toISOString(), cloneUrl: l.cloneUrl, fullName: l.fullName, username: t.username };
  }

  /** 이 프로젝트가 GitLab 에 연결되어 있으면 읽기 토큰, 아니면 null */
  async readTokenIfLinked(actor: Actor) {
    return (await this.row(actor.projectId)) ? this.readToken(actor) : null;
  }

  // ───────────── 웹훅 ─────────────

  /** 비밀 토큰이 맞는 연결을 찾는다 (프로젝트 번호는 GitLab 마다 겹칠 수 있어 비밀로 가린다) */
  private async hookLink(glProjectId: number, token: string | undefined) {
    if (!token) return null;
    const rows = await this.db.select().from(gitlabLinks).where(eq(gitlabLinks.glProjectId, glProjectId));
    const got = Buffer.from(token);
    for (const r of rows) {
      if (!r.hookSecretSealed) continue;
      const want = Buffer.from(open(r.hookSecretSealed));
      if (want.length === got.length && timingSafeEqual(want, got)) return r;
    }
    return null;
  }

  async webhook(headers: Record<string, string | string[] | undefined>, body: unknown) {
    const b = (body ?? {}) as Record<string, any>;
    const token = headers["x-gitlab-token"];
    const pid = Number(b.project?.id ?? b.project_id);
    const l = Number.isSafeInteger(pid) ? await this.hookLink(pid, typeof token === "string" ? token : undefined) : null;
    if (!l) throw new DomainError("unauthorized", "웹훅 비밀 토큰이 올바르지 않습니다");
    const event = String(headers["x-gitlab-event"] ?? "");
    const delivery = headers["idempotency-key"] ?? headers["x-gitlab-event-uuid"];
    if (typeof delivery === "string" && delivery) {
      const fresh = await this.db.insert(webhookDeliveries).values({ deliveryId: `gitlab:${delivery}`, event }).onConflictDoNothing().returning();
      if (!fresh.length) return { handled: "duplicate" };
    }
    // 이름·기본 브랜치가 바뀌었으면 따라간다
    const set: Partial<Link> = { lastWebhookAt: new Date() };
    if (typeof b.project?.path_with_namespace === "string" && b.project.path_with_namespace !== l.fullName) set.fullName = b.project.path_with_namespace;
    if (typeof b.project?.default_branch === "string" && b.project.default_branch && b.project.default_branch !== l.defaultBranch) set.defaultBranch = b.project.default_branch;
    if (typeof b.project?.web_url === "string" && b.project.web_url.startsWith(l.baseUrl)) set.webUrl = b.project.web_url;
    await this.db.update(gitlabLinks).set(set).where(eq(gitlabLinks.projectId, l.projectId));

    switch (b.object_kind) {
      case "merge_request":
        return this.onMergeRequest(l, b);
      case "push":
        return this.sync.push(l, { ref: b.ref, deleted: typeof b.after === "string" && ZERO.test(b.after), commits: b.commits ?? [] });
      default:
        return { handled: "ignored" };
    }
  }

  /** GitLab MR 이벤트를 GitHub PR 모양으로 바꿔 같은 처리에 넣는다 */
  private onMergeRequest(l: Link, b: Record<string, any>) {
    const a = b.object_attributes ?? {};
    const draft = !!(a.draft ?? a.work_in_progress);
    const merged = a.action === "merge" || a.state === "merged";
    const action =
      a.action === "open" ? "opened"
      : a.action === "reopen" ? "reopened"
      : a.action === "merge" || a.action === "close" ? "closed"
      : a.action === "update" && b.changes?.draft?.previous === true && !draft ? "ready_for_review"
      : "ignored";
    return this.sync.pullRequest(l, { action, pull_request: this.prOf(a, draft, merged) });
  }

  private prOf(
    a: { iid?: number; web_url?: string; url?: string; title?: string; merge_commit_sha?: string | null; squash_commit_sha?: string | null; created_at?: string; source_branch?: string },
    draft: boolean,
    merged: boolean,
  ) {
    const created = typeof a.created_at === "string" ? new Date(a.created_at.replace(" UTC", "Z").replace(" ", "T")).toISOString() : undefined;
    return {
      number: a.iid,
      html_url: a.web_url ?? a.url,
      title: a.title,
      draft,
      merged,
      merge_commit_sha: a.merge_commit_sha ?? a.squash_commit_sha ?? null,
      created_at: created,
      head: { ref: a.source_branch },
    };
  }

  /** 웹훅이 한 번도 오지 않은 연결은 GitLab 을 직접 확인해 티켓 상태를 맞춘다 (GitHub 과 같은 규칙) */
  async pollWithoutWebhooks(opts: { force?: boolean } = {}) {
    const rows = await this.db.select().from(gitlabLinks);
    const moved: unknown[] = [];
    let checked = 0;
    for (const l of rows) {
      if (l.lastWebhookAt && !opts.force) continue;
      const open = await this.db
        .select()
        .from(tickets)
        .where(and(eq(tickets.projectId, l.projectId), isNotNull(tickets.branch), inArray(tickets.status, ["assigned", "in_progress", "review"])));
      if (!open.length) continue;
      const gl = gitlabClientOf(l);
      for (const t of open) {
        checked++;
        try {
          const [mr] = await gl.mergeRequestsForBranch(l.glProjectId, t.branch!);
          let r: unknown = null;
          if (mr) {
            const draft = !!(mr.draft ?? mr.work_in_progress);
            const pr = (merged: boolean) => ({ ...this.prOf({ ...mr, source_branch: t.branch! }, draft, merged), head: { ref: t.branch } });
            if (mr.state === "merged") r = await this.sync.pullRequest(l, { action: "closed", pull_request: pr(true) });
            else if (mr.state === "closed") {
              if (t.status === "review" && t.prNumber === mr.iid) r = await this.sync.pullRequest(l, { action: "closed", pull_request: pr(false) });
            } else if (!draft && t.prNumber !== mr.iid) r = await this.sync.pullRequest(l, { action: "opened", pull_request: pr(false) });
          }
          if (!r && !mr && t.status === "assigned") {
            const c = await gl.compare(l.glProjectId, l.defaultBranch, t.branch!);
            if (c.aheadBy > 0) r = await this.sync.push(l, { ref: `refs/heads/${t.branch}`, commits: Array.from({ length: c.aheadBy }, () => ({})) });
          }
          if (r) moved.push(r);
        } catch (e) {
          if (!(e instanceof GitlabError)) throw e;
          /* 이 티켓은 다음에 다시 본다 (브랜치를 지웠거나 GitLab 에 닿지 않음) */
        }
      }
    }
    return { checked, moved };
  }
}
