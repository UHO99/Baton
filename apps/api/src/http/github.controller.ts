/** 4단계 GitHub 연동 HTTP 엔드포인트 */
import { Body, Controller, Get, Headers, Inject, Param, Post, Query, Req, Res } from "@nestjs/common";
import type { FastifyReply, FastifyRequest } from "fastify";
import { z } from "zod";
import { checkRedirect } from "../auth/auth.service.js";
import type { AuthConfig } from "../auth/config.js";
import type { Db } from "../db/client.js";
import { resolveActor } from "../domain/access.js";
import { DomainError } from "../domain/errors.js";
import { DEFAULT_PROTECTION, GithubService, ProtectInput } from "../domain/github.service.js";
import { GitlabService } from "../domain/gitlab.service.js";
import { AzureService } from "../domain/azure.service.js";
import { BitbucketService } from "../domain/bitbucket.service.js";
import { SubmissionsService } from "../domain/submissions.service.js";
import { AUTH_CONFIG, currentUserId, DB_TOKEN } from "./auth.controller.js";

@Controller()
export class GithubController {
  constructor(
    @Inject(DB_TOKEN) private readonly db: Db,
    @Inject(AUTH_CONFIG) private readonly cfg: AuthConfig,
    @Inject(GithubService) private readonly github: GithubService,
    @Inject(SubmissionsService) private readonly subs: SubmissionsService,
    @Inject(GitlabService) private readonly gitlab: GitlabService,
    @Inject(AzureService) private readonly azure: AzureService,
    @Inject(BitbucketService) private readonly bitbucket: BitbucketService,
  ) {}

  @Post("projects/:projectId/tickets/:ticketId/submissions")
  async submit(
    @Req() req: FastifyRequest,
    @Param("projectId") projectId: string,
    @Param("ticketId") ticketId: string,
    @Body() body: unknown,
  ) {
    const r = z
      .object({
        baseSha: z.string(),
        message: z.string(),
        changes: z.array(
          z.object({
            path: z.string(),
            action: z.enum(["add", "modify", "delete"]),
            contentBase64: z.string().nullable().optional(),
            mode: z.enum(["100644", "100755", "120000"]).optional(),
          }),
        ),
      })
      .safeParse(body);
    if (!r.success) throw new DomainError("invalid", "제출 형식이 올바르지 않습니다");
    return this.subs.submit(await this.actor(req, projectId), ticketId, r.data);
  }

  @Get("projects/:projectId/tickets/:ticketId/submissions")
  async submissions(@Req() req: FastifyRequest, @Param("projectId") projectId: string, @Param("ticketId") ticketId: string) {
    return this.subs.list(await this.actor(req, projectId), ticketId);
  }

  @Post("projects/:projectId/submissions/:id/review")
  async review(@Req() req: FastifyRequest, @Param("projectId") projectId: string, @Param("id") id: string, @Body() body: unknown) {
    const r = z.object({ decision: z.enum(["accept", "reject"]), note: z.string().max(2000).optional() }).safeParse(body);
    if (!r.success) throw new DomainError("invalid", "수락 또는 반려를 골라 주세요");
    return this.subs.review(await this.actor(req, projectId), id, r.data);
  }

  private async actor(req: FastifyRequest, projectId: string) {
    const id = currentUserId(req);
    if (!id) throw new DomainError("unauthorized", "로그인이 필요합니다");
    return resolveActor(this.db, id, projectId);
  }

  @Get("projects/:projectId/github")
  async status(@Req() req: FastifyRequest, @Param("projectId") projectId: string) {
    return this.github.status(await this.actor(req, projectId));
  }

  @Post("projects/:projectId/github/install")
  async install(@Req() req: FastifyRequest, @Param("projectId") projectId: string, @Body() body: unknown) {
    const r = z.object({ redirect: z.string() }).safeParse(body);
    if (!r.success) throw new DomainError("invalid", "돌아올 주소가 필요합니다");
    const redirect = checkRedirect(this.cfg, "web", r.data.redirect);
    return { url: await this.github.installUrl(await this.actor(req, projectId), redirect) };
  }

  /** 이미 설치된 App 가져오기: App 사용자 인증 화면 주소 */
  @Post("projects/:projectId/github/connect")
  async connect(@Req() req: FastifyRequest, @Param("projectId") projectId: string, @Body() body: unknown) {
    const r = z.object({ redirect: z.string() }).safeParse(body);
    if (!r.success) throw new DomainError("invalid", "돌아올 주소가 필요합니다");
    const redirect = checkRedirect(this.cfg, "web", r.data.redirect);
    return { url: await this.github.connectUrl(await this.actor(req, projectId), redirect) };
  }

  @Get("projects/:projectId/github/pick")
  async pickCandidates(@Req() req: FastifyRequest, @Param("projectId") projectId: string, @Query("token") token: string) {
    if (typeof token !== "string" || !token) throw new DomainError("invalid", "token이 필요합니다");
    return this.github.pickCandidates(await this.actor(req, projectId), token);
  }

