/**
 * 로그인 세션, OAuth state, 데스크톱 일회용 코드.
 * 토큰·state·코드는 원문 대신 SHA-256 해시만 DB에 둔다.
 */
import { createHash, randomBytes } from "node:crypto";
import { and, asc, eq, gt, isNull, sql } from "drizzle-orm";
import type { Db } from "../db/client.js";
import { apiTokens, loginCodes, memberships, oauthStates, projects, sessions, users } from "../db/schema.js";
import { invalid } from "../domain/errors.js";
import type { AuthConfig } from "./config.js";
import type { GithubUser } from "./github.js";

const hash = (v: string) => createHash("sha256").update(v).digest("hex");
const token = () => randomBytes(32).toString("base64url");
const later = (ms: number) => new Date(Date.now() + ms);

/** 로그인 후 돌아갈 주소 검사. 웹은 허용된 출처만, 데스크톱은 이 PC의 루프백 주소만 허용한다. (열린 리다이렉트 방지) */
export function checkRedirect(cfg: AuthConfig, kind: "web" | "desktop", redirect: string): string {
  let u: URL;
  try {
    u = new URL(redirect);
  } catch {
    throw invalid("돌아갈 주소가 올바르지 않습니다");
  }
  if (kind === "web" && !cfg.webOrigins.includes(u.origin)) throw invalid("허용되지 않은 주소로는 돌아갈 수 없습니다");
  if (kind === "desktop" && !(u.protocol === "http:" && u.hostname === "127.0.0.1" && u.port && u.pathname === "/callback")) {
    throw invalid("데스크톱 로그인은 http://127.0.0.1:<포트>/callback 으로만 돌아갈 수 있습니다");
  }
  return u.toString();
}

export class AuthService {
  constructor(
    private readonly db: Db,
    private readonly cfg: AuthConfig,
  ) {}

  async createState(kind: "web" | "desktop", redirect: string): Promise<string> {
    const state = token();
    await this.db.insert(oauthStates).values({ stateHash: hash(state), kind, redirect, expiresAt: later(10 * 60_000) });
    return state;
  }

  /** state를 한 번만 쓰도록 소비한다. 없거나 만료·재사용이면 오류. */
  async consumeState(state: string): Promise<{ kind: "web" | "desktop"; redirect: string }> {
    const [row] = await this.db
      .update(oauthStates)
      .set({ usedAt: new Date() })
      .where(and(eq(oauthStates.stateHash, hash(state)), isNull(oauthStates.usedAt), gt(oauthStates.expiresAt, new Date())))
      .returning({ kind: oauthStates.kind, redirect: oauthStates.redirect });
    if (!row) throw invalid("로그인 요청이 만료되었거나 이미 사용되었습니다. 처음부터 다시 로그인하세요");
    return row;
  }

  /**
   * GitHub 사용자를 우리 사용자와 잇는다.
   * github_id가 같으면 그 사용자(아이디가 바뀌었으면 갱신), 없으면 초대 때 만든 같은 아이디의 사용자, 그것도 없으면 새로 만든다.
   */
  async upsertUser(g: GithubUser): Promise<{ id: string }> {
    const name = g.name?.trim() || g.login;
    const [byId] = await this.db.select().from(users).where(eq(users.githubId, g.id));
    if (byId) {
      await this.db.update(users).set({ githubLogin: g.login, name }).where(eq(users.id, byId.id));
      return { id: byId.id };
    }
    const [byLogin] = await this.db.select().from(users).where(sql`lower(${users.githubLogin}) = lower(${g.login})`);
    if (byLogin) {
      if (byLogin.githubId !== null) throw invalid("이 GitHub 아이디는 다른 계정에 연결되어 있습니다. 관리자에게 문의하세요");
      await this.db.update(users).set({ githubId: g.id, githubLogin: g.login, name }).where(eq(users.id, byLogin.id));
      return { id: byLogin.id };
    }
    const [created] = await this.db.insert(users).values({ githubId: g.id, githubLogin: g.login, name }).returning({ id: users.id });
    return created!;
  }

  async userIdByLogin(login: string): Promise<string | null> {
    const [u] = await this.db.select({ id: users.id }).from(users).where(sql`lower(${users.githubLogin}) = lower(${login})`);
    return u?.id ?? null;
  }

  async createSession(userId: string): Promise<{ token: string; expiresAt: Date }> {
    const t = token();
    const expiresAt = later(this.cfg.sessionDays * 86_400_000);
    await this.db.insert(sessions).values({ tokenHash: hash(t), userId, expiresAt });
    return { token: t, expiresAt };
  }

  /** 세션 토큰 → 사용자 ID. 만료됐으면 null. 마지막 사용 시각은 10분에 한 번만 갱신한다. */
  async resolveSession(t: string | undefined): Promise<string | null> {
    if (!t) return null;
    const [s] = await this.db
      .select()
      .from(sessions)
      .where(and(eq(sessions.tokenHash, hash(t)), gt(sessions.expiresAt, new Date())));
    if (!s) return null;
    if (Date.now() - s.lastUsedAt.getTime() > 10 * 60_000) {
      await this.db.update(sessions).set({ lastUsedAt: new Date() }).where(eq(sessions.tokenHash, s.tokenHash));
    }
    return s.userId;
  }

  async revokeSession(t: string | undefined): Promise<void> {
    if (t) await this.db.delete(sessions).where(eq(sessions.tokenHash, hash(t)));
  }

