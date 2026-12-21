/**
 * Azure DevOps 연동 (dev.azure.com · 사내 Azure DevOps Server).
 * - 연결: 팀장이 조직 주소, 프로젝트/저장소, 개인 액세스 토큰(PAT)을 넣는다. 토큰은 봉인해 둔다.
 * - 서비스 훅: 연결할 때 push·PR 만듦·PR 바뀜 구독을 만들고(비밀 헤더 확인), 닿지 않는 PC 면 1분마다 직접 확인한다.
 * - 기본 브랜치 보호: 브랜치 정책 (최소 승인자 수, 0명이면 병합 방식 정책으로 PR 만 받기) + azure-pipelines.yml 이 있으면 PR 검사(빌드 유효성 검사).
 * - clone: Azure DevOps 는 읽기 전용 토큰을 만들 수 없어, 각자 PC 의 Git 자격 증명(Git Credential Manager)으로 받는다.
 * 브랜치·제출 커밋·비교·키트 PR 은 repo/host.ts 를 거쳐 GitHub 과 같은 코드로 돈다.
 */
import { randomBytes, timingSafeEqual } from "node:crypto";
import { and, eq, inArray, isNotNull } from "drizzle-orm";
import { z } from "zod";
import type { Db } from "../db/client.js";
import { azureLinks, bitbucketLinks, gitlabLinks, repoLinks, tickets, webhookDeliveries } from "../db/schema.js";
import { open, seal } from "../deploy/secrets.js";
import { AzureClient, AzureError, type AzPolicy, type AzPull, branchOf, normalizeAzureUrl, repoRef } from "../repo/azure-client.js";
import { HostError } from "../repo/errors.js";
import { azureClientOf } from "../repo/host.js";
import { type Actor, require } from "./access.js";
import { conflict, DomainError, invalid, notFound } from "./errors.js";
import { type Protection, wrap } from "./github.service.js";
import { TicketSync } from "./ticket-sync.js";

export const LinkAzure = z.object({
  baseUrl: z.string().trim().min(1, "Azure DevOps 조직 주소를 넣으세요").max(300),
  /** 프로젝트/저장소, 저장소 주소, 또는 저장소 이름 */
  repo: z.string().trim().min(1, "저장소를 넣으세요").max(400),
  token: z.string().trim().min(20, "개인 액세스 토큰을 넣으세요").max(500),
});

type Link = typeof azureLinks.$inferSelect;
const ZERO = /^0+$/;
/** 정책 종류 (표시 이름). 최소 승인자 수는 ID 가 문서에 나와 있어 이름을 못 찾으면 그 ID 를 쓴다 */
const MIN_REVIEWERS = { name: "Minimum number of reviewers", id: "fa4e907d-c16b-4a4c-9dfa-4906e5d171dd" };
const MERGE_STRATEGY = "Require a merge strategy";
const BUILD = "Build";
/** 키트가 넣는 검사 파이프라인 파일과, 등록할 파이프라인 이름 */
export const AZURE_PIPELINE_FILE = "azure-pipelines.yml";
export const PIPELINE_FOLDER = "\\Control Plane";
const EVENTS = ["git.push", "git.pullrequest.created", "git.pullrequest.updated"] as const;

/** 작업 폴더 이름에도 쓰므로 영문·숫자·._- 만 남긴다 */
const slug = (s: string) => s.replace(/[^A-Za-z0-9._-]+/g, "-").replace(/^[-.]+|-+$/g, "") || "repo";

export class AzureService {
  private readonly sync: TicketSync;
  constructor(
    private readonly db: Db,
    /** 서비스 훅을 받을 이 서버의 공개 주소 */
    private readonly publicUrl: string,
  ) {
    this.sync = new TicketSync(db, "azure");
  }

  private async row(projectId: string) {
    const [l] = await this.db.select().from(azureLinks).where(eq(azureLinks.projectId, projectId));
    return l ?? null;
  }

  private async linkOf(actor: Actor) {
    const l = await this.row(actor.projectId);
    if (!l) throw notFound("이 프로젝트에 연결된 Azure DevOps 저장소가 없습니다");
    return l;
  }

  private view(l: Link) {
    return {
      baseUrl: l.baseUrl,
      project: l.adoProject,
      repo: l.repoName,
      fullName: l.fullName,
      webUrl: l.webUrl,
      defaultBranch: l.defaultBranch,
      protected: l.policyIds.length > 0,
      webhook: l.hookIds.length > 0,
      lastWebhookAt: l.lastWebhookAt,
    };
  }

