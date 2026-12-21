/**
 * 배포 어댑터 연결: 배포 대상(Deployable × 환경)을 등록하고, 플랫폼의 배포를 읽어 와
 * 성공한 배포에 처음 들어간 티켓을 묶는다 (Release Group). 묶이면 티켓 이력에 "배포됨"이 남고 담당자에게 알림이 간다.
 *
 * 티켓이 배포에 들어갔는지: 티켓 PR의 머지 커밋이 배포 커밋의 조상이면 들어간 것. (GitHub 비교 API)
 */
import { and, asc, desc, eq, inArray, isNotNull, isNull, notInArray } from "drizzle-orm";
import { z } from "zod";
import type { Db } from "../db/client.js";
import { deployTargets, deployments, repoLinks, ticketDeployments, ticketEvents, tickets } from "../db/schema.js";
import { type Actor, require } from "../domain/access.js";
import { assertId, conflict, invalid, notFound } from "../domain/errors.js";
import { GithubError, type GithubAppClient } from "../github/app-client.js";
import { HostError } from "../repo/errors.js";
import { hostFor, type RepoHost } from "../repo/host.js";
import { type DeployBases, DeployError, discover, listDeployments, PROVIDERS, type RemoteDeploy, runStatus, TOKENLESS } from "./adapters.js";
import { open, seal } from "./secrets.js";
import type { VercelIntegrationService } from "./vercel-integration.js";

export const TargetBody = z.object({
  /** Vercel Integration 연결을 쓰면 토큰 대신 이것 */
  connectionId: z.string().uuid().optional(),
  name: z.string().trim().regex(/^[a-z0-9][a-z0-9-]{0,29}$/, "이름은 영문 소문자·숫자·- (예: web, api)"),
  environment: z.enum(["dev", "prod"]),
  provider: z.enum(PROVIDERS),
  externalId: z.string().trim().min(1).max(200),
  teamId: z.string().trim().max(100).optional(),
  token: z
    .string()
    .trim()
    .max(500)
    .regex(/^[\x21-\x7e]*$/, "토큰에 쓸 수 없는 글자가 있습니다 (복사할 때 공백·한글이 섞였는지 확인하세요)")
    .optional(),
});

/** 고치기: 바꿀 것만. 토큰을 비우면 저장된 토큰을 그대로 쓴다 */
export const TargetPatch = TargetBody.omit({ provider: true }).partial();

/** 목록 불러오기: 새 토큰, 또는 고치는 중인 대상(targetId)의 저장된 토큰 */
export const DiscoverBody = z.object({
  provider: z.enum(PROVIDERS),
  token: TargetBody.shape.token,
  teamId: z.string().trim().max(100).optional(),
  targetId: z.string().uuid().optional(),
  connectionId: z.string().uuid().optional(),
});

/** 플랫폼 이름 → Deployable 이름 후보 (영문 소문자·숫자·-) */
export function suggestName(platformName: string): string {
  const s = platformName.toLowerCase().replace(/[^a-z0-9-]+/g, "-").replace(/^-+|-+$/g, "").slice(0, 30);
  return /^[a-z0-9]/.test(s) ? s : `app-${s}`.slice(0, 30);
}

const MAX_CANDIDATES = 50;

export class DeployService {
  private timer: NodeJS.Timeout | undefined;
  private syncing = new Set<string>();

  constructor(
    private readonly db: Db,
    private readonly gh: GithubAppClient | null,
    private readonly bases: DeployBases,
    private readonly vercel: VercelIntegrationService | null = null,
  ) {}

  /** Vercel 연결을 고른 경우 그 토큰·팀 */
  private async conn(actor: Actor, provider: string, connectionId: string | undefined) {
    if (!connectionId) return null;
    if (provider !== "vercel" || !this.vercel) throw invalid("연결은 Vercel 배포 대상에만 쓸 수 있습니다");
    return this.vercel.credentials(actor, connectionId);
  }

  /** 등록된 배포 대상을 주기적으로 확인한다 (기본 1분) */
  start(intervalMs = 60_000) {
    if (this.timer) return;
    this.timer = setInterval(() => void this.syncAll(), intervalMs);
    this.timer.unref();
  }

  stop() {
    clearInterval(this.timer);
    this.timer = undefined;
  }

