/**
 * 4단계 GitHub 연동.
 * - 설치: 팀장이 설치를 시작하고, 돌아올 때 "그 사용자가 이 설치에 접근할 수 있는지"를 GitHub에 확인한 뒤 조직에 연결한다.
 *   (설치 번호는 주소창으로 누구나 바꿔 보낼 수 있으므로, 확인 없이 받으면 남의 저장소를 연결할 수 있다)
 * - 저장소 연결, 기본 브랜치 보호(Ruleset), 티켓 draft 브랜치, 읽기 전용 토큰
 * - 웹훅: 서명 검증 + 중복 제거 후 PR·푸시 이벤트로 티켓 상태를 바꾼다.
 */
import { createHash, randomBytes } from "node:crypto";
import { and, eq, gt, inArray, isNotNull, isNull, notInArray, sql } from "drizzle-orm";
import { draftBranchName } from "@cp/shared";
import type { Db } from "../db/client.js";
import { ApprovalsService } from "./approvals.service.js";
import {
  githubInstallations,
  githubInstallStates,
  azureLinks,
  bitbucketLinks,
  gitlabLinks,
  projects,
  repoLinks,
  submissions,
  ticketEvents,
  tickets,
  users,
  webhookDeliveries,
} from "../db/schema.js";
import { ACTIONS_APP_ID, ADMIN_ROLE_ID, type GithubAppClient, GithubError, OUR_RULESET, type RulesetInfo, verifyWebhookSignature } from "../github/app-client.js";
import { HostError } from "../repo/errors.js";
import { hostFor, hostMessage, type RepoHost } from "../repo/host.js";
import { TicketSync } from "./ticket-sync.js";
import { z } from "zod";

/** 기본 브랜치 보호 설정 */
export const ProtectInput = z.object({
  /** PR 승인 수. 0 이면 PR 은 거쳐야 하지만 자기 PR 도 바로 머지할 수 있다 (혼자 쓰는 저장소) */
  approvals: z.number().int().min(0).max(6),
  bypass: z.object({
    /** 저장소 관리자(admin) */
    admins: z.boolean(),
    /** GitHub Actions 워크플로 (GITHUB_TOKEN 으로 main 에 push 하는 릴리스·버전 올리기 등) */
    actions: z.boolean(),
    /** 배포 키 (서버·CI 가 배포 키로 push) */
    deployKeys: z.boolean(),
    /** 사람·봇 계정 GitHub 아이디 */
    users: z.array(z.string().regex(/^[A-Za-z0-9](?:[A-Za-z0-9-]{0,38})(?:\[bot\])?$/, "GitHub 아이디가 올바르지 않습니다")).max(10),
  }),
});
export type Protection = z.infer<typeof ProtectInput>;
export const DEFAULT_PROTECTION: Protection = { approvals: 1, bypass: { admins: false, actions: false, deployKeys: false, users: [] } };
import { type Actor, require } from "./access.js";
import { assertId, conflict, DomainError, forbidden, invalid, notFound } from "./errors.js";

const hash = (v: string) => createHash("sha256").update(v).digest("hex");
/** git 브랜치 이름으로 안전한지 (옵션처럼 보이는 이름, .., //, 숨은 경로, .lock 은 안 된다) */
const isBranchName = (b: string) =>
  b.length <= 200 && /^[A-Za-z0-9][A-Za-z0-9._/-]*$/.test(b) && !b.includes("..") && !b.includes("//") && !b.includes("/.") && !b.endsWith("/") && !b.endsWith(".lock");

function notConfigured(): never {
  throw new DomainError("not_found", "GitHub App이 설정되지 않았습니다. 관리자에게 GITHUB_APP_ID 등 설정을 요청하세요");
}

/** GitHub·GitLab API 오류를 사용자에게 보일 도메인 오류로 바꾼다. */
export function wrap(e: unknown): never {
  if (e instanceof HostError) {
    if (e.status === 403 || e.status === 401) {
      throw forbidden(
        e.host === "GitLab"
          ? `GitLab이 거부했습니다: ${e.message}. 토큰 범위(api)와 역할(Maintainer)을 확인하세요`
          : e.host === "Azure DevOps"
            ? `Azure DevOps가 거부했습니다: ${e.message}. 토큰 범위(Code 읽기·쓰기, Build 읽기·실행)와 권한(프로젝트 관리자)을 확인하세요`
            : e.host === "Bitbucket"
              ? `Bitbucket이 거부했습니다: ${e.message}. 토큰 권한(저장소 쓰기·관리, PR 쓰기)을 확인하세요`
            : `GitHub이 거부했습니다: ${e.message}. App 권한(Contents·Administration)을 확인하세요`,
      );
    }
    if (e.status === 404) throw notFound(`${e.host}에서 찾을 수 없습니다: ${e.message}`);
    throw invalid(hostMessage(e));
  }
  throw e;
}

/**
 * 개발자는 직접 push 하지 않고 제출만 하므로(push 로 "진행 중"이 되지 않는다), draft 브랜치를 만들거나 연결하면 작업을 시작한 것으로 본다.
 * 할당됨일 때만 진행 중으로. 그 밖의 상태(리뷰·보류 등)는 건드리지 않는다
 */
function startWork(status: string): { status?: "in_progress" } {
  return status === "assigned" ? { status: "in_progress" } : {};
}

export class GithubService {
  private readonly sync: TicketSync;
  constructor(
    private readonly db: Db,
    private readonly gh: GithubAppClient | null,
  ) {
    this.sync = new TicketSync(db);
  }

