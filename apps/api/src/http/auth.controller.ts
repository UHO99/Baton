/**
 * 로그인(GitHub OAuth)과 멤버 관리 HTTP 엔드포인트.
 * 웹: /auth/github/start → GitHub → /auth/github/callback → 세션 쿠키 + 웹 화면으로 복귀
 * 데스크톱: 시스템 브라우저로 같은 흐름 → 콜백이 일회용 코드를 앱의 루프백 주소로 넘김 → 앱이 /auth/desktop/exchange로 세션 토큰을 받음
 */
import { Body, Controller, Delete, Get, Inject, Param, Patch, Post, Query, Req, Res } from "@nestjs/common";
import type { FastifyReply, FastifyRequest } from "fastify";
import { z } from "zod";
import { auditUser } from "./audit.js";
import { ROLES } from "@cp/shared";
import { AuthService, checkRedirect } from "../auth/auth.service.js";
import { type AuthConfig, SESSION_COOKIE, STATE_COOKIE } from "../auth/config.js";
import { authorizeUrl, exchangeCode, fetchGithubUser } from "../auth/github.js";
import type { Db } from "../db/client.js";
import { resolveActor } from "../domain/access.js";
import { DomainError } from "../domain/errors.js";
import { MembersService } from "../domain/members.service.js";

export const AUTH_CONFIG = Symbol("AUTH_CONFIG");
export const DB_TOKEN = Symbol.for("cp.DB");

export function readCookie(req: FastifyRequest, name: string): string | undefined {
  for (const part of (req.headers.cookie ?? "").split(";")) {
    const [k, ...v] = part.trim().split("=");
    if (k === name) return decodeURIComponent(v.join("="));
  }
  return undefined;
}

function cookie(cfg: AuthConfig, name: string, value: string, opts: { maxAge: number; path?: string }) {
  return [
    `${name}=${encodeURIComponent(value)}`,
    `Path=${opts.path ?? "/"}`,
    `Max-Age=${opts.maxAge}`,
    "HttpOnly",
    "SameSite=Lax",
    ...(cfg.cookieSecure ? ["Secure"] : []),
  ].join("; ");
}

/** 로그인 사용자 ID. 요청 훅(configureApp)이 세션 쿠키나 개발용 헤더로 채운다. */
export function currentUserId(req: FastifyRequest): string | undefined {
  return (req as FastifyRequest & { cpUserId?: string }).cpUserId;
}