  async status(actor: Actor) {
    const l = await this.row(actor.projectId);
    return { link: l ? this.view(l) : null };
  }

  private async dropHooks(l: Link) {
    const az = azureClientOf(l);
    for (const id of l.hookIds) await az.deleteHook(id).catch(() => undefined);
  }

  /** 저장소를 연결한다 (다시 부르면 토큰·저장소를 바꾼다) */
  async link(actor: Actor, input: z.infer<typeof LinkAzure>) {
    require(actor, "repo.manage");
    const [gh] = await this.db.select({ p: repoLinks.projectId }).from(repoLinks).where(eq(repoLinks.projectId, actor.projectId));
    const [gl] = await this.db.select({ p: gitlabLinks.projectId }).from(gitlabLinks).where(eq(gitlabLinks.projectId, actor.projectId));
    const [bb] = await this.db.select({ p: bitbucketLinks.projectId }).from(bitbucketLinks).where(eq(bitbucketLinks.projectId, actor.projectId));
    if (gh || gl || bb) throw conflict(`이 프로젝트에는 이미 ${gh ? "GitHub" : gl ? "GitLab" : "Bitbucket"} 저장소가 연결되어 있습니다. 한 프로젝트에는 저장소 하나만 연결합니다`);
    let baseUrl: string;
    let ref: { project: string; repo: string };
    try {
      baseUrl = normalizeAzureUrl(input.baseUrl);
      ref = repoRef(baseUrl, input.repo);
    } catch (e) {
      throw invalid((e as Error).message);
    }
    const az = new AzureClient(baseUrl, input.token);
    let r;
    try {
      r = await az.repository(ref.project, ref.repo);
    } catch (e) {
      if (e instanceof HostError && e.status === 404) throw notFound("Azure DevOps 에서 저장소를 찾을 수 없습니다. 프로젝트/저장소 이름과, 토큰이 그 조직에 접근할 수 있는지 확인하세요");
      if (e instanceof HostError && e.status === 401) throw invalid("Azure DevOps 가 토큰을 받지 않습니다. 만료되었거나 다른 조직의 토큰입니다");
      wrap(e);
    }
    if (!r.defaultBranch) throw invalid("빈 저장소입니다. Azure DevOps 에서 첫 커밋을 올린 뒤 다시 연결하세요");
    const [taken] = await this.db
      .select({ projectId: azureLinks.projectId })
      .from(azureLinks)
      .where(and(eq(azureLinks.baseUrl, baseUrl), eq(azureLinks.repoId, r.id)));
    if (taken && taken.projectId !== actor.projectId) throw conflict("이 저장소는 이미 다른 프로젝트에 연결되어 있습니다");

    const prev = await this.row(actor.projectId);
    if (prev) await this.dropHooks(prev);

    // 서비스 훅: 만들지 못하면(내 PC 주소라 닿지 않음, 권한 없음) 1분마다 직접 확인한다
    const secret = randomBytes(24).toString("base64url");
    const hookIds: string[] = [];
    let hookNote: string | null = null;
    try {
      for (const ev of EVENTS) hookIds.push((await az.createHook(r.project.id, r.id, ev, `${this.publicUrl}/azure/webhook`, secret)).id);
    } catch (e) {
      for (const id of hookIds.splice(0)) await az.deleteHook(id).catch(() => undefined);
      hookNote =
        e instanceof HostError && (e.status === 401 || e.status === 403)
          ? "서비스 훅을 만들 권한이 없어(프로젝트 관리자 필요) 1분마다 Azure DevOps 를 직접 확인합니다"
          : `서비스 훅을 만들지 못했습니다 (${(e as Error).message}). 1분마다 Azure DevOps 를 직접 확인합니다`;
    }
    const sameRepo = prev && prev.baseUrl === baseUrl && prev.repoId === r.id;
    const values = {
      projectId: actor.projectId,
      orgId: actor.orgId,
      baseUrl,
      tokenSealed: seal(input.token),
      adoProjectId: r.project.id,
      adoProject: r.project.name,
      repoId: r.id,
      repoName: r.name,
      fullName: `${slug(r.project.name)}/${slug(r.name)}`,
      webUrl: r.webUrl,
      cloneUrl: r.remoteUrl,
      defaultBranch: branchOf(r.defaultBranch),
      hookIds,
      hookSecretSealed: hookIds.length ? seal(secret) : null,
      policyIds: sameRepo ? prev.policyIds : [],
      lastWebhookAt: null,
      linkedBy: actor.userId,
      // 연결 시각은 "연결 전에 열린 PR"을 거를 때 쓴다. 다른 저장소로 바꿀 때만 새로 잡는다
      createdAt: sameRepo ? prev.createdAt : new Date(),
    };
    const [row] = await this.db
      .insert(azureLinks)
      .values(values)
      .onConflictDoUpdate({ target: azureLinks.projectId, set: values })
      .returning();
    return { link: this.view(row!), note: hookNote };
  }

