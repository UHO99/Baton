/**
 * Bitbucket Cloud 연동 (bitbucket.org).
 * - 연결: 팀장이 워크스페이스/저장소와 토큰(저장소·워크스페이스 액세스 토큰, 또는 Atlassian API 토큰 + 이메일)을 넣는다. 토큰은 봉인해 둔다.
 * - 웹훅: 연결할 때 push·PR 이벤트 웹훅을 만들고(비밀로 HMAC 서명 확인), 닿지 않는 PC 면 1분마다 직접 확인한다.
 * - 기본 브랜치 보호: 브랜치 제한 (직접 push·강제 push·삭제 금지, 승인 수, bitbucket-pipelines.yml 이 있으면 빌드 통과).
 * - clone: Bitbucket 은 읽기 전용 토큰을 API 로 만들 수 없어, 각자 PC 의 Git 로그인으로 받는다.
 * 브랜치·제출 커밋·비교·키트 PR 은 repo/host.ts 를 거쳐 GitHub 과 같은 코드로 돈다.
 */
import { createHmac, randomBytes, timingSafeEqual } from "node:crypto";
import { and, eq, inArray, isNotNull } from "drizzle-orm";
import { z } from "zod";
import type { Db } from "../db/client.js";
import { azureLinks, bitbucketLinks, gitlabLinks, repoLinks, tickets, webhookDeliveries } from "../db/schema.js";
import { open, seal } from "../deploy/secrets.js";
import { BitbucketClient, BitbucketError, type BbPull, type BbRestriction, bbRepoRef } from "../repo/bitbucket-client.js";
import { HostError } from "../repo/errors.js";
import { bitbucketClientOf } from "../repo/host.js";
import { type Actor, require } from "./access.js";
import { conflict, DomainError, invalid, notFound } from "./errors.js";
import { type Protection, wrap } from "./github.service.js";
import { TicketSync } from "./ticket-sync.js";

export const LinkBitbucket = z.object({
  /** 워크스페이스/저장소 또는 저장소 주소 */
  repo: z.string().trim().min(1, "저장소를 넣으세요").max(400),
  token: z.string().trim().min(20, "토큰을 넣으세요").max(1000),
  /** Atlassian API 토큰이면 그 계정 이메일. 액세스 토큰이면 비운다 */
  email: z
    .string()
    .trim()
    .max(200)
    .refine((v) => v === "" || /^[^@\s]+@[^@\s]+$/.test(v), "이메일이 올바르지 않습니다")
    .optional(),
});

type Link = typeof bitbucketLinks.$inferSelect;
/** 키트가 넣는 검사 파일 */
export const BITBUCKET_PIPELINE_FILE = "bitbucket-pipelines.yml";
export const BB_EVENTS = ["repo:push", "pullrequest:created", "pullrequest:updated", "pullrequest:fulfilled", "pullrequest:rejected"] as const;
/** 우리가 거는 제한 종류 */
const KINDS = ["push", "force", "delete", "require_approvals_to_merge", "require_passing_builds_to_merge"] as const;

export class BitbucketService {
  private readonly sync: TicketSync;
  constructor(
    private readonly db: Db,
    /** 웹훅을 받을 이 서버의 공개 주소 */
    private readonly publicUrl: string,
  ) {
    this.sync = new TicketSync(db, "bitbucket");
  }

  private async row(projectId: string) {
    const [l] = await this.db.select().from(bitbucketLinks).where(eq(bitbucketLinks.projectId, projectId));
    return l ?? null;
  }

  private async linkOf(actor: Actor) {
    const l = await this.row(actor.projectId);
    if (!l) throw notFound("이 프로젝트에 연결된 Bitbucket 저장소가 없습니다");
    return l;
  }

  private view(l: Link) {
    return {
      fullName: l.fullName,
      webUrl: l.webUrl,
      defaultBranch: l.defaultBranch,
      tokenKind: l.emailSealed ? ("api" as const) : ("access" as const),
      protected: l.restrictionIds.length > 0,
      webhook: !!l.hookUuid,
      lastWebhookAt: l.lastWebhookAt,
    };
  }

  async status(actor: Actor) {
    const l = await this.row(actor.projectId);
    return { link: l ? this.view(l) : null };
  }

  private async dropHook(l: Link) {
    if (l.hookUuid) await bitbucketClientOf(l).deleteHook(l.workspace, l.repoSlug, l.hookUuid).catch(() => undefined);
  }

