/**
 * 배포 승인 연동 (8단계): GitHub 환경(production 등)에 이 App을 "사용자 지정 배포 보호 규칙"으로 건다.
 * 그 환경으로 가는 배포(GitHub Actions의 environment: production 작업)는 GitHub이 멈추고 우리에게 물어 온다
 * (웹훅 deployment_protection_rule). 팀장이 화면에서 승인·거절하면 GitHub에 답해 배포가 이어지거나 멈춘다.
 *
 * GitHub의 "필수 리뷰어"는 사람·팀만 될 수 있어 App이 대신 누를 수 없다. 사용자 지정 규칙은 App이 답할 수 있고,
 * 공개 저장소면 무료 플랜에서도 된다.
 */
import { and, desc, eq, inArray, isNotNull, notInArray } from "drizzle-orm";
import type { Db } from "../db/client.js";
import { deployTargets, deploymentApprovals, repoLinks, ticketDeployments, tickets } from "../db/schema.js";
import { GithubError, type GithubAppClient } from "../github/app-client.js";
import { type Actor, require } from "./access.js";
import { assertId, conflict, forbidden, invalid, notFound } from "./errors.js";

const ENV_RE = /^[A-Za-z0-9._-]{1,64}$/;

export class ApprovalsService {
  constructor(
    private readonly db: Db,
    private readonly gh: GithubAppClient | null,
  ) {}

  private client() {
    if (!this.gh) throw notFound("GitHub App이 설정되지 않았습니다");
    return this.gh;
  }

  private async link(actor: Actor) {
    const [l] = await this.db.select().from(repoLinks).where(eq(repoLinks.projectId, actor.projectId));
    if (!l) throw notFound("이 프로젝트에 연결된 저장소가 없습니다");
    return l;
  }

  /** 지금 승인 연동 상태 */
  async status(actor: Actor) {
    const [l] = await this.db.select().from(repoLinks).where(eq(repoLinks.projectId, actor.projectId));
    return { linked: !!l, environment: l?.approvalEnv ?? null };
  }

  /** 팀장: 환경을 만들고 이 App을 배포 보호 규칙으로 건다 */
  async enable(actor: Actor, environment: string) {
    require(actor, "repo.manage");
    if (!ENV_RE.test(environment)) throw invalid("환경 이름은 영문·숫자·. _ - 로 64자까지 (예: production)");
    const gh = this.client();
    const l = await this.link(actor);
    let step = "환경 만들기";
    try {
      await gh.ensureEnvironment(l.installationId, l.repoId, l.fullName, environment);
      step = "보호 규칙 걸기";
      // 규칙 목록 읽기는 Actions 권한이 따로 필요해서 읽지 않고 바로 건다. 이미 걸려 있으면 GitHub이 422로 알려 준다
      try {
        await gh.addProtectionRule(l.installationId, l.repoId, l.fullName, environment);
      } catch (e) {
        if (!(e instanceof GithubError && e.status === 422 && /exist|already/i.test(e.message))) throw e;
      }
    } catch (e) {
      if (e instanceof GithubError) {
        if (e.status === 403 || e.status === 401) {
          throw forbidden(`GitHub이 거부했습니다 (${step}). App 권한에 Deployments(Read & write)와 Administration(Read & write)이 있는지, 바뀐 권한을 설치에서 승인했는지 확인하세요`);
        }
        if (e.status === 422 || e.status === 404) {
          throw invalid(
            `GitHub이 규칙을 걸지 못했습니다 (${step}): ${e.message}. App 설정에서 "Deployment protection rule" 이벤트를 구독했는지, 저장소가 공개인지(비공개는 Enterprise 필요) 확인하세요`,
          );
        }
        throw invalid(`GitHub 오류 (${step}): ${e.message}`);
      }
      throw e;
    }
    await this.db.update(repoLinks).set({ approvalEnv: environment }).where(eq(repoLinks.projectId, actor.projectId));
    return { environment, enabled: true };
  }

