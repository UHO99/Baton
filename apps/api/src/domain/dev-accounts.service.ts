/**
 * 개발 계정 (8단계): dev·local-copy 테스트 로그인 계정과 외부 서비스 샌드박스 계정.
 *
 * 권한 (기획서 표):  팀장·개발자 = 등록·열람(dev, local-copy),  기획자 = local-copy 계정만 열람.
 * 비밀값은 목록에 나오지 않고, [보기]·[복사]를 누를 때만 풀어 준다. 감사 로그에 남고(audit.ts), 누가 봤는지 기억한다.
 * 그 사람이 프로젝트에서 나가거나 역할이 바뀌어 더는 볼 수 없게 되면 그 계정에 "교체 필요"를 단다.
 */
import { and, asc, eq, inArray } from "drizzle-orm";
import { can, type Role } from "@cp/shared";
import { z } from "zod";
import type { Db } from "../db/client.js";
import { devAccountReveals, devAccounts, users } from "../db/schema.js";
import { open, seal } from "../deploy/secrets.js";
import { type Actor, require } from "./access.js";
import { assertId, invalid, notFound } from "./errors.js";

/** 이름·주소에 prod가 보이면 운영 계정으로 보고 막는다 (실수 방지용. "운영자 계정" 같은 dev 계정 이름은 막지 않는다) */
const PROD_HINT = /(^|[^a-z])(prod|production)([^a-z]|$)/i;

