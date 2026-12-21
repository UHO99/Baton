/** Azure DevOps 연동 HTTP 엔드포인트 (연결·보호·서비스 훅). 브랜치·제출·비교는 기존 엔드포인트가 Azure DevOps 도 다룬다 */
import { Body, Controller, Delete, Get, Headers, Inject, Param, Post, Req } from "@nestjs/common";
import type { FastifyRequest } from "fastify";
import type { Db } from "../db/client.js";
import { resolveActor } from "../domain/access.js";
import { DomainError } from "../domain/errors.js";
import { DEFAULT_PROTECTION, ProtectInput } from "../domain/github.service.js";
import { AzureService, LinkAzure } from "../domain/azure.service.js";
import { currentUserId, DB_TOKEN } from "./auth.controller.js";

@Controller()
export class AzureController {
  constructor(
    @Inject(DB_TOKEN) private readonly db: Db,
    @Inject(AzureService) private readonly azure: AzureService,
  ) {}

  private async actor(req: FastifyRequest, projectId: string) {
    const id = currentUserId(req);
    if (!id) throw new DomainError("unauthorized", "로그인이 필요합니다");
    return resolveActor(this.db, id, projectId);
  }

  @Get("projects/:projectId/azure")
  async status(@Req() req: FastifyRequest, @Param("projectId") projectId: string) {
    return this.azure.status(await this.actor(req, projectId));
  }

  @Post("projects/:projectId/azure/link")
  async link(@Req() req: FastifyRequest, @Param("projectId") projectId: string, @Body() body: unknown) {
    const r = LinkAzure.safeParse(body);
    if (!r.success) throw new DomainError("invalid", r.error.issues[0]?.message ?? "Azure DevOps 주소·저장소·토큰을 넣으세요");
    return this.azure.link(await this.actor(req, projectId), r.data);
  }

  @Delete("projects/:projectId/azure")
  async unlink(@Req() req: FastifyRequest, @Param("projectId") projectId: string) {
    return this.azure.unlink(await this.actor(req, projectId));
  }

  @Get("projects/:projectId/azure/protect")
  async protection(@Req() req: FastifyRequest, @Param("projectId") projectId: string) {
    return { settings: await this.azure.protection(await this.actor(req, projectId)) };
  }

  @Post("projects/:projectId/azure/protect")
  async protect(@Req() req: FastifyRequest, @Param("projectId") projectId: string, @Body() body: unknown) {
    const r = ProtectInput.safeParse(body ?? DEFAULT_PROTECTION);
    if (!r.success) throw new DomainError("invalid", r.error.issues[0]?.message ?? "보호 설정이 올바르지 않습니다");
    return this.azure.protect(await this.actor(req, projectId), r.data);
  }

  @Post("azure/webhook")
  async webhook(@Req() req: FastifyRequest, @Headers() headers: Record<string, string>) {
    return this.azure.webhook(headers, req.body);
  }
}