  async syncAll() {
    const all = await this.db.select({ id: deployTargets.id }).from(deployTargets);
    for (const t of all) await this.sync(t.id).catch(() => undefined);
  }

  // ───────────── 배포 대상 ─────────────

  async targets(actor: Actor) {
    const rows = await this.db.select().from(deployTargets).where(eq(deployTargets.projectId, actor.projectId)).orderBy(asc(deployTargets.name), asc(deployTargets.environment));
    return rows.map(({ tokenSealed, orgId: _o, ...t }) => ({ ...t, hasToken: !!tokenSealed }));
  }

  async addTarget(actor: Actor, input: z.infer<typeof TargetBody>) {
    require(actor, "repo.manage");
    const c = await this.conn(actor, input.provider, input.connectionId);
    if (!TOKENLESS.includes(input.provider) && !input.token && !c) throw invalid("Vercel·Render·Netlify는 API 토큰이 필요합니다 (Vercel은 'Vercel 연결'을 골라도 됩니다)");
    if (input.provider === "github") await this.repo(actor.projectId);
    const [dup] = await this.db
      .select({ id: deployTargets.id })
      .from(deployTargets)
      .where(and(eq(deployTargets.projectId, actor.projectId), eq(deployTargets.name, input.name), eq(deployTargets.environment, input.environment)));
    if (dup) throw conflict(`이미 있는 배포 대상입니다: ${input.name} (${input.environment})`);
    const [t] = await this.db
      .insert(deployTargets)
      .values({
        orgId: actor.orgId,
        projectId: actor.projectId,
        name: input.name,
        environment: input.environment,
        provider: input.provider,
        externalId: input.externalId,
        teamId: c ? c.teamId : input.teamId || null,
        tokenSealed: c ? c.sealed : input.token ? seal(input.token) : null,
        connectionId: c?.id ?? null,
        createdBy: actor.userId,
      })
      .returning();
    // 바로 한 번 읽어 와서 토큰·ID가 맞는지 알려 준다
    await this.sync(t!.id).catch(() => undefined);
    return (await this.targets(actor)).find((x) => x.id === t!.id)!;
  }

  /** 배포 대상 고치기 (이름·환경·ID·팀·토큰). 플랫폼은 바꾸지 않는다 (지우고 새로) */
  async updateTarget(actor: Actor, id: string, input: z.infer<typeof TargetPatch>) {
    require(actor, "repo.manage");
    const t = await this.target(actor, id);
    const name = input.name ?? t.name;
    const environment = input.environment ?? t.environment;
    if (name !== t.name || environment !== t.environment) {
      const [dup] = await this.db
        .select({ id: deployTargets.id })
        .from(deployTargets)
        .where(and(eq(deployTargets.projectId, actor.projectId), eq(deployTargets.name, name), eq(deployTargets.environment, environment)));
      if (dup) throw conflict(`이미 있는 배포 대상입니다: ${name} (${environment})`);
    }
    const c = await this.conn(actor, t.provider, input.connectionId);
    if (c) {
      input = { ...input, teamId: c.teamId ?? "" };
    }
    const moved = (input.externalId !== undefined && input.externalId !== t.externalId) || (input.teamId !== undefined && (input.teamId || null) !== t.teamId);
    await this.db
      .update(deployTargets)
      .set({
        name,
        environment,
        ...(input.externalId !== undefined ? { externalId: input.externalId } : {}),
        ...(input.teamId !== undefined ? { teamId: input.teamId || null } : {}),
        ...(c ? { tokenSealed: c.sealed, connectionId: c.id } : input.token ? { tokenSealed: seal(input.token), connectionId: null } : {}),
        lastError: null,
      })
      .where(eq(deployTargets.id, t.id));
    // 다른 프로젝트·서비스를 가리키게 됐으면 예전 배포 기록은 맞지 않으니 지운다
    if (moved) {
      await this.db.delete(ticketDeployments).where(eq(ticketDeployments.targetId, t.id));
      await this.db.delete(deployments).where(eq(deployments.targetId, t.id));
    }
    await this.sync(t.id).catch(() => undefined);
    return (await this.targets(actor)).find((x) => x.id === t.id)!;
  }