  async unlink(actor: Actor) {
    require(actor, "repo.manage");
    const l = await this.linkOf(actor);
    await this.dropHooks(l);
    await this.db.delete(azureLinks).where(eq(azureLinks.projectId, actor.projectId));
    return { ok: true };
  }

  // ───────────── 기본 브랜치 보호 (브랜치 정책) ─────────────

  private scope(l: Link) {
    return [{ repositoryId: l.repoId, refName: `refs/heads/${l.defaultBranch}`, matchKind: "exact" }];
  }

  async protection(actor: Actor): Promise<(Protection & { checks: boolean }) | null> {
    require(actor, "repo.manage");
    const l = await this.linkOf(actor);
    if (!l.policyIds.length) return null;
    const az = azureClientOf(l);
    try {
      const mine = (await Promise.all(l.policyIds.map((id) => az.policy(l.adoProjectId, id)))).filter((p): p is AzPolicy => !!p && p.isEnabled);
      if (!mine.length) return null;
      const reviewers = mine.find((p) => typeof p.settings.minimumApproverCount === "number");
      return {
        approvals: reviewers?.settings.minimumApproverCount ?? 0,
        bypass: { admins: false, actions: false, deployKeys: false, users: [] },
        checks: mine.some((p) => typeof p.settings.buildDefinitionId === "number"),
      };
    } catch (e) {
      wrap(e);
    }
  }

  /**
   * 기본 브랜치에 필수 정책을 건다. 필수 정책이 있는 브랜치는 PR 로만 바꿀 수 있다 (Azure DevOps 규칙).
   * 승인 수가 0 이면 "병합 방식" 정책(모든 방식 허용)으로 PR 만 받게 한다.
   * azure-pipelines.yml 이 있으면 파이프라인을 등록하고 PR 마다 돌게(빌드 유효성 검사) 한다.
   */
  async protect(actor: Actor, input: Protection) {
    require(actor, "repo.manage");
    if (input.bypass.admins || input.bypass.actions || input.bypass.deployKeys || input.bypass.users.length) {
      throw invalid("Azure DevOps 에서는 예외를 여기서 고를 수 없습니다. 저장소 보안의 'Bypass policies when pushing' 권한으로 직접 주세요");
    }
    const l = await this.linkOf(actor);
    const az = azureClientOf(l);
    const p = l.adoProjectId;
    const notes: string[] = [];
    const ids: number[] = [];
    try {
      const types = await az.policyTypes(p);
      const scope = this.scope(l);
      const make = async (type: string, settings: Record<string, unknown>) => ids.push((await az.createPolicy(p, { isEnabled: true, isBlocking: true, type: { id: type }, settings: { ...settings, scope } })).id);
      if (input.approvals > 0) {
        await make(types.get(MIN_REVIEWERS.name) ?? MIN_REVIEWERS.id, {
          minimumApproverCount: input.approvals,
          creatorVoteCounts: false,
          allowDownvotes: false,
          resetOnSourcePush: false,
        });
      } else {
        const t = types.get(MERGE_STRATEGY);
        if (!t) throw invalid("이 Azure DevOps 에서 '병합 방식' 정책을 찾지 못했습니다. 승인 수를 1명 이상으로 고르세요");
        await make(t, { allowNoFastForward: true, allowSquash: true, allowRebase: true, allowRebaseMerge: true });
      }
      // PR 검사: 키트 파이프라인 파일이 기본 브랜치에 있으면
      const yml = await az.fileAt(p, l.repoId, AZURE_PIPELINE_FILE, l.defaultBranch);
      const build = types.get(BUILD);
      if (yml === null) notes.push(`${AZURE_PIPELINE_FILE} 이 없어 PR 검사는 걸지 않았습니다. 키트를 넣고 머지한 뒤 다시 적용하면 걸립니다`);
      else if (!build) notes.push("이 Azure DevOps 에서 빌드 유효성 검사 정책을 찾지 못해 PR 검사는 걸지 않았습니다");
      else {
        const name = `${l.repoName} - Control Plane 검사`;
        const found = (await az.pipelines(p)).find((x) => x.name === name);
        const def = found ?? (await az.createPipeline(p, { name, folder: PIPELINE_FOLDER, path: `/${AZURE_PIPELINE_FILE}`, repoId: l.repoId, repoName: l.repoName }));
        await make(build, { buildDefinitionId: def.id, displayName: "Control Plane 검사", queueOnSourceUpdateOnly: true, manualQueueOnly: false, validDuration: 720 });
      }
    } catch (e) {
      // 반쯤 만든 정책은 지운다
      for (const id of ids) await az.deletePolicy(p, id).catch(() => undefined);
      if (e instanceof DomainError) throw e;
      wrap(e);
    }
    // 예전에 만든 정책은 새것을 다 만든 뒤 지운다 (그 사이에 보호가 빠지지 않게)
    for (const id of l.policyIds) await az.deletePolicy(p, id).catch(() => undefined);
    const created = !l.policyIds.length;
    await this.db.update(azureLinks).set({ policyIds: ids }).where(eq(azureLinks.projectId, actor.projectId));
    return { protected: true, created, settings: input, note: notes.join(". ") || null };
  }

