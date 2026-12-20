/** 로그 뷰어 HTTP (9단계): 저장하지 않는 중계. dev는 팀장·개발자, prod는 팀장만 */
import { Body, Controller, Get, Inject, Param, Post, Query, Req } from "@nestjs/common";
import type { FastifyRequest } from "fastify";
import type { z } from "zod";
import type { Db } from "../db/client.js";
import { AttachBody, LogsQuery, LogsService } from "../deploy/logs.service.js";
import { resolveActor } from "../domain/access.js";
import { DomainError } from "../domain/errors.js";
import { currentUserId, DB_TOKEN } from "./auth.controller.js";

function parse<T extends z.ZodTypeAny>(schema: T, v: unknown): z.infer<T> {
  const r = schema.safeParse(v ?? {});
  if (!r.success) {
    const i = r.error.issues[0];
    throw new DomainError("invalid", i ? `${i.path.join(".") || "요청"}: ${i.message}` : "형식이 올바르지 않습니다");
  }
  return r.data;
}

@Controller("projects/:projectId")
export class LogsController {
  constructor(
    @Inject(DB_TOKEN) private readonly db: Db,
    @Inject(LogsService) private readonly logs: LogsService,
  ) {}

  private async actor(req: FastifyRequest, projectId: string) {
    const id = currentUserId(req);
    if (!id) throw new DomainError("unauthorized", "로그인이 필요합니다");
    return resolveActor(this.db, id, projectId);
  }

  @Get("logs/targets")
  async targets(@Req() req: FastifyRequest, @Param("projectId") p: string) {
    return this.logs.targets(await this.actor(req, p));
  }

  @Get("deploy/targets/:id/logs")
  async read(@Req() req: FastifyRequest, @Param("projectId") p: string, @Param("id") id: string, @Query() q: Record<string, string>) {
    return this.logs.read(await this.actor(req, p), id, parse(LogsQuery, q));
  }

  @Post("tickets/:id/logs")
  async attach(@Req() req: FastifyRequest, @Param("projectId") p: string, @Param("id") id: string, @Body() body: unknown) {
    return this.logs.attach(await this.actor(req, p), id, parse(AttachBody, body));
  }
}