  /** 키만 넣으면: 그 키로 볼 수 있는 서비스·프로젝트 목록 (고르기용) */
  async discover(actor: Actor, input: z.infer<typeof DiscoverBody>) {
    require(actor, "repo.manage");
    const c = await this.conn(actor, input.provider, input.connectionId);
    let token = c?.token ?? input.token ?? null;
    if (!token && input.targetId) {
      const t = await this.target(actor, input.targetId);
      if (t.provider !== input.provider) throw invalid("플랫폼이 다른 배포 대상의 토큰은 쓸 수 없습니다");
      token = t.tokenSealed ? open(t.tokenSealed) : null;
    }
    if (!TOKENLESS.includes(input.provider) && !token) throw invalid("API 토큰을 넣어 주세요");
    try {
      const r = input.provider === "github" ? await this.workflowList(actor.projectId) : await discover(this.bases, input.provider, token, (c ? c.teamId : input.teamId) || null);
      const used = new Set((await this.targets(actor)).map((t) => `${t.provider}:${t.externalId}`));
      return { ...r, items: r.items.map((i) => ({ ...i, suggestedName: suggestName(i.name), linked: used.has(`${input.provider}:${i.id}`) })) };
    } catch (e) {
      if (e instanceof DeployError) throw invalid(e.message);
      throw e;
    }
  }

  async removeTarget(actor: Actor, id: string) {
    require(actor, "repo.manage");
    const t = await this.target(actor, id);
    await this.db.delete(ticketDeployments).where(eq(ticketDeployments.targetId, t.id));
    await this.db.delete(deployments).where(eq(deployments.targetId, t.id));
    await this.db.delete(deployTargets).where(eq(deployTargets.id, t.id));
    return { removed: true };
  }

  /** GitHub Actions 배포: 연결한 저장소 */
  private async repo(projectId: string) {
    const [r] = await this.db.select().from(repoLinks).where(eq(repoLinks.projectId, projectId));
    if (!r || !this.gh) throw invalid("GitHub Actions 배포는 먼저 설정 → GitHub 저장소를 연결해야 합니다");
    return { r, gh: this.gh };
  }

  private githubWhy(e: unknown, workflow?: string): never {
    if (e instanceof GithubError) {
      if (e.status === 403) throw new DeployError(403, "GitHub App 에 Actions 읽기 권한이 없습니다. App 설정 → Permissions 에서 Actions 를 Read 로 켜고 설치 화면에서 수락하세요");
      if (e.status === 404) throw new DeployError(404, workflow ? `워크플로 파일을 찾을 수 없습니다: ${workflow} (.github/workflows 아래 파일 이름)` : "저장소를 찾을 수 없습니다");
      throw new DeployError(502, `GitHub 오류 ${e.status}: ${e.message}`);
    }
    throw e;
  }

  /** 고르기용: 저장소의 워크플로 (파일 이름이 ID) */
  private async workflowList(projectId: string) {
    const { r, gh } = await this.repo(projectId);
    const list = await gh.workflows(r.installationId, r.repoId, r.fullName).catch((e) => this.githubWhy(e));
    const file = (p: string) => p.split("/").pop()!;
    // 이름에 deploy·release 가 든 것을 앞에
    const score = (w: { name: string; path: string }) => (/deploy|release|배포|publish|cd\b/i.test(`${w.name} ${w.path}`) ? 0 : 1);
    return {
      items: list
        .filter((w) => w.path.startsWith(".github/workflows/"))
        .sort((a, b) => score(a) - score(b) || a.path.localeCompare(b.path))
        .map((w) => ({ id: file(w.path), name: w.name, detail: w.path })),
    };
  }

  /** 배포 워크플로의 최근 실행 → 배포 (teamId 칸은 브랜치 거르기) */
  private async githubRuns(t: typeof deployTargets.$inferSelect): Promise<RemoteDeploy[]> {
    const [r] = await this.db.select().from(repoLinks).where(eq(repoLinks.projectId, t.projectId));
    const gh = this.gh;
    if (!r || !gh) throw new DeployError(400, "GitHub 저장소 연결이 없어 워크플로 실행을 읽을 수 없습니다 (설정 → GitHub 저장소)");
    const runs = await gh.workflowRuns(r.installationId, r.repoId, r.fullName, t.externalId, t.teamId).catch((e) => this.githubWhy(e, t.externalId));
    return runs.map((x) => ({
      externalId: String(x.id),
      status: runStatus(x.status, x.conclusion),
      commitSha: x.head_sha,
      branch: x.head_branch,
      url: x.html_url,
      startedAt: new Date(x.run_started_at ?? x.created_at),
    }));
  }