const Base = {
  label: z.string().trim().min(1).max(60),
  service: z.string().trim().max(80).default(""),
  loginUrl: z
    .string()
    .trim()
    .max(300)
    .refine((u) => !u || /^https?:\/\//.test(u), "로그인 주소는 http:// 또는 https://로 시작해야 합니다")
    .optional(),
  username: z.string().trim().max(200).default(""),
  note: z.string().trim().max(500).default(""),
};

export const NewDevAccount = z.object({
  ...Base,
  environment: z.enum(["dev", "local-copy"], { message: "환경은 dev 또는 local-copy만 됩니다 (운영 계정은 등록할 수 없습니다)" }),
  secret: z.string().min(1, "비밀번호(또는 키)가 필요합니다").max(2000),
});

export const UpdateDevAccount = z.object({
  label: Base.label.optional(),
  service: z.string().trim().max(80).optional(),
  loginUrl: Base.loginUrl,
  username: z.string().trim().max(200).optional(),
  note: z.string().trim().max(500).optional(),
  /** 주면 비밀값을 바꾼다 (교체 필요 표시도 지운다) */
  secret: z.string().min(1).max(2000).optional(),
});

/** 이 역할이 이 환경의 계정을 볼 수 있나 */
export function canView(role: Role, env: "dev" | "local-copy"): boolean {
  return env === "dev" ? can(role, "devAccount.view.dev") : can(role, "devAccount.view.localCopy");
}

export class DevAccountsService {
  constructor(private readonly db: Db) {}

  /** 볼 수 있는 계정 목록 (비밀값 없이) */
  async list(actor: Actor) {
    const rows = await this.db
      .select()
      .from(devAccounts)
      .where(eq(devAccounts.projectId, actor.projectId))
      .orderBy(asc(devAccounts.environment), asc(devAccounts.label));
    return rows.filter((r) => canView(actor.role, r.environment)).map((r) => this.view(r));
  }

  private view(r: typeof devAccounts.$inferSelect) {
    const { secretSealed: _s, orgId: _o, ...rest } = r;
    return rest;
  }

  private async get(actor: Actor, id: string) {
    assertId(id, "개발 계정");
    const [r] = await this.db
      .select()
      .from(devAccounts)
      .where(and(eq(devAccounts.id, id), eq(devAccounts.projectId, actor.projectId)));
    if (!r || !canView(actor.role, r.environment)) throw notFound("개발 계정이 없습니다");
    return r;
  }

  private guardProd(input: { label?: string; service?: string; loginUrl?: string }) {
    for (const v of [input.label, input.service, input.loginUrl]) {
      if (v && PROD_HINT.test(v)) throw invalid(`운영(prod) 계정으로 보입니다: "${v}". 운영 계정은 등록할 수 없습니다`);
    }
  }

  async create(actor: Actor, input: z.infer<typeof NewDevAccount>) {
    require(actor, "devAccount.register");
    this.guardProd(input);
    const [r] = await this.db
      .insert(devAccounts)
      .values({
        orgId: actor.orgId,
        projectId: actor.projectId,
        label: input.label,
        environment: input.environment,
        service: input.service,
        loginUrl: input.loginUrl || null,
        username: input.username,
        note: input.note,
        secretSealed: seal(input.secret),
        createdBy: actor.userId,
        updatedBy: actor.userId,
      })
      .returning();
    return this.view(r!);
  }

  async update(actor: Actor, id: string, input: z.infer<typeof UpdateDevAccount>) {
    require(actor, "devAccount.register");
    const cur = await this.get(actor, id);
    this.guardProd(input);
    const { secret, ...fields } = input;
    const [r] = await this.db
      .update(devAccounts)
      .set({
        ...fields,
        ...(fields.loginUrl !== undefined ? { loginUrl: fields.loginUrl || null } : {}),
        ...(secret ? { secretSealed: seal(secret), secretUpdatedAt: new Date(), needsRotation: null } : {}),
        updatedBy: actor.userId,
      })
      .where(eq(devAccounts.id, cur.id))
      .returning();
    // 비밀값을 바꾸면 예전에 본 사람 기록은 의미가 없다
    if (secret) await this.db.delete(devAccountReveals).where(eq(devAccountReveals.accountId, cur.id));
    return this.view(r!);
  }

  async remove(actor: Actor, id: string) {
    require(actor, "devAccount.register");
    const cur = await this.get(actor, id);
    await this.db.delete(devAccountReveals).where(eq(devAccountReveals.accountId, cur.id));
    await this.db.delete(devAccounts).where(eq(devAccounts.id, cur.id));
    return { removed: true };
  }

  /** 비밀값 풀기 ([보기]·[복사]). 호출마다 감사 로그에 남는다 */
  async reveal(actor: Actor, id: string) {
    const r = await this.get(actor, id);
    await this.db
      .insert(devAccountReveals)
      .values({ accountId: r.id, userId: actor.userId })
      .onConflictDoUpdate({ target: [devAccountReveals.accountId, devAccountReveals.userId], set: { lastAt: new Date() } });
    return { secret: open(r.secretSealed) };
  }

  /** 누가 봤는지 (등록 권한이 있는 사람만) */
  async viewers(actor: Actor, id: string) {
    require(actor, "devAccount.register");
    const r = await this.get(actor, id);
    return this.db
      .select({ userId: devAccountReveals.userId, name: users.name, login: users.githubLogin, lastAt: devAccountReveals.lastAt })
      .from(devAccountReveals)
      .innerJoin(users, eq(users.id, devAccountReveals.userId))
      .where(eq(devAccountReveals.accountId, r.id));
  }

  /**
   * 멤버가 나가거나 역할이 바뀌었을 때: 그 사람이 본 계정 중 이제 볼 수 없는 것에 "교체 필요"를 단다.
   * newRole이 없으면 나간 것.
   */
  async flagAfterMemberChange(projectId: string, userId: string, name: string, newRole: Role | null) {
    const seen = await this.db
      .select({ id: devAccounts.id, environment: devAccounts.environment })
      .from(devAccountReveals)
      .innerJoin(devAccounts, eq(devAccounts.id, devAccountReveals.accountId))
      .where(and(eq(devAccountReveals.userId, userId), eq(devAccounts.projectId, projectId)));
    const lost = seen.filter((s) => !newRole || !canView(newRole, s.environment)).map((s) => s.id);
    if (!lost.length) return 0;
    const reason = newRole ? `${name}님의 역할이 바뀌어 더는 볼 수 없지만, 전에 비밀값을 봤습니다` : `${name}님이 프로젝트에서 나갔지만, 전에 비밀값을 봤습니다`;
    await this.db.update(devAccounts).set({ needsRotation: reason }).where(inArray(devAccounts.id, lost));
    return lost.length;
  }
}
