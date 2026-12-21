/** Bitbucket Cloud 연동 HTTP 엔드포인트 (연결·보호·웹훅). 브랜치·제출·비교는 기존 엔드포인트가 Bitbucket 도 다룬다 */
import { Body, Controller, Delete, Get, Headers, Inject, Param, Post, Req } from "@nestjs/common";
import type { FastifyRequest } from "fastify";
import type { Db } from "../db/client.js";
import { resolveActor } from "../domain/access.js";
import { BitbucketService, LinkBitbucket } from "../domain/bitbucket.service.js";
import { DomainError } from "../domain/errors.js";
import { DEFAULT_PROTECTION, ProtectInput } from "../domain/github.service.js";
import { currentUserId, DB_TOKEN } from "./auth.controller.js";

@Controller()
export class BitbucketController {
  constructor(
    @Inject(DB_TOKEN) private readonly db: Db,
    @Inject(BitbucketService) private readonly bitbucket: BitbucketService,
  ) {}

  private async actor(req: FastifyRequest, projectId: string) {
    const id = currentUserId(req);
    if (!id) throw new DomainError("unauthorized", "로그인이 필요합니다");
    return resolveActor(this.db, id, projectId);
  }

  @Get("projects/:projectId/bitbucket")
  async status(@Req() req: FastifyRequest, @Param("projectId") projectId: string) {
    return this.bitbucket.status(await this.actor(req, projectId));
  }

  @Post("projects/:projectId/bitbucket/link")
  async link(@Req() req: FastifyRequest, @Param("projectId") projectId: string, @Body() body: unknown) {
    const r = LinkBitbucket.safeParse(body);
    if (!r.success) throw new DomainError("invalid", r.error.issues[0]?.message ?? "Bitbucket 저장소·토큰을 넣으세요");
    return this.bitbucket.link(await this.actor(req, projectId), r.data);
  }

  @Delete("projects/:projectId/bitbucket")
  async unlink(@Req() req: FastifyRequest, @Param("projectId") projectId: string) {
    return this.bitbucket.unlink(await this.actor(req, projectId));
  }

  @Get("projects/:projectId/bitbucket/protect")
  async protection(@Req() req: FastifyRequest, @Param("projectId") projectId: string) {
    return { settings: await this.bitbucket.protection(await this.actor(req, projectId)) };
  }

  @Post("projects/:projectId/bitbucket/protect")
  async protect(@Req() req: FastifyRequest, @Param("projectId") projectId: string, @Body() body: unknown) {
    const r = ProtectInput.safeParse(body ?? DEFAULT_PROTECTION);
    if (!r.success) throw new DomainError("invalid", r.error.issues[0]?.message ?? "보호 설정이 올바르지 않습니다");
    return this.bitbucket.protect(await this.actor(req, projectId), r.data);
  }

  /** 서명은 받은 바이트 그대로 확인한다 (app.module 의 preParsing 이 원문을 남긴다) */
  @Post("bitbucket/webhook")
  async webhook(@Req() req: FastifyRequest, @Headers() headers: Record<string, string>) {
    return this.bitbucket.webhook(headers, (req as FastifyRequest & { rawBody?: Buffer }).rawBody);
  }
}