  private async target(actor: Actor, id: string) {
    assertId(id, "배포 대상");
    const [t] = await this.db
      .select()
      .from(deployTargets)
      .where(and(eq(deployTargets.id, id), eq(deployTargets.projectId, actor.projectId)));
    if (!t) throw notFound("배포 대상이 없습니다");
    return t;
  }

  /** 지금 바로 확인 (화면의 "지금 확인") */
  async syncNow(actor: Actor, id: string) {
    const t = await this.target(actor, id);
    const r = await this.sync(t.id);
    return { ...r, target: (await this.targets(actor)).find((x) => x.id === t.id)! };
  }

  // ───────────── 읽어 오기와 티켓 묶기 ─────────────

  async sync(targetId: string): Promise<{ fetched: number; linked: number; error: string | null }> {
    if (this.syncing.has(targetId)) return { fetched: 0, linked: 0, error: null };
    this.syncing.add(targetId);
    try {
      const [t] = await this.db.select().from(deployTargets).where(eq(deployTargets.id, targetId));
      if (!t) return { fetched: 0, linked: 0, error: "없음" };
      let remote;
      try {
        remote = t.provider === "github" ? await this.githubRuns(t) : await listDeployments(this.bases, t, t.tokenSealed ? open(t.tokenSealed) : null);
      } catch (e) {
        const msg = e instanceof DeployError ? e.message : `배포 목록을 읽지 못했습니다: ${(e as Error).message}`;
        await this.db.update(deployTargets).set({ lastSyncAt: new Date(), lastError: msg }).where(eq(deployTargets.id, t.id));
        return { fetched: 0, linked: 0, error: msg };
      }
      for (const d of remote) {
        await this.db
          .insert(deployments)
          .values({ targetId: t.id, ...d })
          .onConflictDoUpdate({
            target: [deployments.targetId, deployments.externalId],
            set: { status: d.status, commitSha: d.commitSha, branch: d.branch, url: d.url },
          });
      }
      let linked = 0;
      const ready = await this.db
        .select()
        .from(deployments)
        .where(and(eq(deployments.targetId, t.id), eq(deployments.status, "ready"), isNull(deployments.linkedAt)))
        .orderBy(asc(deployments.startedAt));
      for (const d of ready) linked += await this.link(t, d);
      await this.db.update(deployTargets).set({ lastSyncAt: new Date(), lastError: null }).where(eq(deployTargets.id, t.id));
      return { fetched: remote.length, linked, error: null };
    } finally {
      this.syncing.delete(targetId);
    }
  }

  /** 성공한 배포 하나에 처음 들어간 티켓들을 묶는다 */
  private async link(t: typeof deployTargets.$inferSelect, d: typeof deployments.$inferSelect): Promise<number> {
    let count = 0;
    if (d.commitSha) {
      const done = this.db.select({ id: ticketDeployments.ticketId }).from(ticketDeployments).where(eq(ticketDeployments.targetId, t.id));
      const candidates = await this.db
        .select()
        .from(tickets)
        .where(and(eq(tickets.projectId, t.projectId), isNotNull(tickets.mergeSha), notInArray(tickets.id, done)))
        .orderBy(asc(tickets.createdAt))
        .limit(MAX_CANDIDATES);
      // GitHub·GitLab 어느 쪽이든 (App 이 없는 GitHub 연결이면 비교하지 않는다)
      const repo = candidates.length ? await hostFor(this.db, this.gh, t.projectId).catch(() => null) : null;
      for (const c of candidates) {
        if (!(await this.contains(repo, c.mergeSha!, d.commitSha))) continue;
        await this.db.insert(ticketDeployments).values({ ticketId: c.id, targetId: t.id, deploymentId: d.id }).onConflictDoNothing();
        await this.db.insert(ticketEvents).values({
          orgId: t.orgId,
          ticketId: c.id,
          type: "deployed",
          actorId: null,
          payload: { target: t.name, environment: t.environment, url: d.url, deployment: d.externalId, commit: d.commitSha },
        });
        count++;
      }
    }
    await this.db.update(deployments).set({ linkedAt: new Date() }).where(eq(deployments.id, d.id));
    return count;
  }