  // ───────────── clone ─────────────

  /**
   * Azure DevOps 는 저장소 읽기만 되는 짧은 토큰을 만들 수 없다. 연결 토큰(쓰기 권한)을 PC 에 내려보내지 않고,
   * 토큰 없이 clone 주소만 준다 → git 이 각자 PC 의 자격 증명(Git Credential Manager 로그인)으로 받는다.
   */
  async readTokenIfLinked(actor: Actor) {
    const l = await this.row(actor.projectId);
    if (!l) return null;
    return {
      token: null,
      expiresAt: null,
      cloneUrl: l.cloneUrl,
      fullName: l.fullName,
      note: "Azure DevOps 저장소는 이 PC 의 Git 로그인으로 받습니다. 처음이면 터미널에서 git clone 으로 한 번 로그인하세요",
    };
  }

  // ───────────── 서비스 훅 ─────────────

  /** 비밀이 맞는 연결을 찾는다 (같은 저장소 ID 가 여러 서버에 있을 수 있어 비밀로 가린다) */
  private async hookLink(repoId: string, token: string | undefined) {
    if (!token) return null;
    const rows = await this.db.select().from(azureLinks).where(eq(azureLinks.repoId, repoId));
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
    const res = (b.resource ?? {}) as Record<string, any>;
    const repoId = String(res.repository?.id ?? "");
    const token = headers["x-cp-token"];
    const l = repoId ? await this.hookLink(repoId, typeof token === "string" ? token : undefined) : null;
    if (!l) throw new DomainError("unauthorized", "서비스 훅 비밀이 올바르지 않습니다");
    const event = String(b.eventType ?? "");
    if (typeof b.id === "string" && b.id) {
      const fresh = await this.db.insert(webhookDeliveries).values({ deliveryId: `azure:${b.id}`, event }).onConflictDoNothing().returning();
      if (!fresh.length) return { handled: "duplicate" };
    }
    // 기본 브랜치가 바뀌었으면 따라간다
    const set: Partial<Link> = { lastWebhookAt: new Date() };
    if (typeof res.repository?.defaultBranch === "string" && res.repository.defaultBranch) {
      const d = branchOf(res.repository.defaultBranch);
      if (d !== l.defaultBranch) set.defaultBranch = d;
    }
    await this.db.update(azureLinks).set(set).where(eq(azureLinks.projectId, l.projectId));

    if (event === "git.push") {
      const results: unknown[] = [];
      for (const u of (res.refUpdates ?? []) as { name?: string; newObjectId?: string }[]) {
        results.push(await this.sync.push(l, { ref: u.name, deleted: typeof u.newObjectId === "string" && ZERO.test(u.newObjectId), commits: res.commits ?? [] }));
      }
      return results.length === 1 ? results[0] : { handled: "push", results };
    }
    if (event === "git.pullrequest.created" || event === "git.pullrequest.updated") return this.onPull(l, res as AzPull, event.endsWith("created"));
    return { handled: "ignored" };
  }