  /** 저장소를 연결한다 (다시 부르면 토큰·저장소를 바꾼다) */
  async link(actor: Actor, input: z.infer<typeof LinkBitbucket>) {
    require(actor, "repo.manage");
    const [gh] = await this.db.select({ p: repoLinks.projectId }).from(repoLinks).where(eq(repoLinks.projectId, actor.projectId));
    const [gl] = await this.db.select({ p: gitlabLinks.projectId }).from(gitlabLinks).where(eq(gitlabLinks.projectId, actor.projectId));
    const [az] = await this.db.select({ p: azureLinks.projectId }).from(azureLinks).where(eq(azureLinks.projectId, actor.projectId));
    if (gh || gl || az) throw conflict(`이 프로젝트에는 이미 ${gh ? "GitHub" : gl ? "GitLab" : "Azure DevOps"} 저장소가 연결되어 있습니다. 한 프로젝트에는 저장소 하나만 연결합니다`);
    let ref: { workspace: string; slug: string };
    try {
      ref = bbRepoRef(input.repo);
    } catch (e) {
      throw invalid((e as Error).message);
    }
    const email = input.email || null;
    const bb = new BitbucketClient(input.token, email);
    let r;
    try {
      r = await bb.repository(ref.workspace, ref.slug);
    } catch (e) {
      if (e instanceof HostError && e.status === 404) throw notFound("Bitbucket 에서 저장소를 찾을 수 없습니다. 워크스페이스/저장소 이름과, 토큰이 그 저장소에 접근할 수 있는지 확인하세요");
      if (e instanceof HostError && e.status === 401)
        throw invalid(`Bitbucket 이 토큰을 받지 않습니다. ${email ? "Atlassian API 토큰과 그 계정 이메일이 맞는지" : "만료되지 않았는지, Atlassian API 토큰이면 이메일도 넣었는지"} 확인하세요`);
      wrap(e);
    }
    if (!r.mainbranch?.name) throw invalid("빈 저장소입니다. Bitbucket 에서 첫 커밋을 올린 뒤 다시 연결하세요");
    const [taken] = await this.db.select({ projectId: bitbucketLinks.projectId }).from(bitbucketLinks).where(eq(bitbucketLinks.repoUuid, r.uuid));
    if (taken && taken.projectId !== actor.projectId) throw conflict("이 저장소는 이미 다른 프로젝트에 연결되어 있습니다");

    const prev = await this.row(actor.projectId);
    if (prev) await this.dropHook(prev);
    const [workspace, slug] = r.full_name.split("/") as [string, string];

    // 웹훅: 만들지 못하면(내 PC 주소라 닿지 않음, 권한 없음) 1분마다 직접 확인한다
    const secret = randomBytes(24).toString("base64url");
    let hookUuid: string | null = null;
    let hookNote: string | null = null;
    try {
      hookUuid = (await bb.createHook(workspace, slug, `${this.publicUrl}/bitbucket/webhook`, secret, BB_EVENTS)).uuid;
    } catch (e) {
      hookNote =
        e instanceof HostError && (e.status === 401 || e.status === 403)
          ? "웹훅을 만들 권한이 없어(토큰에 웹훅 권한, 저장소 관리자 필요) 1분마다 Bitbucket 을 직접 확인합니다"
          : `웹훅을 만들지 못했습니다 (${(e as Error).message}). 1분마다 Bitbucket 을 직접 확인합니다`;
    }
    const https = r.links.clone?.find((c) => c.name === "https")?.href ?? `https://bitbucket.org/${r.full_name}.git`;
    const sameRepo = prev && prev.repoUuid === r.uuid;
    const values = {
      projectId: actor.projectId,
      orgId: actor.orgId,
      tokenSealed: seal(input.token),
      emailSealed: email ? seal(email) : null,
      workspace,
      repoSlug: slug,
      repoUuid: r.uuid,
      fullName: r.full_name,
      webUrl: r.links.html.href.replace(/\/+$/, ""),
      // 주소 안의 사용자 이름은 뺀다 (각자 PC 의 Git 로그인으로 받는다)
      cloneUrl: https.replace(/\/\/[^@/]+@/, "//"),
      defaultBranch: r.mainbranch.name,
      hookUuid,
      hookSecretSealed: hookUuid ? seal(secret) : null,
      restrictionIds: sameRepo ? prev.restrictionIds : [],
      lastWebhookAt: null,
      linkedBy: actor.userId,
      // 연결 시각은 "연결 전에 열린 PR"을 거를 때 쓴다. 다른 저장소로 바꿀 때만 새로 잡는다
      createdAt: sameRepo ? prev.createdAt : new Date(),
    };
    const [row] = await this.db
      .insert(bitbucketLinks)
      .values(values)
      .onConflictDoUpdate({ target: bitbucketLinks.projectId, set: values })
      .returning();
    return { link: this.view(row!), note: hookNote };
  }

