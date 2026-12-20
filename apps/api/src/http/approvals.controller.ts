/** 배포 승인 연동 HTTP (8단계) */
import { Body, Controller, Get, Inject, Param, Post, Req } from "@nestjs/common";
import type { FastifyRequest } from "fastify";
import { z } from "zod";
import type { Db } from "../db/client.js";
import { resolveActor } from "../domain/access.js";
import { ApprovalsService } from "../domain/approvals.service.js";
import { DomainError } from "../domain/errors.js";
import { currentUserId, DB_TOKEN } from "./auth.controller.js";

@Controller("projects/:projectId/approvals")
export class ApprovalsController {
  constructor(
    @Inject(DB_TOKEN) private readonly db: Db,
    @Inject(ApprovalsService) private readonly approvals: ApprovalsService,
  ) {}

  private async actor(req: FastifyRequest, projectId: string) {
    const id = currentUserId(req);
    if (!id) throw new DomainError("unauthorized", "로그인이 필요합니다");
    return resolveActor(this.db, id, projectId);
  }

  @Get()
  async list(@Req() req: FastifyRequest, @Param("projectId") projectId: string) {
    const a = await this.actor(req, projectId);
    return { ...(await this.approvals.status(a)), items: await this.approvals.list(a) };
  }

  @Post("enable")
  async enable(@Req() req: FastifyRequest, @Param("projectId") projectId: string, @Body() body: unknown) {
    const r = z.object({ environment: z.string().trim().default("production") }).safeParse(body ?? {});
    if (!r.success) throw new DomainError("invalid", "환경 이름이 필요합니다");
    return this.approvals.enable(await this.actor(req, projectId), r.data.environment);
  }

  @Post(":id/decide")
  async decide(@Req() req: FastifyRequest, @Param("projectId") projectId: string, @Param("id") id: string, @Body() body: unknown) {
    const r = z.object({ decision: z.enum(["approved", "rejected"]), comment: z.string().trim().max(500).default("") }).safeParse(body);
    if (!r.success) throw new DomainError("invalid", "승인(approved) 또는 거절(rejected)을 골라 주세요");
    if (r.data.decision === "rejected" && !r.data.comment) throw new DomainError("invalid", "거절하려면 이유를 적어 주세요");
    return this.approvals.decide(await this.actor(req, projectId), id, r.data.decision, r.data.comment);
  }
}