  private client(): GithubAppClient {
    return this.gh ?? notConfigured();
  }

  // ───────────── 설치 ─────────────

  private async newState(actor: Actor, redirect: string): Promise<string> {
    require(actor, "repo.manage");
    this.client();
    const state = randomBytes(32).toString("base64url");
    await this.db.insert(githubInstallStates).values({
      stateHash: hash(state),
      projectId: actor.projectId,
      userId: actor.userId,
      redirect,
      expiresAt: new Date(Date.now() + 30 * 60_000),
    });
    return state;
  }

  /** 팀장이 App 설치를 시작한다. 설치 후 setup 주소로 돌아오면 state로 요청자를 확인한다. */
  async installUrl(actor: Actor, redirect: string): Promise<string> {
    const state = await this.newState(actor, redirect);
    const gh = this.client();
    return `${gh.cfg.webBase}/apps/${gh.cfg.slug}/installations/new?state=${encodeURIComponent(state)}`;
  }

  /**
   * 이미 GitHub에 설치된 App을 이 조직으로 가져온다. (다시 설치하지 않고)
   * App 사용자 인증을 거쳐 돌아오면, 그 사용자가 접근할 수 있는 설치만 후보로 삼는다.
   */
  async connectUrl(actor: Actor, redirect: string): Promise<string> {
    return this.client().authorizeUrl(await this.newState(actor, redirect));
  }

  /** 설치를 조직에 붙인다. 다른 조직 것이면 오류 문구를 돌려준다. */
  private async attach(orgId: string, userId: string, inst: { id: number; account: string }): Promise<string | null> {
    const [existing] = await this.db.select().from(githubInstallations).where(eq(githubInstallations.installationId, inst.id));
    if (existing && existing.orgId !== orgId) return "이 설치는 이미 다른 조직에 연결되어 있습니다";
    if (!existing) {
      await this.db.insert(githubInstallations).values({ installationId: inst.id, orgId, accountLogin: inst.account, createdBy: userId });
    }
    return null;
  }

  /** GitHub 설치 화면(또는 App 사용자 인증)에서 돌아왔을 때. 돌아갈 웹 주소를 돌려준다. */
  async completeInstall(q: { installation_id?: string; state?: string; code?: string }): Promise<string> {
    const gh = this.client();
    if (!q.state) throw invalid("state가 없습니다. 설정 화면에서 설치를 다시 시작하세요");
    const [st] = await this.db
      .update(githubInstallStates)
      .set({ usedAt: new Date() })
      .where(
        and(
          eq(githubInstallStates.stateHash, hash(q.state)),
          isNull(githubInstallStates.usedAt),
          gt(githubInstallStates.expiresAt, new Date()),
        ),
      )
      .returning();
    if (!st) throw invalid("설치 요청이 만료되었거나 이미 처리되었습니다. 설정 화면에서 다시 시작하세요");
    const back = (params: Record<string, string>) => {
      const u = new URL(st.redirect);
      for (const [k, v] of Object.entries(params)) u.searchParams.set(k, v);
      return u.toString();
    };
    const [p] = await this.db.select({ orgId: projects.orgId }).from(projects).where(eq(projects.id, st.projectId));
    const orgId = p!.orgId;

    // 설치 번호 없이 code만 왔다 = "이미 설치한 App 가져오기" (App 사용자 인증)
    if (!q.installation_id && q.code) {
      try {
        const all = await gh.userInstallations(q.code);
        const mineOrFree: { id: number; account: string }[] = [];
        for (const i of all) {
          const [ex] = await this.db.select().from(githubInstallations).where(eq(githubInstallations.installationId, i.id));
          if (!ex || ex.orgId === orgId) mineOrFree.push(i);
        }
        if (!mineOrFree.length) {
          return back({
            github_error: all.length
              ? "이 계정이 접근할 수 있는 설치는 모두 다른 조직에 연결되어 있습니다"
              : "이 GitHub 계정으로 접근할 수 있는 App 설치가 없습니다. 'GitHub App 설치'로 먼저 설치하세요",
          });
        }
        if (mineOrFree.length === 1) {
          await this.attach(orgId, st.userId, mineOrFree[0]!);
          return back({ github: "installed" });
        }
        // 여럿이면 화면에서 고르게 한다. 후보는 GitHub이 확인해 준 것만 저장해 둔다.
        await this.db.update(githubInstallStates).set({ candidates: mineOrFree }).where(eq(githubInstallStates.stateHash, st.stateHash));
        return back({ github_pick: q.state });
      } catch (e) {
        return back({ github_error: (e as Error).message });
      }
    }

    const id = Number(q.installation_id);
    if (!Number.isSafeInteger(id) || id <= 0) return back({ github_error: "설치 번호가 없습니다" });
    if (!q.code) {
      return back({ github_error: "GitHub App 설정에서 'Request user authorization (OAuth) during installation'을 켜야 합니다" });
    }
    try {
      // 이 사용자가 실제로 이 설치에 접근할 수 있는지 GitHub에 확인한다.
      const mine = await gh.userInstallationIds(q.code);
      if (!mine.includes(id)) return back({ github_error: "이 설치에 접근 권한이 없는 계정입니다" });
      const inst = await gh.installation(id);
      const err = await this.attach(orgId, st.userId, { id, account: inst.account.login });
      return back(err ? { github_error: err } : { github: "installed" });
    } catch (e) {
      return back({ github_error: (e as Error).message });
    }
  }