  async unlink(actor: Actor) {
    require(actor, "repo.manage");
    const l = await this.linkOf(actor);
    await this.dropHook(l);
    await this.db.delete(bitbucketLinks).where(eq(bitbucketLinks.projectId, actor.projectId));
    return { ok: true };
  }

  // ───────────── 기본 브랜치 보호 (브랜치 제한) ─────────────

  async protection(actor: Actor): Promise<(Protection & { checks: boolean }) | null> {
    require(actor, "repo.manage");
    const l = await this.linkOf(actor);
    if (!l.restrictionIds.length) return null;
    try {
      const mine = (await bitbucketClientOf(l).restrictions(l.workspace, l.repoSlug)).filter((x) => l.restrictionIds.includes(x.id));
      if (!mine.length) return null;
      return {
        approvals: mine.find((x) => x.kind === "require_approvals_to_merge")?.value ?? 0,
        bypass: { admins: false, actions: false, deployKeys: false, users: [] },
        checks: mine.some((x) => x.kind === "require_passing_builds_to_merge"),
      };
    } catch (e) {
      wrap(e);
    }
  }

  /**
   * 기본 브랜치에 제한을 건다: 직접 push·강제 push·삭제 금지(PR 로만), 승인 수, 키트 파일이 있으면 빌드 통과.
   * 같은 종류·같은 브랜치의 제한은 하나만 둘 수 있어, 있으면 고치고 없으면 만든다. 남이 만든 push 제한의 예외 사용자·그룹은 그대로 둔다.
   * 승인·빌드 조건을 머지 때 강제하는 것은 Bitbucket Premium 이다 (Standard 는 경고만).
   */
  async protect(actor: Actor, input: Protection) {
    require(actor, "repo.manage");
    if (input.bypass.admins || input.bypass.actions || input.bypass.deployKeys || input.bypass.users.length) {
      throw invalid("Bitbucket 에서는 예외를 여기서 고를 수 없습니다. 저장소 설정 → 브랜치 제한의 '쓰기 권한'에 사용자·그룹을 직접 더하세요");
    }
    const l = await this.linkOf(actor);
    const bb = bitbucketClientOf(l);
    const ids = [l.workspace, l.repoSlug] as const;
    const notes: string[] = [];
    const made: number[] = [];
    const keep: number[] = [];
    try {
      const yml = await bb.fileAt(...ids, BITBUCKET_PIPELINE_FILE, l.defaultBranch);
      if (yml === null) notes.push(`${BITBUCKET_PIPELINE_FILE} 이 없어 '빌드 통과' 조건은 걸지 않았습니다. 키트를 넣고 머지한 뒤 다시 적용하면 걸립니다`);
      if (input.approvals > 0 || yml !== null) notes.push("승인 수·빌드 통과를 머지 때 막는 것은 Bitbucket Premium 입니다 (Standard 는 경고만 보입니다)");
      const want = new Map<(typeof KINDS)[number], number | null>([
        ["push", null],
        ["force", null],
        ["delete", null],
      ]);
      if (input.approvals > 0) want.set("require_approvals_to_merge", input.approvals);
      if (yml !== null) want.set("require_passing_builds_to_merge", 1);
      const existing = (await bb.restrictions(...ids)).filter((x) => x.branch_match_kind === "glob" && x.pattern === l.defaultBranch);
      for (const [kind, value] of want) {
        const cur = existing.find((x) => x.kind === kind);
        const body: Omit<BbRestriction, "id"> = {
          kind,
          branch_match_kind: "glob",
          pattern: l.defaultBranch,
          ...(value !== null ? { value } : {}),
          ...(kind === "push" ? { users: cur?.users ?? [], groups: cur?.groups ?? [] } : {}),
        };
        if (cur) keep.push((await bb.updateRestriction(...ids, cur.id, body)).id);
        else made.push((await bb.createRestriction(...ids, body)).id);
      }
    } catch (e) {
      // 반쯤 만든 제한은 지운다
      for (const id of made) await bb.deleteRestriction(...ids, id).catch(() => undefined);
      if (e instanceof DomainError) throw e;
      wrap(e);
    }
    const now = [...keep, ...made];
    // 예전에 우리가 걸었지만 이제 필요 없는 것 (승인 0명으로 바꿈 등)
    for (const id of l.restrictionIds) if (!now.includes(id)) await bb.deleteRestriction(...ids, id).catch(() => undefined);
    const created = !l.restrictionIds.length;
    await this.db.update(bitbucketLinks).set({ restrictionIds: now }).where(eq(bitbucketLinks.projectId, actor.projectId));
    return { protected: true, created, settings: input, note: notes.join(". ") || null };
  }