  /** Azure DevOps PR 을 GitHub PR 모양으로 바꿔 같은 처리에 넣는다 */
  private async onPull(l: Link, p: AzPull, created: boolean) {
    const pr = this.prOf(l, p);
    if (p.status === "completed") return this.sync.pullRequest(l, { action: "closed", pull_request: { ...pr, merged: true } });
    if (p.status === "abandoned") return this.sync.pullRequest(l, { action: "closed", pull_request: pr });
    if (p.status !== "active") return { handled: "ignored" };
    if (created) return this.sync.pullRequest(l, { action: "opened", pull_request: pr });
    // 바뀜(투표·push 등)은 자주 온다: draft 를 풀었거나 다시 열린 PR 일 때만 넘긴다
    if (p.isDraft || (await this.alreadyReview(l, p))) return { handled: "ignored" };
    return this.sync.pullRequest(l, { action: "ready_for_review", pull_request: pr });
  }

  private async alreadyReview(l: Link, p: AzPull) {
    const [t] = await this.db
      .select({ status: tickets.status, prNumber: tickets.prNumber })
      .from(tickets)
      .where(and(eq(tickets.projectId, l.projectId), eq(tickets.branch, branchOf(p.sourceRefName))));
    return !!t && t.prNumber === p.pullRequestId && t.status !== "in_progress" && t.status !== "assigned";
  }

  private prOf(l: Link, p: AzPull) {
    return {
      number: p.pullRequestId,
      html_url: `${l.webUrl}/pullrequest/${p.pullRequestId}`,
      title: p.title,
      draft: !!p.isDraft,
      merged: false,
      merge_commit_sha: p.lastMergeCommit?.commitId ?? null,
      created_at: p.creationDate,
      head: { ref: branchOf(p.sourceRefName ?? "") },
    };
  }

  /** 서비스 훅이 한 번도 오지 않은 연결은 Azure DevOps 를 직접 확인해 티켓 상태를 맞춘다 (GitHub·GitLab 과 같은 규칙) */
  async pollWithoutWebhooks(opts: { force?: boolean } = {}) {
    const rows = await this.db.select().from(azureLinks);
    const moved: unknown[] = [];
    let checked = 0;
    for (const l of rows) {
      if (l.lastWebhookAt && !opts.force) continue;
      const open = await this.db
        .select()
        .from(tickets)
        .where(and(eq(tickets.projectId, l.projectId), isNotNull(tickets.branch), inArray(tickets.status, ["assigned", "in_progress", "review"])));
      if (!open.length) continue;
      const az = azureClientOf(l);
      for (const t of open) {
        checked++;
        try {
          const [p] = await az.pulls(l.adoProjectId, l.repoId, { source: t.branch!, status: "all" });
          let r: unknown = null;
          if (p) {
            const pr = { ...this.prOf(l, p), head: { ref: t.branch } };
            if (p.status === "completed") r = await this.sync.pullRequest(l, { action: "closed", pull_request: { ...pr, merged: true } });
            else if (p.status === "abandoned") {
              if (t.status === "review" && t.prNumber === p.pullRequestId) r = await this.sync.pullRequest(l, { action: "closed", pull_request: pr });
            } else if (p.status === "active" && !p.isDraft && t.prNumber !== p.pullRequestId) r = await this.sync.pullRequest(l, { action: "opened", pull_request: pr });
          }
          if (!r && !p && t.status === "assigned") {
            const c = await az.compare(l.adoProjectId, l.repoId, l.defaultBranch, t.branch!);
            if (c.aheadBy > 0) r = await this.sync.push(l, { ref: `refs/heads/${t.branch}`, commits: Array.from({ length: c.aheadBy }, () => ({})) });
          }
          if (r) moved.push(r);
        } catch (e) {
          if (!(e instanceof AzureError)) throw e;
          /* 이 티켓은 다음에 다시 본다 (브랜치를 지웠거나 Azure DevOps 에 닿지 않음) */
        }
      }
    }
    return { checked, moved };
  }
}