  /** "가져오기"에서 고를 설치가 여럿일 때의 후보. 요청한 본인·프로젝트만, 30분 안에 볼 수 있다 */
  private async pickRow(actor: Actor, token: string) {
    require(actor, "repo.manage");
    const [st] = await this.db
      .select()
      .from(githubInstallStates)
      .where(
        and(
          eq(githubInstallStates.stateHash, hash(token)),
          eq(githubInstallStates.userId, actor.userId),
          eq(githubInstallStates.projectId, actor.projectId),
          gt(githubInstallStates.expiresAt, new Date()),
        ),
      );
    if (!st?.candidates) throw notFound("고를 설치가 없거나 시간이 지났습니다. '이미 설치한 App 가져오기'를 다시 누르세요");
    return st;
  }

  async pickCandidates(actor: Actor, token: string) {
    return (await this.pickRow(actor, token)).candidates!;
  }

  async pick(actor: Actor, token: string, installationIds: number[]) {
    const st = await this.pickRow(actor, token);
    const chosen = st.candidates!.filter((c) => installationIds.includes(c.id));
    if (!chosen.length || chosen.length !== new Set(installationIds).size) throw invalid("후보에 없는 설치입니다");
    const errors: string[] = [];
    for (const c of chosen) {
      const err = await this.attach(actor.orgId, actor.userId, c);
      if (err) errors.push(`${c.account}: ${err}`);
    }
    await this.db.update(githubInstallStates).set({ candidates: null }).where(eq(githubInstallStates.stateHash, st.stateHash));
    if (errors.length) throw conflict(errors.join(", "));
    return { installations: chosen };
  }

  // ───────────── 저장소 ─────────────

  async status(actor: Actor) {
    if (!this.gh) return { configured: false as const };
    const installs = await this.db.select().from(githubInstallations).where(eq(githubInstallations.orgId, actor.orgId));
    let [link] = await this.db.select().from(repoLinks).where(eq(repoLinks.projectId, actor.projectId));
    // 연결한 뒤 GitHub 에서 저장소 이름이나 기본 브랜치를 바꿨을 수 있다. 설정 화면을 열 때 맞춘다 (실패해도 화면은 연다)
    if (link) {
      try {
        const r = await this.gh.repoById(link.installationId, link.repoId);
        link = (await this.syncRepoMeta({ id: link.repoId, full_name: r.full_name, default_branch: r.default_branch })) ?? link;
      } catch {
        /* GitHub 에 닿지 않으면 저장된 값으로 */
      }
    }
    return {
      configured: true as const,
      installations: installs.map((i) => ({ id: i.installationId, account: i.accountLogin, lastWebhookAt: i.lastWebhookAt })),
      link: link
        ? { fullName: link.fullName, defaultBranch: link.defaultBranch, protected: link.rulesetId !== null }
        : null,
    };
  }

  async repos(actor: Actor) {
    require(actor, "repo.manage");
    const gh = this.client();
    const installs = await this.db.select().from(githubInstallations).where(eq(githubInstallations.orgId, actor.orgId));
    const out: { installationId: number; id: number; fullName: string; defaultBranch: string; private: boolean }[] = [];
    try {
      for (const i of installs) {
        for (const r of await gh.repos(i.installationId)) {
          out.push({ installationId: i.installationId, id: r.id, fullName: r.full_name, defaultBranch: r.default_branch, private: r.private });
        }
      }
    } catch (e) {
      wrap(e);
    }
    return out.sort((a, b) => a.fullName.localeCompare(b.fullName));
  }

  async link(actor: Actor, input: { installationId: number; repoId: number }) {
    require(actor, "repo.manage");
    const [inst] = await this.db
      .select()
      .from(githubInstallations)
      .where(and(eq(githubInstallations.installationId, input.installationId), eq(githubInstallations.orgId, actor.orgId)));
    if (!inst) throw forbidden("이 조직에 연결된 설치가 아닙니다");
    const [gl] = await this.db.select({ p: gitlabLinks.projectId }).from(gitlabLinks).where(eq(gitlabLinks.projectId, actor.projectId));
    if (gl) throw conflict("이 프로젝트에는 이미 GitLab 저장소가 연결되어 있습니다. 설정에서 GitLab 연결을 끊은 뒤 바꾸세요");
    const [az] = await this.db.select({ p: azureLinks.projectId }).from(azureLinks).where(eq(azureLinks.projectId, actor.projectId));
    if (az) throw conflict("이 프로젝트에는 이미 Azure DevOps 저장소가 연결되어 있습니다. 설정에서 Azure DevOps 연결을 끊은 뒤 바꾸세요");
    const [bb] = await this.db.select({ p: bitbucketLinks.projectId }).from(bitbucketLinks).where(eq(bitbucketLinks.projectId, actor.projectId));
    if (bb) throw conflict("이 프로젝트에는 이미 Bitbucket 저장소가 연결되어 있습니다. 설정에서 Bitbucket 연결을 끊은 뒤 바꾸세요");
    // 설치가 실제로 접근할 수 있는 저장소인지 GitHub 목록으로 확인한다. (요청 값을 그대로 믿지 않는다)
    let repo;
    try {
      repo = (await this.client().repos(inst.installationId)).find((r) => r.id === input.repoId);
    } catch (e) {
      wrap(e);
    }
    if (!repo) throw notFound("설치된 App이 접근할 수 없는 저장소입니다");
    const [taken] = await this.db
      .select({ projectId: repoLinks.projectId })
      .from(repoLinks)
      .where(and(eq(repoLinks.repoId, repo.id), sql`${repoLinks.projectId} <> ${actor.projectId}`));
    if (taken) throw conflict("이 저장소는 이미 다른 프로젝트에 연결되어 있습니다");
    // 같은 저장소를 다시 연결하면 걸어 둔 보호 규칙을 그대로 이어 쓴다 (비우면 다음에 규칙이 하나 더 생겼다)
    const [prev] = await this.db.select().from(repoLinks).where(eq(repoLinks.projectId, actor.projectId));
    const same = !!prev && prev.repoId === repo.id;
    const values = {
      projectId: actor.projectId,
      orgId: actor.orgId,
      installationId: inst.installationId,
      repoId: repo.id,
      fullName: repo.full_name,
      defaultBranch: repo.default_branch,
      rulesetId: same ? prev.rulesetId : null,
      linkedBy: actor.userId,
    };
    // 연결 시각은 웹훅이 "연결 전에 열린 PR"을 거를 때 쓴다. 다른 저장소로 바꿀 때만 새로 잡는다
    const createdAt = prev && prev.repoId === repo.id ? prev.createdAt : new Date();
    await this.db
      .insert(repoLinks)
      .values({ ...values, createdAt })
      .onConflictDoUpdate({ target: repoLinks.projectId, set: { ...values, createdAt } });
    return { fullName: repo.full_name, defaultBranch: repo.default_branch, protected: same && prev.rulesetId !== null };
  }