function errorPage(reply: FastifyReply, message: string) {
  const safe = message.replace(/[<>&"]/g, (c) => `&#${c.charCodeAt(0)};`);
  return reply
    .status(400)
    .header("content-type", "text/html; charset=utf-8")
    .send(`<!doctype html><meta charset="utf-8"><title>로그인 실패</title><p>로그인하지 못했습니다: ${safe}</p><p>창을 닫고 다시 시도하세요.</p>`);
}

@Controller()
export class AuthController {
  constructor(
    @Inject(AUTH_CONFIG) private readonly cfg: AuthConfig,
    @Inject(AuthService) private readonly auth: AuthService,
  ) {}

  /** 로그인 방식과 웹 화면 주소 (데스크톱 앱의 서버 주소 화면이 API 주소만 받고 웹 주소를 여기서 안다) */
  @Get("auth/config")
  config() {
    return { mode: this.cfg.mode, webUrl: this.cfg.webOrigins[0] ?? null };
  }

  @Get("auth/github/start")
  async start(@Query() q: Record<string, string>, @Res() reply: FastifyReply) {
    if (this.cfg.mode !== "github") throw new DomainError("not_found", "GitHub 로그인이 설정되지 않았습니다");
    const kind = q.desktop === "1" ? "desktop" : "web";
    const redirect = checkRedirect(this.cfg, kind, q.redirect ?? this.cfg.webOrigins[0] ?? "");
    const state = await this.auth.createState(kind, redirect);
    // 웹은 state를 이 브라우저에 묶는다(로그인 CSRF 방지). 데스크톱은 루프백 주소로만 돌아가므로 DB의 state로 충분하다.
    if (kind === "web") reply.header("set-cookie", cookie(this.cfg, STATE_COOKIE, state, { maxAge: 600, path: "/auth/github" }));
    return reply.status(302).header("location", authorizeUrl(this.cfg, state, q.login)).send();
  }

  @Get("auth/github/callback")
  async callback(@Query() q: Record<string, string>, @Req() req: FastifyRequest, @Res() reply: FastifyReply) {
    if (this.cfg.mode !== "github") throw new DomainError("not_found", "GitHub 로그인이 설정되지 않았습니다");
    if (!q.state) return errorPage(reply, "state가 없습니다");
    let target: { kind: "web" | "desktop"; redirect: string };
    try {
      target = await this.auth.consumeState(q.state);
    } catch (e) {
      return errorPage(reply, (e as Error).message);
    }
    const back = (params: Record<string, string>) => {
      const u = new URL(target.redirect);
      for (const [k, v] of Object.entries(params)) u.searchParams.set(k, v);
      return reply.status(302).header("location", u.toString()).send();
    };
    if (target.kind === "web" && readCookie(req, STATE_COOKIE) !== q.state) {
      return errorPage(reply, "로그인을 시작한 브라우저와 다릅니다. 같은 브라우저에서 다시 시도하세요");
    }
    // 사용자가 GitHub에서 거부했거나 오류가 났다
    if (q.error || !q.code) return back({ login_error: q.error_description ?? q.error ?? "GitHub 로그인이 취소되었습니다" });

    let userId: string;
    try {
      const gh = await fetchGithubUser(this.cfg, await exchangeCode(this.cfg, q.code));
      userId = (await this.auth.upsertUser(gh)).id;
      auditUser(req, userId);
    } catch (e) {
      return back({ login_error: (e as Error).message });
    }
    if (target.kind === "desktop") return back({ code: await this.auth.createLoginCode(userId) });

    const s = await this.auth.createSession(userId);
    reply.header("set-cookie", [
      cookie(this.cfg, SESSION_COOKIE, s.token, { maxAge: this.cfg.sessionDays * 86_400 }),
      cookie(this.cfg, STATE_COOKIE, "", { maxAge: 0, path: "/auth/github" }),
    ]);
    return back({});
  }

  /** 데스크톱 앱이 루프백으로 받은 일회용 코드를 세션 토큰으로 바꾼다. */
  @Post("auth/desktop/exchange")
  async exchange(@Body() body: unknown, @Req() req: FastifyRequest) {
    if (this.cfg.mode !== "github") throw new DomainError("not_found", "GitHub 로그인이 설정되지 않았습니다");
    const r = z.object({ code: z.string().min(10).max(200) }).safeParse(body);
    if (!r.success) throw new DomainError("invalid", "코드가 필요합니다");
    const s = await this.auth.exchangeLoginCode(r.data.code);
    const who = await this.auth.resolveSession(s.token);
    if (who) auditUser(req, who);
    return { token: s.token, expiresAt: s.expiresAt.toISOString(), cookieName: SESSION_COOKIE };
  }

  /** CLI 로그인: 루프백으로 받은 일회용 코드를 개인 API 토큰(90일)으로 바꾼다. */
  @Post("auth/cli/exchange")
  async cliExchange(@Body() body: unknown, @Req() req: FastifyRequest) {
    if (this.cfg.mode !== "github") throw new DomainError("not_found", "GitHub 로그인이 설정되지 않았습니다");
    const r = z.object({ code: z.string().min(10).max(200), name: z.string().max(100).default("cplane") }).safeParse(body);
    if (!r.success) throw new DomainError("invalid", "코드가 필요합니다");
    const t = await this.auth.exchangeLoginCodeForToken(r.data.code, r.data.name);
    const who = await this.auth.resolveApiToken(t.token);
    if (who) auditUser(req, who);
    return { token: t.token, expiresAt: t.expiresAt.toISOString() };
  }

  /** 개발 모드 전용: 아이디로 바로 API 토큰을 받는다. (CLI·확장 개발·자동 테스트용) */
  @Post("auth/dev/token")
  async devToken(@Body() body: unknown, @Req() req: FastifyRequest) {
    if (this.cfg.mode !== "dev") throw new DomainError("not_found", "없음");
    const r = z.object({ login: z.string(), name: z.string().default("dev") }).safeParse(body);
    if (!r.success) throw new DomainError("invalid", "login이 필요합니다");
    const id = await this.auth.userIdByLogin(r.data.login);
    if (!id) throw new DomainError("not_found", `사용자가 없습니다: ${r.data.login}`);
    auditUser(req, id);
    const t = await this.auth.createApiToken(id, r.data.name, 30);
    return { token: t.token, expiresAt: t.expiresAt.toISOString() };
  }

  @Get("auth/tokens")
  async tokens(@Req() req: FastifyRequest) {
    const id = currentUserId(req);
    if (!id) throw new DomainError("unauthorized", "로그인이 필요합니다");
    return this.auth.listApiTokens(id);
  }

  /** 새 API 토큰 (CI·자동화용). 한 번만 보여 준다. 로그인한 사람 자신의 토큰이며 그 사람의 권한을 그대로 갖는다 */
  @Post("auth/tokens")
  async createToken(@Req() req: FastifyRequest, @Body() body: unknown) {
    const id = currentUserId(req);
    if (!id) throw new DomainError("unauthorized", "로그인이 필요합니다");
    const r = z.object({ name: z.string().trim().min(1).max(100), days: z.number().int().min(1).max(365).default(90) }).safeParse(body ?? {});
    if (!r.success) throw new DomainError("invalid", "이름(1~100자)과 기간(1~365일)이 필요합니다");
    const t = await this.auth.createApiToken(id, r.data.name, r.data.days);
    return { id: t.id, token: t.token, expiresAt: t.expiresAt.toISOString() };
  }

  /** 토큰 폐기. id를 주거나, 생략하면 지금 요청에 쓴 토큰 자신을 폐기한다(로그아웃). */
  @Post("auth/tokens/revoke")
  async revoke(@Req() req: FastifyRequest, @Body() body: unknown) {
    const id = currentUserId(req);
    if (!id) throw new DomainError("unauthorized", "로그인이 필요합니다");
    const r = z.object({ id: z.string().uuid().optional() }).safeParse(body ?? {});
    if (!r.success) throw new DomainError("invalid", "토큰 ID가 올바르지 않습니다");
    const bearer = /^Bearer (.+)$/.exec(req.headers.authorization ?? "")?.[1];
    if (!r.data.id && !bearer) throw new DomainError("invalid", "폐기할 토큰을 알려 주세요");
    return this.auth.revokeApiToken(id, r.data.id ? { id: r.data.id } : { token: bearer });
  }

  @Get("me")
  async me(@Req() req: FastifyRequest) {
    const id = currentUserId(req);
    if (!id) throw new DomainError("unauthorized", "로그인이 필요합니다");
    const me = await this.auth.me(id);
    if (!me) throw new DomainError("unauthorized", "로그인이 필요합니다");
    return me;
  }

  @Post("auth/logout")
  async logout(@Req() req: FastifyRequest, @Res() reply: FastifyReply) {
    await this.auth.revokeSession(readCookie(req, SESSION_COOKIE));
    return reply.status(200).header("set-cookie", cookie(this.cfg, SESSION_COOKIE, "", { maxAge: 0 })).send({ ok: true });
  }
}

const RoleBody = z.enum(ROLES);

@Controller("projects/:projectId/members")
export class MembersController {
  constructor(
    @Inject(DB_TOKEN) private readonly db: Db,
    @Inject(MembersService) private readonly members: MembersService,
  ) {}

  private async actor(req: FastifyRequest, projectId: string) {
    const id = currentUserId(req);
    if (!id) throw new DomainError("unauthorized", "로그인이 필요합니다");
    return resolveActor(this.db, id, projectId);
  }

  @Get()
  async list(@Req() req: FastifyRequest, @Param("projectId") projectId: string) {
    return this.members.list(await this.actor(req, projectId));
  }

  @Post()
  async add(@Req() req: FastifyRequest, @Param("projectId") projectId: string, @Body() body: unknown) {
    const r = z.object({ login: z.string().min(1).max(60), role: RoleBody }).safeParse(body);
    if (!r.success) throw new DomainError("invalid", "GitHub 아이디와 역할이 필요합니다");
    return this.members.add(await this.actor(req, projectId), r.data);
  }

  @Patch(":userId")
  async role(@Req() req: FastifyRequest, @Param("projectId") projectId: string, @Param("userId") userId: string, @Body() body: unknown) {
    const r = z.object({ role: RoleBody }).safeParse(body);
    if (!r.success) throw new DomainError("invalid", "역할이 필요합니다");
    return this.members.changeRole(await this.actor(req, projectId), userId, r.data.role);
  }

  @Delete(":userId")
  async remove(@Req() req: FastifyRequest, @Param("projectId") projectId: string, @Param("userId") userId: string) {
    return this.members.remove(await this.actor(req, projectId), userId);
  }
}
