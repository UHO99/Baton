/** 일일·주간 보고서와 보낼 곳(Slack·Notion) HTTP */
import { Body, Controller, Delete, Get, Inject, OnModuleDestroy, OnModuleInit, Param, Patch, Post, Req } from "@nestjs/common";
import type { FastifyRequest } from "fastify";
import type { z } from "zod";
import type { Db } from "../db/client.js";
import { resolveActor } from "../domain/access.js";
import { DomainError } from "../domain/errors.js";
import { NewChannel, PublishReport, ReportRequest, ReportsService, SaveReport, UpdateChannel } from "../domain/reports.service.js";
import { currentUserId, DB_TOKEN } from "./auth.controller.js";

function parse<T extends z.ZodTypeAny>(schema: T, body: unknown): z.infer<T> {
  const r = schema.safeParse(body ?? {});
  if (!r.success) throw new DomainError("invalid", r.error.issues[0]?.message ?? "형식이 올바르지 않습니다");
  return r.data;
}

@Controller("projects/:projectId")
export class ReportsController implements OnModuleInit, OnModuleDestroy {
  constructor(
    @Inject(DB_TOKEN) private readonly db: Db,
    @Inject(ReportsService) private readonly reports: ReportsService,
  ) {}

  onModuleInit() {
    if (process.env.CP_REPORT_SCHEDULE !== "off") this.reports.start();
  }

  onModuleDestroy() {
    this.reports.stop();
  }

  private async actor(req: FastifyRequest, projectId: string) {
    const id = currentUserId(req);
    if (!id) throw new DomainError("unauthorized", "로그인이 필요합니다");
    return resolveActor(this.db, id, projectId);
  }

  @Get("reports")
  async list(@Req() req: FastifyRequest, @Param("projectId") p: string) {
    return this.reports.list(await this.actor(req, p));
  }

  @Post("reports/preview")
  async preview(@Req() req: FastifyRequest, @Param("projectId") p: string, @Body() body: unknown) {
    const b = parse(ReportRequest, body);
    return this.reports.preview(await this.actor(req, p), b.kind, b.date);
  }

  @Post("reports")
  async save(@Req() req: FastifyRequest, @Param("projectId") p: string, @Body() body: unknown) {
    return this.reports.save(await this.actor(req, p), parse(SaveReport, body));
  }

  @Delete("reports/:id")
  async remove(@Req() req: FastifyRequest, @Param("projectId") p: string, @Param("id") id: string) {
    return this.reports.remove(await this.actor(req, p), id);
  }

  @Post("reports/:id/publish")
  async publish(@Req() req: FastifyRequest, @Param("projectId") p: string, @Param("id") id: string, @Body() body: unknown) {
    return this.reports.publish(await this.actor(req, p), id, parse(PublishReport, body));
  }

  @Get("report-channels")
  async channels(@Req() req: FastifyRequest, @Param("projectId") p: string) {
    return this.reports.channels(await this.actor(req, p));
  }

  @Post("report-channels")
  async addChannel(@Req() req: FastifyRequest, @Param("projectId") p: string, @Body() body: unknown) {
    return this.reports.addChannel(await this.actor(req, p), parse(NewChannel, body));
  }

  @Patch("report-channels/:id")
  async updateChannel(@Req() req: FastifyRequest, @Param("projectId") p: string, @Param("id") id: string, @Body() body: unknown) {
    return this.reports.updateChannel(await this.actor(req, p), id, parse(UpdateChannel, body));
  }

  @Delete("report-channels/:id")
  async removeChannel(@Req() req: FastifyRequest, @Param("projectId") p: string, @Param("id") id: string) {
    return this.reports.removeChannel(await this.actor(req, p), id);
  }

  @Post("report-channels/:id/test")
  async testChannel(@Req() req: FastifyRequest, @Param("projectId") p: string, @Param("id") id: string) {
    return this.reports.testChannel(await this.actor(req, p), id);
  }
}