  /**
   * 기본 브랜치에 Control Plane 규칙 말고 이미 걸린 보호 (다른 규칙·조직 규칙·예전 방식 브랜치 보호).
   * 함께 걸리면 더 엄격한 쪽이 적용되므로 화면에서 알린다. 읽지 못하면 빈 목록.
   */
  async otherProtection(actor: Actor): Promise<string[]> {
    require(actor, "repo.manage");
    const gh = this.client();
    const link = await this.linkOf(actor);
    const out: string[] = [];
    try {
      const list = await gh.rulesets(link.installationId, link.repoId, link.fullName);
      for (const r of list) {
        if (r.id === link.rulesetId || r.name === OUR_RULESET) continue;
        if ((r.target ?? "branch") !== "branch" || r.enforcement === "disabled") continue;
        out.push(`규칙 «${r.name}»${r.source_type && r.source_type !== "Repository" ? ` (${r.source_type === "Organization" ? "조직" : "엔터프라이즈"})` : ""}${r.enforcement === "evaluate" ? " (평가만)" : ""}`);
      }
    } catch {
      /* 권한이 없거나 GitHub 이 바쁘면 알리지 않는다 */
    }
    try {
      if (await gh.hasClassicProtection(link.installationId, link.repoId, link.fullName, link.defaultBranch)) out.push(`${link.defaultBranch} 의 브랜치 보호 규칙 (예전 방식)`);
    } catch {
      /* 위와 같음 */
    }
    return out;
  }

  private async linkOf(actor: Actor) {
    const [link] = await this.db.select().from(repoLinks).where(eq(repoLinks.projectId, actor.projectId));
    if (!link) throw notFound("이 프로젝트에 연결된 저장소가 없습니다. 팀장이 설정에서 연결하세요");
    return link;
  }

  /** 연결된 저장소 (GitHub·GitLab·Azure DevOps·Bitbucket) */
  private async hostOf(actor: Actor): Promise<RepoHost> {
    const host = await hostFor(this.db, this.gh, actor.projectId);
    if (!host) throw notFound("이 프로젝트에 연결된 저장소가 없습니다. 팀장이 설정에서 연결하세요");
    return host;
  }

  /** 우리가 만든 보호 규칙 (없거나 GitHub 에서 지워졌으면 null) */
  private async currentRuleset(gh: GithubAppClient, link: typeof repoLinks.$inferSelect): Promise<RulesetInfo | null> {
    if (link.rulesetId === null) return null;
    try {
      return await gh.ruleset(link.installationId, link.repoId, link.fullName, link.rulesetId);
    } catch (e) {
      if (e instanceof GithubError && e.status === 404) return null;
      throw e;
    }
  }

  /** 지금 걸린 보호 규칙의 설정 (화면에서 고칠 때 처음 값) */
  async protection(actor: Actor): Promise<Protection | null> {
    require(actor, "repo.manage");
    const gh = this.client();
    const link = await this.linkOf(actor);
    try {
      const r = await this.currentRuleset(gh, link);
      if (!r) return null;
      const pr = r.rules?.find((x) => x.type === "pull_request");
      const actors = r.bypass_actors ?? [];
      const users = await Promise.all(
        actors
          .filter((a) => a.actor_type === "User" && a.actor_id !== null)
          .map((a) => gh.userById(link.installationId, a.actor_id!).then((u) => u.login, () => `#${a.actor_id}`)),
      );
      return {
        approvals: Number(pr?.parameters?.required_approving_review_count ?? 0),
        bypass: {
          admins: actors.some((a) => a.actor_type === "RepositoryRole" && a.actor_id === ADMIN_ROLE_ID),
          actions: actors.some((a) => a.actor_type === "Integration" && a.actor_id === ACTIONS_APP_ID),
          deployKeys: actors.some((a) => a.actor_type === "DeployKey"),
          users,
        },
      };
    } catch (e) {
      wrap(e);
    }
  }

