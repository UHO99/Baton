/**
 * Vercel Integration (OAuth) 연결: 토큰을 손으로 만들어 붙이는 대신, 팀장이 "Vercel 연결"을 누르면
 * Vercel 설치 화면에서 팀(또는 개인 계정)과 프로젝트를 고르고, 돌아온 code를 서버가 토큰으로 바꿔 봉인해 둔다.
 *
 * 준비 (한 번, 팀장): Vercel Integration Console에서 Integration을 만들고
 *   - Redirect URL: {API 주소}/vercel/callback
 *   - 권한: Projects·Deployments 읽기 (빌드 로그도 보려면 Deployments)
 * 그 Integration의 slug·Client ID·Client Secret을 Control Plane 설정에 넣는다 (.env의 VERCEL_INTEGRATION_* 가 있으면 그것이 우선).
 */
import { randomBytes } from "node:crypto";
import { and, eq } from "drizzle-orm";
import { z } from "zod";
import type { Db } from "../db/client.js";
import { deployTargets, platformConnections } from "../db/schema.js";
import { type Actor, require } from "../domain/access.js";
import { assertId, invalid, notFound } from "../domain/errors.js";
import { readSetup, writeSetup } from "../setup/store.js";
import { type DeployBases, platformMessage } from "./adapters.js";
import { open, seal } from "./secrets.js";

export interface VercelIntegrationConfig {
  slug: string;
  clientId: string;
  clientSecret: string;
  source: "env" | "setup";
}

export function readVercelIntegration(env: NodeJS.ProcessEnv = process.env): VercelIntegrationConfig | null {
  if (env.VERCEL_INTEGRATION_SLUG && env.VERCEL_INTEGRATION_CLIENT_ID && env.VERCEL_INTEGRATION_CLIENT_SECRET)
    return { slug: env.VERCEL_INTEGRATION_SLUG, clientId: env.VERCEL_INTEGRATION_CLIENT_ID, clientSecret: env.VERCEL_INTEGRATION_CLIENT_SECRET, source: "env" };
  const v = readSetup(env).vercel;
  if (!v) return null;
  try {
    return { slug: v.slug, clientId: v.clientId, clientSecret: open(v.sealedSecret), source: "setup" };
  } catch {
    return null;
  }
}

export const IntegrationBody = z.object({
  slug: z.string().trim().regex(/^[a-z0-9][a-z0-9-]{1,60}$/, "Integration 주소 이름(slug)은 영문 소문자·숫자·- (vercel.com/integrations/<이것>)"),
  clientId: z.string().trim().regex(/^[A-Za-z0-9_-]{6,100}$/, "Client ID 형식이 아닙니다 (oac_…)"),
  clientSecret: z.string().trim().regex(/^[\x21-\x7e]{8,200}$/, "Client Secret 형식이 아닙니다 (공백·한글이 섞였는지 확인하세요)"),
});

const STATE_TTL = 30 * 60_000;

export class VercelIntegrationService {
  private states = new Map<string, { at: number; projectId: string; orgId: string; userId: string }>();

  constructor(
    private readonly db: Db,
    private readonly bases: DeployBases,
    /** Vercel 웹 주소 (설치 화면). 테스트에서 가짜 서버로 */
    private readonly web: string,
    /** 이 API의 바깥 주소 (Redirect URL을 만들 때) */
    private readonly apiPublicUrl: string,
  ) {}

  redirectUrl() {
    return `${this.apiPublicUrl.replace(/\/+$/, "")}/vercel/callback`;
  }

  /** 설정 상태와 이 프로젝트의 연결 (토큰 없음) */
  async info(actor: Actor) {
    const cfg = readVercelIntegration();
    const connections = await this.db
      .select({ id: platformConnections.id, teamId: platformConnections.teamId, label: platformConnections.label, createdAt: platformConnections.createdAt })
      .from(platformConnections)
      .where(and(eq(platformConnections.projectId, actor.projectId), eq(platformConnections.provider, "vercel")));
    return {
      configured: !!cfg,
      slug: cfg?.slug ?? null,
      clientId: cfg?.clientId ?? null,
      source: cfg?.source ?? null,
      redirectUrl: this.redirectUrl(),
      consoleUrl: `${this.web}/dashboard/integrations/console`,
      connections,
    };
  }

  /** Integration 정보 저장 (서버 전체 설정, 팀장) */
  async saveIntegration(actor: Actor, input: z.infer<typeof IntegrationBody>) {
    require(actor, "repo.manage");
    if (process.env.VERCEL_INTEGRATION_CLIENT_SECRET) throw invalid(".env의 VERCEL_INTEGRATION_* 값이 우선합니다. .env에서 지운 뒤 다시 저장하세요");
    const s = readSetup();
    s.vercel = { slug: input.slug, clientId: input.clientId, sealedSecret: seal(input.clientSecret), savedAt: new Date().toISOString() };
    await writeSetup(s);
    return { saved: true };
  }

