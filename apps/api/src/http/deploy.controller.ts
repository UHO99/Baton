/** 배포 어댑터 HTTP (8단계) */
import { Body, Controller, Delete, Get, Inject, OnModuleDestroy, OnModuleInit, Param, Patch, Post, Req } from "@nestjs/common";
import type { FastifyRequest } from "fastify";
import type { Db } from "../db/client.js";
import { DeployService, DiscoverBody, TargetBody, TargetPatch } from "../deploy/deploy.service.js";
import { resolveActor } from "../domain/access.js";
import { DomainError } from "../domain/errors.js";
import { currentUserId, DB_TOKEN } from "./auth.controller.js";

@Controller("projects/:projectId")
export class DeployController implements OnModuleInit, OnModuleDestroy {
  constructor(
    @Inject(DB_TOKEN) private readonly db: Db,
    @Inject(DeployService) private readonly deploy: DeployService,
  ) {}

  onModuleInit() {
    if (process.env.CP_DEPLOY_POLL !== "off") this.deploy.start();
  }

  onModuleDestroy() {
    this.deploy.stop();
  }

  private async actor(req: FastifyRequest, projectId: string) {
    const id = currentUserId(req);
    if (!id) throw new DomainError("unauthorized", "로그인이 필요합니다");
    return resolveActor(this.db, id, projectId);
  }

  @Get("deploy/targets")
  async targets(@Req() req: FastifyRequest, @Param("projectId") projectId: string) {
    return this.deploy.targets(await this.actor(req, projectId));
  }

  @Post("deploy/targets")
  async add(@Req() req: FastifyRequest, @Param("projectId") projectId: string, @Body() body: unknown) {
    const r = TargetBody.safeParse(body);
    if (!r.success) throw new DomainError("invalid", r.error.issues[0]?.message ?? "배포 대상 형식이 올바르지 않습니다");
    return this.deploy.addTarget(await this.actor(req, projectId), r.data);
  }

  @Patch("deploy/targets/:id")
  async update(@Req() req: FastifyRequest, @Param("projectId") projectId: string, @Param("id") id: string, @Body() body: unknown) {
    const r = TargetPatch.safeParse(body);
    if (!r.success) throw new DomainError("invalid", r.error.issues[0]?.message ?? "배포 대상 형식이 올바르지 않습니다");
    return this.deploy.updateTarget(await this.actor(req, projectId), id, r.data);
  }

  /** 키만 넣으면 서비스·프로젝트 목록 (POST: 토큰을 주소에 싣지 않으려고) */
  @Post("deploy/discover")
  async discover(@Req() req: FastifyRequest, @Param("projectId") projectId: string, @Body() body: unknown) {
    const r = DiscoverBody.safeParse(body);
    if (!r.success) throw new DomainError("invalid", r.error.issues[0]?.message ?? "형식이 올바르지 않습니다");
    return this.deploy.discover(await this.actor(req, projectId), r.data);
  }

  @Delete("deploy/targets/:id")
  async remove(@Req() req: FastifyRequest, @Param("projectId") projectId: string, @Param("id") id: string) {
    return this.deploy.removeTarget(await this.actor(req, projectId), id);
  }

  @Post("deploy/targets/:id/sync")
  async sync(@Req() req: FastifyRequest, @Param("projectId") projectId: string, @Param("id") id: string) {
    return this.deploy.syncNow(await this.actor(req, projectId), id);
  }

  @Get("deploy/deployments")
  async deployments(@Req() req: FastifyRequest, @Param("projectId") projectId: string) {
    return this.deploy.deployments(await this.actor(req, projectId));
  }

  @Get("deploy/board")
  async board(@Req() req: FastifyRequest, @Param("projectId") projectId: string) {
    return this.deploy.board(await this.actor(req, projectId));
  }

  @Get("tickets/:ticketId/deployments")
  async forTicket(@Req() req: FastifyRequest, @Param("projectId") projectId: string, @Param("ticketId") ticketId: string) {
    return this.deploy.forTicket(await this.actor(req, projectId), ticketId);
  }
}
