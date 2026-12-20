/** 공통 Claude Code 키트: 미리 보기 · PR 로 넣기 */
import { Body, Controller, Get, Inject, Param, Post, Req } from "@nestjs/common";
import type { FastifyRequest } from "fastify";
import type { z } from "zod";
import type { Db } from "../db/client.js";
import { resolveActor } from "../domain/access.js";
import { DomainError } from "../domain/errors.js";
import { InstallKit, KitService } from "../domain/kit.service.js";
import { currentUserId, DB_TOKEN } from "./auth.controller.js";

function parse<T extends z.ZodTypeAny>(schema: T, body: unknown): z.infer<T> {
  const r = schema.safeParse(body ?? {});
  if (!r.success) throw new DomainError("invalid", r.error.issues[0]?.message ?? "형식이 올바르지 않습니다");
  return r.data;
}

@Controller("projects/:projectId/kit")
export class KitController {
  constructor(
    @Inject(DB_TOKEN) private readonly db: Db,
    @Inject(KitService) private readonly kit: KitService,
  ) {}

  private async actor(req: FastifyRequest, projectId: string) {
    const id = currentUserId(req);
    if (!id) throw new DomainError("unauthorized", "로그인이 필요합니다");
    return resolveActor(this.db, id, projectId);
  }

  @Get()
  async status(@Req() req: FastifyRequest, @Param("projectId") p: string) {
    return this.kit.status(await this.actor(req, p));
  }

  @Post()
  async install(@Req() req: FastifyRequest, @Param("projectId") p: string, @Body() body: unknown) {
    return this.kit.install(await this.actor(req, p), parse(InstallKit, body));
  }
}