  /**
   * 기본 브랜치 보호 규칙을 건다. 이미 있으면 고른 설정으로 고친다 (규칙은 하나만).
   * 기존 저장소: 혼자 쓰는 저장소는 승인 0명, main 에 직접 push 하는 봇이 있으면 예외에 넣어야 한다.
   */
  async protect(actor: Actor, input: Protection = DEFAULT_PROTECTION) {
    require(actor, "repo.manage");
    const gh = this.client();
    const link = await this.linkOf(actor);
    try {
      const userIds: number[] = [];
      for (const login of input.bypass.users) {
        try {
          userIds.push((await gh.userByLogin(link.installationId, login)).id);
        } catch (e) {
          if (e instanceof GithubError && e.status === 404) throw invalid(`GitHub 사용자 ${login}을(를) 찾을 수 없습니다`);
          throw e;
        }
      }
      // 우리 규칙 번호를 잃었어도(예전에 다시 연결함) 같은 이름의 규칙이 있으면 그것을 고친다: 규칙을 겹쳐 만들지 않는다
      const existing = (await this.currentRuleset(gh, link)) ?? (await gh.rulesets(link.installationId, link.repoId, link.fullName).then((l) => l.find((x) => x.name === OUR_RULESET && x.source_type !== "Organization") ?? null, () => null));
      const r = await gh.saveDefaultBranchRuleset(link.installationId, link.repoId, link.fullName, { ...input, userIds }, existing?.id);
      if (link.rulesetId !== r.id) await this.db.update(repoLinks).set({ rulesetId: r.id }).where(eq(repoLinks.projectId, actor.projectId));
      return { protected: true, rulesetId: r.id, created: !existing, settings: input };
    } catch (e) {
      if (e instanceof DomainError) throw e;
      wrap(e);
    }
  }

  // ───────────── 티켓 브랜치·토큰 ─────────────

  /** 브랜치를 만들거나 연결해 "할당됨 → 진행 중"으로 옮겼으면 상태 이력을 남긴다 */
  private async startedEvent(actor: Actor, t: { id: string; status: string }) {
    if (t.status !== "assigned") return;
    await this.db.insert(ticketEvents).values({
      orgId: actor.orgId,
      ticketId: t.id,
      type: "status_changed",
      actorId: actor.userId,
      payload: { from: "assigned", to: "in_progress", via: "branch" },
    });
  }

  /**
   * 티켓의 draft 브랜치를 기본 브랜치에서 만든다. 이름: draft/<티켓키>-<담당자 GitHub 아이디>
   * 팀장·개발자, 또는 그 티켓의 담당자만 만들 수 있다.
   */
  async createBranch(actor: Actor, ticketId: string) {
    assertId(ticketId, "티켓");
    const [t] = await this.db
      .select()
      .from(tickets)
      .where(and(eq(tickets.id, ticketId), eq(tickets.projectId, actor.projectId)));
    if (!t) throw notFound("티켓이 없습니다");
    if (actor.role === "planner" && t.assigneeId !== actor.userId) throw forbidden("자기 티켓의 브랜치만 만들 수 있습니다");
    if (!t.assigneeId) throw invalid("담당자를 먼저 정하세요. 브랜치 이름에 담당자 아이디가 들어갑니다");
    if (t.status === "done" || t.status === "cancelled") throw conflict("완료·취소된 티켓에는 브랜치를 만들 수 없습니다");
    const host = await this.hostOf(actor);
    const [owner] = await this.db.select({ login: users.githubLogin }).from(users).where(eq(users.id, t.assigneeId));
    const name = t.branch ?? draftBranchName(t.key, owner!.login);
    let created: boolean;
    try {
      const sha = await host.branchSha(host.defaultBranch);
      created = (await host.createBranch(name, sha)).created;
    } catch (e) {
      wrap(e);
    }
    // 이미 쓰던 저장소: 같은 이름의 브랜치가 원래 있었다. 기록이 다른 남의 브랜치일 수 있어 몰래 쓰지 않는다
    if (!created && !t.branch) {
      throw conflict(`${host.label} 에 ${name} 브랜치가 이미 있습니다. 이 티켓에 쓰려면 '기존 브랜치 연결'로 그 브랜치를 고르세요`);
    }
    if (!t.branch) {
      await this.db.update(tickets).set({ branch: name, ...startWork(t.status), version: sql`${tickets.version} + 1` }).where(eq(tickets.id, t.id));
      await this.db.insert(ticketEvents).values({
        orgId: actor.orgId,
        ticketId: t.id,
        type: "branch_created",
        actorId: actor.userId,
        payload: { branch: name, repo: host.fullName },
      });
      await this.startedEvent(actor, t);
    }
    return { branch: name, created, url: host.branchUrl(name) };
  }