  async createLoginCode(userId: string): Promise<string> {
    const code = token();
    await this.db.insert(loginCodes).values({ codeHash: hash(code), userId, expiresAt: later(60_000) });
    return code;
  }

  /** 데스크톱 일회용 코드 → 세션. 60초 안에 한 번만. */
  async exchangeLoginCode(code: string): Promise<{ token: string; expiresAt: Date }> {
    const [row] = await this.db
      .update(loginCodes)
      .set({ usedAt: new Date() })
      .where(and(eq(loginCodes.codeHash, hash(code)), isNull(loginCodes.usedAt), gt(loginCodes.expiresAt, new Date())))
      .returning({ userId: loginCodes.userId });
    if (!row) throw invalid("로그인 코드가 만료되었거나 이미 사용되었습니다. 다시 로그인하세요");
    return this.createSession(row.userId);
  }

  // ───── 개인 API 토큰 (CLI·VS Code·herdr) ─────

  static readonly TOKEN_PREFIX = "cpat_";

  async createApiToken(userId: string, name: string, days = 90): Promise<{ id: string; token: string; expiresAt: Date }> {
    const t = `${AuthService.TOKEN_PREFIX}${token()}`;
    const expiresAt = later(days * 86_400_000);
    const [row] = await this.db
      .insert(apiTokens)
      .values({ tokenHash: hash(t), userId, name: name.slice(0, 100) || "토큰", expiresAt })
      .returning({ id: apiTokens.id });
    return { id: row!.id, token: t, expiresAt };
  }

  /** 데스크톱 로그인과 같은 일회용 코드를 API 토큰으로 바꾼다. (CLI 로그인) */
  async exchangeLoginCodeForToken(code: string, name: string) {
    const [row] = await this.db
      .update(loginCodes)
      .set({ usedAt: new Date() })
      .where(and(eq(loginCodes.codeHash, hash(code)), isNull(loginCodes.usedAt), gt(loginCodes.expiresAt, new Date())))
      .returning({ userId: loginCodes.userId });
    if (!row) throw invalid("로그인 코드가 만료되었거나 이미 사용되었습니다. 다시 로그인하세요");
    return this.createApiToken(row.userId, name);
  }

  async resolveApiToken(t: string): Promise<string | null> {
    if (!t.startsWith(AuthService.TOKEN_PREFIX)) return null;
    const [row] = await this.db
      .select()
      .from(apiTokens)
      .where(and(eq(apiTokens.tokenHash, hash(t)), isNull(apiTokens.revokedAt), gt(apiTokens.expiresAt, new Date())));
    if (!row) return null;
    if (!row.lastUsedAt || Date.now() - row.lastUsedAt.getTime() > 10 * 60_000) {
      await this.db.update(apiTokens).set({ lastUsedAt: new Date() }).where(eq(apiTokens.id, row.id));
    }
    return row.userId;
  }

  async listApiTokens(userId: string) {
    return this.db
      .select({ id: apiTokens.id, name: apiTokens.name, createdAt: apiTokens.createdAt, lastUsedAt: apiTokens.lastUsedAt, expiresAt: apiTokens.expiresAt })
      .from(apiTokens)
      .where(and(eq(apiTokens.userId, userId), isNull(apiTokens.revokedAt)));
  }

  /** 자기 토큰만 폐기할 수 있다. 토큰 원문으로 폐기(로그아웃)할 수도 있다. */
  async revokeApiToken(userId: string, by: { id?: string; token?: string }) {
    const cond = by.token ? eq(apiTokens.tokenHash, hash(by.token)) : eq(apiTokens.id, by.id!);
    const [row] = await this.db
      .update(apiTokens)
      .set({ revokedAt: new Date() })
      .where(and(cond, eq(apiTokens.userId, userId), isNull(apiTokens.revokedAt)))
      .returning({ id: apiTokens.id });
    if (!row) throw invalid("토큰이 없거나 이미 폐기되었습니다");
    return row;
  }

  /** 로그인한 사용자와, 멤버로 속한 프로젝트(멤버 목록 포함) */
  async me(userId: string) {
    const [u] = await this.db
      .select({ id: users.id, login: users.githubLogin, name: users.name })
      .from(users)
      .where(eq(users.id, userId));
    if (!u) return null;
    const mine = await this.db
      .select({ id: projects.id, key: projects.key, name: projects.name, role: memberships.role, ticketSeq: projects.ticketSeq })
      .from(memberships)
      .innerJoin(projects, eq(projects.id, memberships.projectId))
      .where(eq(memberships.userId, userId))
      .orderBy(asc(projects.key));
    const ids = mine.map((p) => p.id);
    const members = ids.length
      ? await this.db
          .select({ projectId: memberships.projectId, userId: users.id, name: users.name, login: users.githubLogin, role: memberships.role })
          .from(memberships)
          .innerJoin(users, eq(users.id, memberships.userId))
          .where(sql`${memberships.projectId} in ${ids}`)
      : [];
    const order = { lead: 0, developer: 1, planner: 2 } as const;
    return {
      user: u,
      projects: mine.map(({ ticketSeq, ...p }) => ({
        ...p,
        /** 티켓을 한 번이라도 만들었으면 키를 바꿀 수 없다 */
        keyFixed: ticketSeq > 0,
        members: members
          .filter((m) => m.projectId === p.id)
          .map(({ projectId: _p, ...m }) => m)
          .sort((a, b) => order[a.role] - order[b.role] || a.name.localeCompare(b.name, "ko")),
      })),
    };
  }
}