  /** 설치 화면 주소 (state: 이 프로젝트·이 팀장) */
  connectUrl(actor: Actor) {
    require(actor, "repo.manage");
    const cfg = readVercelIntegration();
    if (!cfg) throw invalid("먼저 Vercel Integration 정보(slug·Client ID·Secret)를 넣어 주세요");
    for (const [k, v] of this.states) if (Date.now() - v.at > STATE_TTL) this.states.delete(k);
    const state = randomBytes(16).toString("hex");
    this.states.set(state, { at: Date.now(), projectId: actor.projectId, orgId: actor.orgId, userId: actor.userId });
    return { url: `${this.web}/integrations/${encodeURIComponent(cfg.slug)}/new?state=${state}` };
  }

  /** Vercel이 돌려보낸 code → 토큰 (한 번, 30분 안) → 봉인 저장. 같은 팀을 다시 연결하면 토큰을 바꾸고, 그 연결을 쓰는 배포 대상도 함께 */
  async callback(q: { code?: string; state?: string; teamId?: string; configurationId?: string }) {
    const st = q.state ? this.states.get(q.state) : undefined;
    if (!st || Date.now() - st.at > STATE_TTL) throw invalid("연결 요청이 만료되었거나 올바르지 않습니다. Control Plane에서 'Vercel 연결'을 다시 눌러 주세요");
    this.states.delete(q.state!);
    if (!q.code || !/^[A-Za-z0-9_.-]{4,200}$/.test(q.code)) throw invalid("Vercel이 코드를 주지 않았습니다");
    const cfg = readVercelIntegration();
    if (!cfg) throw invalid("Vercel Integration 설정이 없습니다");
    let res: Response;
    try {
      res = await fetch(new URL("/v2/oauth/access_token", this.bases.vercel), {
        method: "POST",
        headers: { "content-type": "application/x-www-form-urlencoded", accept: "application/json" },
        body: new URLSearchParams({ client_id: cfg.clientId, client_secret: cfg.clientSecret, code: q.code, redirect_uri: this.redirectUrl() }),
      });
    } catch (e) {
      throw invalid(`Vercel에 연결할 수 없습니다: ${(e as Error).message}`);
    }
    if (!res.ok) throw invalid(`Vercel이 코드를 토큰으로 바꿔 주지 않았습니다 (${res.status}: ${await platformMessage(res)}). Redirect URL이 ${this.redirectUrl()} 인지, Client Secret이 맞는지 확인하세요`);
    const j = (await res.json()) as { access_token?: string; team_id?: string | null; installation_id?: string };
    if (!j.access_token) throw invalid("Vercel 응답에 토큰이 없습니다");
    const teamId = j.team_id ?? q.teamId ?? null;
    const label = teamId ? await this.teamName(j.access_token, teamId) : "개인 계정";
    const sealed = seal(j.access_token);
    const [same] = await this.db
      .select({ id: platformConnections.id })
      .from(platformConnections)
      .where(and(eq(platformConnections.projectId, st.projectId), eq(platformConnections.provider, "vercel"), teamId ? eq(platformConnections.teamId, teamId) : eq(platformConnections.label, "개인 계정")));
    if (same) {
      await this.db.update(platformConnections).set({ tokenSealed: sealed, label, configurationId: q.configurationId ?? j.installation_id ?? null }).where(eq(platformConnections.id, same.id));
      await this.db.update(deployTargets).set({ tokenSealed: sealed, lastError: null }).where(eq(deployTargets.connectionId, same.id));
      return { id: same.id, label, reconnected: true };
    }
    const [row] = await this.db
      .insert(platformConnections)
      .values({ orgId: st.orgId, projectId: st.projectId, provider: "vercel", teamId, label, configurationId: q.configurationId ?? j.installation_id ?? null, tokenSealed: sealed, createdBy: st.userId })
      .returning({ id: platformConnections.id });
    return { id: row!.id, label, reconnected: false };
  }

  private async teamName(token: string, teamId: string) {
    try {
      const r = await fetch(new URL(`/v2/teams/${encodeURIComponent(teamId)}`, this.bases.vercel), { headers: { authorization: `Bearer ${token}` } });
      if (r.ok) return ((await r.json()) as { name?: string; slug?: string }).name ?? teamId;
    } catch {
      /* 이름은 없어도 된다 */
    }
    return teamId;
  }

  /** 배포 대상이 쓸 토큰·팀 (연결 ID로) */
  async credentials(actor: Actor, connectionId: string) {
    assertId(connectionId, "Vercel 연결");
    const [c] = await this.db
      .select()
      .from(platformConnections)
      .where(and(eq(platformConnections.id, connectionId), eq(platformConnections.projectId, actor.projectId)));
    if (!c) throw notFound("Vercel 연결이 없습니다");
    return { id: c.id, token: open(c.tokenSealed), sealed: c.tokenSealed, teamId: c.teamId };
  }

  async disconnect(actor: Actor, id: string) {
    require(actor, "repo.manage");
    const c = await this.credentials(actor, id);
    const used = await this.db.select({ id: deployTargets.id }).from(deployTargets).where(eq(deployTargets.connectionId, c.id));
    if (used.length) throw invalid(`이 연결을 쓰는 배포 대상이 ${used.length}개 있습니다. 먼저 지우거나 다른 토큰으로 바꾸세요`);
    await this.db.delete(platformConnections).where(eq(platformConnections.id, c.id));
    return { removed: true };
  }
}