  /**
   * 이미 있는 브랜치(feature/login 등)를 티켓에 연결한다. 다른 도구로 시작한 작업을 이어 갈 때.
   * 팀장·개발자만. 기본 브랜치, 다른 티켓이 쓰는 브랜치, GitHub 에 없는 브랜치는 안 된다.
   */
  async linkBranch(actor: Actor, ticketId: string, name: string) {
    assertId(ticketId, "티켓");
    if (actor.role === "planner") throw forbidden("기존 브랜치 연결은 팀장·개발자만 할 수 있습니다");
    const [t] = await this.db
      .select()
      .from(tickets)
      .where(and(eq(tickets.id, ticketId), eq(tickets.projectId, actor.projectId)));
    if (!t) throw notFound("티켓이 없습니다");
    if (t.status === "done" || t.status === "cancelled") throw conflict("완료·취소된 티켓에는 브랜치를 연결할 수 없습니다");
    if (!isBranchName(name)) throw invalid(`브랜치 이름이 올바르지 않습니다: ${name}`);
    const host = await this.hostOf(actor);
    if (name === host.defaultBranch || ["main", "master", "develop"].includes(name)) throw invalid("기본·공용 브랜치는 티켓에 연결할 수 없습니다");
    if (t.branch === name) return { branch: name, linked: false, url: host.branchUrl(name) };
    if (t.branch) throw conflict(`이 티켓에는 이미 브랜치(${t.branch})가 있습니다`);
    const [other] = await this.db
      .select({ key: tickets.key })
      .from(tickets)
      .where(and(eq(tickets.projectId, actor.projectId), eq(tickets.branch, name)));
    if (other) throw conflict(`${other.key} 티켓이 이미 이 브랜치를 씁니다`);
    try {
      await host.branchSha(name);
    } catch (e) {
      if (e instanceof HostError && e.status === 404) throw notFound(`${host.label} 에 ${name} 브랜치가 없습니다`);
      wrap(e);
    }
    await this.db.update(tickets).set({ branch: name, ...startWork(t.status), version: sql`${tickets.version} + 1` }).where(eq(tickets.id, t.id));
    await this.db.insert(ticketEvents).values({
      orgId: actor.orgId,
      ticketId: t.id,
      type: "branch_linked",
      actorId: actor.userId,
      payload: { branch: name, repo: host.fullName },
    });
    await this.startedEvent(actor, t);
    return { branch: name, linked: true, url: host.branchUrl(name) };
  }

  // ───────────── main 따라잡기·충돌 경고 ─────────────

  private async ticketWithBranch(actor: Actor, ticketId: string) {
    assertId(ticketId, "티켓");
    const [t] = await this.db
      .select()
      .from(tickets)
      .where(and(eq(tickets.id, ticketId), eq(tickets.projectId, actor.projectId)));
    if (!t) throw notFound("티켓이 없습니다");
    if (!t.branch) throw invalid("이 티켓에는 아직 draft 브랜치가 없습니다");
    return { t, branch: t.branch, link: await this.hostOf(actor) };
  }

  /**
   * draft 브랜치가 기본 브랜치(main)보다 얼마나 뒤처졌는지, 겹치는 파일이 있는지 알려 준다.
   * - mainFiles: draft가 갈라진 뒤 main에서 바뀐 파일
   * - draftFiles: 이 티켓 draft에서 바뀐 파일 (+ 검토 대기 중인 제출 파일)
   * - overlap: 둘 다 바뀐 파일 → main을 합칠 때 충돌할 수 있다
   * - others: 같은 파일을 고치는 다른 진행 중 티켓
   */
  async branchStatus(actor: Actor, ticketId: string) {
    const { t, branch, link } = await this.ticketWithBranch(actor, ticketId);
    try {
      let fromMain, ofDraft;
      try {
        // 두 방향 비교를 동시에 (왕복이 느려 화면 대기를 줄인다)
        [fromMain, ofDraft] = await Promise.all([link.compare(branch, link.defaultBranch), link.compare(link.defaultBranch, branch)]);
      } catch (e) {
        if (e instanceof HostError && e.status === 404) {
          throw invalid(`draft 브랜치(${branch})를 찾을 수 없거나 ${link.defaultBranch}와 공통 기록이 없어 비교할 수 없습니다`);
        }
        throw e;
      }
      const pending = await this.db
        .select({ files: submissions.files })
        .from(submissions)
        .where(and(eq(submissions.ticketId, t.id), eq(submissions.status, "pending")));
      const draftFiles = [...new Set([...ofDraft.files, ...pending.flatMap((p) => p.files.map((f) => f.path))])].sort();
      const overlap = fromMain.files.filter((f) => draftFiles.includes(f));

      // 같은 파일을 고치는 다른 티켓 (진행 중인 것, 최대 20개)
      const others: { key: string; title: string; files: string[] }[] = [];
      if (draftFiles.length) {
        const open = await this.db
          .select()
          .from(tickets)
          .where(
            and(
              eq(tickets.projectId, actor.projectId),
              sql`${tickets.id} <> ${t.id}`,
              sql`${tickets.branch} is not null`,
              notInArray(tickets.status, ["done", "cancelled"]),
            ),
          )
          .limit(20);
        const results = await Promise.all(
          open.map(async (o) => {
            let files: string[] = [];
            try {
              files = (await link.compare(link.defaultBranch, o.branch!)).files;
            } catch (e) {
              if (e instanceof HostError && e.status === 404) return null; // 브랜치가 지워졌거나 비교할 수 없으면 건너뛴다
              throw e;
            }
            const ps = await this.db
              .select({ files: submissions.files })
              .from(submissions)
              .where(and(eq(submissions.ticketId, o.id), eq(submissions.status, "pending")));
            const all = new Set([...files, ...ps.flatMap((p) => p.files.map((f) => f.path))]);
            const same = draftFiles.filter((f) => all.has(f));
            return same.length ? { key: o.key, title: o.title, files: same } : null;
          }),
        );
        for (const r of results) if (r) others.push(r);
      }
      return {
        branch,
        defaultBranch: link.defaultBranch,
        behindBy: fromMain.aheadBy,
        aheadBy: ofDraft.aheadBy,
        mainFiles: fromMain.files,
        draftFiles,
        overlap,
        others,
      };
    } catch (e) {
      wrap(e);
    }
  }

