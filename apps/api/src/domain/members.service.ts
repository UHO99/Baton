/**
 * 프로젝트 멤버 관리(팀장 전용): GitHub 아이디로 초대, 역할 변경, 내보내기.
 * 초대한 사람이 아직 로그인한 적이 없으면 아이디만 가진 사용자로 만들어 두고, 첫 로그인 때 GitHub 계정과 잇는다.
 */
import { and, eq, inArray, sql } from "drizzle-orm";
import type { Role } from "@cp/shared";
import type { Db } from "../db/client.js";
import { memberships, tickets, users } from "../db/schema.js";
import { type Actor, require } from "./access.js";
import { DevAccountsService } from "./dev-accounts.service.js";
import { assertId, conflict, invalid, notFound } from "./errors.js";

// GitHub 아이디 규칙: 영문·숫자·하이픈, 1~39자, 하이픈으로 시작하거나 끝나지 않음
const LOGIN_RE = /^[A-Za-z0-9](?:[A-Za-z0-9]|-(?=[A-Za-z0-9])){0,38}$/;
const OPEN = ["backlog", "assigned", "in_progress", "review", "on_hold"] as const;

export class MembersService {
  /**
   * loginExists: GitHub 에 그 아이디가 있는지 (GitHub 로그인 모드에서만 넣는다). false = 없음, null = 알 수 없음(막지 않음)
   */
  constructor(
    private readonly db: Db,
    private readonly loginExists?: (login: string) => Promise<boolean | null>,
  ) {}

  async list(actor: Actor) {
    const rows = await this.db
      .select({
        userId: users.id,
        login: users.githubLogin,
        name: users.name,
        role: memberships.role,
        joined: sql<boolean>`${users.githubId} is not null`,
      })
      .from(memberships)
      .innerJoin(users, eq(users.id, memberships.userId))
      .where(eq(memberships.projectId, actor.projectId));
    const order = { lead: 0, developer: 1, planner: 2 } as const;
    return rows.sort((a, b) => order[a.role] - order[b.role] || a.login.localeCompare(b.login));
  }

  async add(actor: Actor, input: { login: string; role: Role }) {
    require(actor, "member.manage");
    const login = input.login.trim().replace(/^@/, "");
    if (!LOGIN_RE.test(login)) throw invalid("GitHub 아이디 형식이 아닙니다 (영문·숫자·하이픈, 39자 이내)");
    let [u] = await this.db.select().from(users).where(sql`lower(${users.githubLogin}) = lower(${login})`);
    // 한 번도 로그인하지 않은 아이디는 GitHub 에 있는지 확인한다 (오타로 아무도 못 들어오는 초대를 막는다)
    if (!u?.githubId && this.loginExists && (await this.loginExists(login)) === false) {
      throw invalid(`GitHub 에 ${login} 이라는 아이디가 없습니다. 철자를 확인하세요`);
    }
    if (!u) [u] = await this.db.insert(users).values({ githubLogin: login, name: login }).returning();
    const [exists] = await this.db
      .select()
      .from(memberships)
      .where(and(eq(memberships.projectId, actor.projectId), eq(memberships.userId, u!.id)));
    if (exists) throw conflict(`${u!.githubLogin}은(는) 이미 이 프로젝트 멤버입니다`);
    await this.db.insert(memberships).values({ projectId: actor.projectId, userId: u!.id, orgId: actor.orgId, role: input.role });
    return { userId: u!.id, login: u!.githubLogin, name: u!.name, role: input.role, joined: u!.githubId !== null };
  }

  async changeRole(actor: Actor, userId: string, role: Role) {
    require(actor, "member.manage");
    const m = await this.member(actor, userId);
    if (m.role === "lead" && role !== "lead") await this.assertNotLastLead(actor);
    await this.db
      .update(memberships)
      .set({ role })
      .where(and(eq(memberships.projectId, actor.projectId), eq(memberships.userId, userId)));
    const rotate = await new DevAccountsService(this.db).flagAfterMemberChange(actor.projectId, userId, await this.nameOf(userId), role);
    return { userId, role, devAccountsToRotate: rotate };
  }

  async remove(actor: Actor, userId: string) {
    require(actor, "member.manage");
    const m = await this.member(actor, userId);
    if (m.role === "lead") await this.assertNotLastLead(actor);
    const [open] = await this.db
      .select({ n: sql<number>`count(*)::int` })
      .from(tickets)
      .where(and(eq(tickets.projectId, actor.projectId), eq(tickets.assigneeId, userId), inArray(tickets.status, [...OPEN])));
    if (open!.n > 0) throw conflict(`담당 중인 티켓 ${open!.n}개를 먼저 다른 사람에게 넘기세요`);
    await this.db
      .delete(memberships)
      .where(and(eq(memberships.projectId, actor.projectId), eq(memberships.userId, userId)));
    const rotate = await new DevAccountsService(this.db).flagAfterMemberChange(actor.projectId, userId, await this.nameOf(userId), null);
    return { userId, devAccountsToRotate: rotate };
  }

  private async nameOf(userId: string) {
    const [u] = await this.db.select({ name: users.name }).from(users).where(eq(users.id, userId));
    return u?.name ?? "멤버";
  }

  private async member(actor: Actor, userId: string) {
    assertId(userId, "멤버");
    const [m] = await this.db
      .select()
      .from(memberships)
      .where(and(eq(memberships.projectId, actor.projectId), eq(memberships.userId, userId)));
    if (!m) throw notFound("이 프로젝트 멤버가 아닙니다");
    return m;
  }

  /** 팀장이 없는 프로젝트는 아무도 관리할 수 없으므로 마지막 팀장은 내보내거나 역할을 바꿀 수 없다. */
  private async assertNotLastLead(actor: Actor) {
    const [r] = await this.db
      .select({ n: sql<number>`count(*)::int` })
      .from(memberships)
      .where(and(eq(memberships.projectId, actor.projectId), eq(memberships.role, "lead")));
    if (r!.n <= 1) throw conflict("마지막 팀장은 내보내거나 역할을 바꿀 수 없습니다. 다른 팀장을 먼저 지정하세요");
  }
}
