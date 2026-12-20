/** 개발 계정 HTTP (8단계) */
import { Body, Controller, Delete, Get, Inject, Param, Patch, Post, Req } from "@nestjs/common";
import type { FastifyRequest } from "fastify";
import type { z } from "zod";
import type { Db } from "../db/client.js";
import { resolveActor } from "../domain/access.js";
import { DevAccountsService, NewDevAccount, UpdateDevAccount } from "../domain/dev-accounts.service.js";
import { DomainError } from "../domain/errors.js";
import { currentUserId, DB_TOKEN } from "./auth.controller.js";

function parse<T extends z.ZodTypeAny>(schema: T, body: unknown): z.infer<T> {
  const r = schema.safeParse(body ?? {});
  if (!r.success) throw new DomainError("invalid", r.error.issues[0]?.message ?? "형식이 올바르지 않습니다");
  return r.data;
}

@Controller("projects/:projectId/dev-accounts")
export class DevAccountsController {
  constructor(
    @Inject(DB_TOKEN) private readonly db: Db,
    @Inject(DevAccountsService) private readonly accounts: DevAccountsService,
  ) {}

  private async actor(req: FastifyRequest, projectId: string) {
    const id = currentUserId(req);
    if (!id) throw new DomainError("unauthorized", "로그인이 필요합니다");
    return resolveActor(this.db, id, projectId);
  }

  @Get()
  async list(@Req() req: FastifyRequest, @Param("projectId") projectId: string) {
    return this.accounts.list(await this.actor(req, projectId));
  }

  @Post()
  async create(@Req() req: FastifyRequest, @Param("projectId") projectId: string, @Body() body: unknown) {
    return this.accounts.create(await this.actor(req, projectId), parse(NewDevAccount, body));
  }

  @Patch(":id")
  async update(@Req() req: FastifyRequest, @Param("projectId") projectId: string, @Param("id") id: string, @Body() body: unknown) {
    return this.accounts.update(await this.actor(req, projectId), id, parse(UpdateDevAccount, body));
  }

  @Delete(":id")
  async remove(@Req() req: FastifyRequest, @Param("projectId") projectId: string, @Param("id") id: string) {
    return this.accounts.remove(await this.actor(req, projectId), id);
  }

  /** 비밀값 풀기. body.purpose: "view" | "copy" (감사 로그용) */
  @Post(":id/reveal")
  async reveal(@Req() req: FastifyRequest, @Param("projectId") projectId: string, @Param("id") id: string) {
    return this.accounts.reveal(await this.actor(req, projectId), id);
  }

  @Get(":id/viewers")
  async viewers(@Req() req: FastifyRequest, @Param("projectId") projectId: string, @Param("id") id: string) {
    return this.accounts.viewers(await this.actor(req, projectId), id);
  }
}