  /**
   * main의 새 커밋을 draft 브랜치에 합친다. (GitHub 서버에서 합치기 커밋을 만든다)
   * 검토 대기 중인 제출이 있으면 그 제출의 기준이 바뀌므로 막는다. 겹치는 수정이 있으면 자동으로 합치지 않는다.
   */
  async catchUp(actor: Actor, ticketId: string) {
    const { t, branch, link: host } = await this.ticketWithBranch(actor, ticketId);
    if (actor.role === "planner" && t.assigneeId !== actor.userId) throw forbidden("자기 티켓만 main을 합칠 수 있습니다");
    if (host.kind !== "github") {
      throw invalid(
        host.kind === "gitlab"
          ? `GitLab 에서는 아직 여기서 ${host.defaultBranch}를 합칠 수 없습니다. MR 화면의 Rebase 버튼이나 git 으로 합치세요`
          : `${host.label} 에서는 아직 여기서 ${host.defaultBranch}를 합칠 수 없습니다. git 으로 합치거나 PR 을 연 뒤 ${host.label} 에서 처리하세요`,
      );
    }
    const link = await this.linkOf(actor);
    if (t.status === "done" || t.status === "cancelled") throw conflict("완료·취소된 티켓입니다");
    const [pending] = await this.db
      .select({ number: submissions.number })
      .from(submissions)
      .where(and(eq(submissions.ticketId, t.id), eq(submissions.status, "pending")));
    if (pending) throw conflict(`검토 대기 중인 제출 #${pending.number}이 있습니다. 수락·반려된 뒤에 main을 합치세요`);
    const gh = this.client();
    let r;
    try {
      r = await gh.merge(link.installationId, link.repoId, link.fullName, {
        base: branch,
        head: link.defaultBranch,
        message: `${t.key}: ${link.defaultBranch}의 최신 변경 합치기`,
      });
    } catch (e) {
      wrap(e);
    }
    if (r.result === "conflict") {
      throw conflict(
        `${link.defaultBranch}와 같은 파일을 서로 다르게 고쳐 자동으로 합칠 수 없습니다. ` +
          "개발자가 GitHub에서 PR의 충돌 해결(Resolve conflicts)로 정리해야 합니다",
      );
    }
    if (r.result === "merged") {
      await this.db.update(tickets).set({ version: sql`${tickets.version} + 1` }).where(eq(tickets.id, t.id));
      await this.db.insert(ticketEvents).values({
        orgId: actor.orgId,
        ticketId: t.id,
        type: "main_merged",
        actorId: actor.userId,
        payload: { branch, from: link.defaultBranch, sha: r.sha },
      });
    }
    return r.result === "merged" ? { result: "merged" as const, sha: r.sha } : { result: "upToDate" as const };
  }

  /**
   * 데스크톱 clone용 읽기 전용 토큰. 이 저장소 하나, contents:read 권한만 담는다. (1시간 만료)
   * 쓰기는 6단계 "제출 흐름"으로만 들어간다.
   */
  async readToken(actor: Actor) {
    const link = await this.linkOf(actor);
    try {
      const t = await this.client().installationToken(link.installationId, {
        repositoryIds: [link.repoId],
        permissions: { contents: "read", metadata: "read" },
      });
      return {
        token: t.token,
        expiresAt: new Date(t.expiresAt).toISOString(),
        cloneUrl: `${this.client().cfg.webBase}/${link.fullName}.git`,
        fullName: link.fullName,
        username: "x-access-token",
      };
    } catch (e) {
      wrap(e);
    }
  }

  // ───────────── 웹훅 ─────────────

  async webhook(headers: Record<string, string | string[] | undefined>, raw: Buffer | undefined) {
    const gh = this.client();
    const sig = headers["x-hub-signature-256"];
    if (!raw || !verifyWebhookSignature(gh.cfg.webhookSecret, raw, typeof sig === "string" ? sig : undefined)) {
      throw new DomainError("unauthorized", "웹훅 서명이 올바르지 않습니다");
    }
    const delivery = headers["x-github-delivery"];
    const event = String(headers["x-github-event"] ?? "");
    if (typeof delivery !== "string" || !delivery) throw invalid("X-GitHub-Delivery 헤더가 없습니다");
    const fresh = await this.db.insert(webhookDeliveries).values({ deliveryId: delivery, event }).onConflictDoNothing().returning();
    if (!fresh.length) return { handled: "duplicate" };
    const body = JSON.parse(raw.toString("utf8")) as Record<string, any>;
    const instId = Number(body.installation?.id);
    if (Number.isSafeInteger(instId) && instId > 0) {
      await this.db.update(githubInstallations).set({ lastWebhookAt: new Date() }).where(eq(githubInstallations.installationId, instId));
    }

    // 모든 저장소 이벤트에는 지금 이름·기본 브랜치가 들어 있다 (이름 바꾸기·기본 브랜치 바꾸기를 따라간다)
    const repo = body.repository;
    if (repo && Number.isSafeInteger(Number(repo.id))) await this.syncRepoMeta({ id: Number(repo.id), full_name: repo.full_name, default_branch: repo.default_branch });

    switch (event) {
      case "ping":
        return { handled: "ping" };
      case "installation":
        if (body.action === "deleted" || body.action === "suspend") {
          const id = Number(body.installation?.id);
          await this.db.delete(repoLinks).where(eq(repoLinks.installationId, id));
          await this.db.delete(githubInstallations).where(eq(githubInstallations.installationId, id));
          return { handled: `installation_${body.action}` };
        }
        return { handled: "ignored" };
      case "installation_repositories": {
        const removed = ((body.repositories_removed ?? []) as { id: number }[]).map((r) => r.id);
        if (removed.length) await this.db.delete(repoLinks).where(inArray(repoLinks.repoId, removed));
        return { handled: "repositories_removed", count: removed.length };
      }
      case "pull_request":
        return this.onPullRequest(body);
      case "push":
        return this.onPush(body);
      case "deployment_protection_rule":
        return body.action === "requested" ? new ApprovalsService(this.db, this.gh).onRequested(body) : { handled: "ignored" };
      default:
        return { handled: "ignored" };
    }
  }