  // ───────────── clone ─────────────

  /** 읽기 전용 토큰을 API 로 만들 수 없어, 연결 토큰을 PC 에 내려보내지 않고 clone 주소만 준다 (각자 PC 의 Git 로그인으로 받는다) */
  async readTokenIfLinked(actor: Actor) {
    const l = await this.row(actor.projectId);
    if (!l) return null;
    return {
      token: null,
      expiresAt: null,
      cloneUrl: l.cloneUrl,
      fullName: l.fullName,
      note: "Bitbucket 저장소는 이 PC 의 Git 로그인으로 받습니다. 처음이면 터미널에서 git clone 으로 한 번 로그인하세요 (Atlassian API 토큰을 비밀번호로)",
    };
  }

  // ───────────── 웹훅 ─────────────

  /** 서명이 맞는 연결을 찾는다. X-Hub-Signature: sha256=<hex> (HMAC, 받은 바이트 그대로) */
  private async hookLink(repoUuid: string, raw: Buffer, signature: string | undefined) {
    if (!signature) return null;
    const got = signature.replace(/^sha256=/, "").trim().toLowerCase();
    const rows = await this.db.select().from(bitbucketLinks).where(eq(bitbucketLinks.repoUuid, repoUuid));
    for (const r of rows) {
      if (!r.hookSecretSealed) continue;
      const want = createHmac("sha256", open(r.hookSecretSealed)).update(raw).digest("hex");
      if (want.length === got.length && timingSafeEqual(Buffer.from(want), Buffer.from(got))) return r;
    }
    return null;
  }

  async webhook(headers: Record<string, string | string[] | undefined>, raw: Buffer | undefined) {
    const h = (k: string) => (typeof headers[k] === "string" ? (headers[k] as string) : undefined);
    let b: Record<string, any> = {};
    try {
      b = raw ? JSON.parse(raw.toString("utf8")) : {};
    } catch {
      /* 서명 확인에서 걸린다 */
    }
    const repoUuid = String(b.repository?.uuid ?? "");
    const l = repoUuid && raw ? await this.hookLink(repoUuid, raw, h("x-hub-signature")) : null;
    if (!l) throw new DomainError("unauthorized", "웹훅 서명이 올바르지 않습니다");
    const event = h("x-event-key") ?? "";
    const delivery = h("x-request-uuid") ?? h("x-hook-uuid-delivery");
    if (delivery) {
      const fresh = await this.db.insert(webhookDeliveries).values({ deliveryId: `bitbucket:${delivery}`, event }).onConflictDoNothing().returning();
      if (!fresh.length) return { handled: "duplicate" };
    }
    await this.db.update(bitbucketLinks).set({ lastWebhookAt: new Date() }).where(eq(bitbucketLinks.projectId, l.projectId));

    if (event === "repo:push") {
      const results: unknown[] = [];
      for (const c of (b.push?.changes ?? []) as { new?: { type?: string; name?: string } | null; old?: { type?: string; name?: string } | null; commits?: unknown[] }[]) {
        const ref = c.new ?? c.old;
        if (ref?.type !== "branch" || !ref.name) continue;
        results.push(await this.sync.push(l, { ref: `refs/heads/${ref.name}`, deleted: !c.new, commits: c.commits ?? [] }));
      }
      return results.length === 1 ? results[0] : { handled: "push", results };
    }
    if (event.startsWith("pullrequest:") && b.pullrequest) return this.onPull(l, b.pullrequest as BbPull, event.slice("pullrequest:".length));
    return { handled: "ignored" };
  }