  /** 배포 커밋에 머지 커밋이 들어 있나 */
  private async contains(repo: RepoHost | null, mergeSha: string, deploySha: string): Promise<boolean> {
    if (mergeSha === deploySha) return true;
    if (!repo) return false;
    try {
      const r = await repo.compare(mergeSha, deploySha);
      return r.behindBy === 0;
    } catch (e) {
      if (e instanceof HostError && (e.status === 404 || e.status === 422 || e.status === 400)) return false; // 모르는 커밋
      throw e;
    }
  }

  // ───────────── 보기 ─────────────

  /** 최근 배포와 각 배포에 묶인 티켓 (Release Group) */
  async deployments(actor: Actor, q: { targetId?: string; limit?: number } = {}) {
    const ts = await this.targets(actor);
    const ids = q.targetId ? ts.filter((t) => t.id === q.targetId).map((t) => t.id) : ts.map((t) => t.id);
    if (!ids.length) return [];
    const rows = await this.db
      .select()
      .from(deployments)
      .where(inArray(deployments.targetId, ids))
      .orderBy(desc(deployments.startedAt))
      .limit(q.limit ?? 30);
    const linked = rows.length
      ? await this.db
          .select({ deploymentId: ticketDeployments.deploymentId, id: tickets.id, key: tickets.key, title: tickets.title })
          .from(ticketDeployments)
          .innerJoin(tickets, eq(tickets.id, ticketDeployments.ticketId))
          .where(inArray(ticketDeployments.deploymentId, rows.map((r) => r.id)))
      : [];
    const byId = new Map(ts.map((t) => [t.id, t]));
    return rows.map((r) => ({
      ...r,
      target: { id: r.targetId, name: byId.get(r.targetId)!.name, environment: byId.get(r.targetId)!.environment, provider: byId.get(r.targetId)!.provider },
      tickets: linked.filter((l) => l.deploymentId === r.id).map(({ deploymentId: _d, ...x }) => x),
    }));
  }

  /** 티켓 하나가 어느 대상에 언제 나갔는지 */
  async forTicket(actor: Actor, ticketId: string) {
    assertId(ticketId, "티켓");
    const [t] = await this.db.select({ id: tickets.id, mergeSha: tickets.mergeSha }).from(tickets).where(and(eq(tickets.id, ticketId), eq(tickets.projectId, actor.projectId)));
    if (!t) throw notFound("티켓이 없습니다");
    const out = await this.db
      .select({
        targetId: deployTargets.id,
        name: deployTargets.name,
        environment: deployTargets.environment,
        deployedAt: deployments.startedAt,
        url: deployments.url,
        commitSha: deployments.commitSha,
      })
      .from(ticketDeployments)
      .innerJoin(deployTargets, eq(deployTargets.id, ticketDeployments.targetId))
      .innerJoin(deployments, eq(deployments.id, ticketDeployments.deploymentId))
      .where(eq(ticketDeployments.ticketId, t.id));
    const targets = await this.targets(actor);
    return {
      merged: !!t.mergeSha,
      targets: targets.map((x) => {
        const hit = out.find((o) => o.targetId === x.id);
        return { id: x.id, name: x.name, environment: x.environment, provider: x.provider, deployedAt: hit?.deployedAt ?? null, url: hit?.url ?? null };
      }),
    };
  }

  /** 보드 카드용: 티켓 → 나간 환경들 */
  async board(actor: Actor) {
    const rows = await this.db
      .select({ ticketId: ticketDeployments.ticketId, name: deployTargets.name, environment: deployTargets.environment })
      .from(ticketDeployments)
      .innerJoin(deployTargets, eq(deployTargets.id, ticketDeployments.targetId))
      .where(eq(deployTargets.projectId, actor.projectId));
    const out: Record<string, { name: string; environment: string }[]> = {};
    for (const r of rows) (out[r.ticketId] ??= []).push({ name: r.name, environment: r.environment });
    return out;
  }
}