  /** 웹훅 deployment_protection_rule.requested → 승인 대기 한 줄 */
  async onRequested(body: Record<string, any>) {
    const repoId = Number(body.repository?.id);
    const [l] = await this.db.select().from(repoLinks).where(eq(repoLinks.repoId, repoId));
    if (!l) return { handled: "no_project" };
    const environment = String(body.environment ?? "");
    const callbackUrl = String(body.deployment_callback_url ?? "");
    if (!environment || !callbackUrl) return { handled: "ignored" };
    const sha: string | null = body.deployment?.sha ?? body.sha ?? null;
    const ref: string | null = body.deployment?.ref ?? body.ref ?? null;
    const [row] = await this.db
      .insert(deploymentApprovals)
      .values({
        orgId: l.orgId,
        projectId: l.projectId,
        environment,
        sha,
        ref,
        callbackUrl,
        requestedBy: body.deployment?.creator?.login ?? body.sender?.login ?? null,
        tickets: sha ? await this.incoming(l, sha) : [],
      })
      .onConflictDoNothing()
      .returning();
    return { handled: row ? "approval_requested" : "duplicate", environment };
  }

  /** 이 배포 커밋에 들어 있고, 아직 prod로 나간 적 없는 티켓 */
  private async incoming(l: typeof repoLinks.$inferSelect, sha: string) {
    const prodTargets = this.db.select({ id: deployTargets.id }).from(deployTargets).where(and(eq(deployTargets.projectId, l.projectId), eq(deployTargets.environment, "prod")));
    const shipped = this.db.select({ id: ticketDeployments.ticketId }).from(ticketDeployments).where(inArray(ticketDeployments.targetId, prodTargets));
    const cands = await this.db
      .select({ id: tickets.id, key: tickets.key, title: tickets.title, mergeSha: tickets.mergeSha })
      .from(tickets)
      .where(and(eq(tickets.projectId, l.projectId), isNotNull(tickets.mergeSha), notInArray(tickets.id, shipped)))
      .limit(50);
    const out: { id: string; key: string; title: string }[] = [];
    for (const c of cands) {
      let inside = c.mergeSha === sha;
      if (!inside && this.gh) {
        try {
          inside = (await this.gh.compare(l.installationId, l.repoId, l.fullName, c.mergeSha!, sha)).behindBy === 0;
        } catch {
          inside = false;
        }
      }
      if (inside) out.push({ id: c.id, key: c.key, title: c.title });
    }
    return out;
  }

  /** 승인 대기와 최근 결정 */
  async list(actor: Actor) {
    return this.db
      .select()
      .from(deploymentApprovals)
      .where(eq(deploymentApprovals.projectId, actor.projectId))
      .orderBy(desc(deploymentApprovals.createdAt))
      .limit(30)
      .then((rows) => rows.map(({ callbackUrl: _c, orgId: _o, ...r }) => r));
  }

  /** 팀장: 승인·거절 → GitHub에 답한다 */
  async decide(actor: Actor, id: string, decision: "approved" | "rejected", comment: string) {
    require(actor, "deploy.approve");
    assertId(id, "승인 요청");
    const gh = this.client();
    const l = await this.link(actor);
    // 두 사람이 동시에 눌러도 한 번만 답하도록 먼저 잡는다
    const [claimed] = await this.db
      .update(deploymentApprovals)
      .set({ status: decision, decidedBy: actor.userId, decidedAt: new Date(), comment })
      .where(and(eq(deploymentApprovals.id, id), eq(deploymentApprovals.projectId, actor.projectId), eq(deploymentApprovals.status, "pending")))
      .returning();
    if (!claimed) {
      const [cur] = await this.db.select().from(deploymentApprovals).where(and(eq(deploymentApprovals.id, id), eq(deploymentApprovals.projectId, actor.projectId)));
      if (!cur) throw notFound("승인 요청이 없습니다");
      throw conflict("이미 결정된 요청입니다");
    }
    try {
      await gh.reviewDeployment(l.installationId, l.repoId, l.fullName, claimed.callbackUrl, {
        environment: claimed.environment,
        state: decision,
        comment: comment || (decision === "approved" ? "Control Plane에서 승인" : "Control Plane에서 거절"),
      });
    } catch (e) {
      const msg = e instanceof GithubError ? e.message : (e as Error).message;
      await this.db.update(deploymentApprovals).set({ status: "failed", error: msg }).where(eq(deploymentApprovals.id, id));
      throw invalid(`GitHub에 답하지 못했습니다: ${msg} (배포가 이미 취소됐거나 시간이 지났을 수 있습니다)`);
    }
    const { callbackUrl: _c, orgId: _o, ...rest } = claimed;
    return rest;
  }
}