  /** Bitbucket PR 을 GitHub PR 모양으로 바꿔 같은 처리에 넣는다 */
  private async onPull(l: Link, p: BbPull, action: string) {
    const pr = await this.prOf(l, p);
    if (action === "fulfilled" || p.state === "MERGED") return this.sync.pullRequest(l, { action: "closed", pull_request: { ...pr, merged: true } });
    if (action === "rejected" || p.state === "DECLINED" || p.state === "SUPERSEDED") return this.sync.pullRequest(l, { action: "closed", pull_request: pr });
    if (p.state !== "OPEN") return { handled: "ignored" };
    if (action === "created") return this.sync.pullRequest(l, { action: "opened", pull_request: pr });
    // 바뀜(제목·설명·push 등)은 자주 온다: draft 를 풀었거나 다시 열린 PR 일 때만 넘긴다
    if (p.draft || (await this.alreadyReview(l, p))) return { handled: "ignored" };
    return this.sync.pullRequest(l, { action: "ready_for_review", pull_request: pr });
  }

  private async alreadyReview(l: Link, p: BbPull) {
    const [t] = await this.db
      .select({ status: tickets.status, prNumber: tickets.prNumber })
      .from(tickets)
      .where(and(eq(tickets.projectId, l.projectId), eq(tickets.branch, p.source.branch.name)));
    return !!t && t.prNumber === p.id && t.status !== "in_progress" && t.status !== "assigned";
  }

  private async prOf(l: Link, p: BbPull) {
    // 웹훅의 머지 커밋은 짧은 해시일 수 있다. 배포 연결이 40자 해시로 비교하므로 늘려 둔다
    let merge = p.merge_commit?.hash ?? null;
    if (merge && merge.length < 40) merge = await bitbucketClientOf(l).commitSha(l.workspace, l.repoSlug, merge).catch(() => merge);
    return {
      number: p.id,
      html_url: p.links?.html?.href ?? `${l.webUrl}/pull-requests/${p.id}`,
      title: p.title,
      draft: !!p.draft,
      merged: false,
      merge_commit_sha: merge,
      created_at: p.created_on,
      head: { ref: p.source.branch.name },
    };
  }

  /** 웹훅이 한 번도 오지 않은 연결은 Bitbucket 을 직접 확인해 티켓 상태를 맞춘다 (GitHub·GitLab 과 같은 규칙) */
  async pollWithoutWebhooks(opts: { force?: boolean } = {}) {
    const rows = await this.db.select().from(bitbucketLinks);
    const moved: unknown[] = [];
    let checked = 0;
    for (const l of rows) {
      if (l.lastWebhookAt && !opts.force) continue;
      const open = await this.db
        .select()
        .from(tickets)
        .where(and(eq(tickets.projectId, l.projectId), isNotNull(tickets.branch), inArray(tickets.status, ["assigned", "in_progress", "review"])));
      if (!open.length) continue;
      const bb = bitbucketClientOf(l);
      for (const t of open) {
        checked++;
        try {
          const [p] = await bb.pulls(l.workspace, l.repoSlug, { source: t.branch!, all: true });
          let r: unknown = null;
          if (p) {
            const pr = { ...(await this.prOf(l, p)), head: { ref: t.branch } };
            if (p.state === "MERGED") r = await this.sync.pullRequest(l, { action: "closed", pull_request: { ...pr, merged: true } });
            else if (p.state === "DECLINED" || p.state === "SUPERSEDED") {
              if (t.status === "review" && t.prNumber === p.id) r = await this.sync.pullRequest(l, { action: "closed", pull_request: pr });
            } else if (!p.draft && t.prNumber !== p.id) r = await this.sync.pullRequest(l, { action: "opened", pull_request: pr });
          }
          if (!r && !p && t.status === "assigned") {
            const c = await bb.compare(l.workspace, l.repoSlug, l.defaultBranch, t.branch!);
            if (c.aheadBy > 0) r = await this.sync.push(l, { ref: `refs/heads/${t.branch}`, commits: Array.from({ length: c.aheadBy }, () => ({})) });
          }
          if (r) moved.push(r);
        } catch (e) {
          if (!(e instanceof BitbucketError)) throw e;
          /* 이 티켓은 다음에 다시 본다 (브랜치를 지웠거나 Bitbucket 에 닿지 않음) */
        }
      }
    }
    return { checked, moved };
  }
}