  /** 연결된 저장소의 이름·기본 브랜치가 GitHub 과 다르면 맞추고, 바뀐 연결을 돌려준다 (안 바뀌었으면 null) */
  private async syncRepoMeta(repo: { id: number; full_name?: unknown; default_branch?: unknown }) {
    const fullName = typeof repo.full_name === "string" && /^[A-Za-z0-9_.-]+\/[A-Za-z0-9_.-]+$/.test(repo.full_name) ? repo.full_name : null;
    const defaultBranch = typeof repo.default_branch === "string" && repo.default_branch ? repo.default_branch : null;
    if (!fullName && !defaultBranch) return null;
    const [link] = await this.db.select().from(repoLinks).where(eq(repoLinks.repoId, repo.id));
    if (!link) return null;
    const set = {
      ...(fullName && fullName !== link.fullName ? { fullName } : {}),
      ...(defaultBranch && defaultBranch !== link.defaultBranch ? { defaultBranch } : {}),
    };
    if (!Object.keys(set).length) return null;
    const [after] = await this.db.update(repoLinks).set(set).where(eq(repoLinks.repoId, repo.id)).returning();
    return after ?? null;
  }

  /** 저장소 번호 → 연결 (없으면 null) */
  private async linkByRepo(repoId: number) {
    const [link] = await this.db.select().from(repoLinks).where(eq(repoLinks.repoId, repoId));
    return link ?? null;
  }

  private async onPullRequest(body: Record<string, any>) {
    const link = await this.linkByRepo(Number(body.repository?.id));
    return link ? this.sync.pullRequest(link, body) : { handled: "no_ticket" };
  }

  private async onPush(body: Record<string, any>) {
    const link = await this.linkByRepo(Number(body.repository?.id));
    return link ? this.sync.push(link, body) : { handled: "no_ticket" };
  }

  /**
   * 웹훅이 한 번도 오지 않은 설치(웹훅을 끄거나 중계가 없는 PC)는 GitHub 을 직접 확인해 티켓 상태를 맞춘다.
   * 웹훅과 같은 처리(onPullRequest·onPush)를 쓰고, 이미 반영한 것은 다시 기록하지 않는다.
   * - PR 이 머지됐으면 완료, 새 PR 이 열렸으면 리뷰, 리뷰 중이던 PR 이 그냥 닫혔으면 진행 중
   * - PR 이 없고 할당됨인데 브랜치에 커밋이 생겼으면 진행 중
   */
  async pollWithoutWebhooks(opts: { force?: boolean } = {}) {
    if (!this.gh) return { checked: 0, moved: [] as unknown[] };
    const gh = this.gh;
    const rows = await this.db
      .select({ link: repoLinks, lastWebhookAt: githubInstallations.lastWebhookAt })
      .from(repoLinks)
      .innerJoin(githubInstallations, eq(githubInstallations.installationId, repoLinks.installationId));
    const moved: unknown[] = [];
    let checked = 0;
    for (const { link, lastWebhookAt } of rows) {
      if (lastWebhookAt && !opts.force) continue;
      const open = await this.db
        .select()
        .from(tickets)
        .where(and(eq(tickets.projectId, link.projectId), isNotNull(tickets.branch), inArray(tickets.status, ["assigned", "in_progress", "review"])));
      const repository = { id: link.repoId, full_name: link.fullName, default_branch: link.defaultBranch };
      for (const t of open) {
        checked++;
        try {
          const [pr] = await gh.pullsForBranch(link.installationId, link.repoId, link.fullName, t.branch!);
          const prBody = (action: string) => ({
            action,
            repository,
            pull_request: { number: pr!.number, html_url: pr!.html_url, title: pr!.title, draft: !!pr!.draft, merged: !!pr!.merged_at, merge_commit_sha: pr!.merge_commit_sha ?? null, created_at: pr!.created_at, head: { ref: t.branch } },
          });
          let r: unknown = null;
          if (pr?.merged_at) r = await this.onPullRequest(prBody("closed"));
          else if (pr?.state === "closed") {
            if (t.status === "review" && t.prNumber === pr.number) r = await this.onPullRequest(prBody("closed"));
          } else if (pr && !pr.draft && t.prNumber !== pr.number) r = await this.onPullRequest(prBody("opened"));
          if (!r && !pr && t.status === "assigned") {
            const c = await gh.compare(link.installationId, link.repoId, link.fullName, link.defaultBranch, t.branch!);
            if (c.aheadBy > 0) r = await this.onPush({ ref: `refs/heads/${t.branch}`, repository, commits: Array.from({ length: c.aheadBy }, () => ({})) });
          }
          if (r) moved.push(r);
        } catch {
          /* 이 티켓은 다음에 다시 본다 (브랜치를 지웠거나 GitHub 에 닿지 않음) */
        }
      }
    }
    return { checked, moved };
  }
}
