/** GitLab 연동 HTTP 엔드포인트 (연결·보호·웹훅). 브랜치·제출·비교는 기존 엔드포인트가 GitLab 도 다룬다 */
import { Body, Controller, Delete, Get, Headers, Inject, Param, Post, Req } from "@nestjs/common";
import type { FastifyRequest } from "fastify";
import type { Db } from "../db/client.js";
import { resolveActor } from "../domain/access.js";
import { DomainError } from "../domain/errors.js";
import { DEFAULT_PROTECTION, ProtectInput } from "../domain/github.service.js";
import { GitlabService, LinkGitlab } from "../domain/gitlab.service.js";
import { currentUserId, DB_TOKEN } from "./auth.controller.js";

@Controller()
export class GitlabController {
  constructor(
    @Inject(DB_TOKEN) private readonly db: Db,
    @Inject(GitlabService) private readonly gitlab: GitlabService,
  ) {}

  private async actor(req: FastifyRequest, projectId: string) {
    const id = currentUserId(req);
    if (!id) throw new DomainError("unauthorized", "로그인이 필요합니다");
    return resolveActor(this.db, id, projectId);
  }

  @Get("projects/:projectId/gitlab")
  async status(@Req() req: FastifyRequest, @Param("projectId") projectId: string) {
    return this.gitlab.status(await this.actor(req, projectId));
  }

  @Post("projects/:projectId/gitlab/link")
  async link(@Req() req: FastifyRequest, @Param("projectId") projectId: string, @Body() body: unknown) {
    const r = LinkGitlab.safeParse(body);
    if (!r.success) throw new DomainError("invalid", r.error.issues[0]?.message ?? "GitLab 주소·프로젝트·토큰을 넣으세요");
    return this.gitlab.link(await this.actor(req, projectId), r.data);
  }

  @Delete("projects/:projectId/gitlab")
  async unlink(@Req() req: FastifyRequest, @Param("projectId") projectId: string) {
    return this.gitlab.unlink(await this.actor(req, projectId));
  }

  @Get("projects/:projectId/gitlab/protect")
  async protection(@Req() req: FastifyRequest, @Param("projectId") projectId: string) {
    return { settings: await this.gitlab.protection(await this.actor(req, projectId)) };
  }

  @Post("projects/:projectId/gitlab/protect")
  async protect(@Req() req: FastifyRequest, @Param("projectId") projectId: string, @Body() body: unknown) {
    const r = ProtectInput.safeParse(body ?? DEFAULT_PROTECTION);
    if (!r.success) throw new DomainError("invalid", r.error.issues[0]?.message ?? "보호 설정이 올바르지 않습니다");
    return this.gitlab.protect(await this.actor(req, projectId), r.data);
  }

  @Post("gitlab/webhook")
  async webhook(@Req() req: FastifyRequest, @Headers() headers: Record<string, string>) {
    return this.gitlab.webhook(headers, req.body);
  }
}