  @Post("projects/:projectId/github/pick")
  async pick(@Req() req: FastifyRequest, @Param("projectId") projectId: string, @Body() body: unknown) {
    const r = z.object({ token: z.string().min(1), installationIds: z.array(z.number().int().positive()).min(1).max(50) }).safeParse(body);
    if (!r.success) throw new DomainError("invalid", "고를 설치를 하나 이상 고르세요");
    return this.github.pick(await this.actor(req, projectId), r.data.token, r.data.installationIds);
  }

  /** GitHub App 설정의 Setup URL. 설치를 마친 브라우저가 여기로 돌아온다. */
  @Get("github/setup")
  async setup(@Query() q: Record<string, string>, @Res() reply: FastifyReply) {
    try {
      return reply.status(302).header("location", await this.github.completeInstall(q)).send();
    } catch (e) {
      const msg = (e as Error).message.replace(/[<>&"]/g, (c) => `&#${c.charCodeAt(0)};`);
      return reply
        .status(400)
        .header("content-type", "text/html; charset=utf-8")
        .send(`<!doctype html><meta charset="utf-8"><p>GitHub App 설치를 마무리하지 못했습니다: ${msg}</p>`);
    }
  }

  @Get("projects/:projectId/github/repos")
  async repos(@Req() req: FastifyRequest, @Param("projectId") projectId: string) {
    return this.github.repos(await this.actor(req, projectId));
  }

  @Post("projects/:projectId/github/link")
  async link(@Req() req: FastifyRequest, @Param("projectId") projectId: string, @Body() body: unknown) {
    const r = z.object({ installationId: z.number().int().positive(), repoId: z.number().int().positive() }).safeParse(body);
    if (!r.success) throw new DomainError("invalid", "설치 번호와 저장소 번호가 필요합니다");
    return this.github.link(await this.actor(req, projectId), r.data);
  }

  @Get("projects/:projectId/github/protect")
  async protection(@Req() req: FastifyRequest, @Param("projectId") projectId: string) {
    const actor = await this.actor(req, projectId);
    return { settings: await this.github.protection(actor), others: await this.github.otherProtection(actor).catch(() => []) };
  }

  @Post("projects/:projectId/github/protect")
  async protect(@Req() req: FastifyRequest, @Param("projectId") projectId: string, @Body() body: unknown) {
    // 본문이 없으면 예전과 같은 기본값 (PR + 승인 1명, 예외 없음)
    const empty = body === undefined || body === null || (typeof body === "object" && !Object.keys(body).length);
    const r = empty ? { success: true as const, data: DEFAULT_PROTECTION } : ProtectInput.safeParse(body);
    if (!r.success) throw new DomainError("invalid", r.error.issues[0]?.message ?? "보호 설정이 올바르지 않습니다");
    return this.github.protect(await this.actor(req, projectId), r.data);
  }

  @Post("projects/:projectId/github/read-token")
  async readToken(@Req() req: FastifyRequest, @Param("projectId") projectId: string) {
    const actor = await this.actor(req, projectId);
    // GitLab 저장소면 GitLab 배포 토큰 (읽기 전용), Azure DevOps·Bitbucket 이면 토큰 없이 (이 PC 의 Git 로그인으로)
    return (
      (await this.gitlab.readTokenIfLinked(actor)) ??
      (await this.azure.readTokenIfLinked(actor)) ??
      (await this.bitbucket.readTokenIfLinked(actor)) ??
      this.github.readToken(actor)
    );
  }

  @Post("projects/:projectId/tickets/:ticketId/branch")
  async branch(@Req() req: FastifyRequest, @Param("projectId") projectId: string, @Param("ticketId") ticketId: string, @Body() body: unknown) {
    // existing 이 있으면 이미 있는 브랜치를 연결, 없으면 draft 브랜치를 새로 만든다
    const existing = (body as { existing?: unknown } | undefined)?.existing;
    if (existing !== undefined) {
      if (typeof existing !== "string" || !existing.trim()) throw new DomainError("invalid", "연결할 브랜치 이름을 적어 주세요");
      return this.github.linkBranch(await this.actor(req, projectId), ticketId, existing.trim());
    }
    return this.github.createBranch(await this.actor(req, projectId), ticketId);
  }

  @Get("projects/:projectId/tickets/:ticketId/branch-status")
  async branchStatus(@Req() req: FastifyRequest, @Param("projectId") projectId: string, @Param("ticketId") ticketId: string) {
    return this.github.branchStatus(await this.actor(req, projectId), ticketId);
  }

  @Post("projects/:projectId/tickets/:ticketId/catch-up")
  async catchUp(@Req() req: FastifyRequest, @Param("projectId") projectId: string, @Param("ticketId") ticketId: string) {
    return this.github.catchUp(await this.actor(req, projectId), ticketId);
  }

  /** GitHub 웹훅. 서명(X-Hub-Signature-256)으로만 인증한다. */
  @Post("github/webhook")
  async webhook(@Req() req: FastifyRequest, @Headers() headers: Record<string, string>) {
    return this.github.webhook(headers, (req as FastifyRequest & { rawBody?: Buffer }).rawBody);
  }
}
