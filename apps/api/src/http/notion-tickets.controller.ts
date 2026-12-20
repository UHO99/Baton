/** 티켓 ↔ Notion 데이터베이스, Notion 기획서 데이터베이스 → 기획서 HTTP */
import { Body, Controller, Delete, Get, Inject, OnModuleDestroy, OnModuleInit, Param, Patch, Post, Put, Req } from "@nestjs/common";
import type { FastifyRequest } from "fastify";
import type { z } from "zod";
import type { Db } from "../db/client.js";
import { resolveActor } from "../domain/access.js";
import { DomainError } from "../domain/errors.js";
import { ConnectNotion, ConnectSpecs, NotionTicketsService, UpdateNotion } from "../domain/notion-tickets.service.js";
import { currentUserId, DB_TOKEN } from "./auth.controller.js";

function parse<T extends z.ZodTypeAny>(schema: T, body: unknown): z.infer<T> {
  const r = schema.safeParse(body ?? {});
  if (!r.success) throw new DomainError("invalid", r.error.issues[0]?.message ?? "형식이 올바르지 않습니다");
  return r.data;
}

@Controller("projects/:projectId")
export class NotionTicketsController implements OnModuleInit, OnModuleDestroy {
  constructor(
    @Inject(DB_TOKEN) private readonly db: Db,
    @Inject(NotionTicketsService) private readonly notion: NotionTicketsService,
  ) {}

  onModuleInit() {
    if (process.env.CP_NOTION_SYNC !== "off") this.notion.start();
  }

  onModuleDestroy() {
    this.notion.stop();
  }

  private async actor(req: FastifyRequest, projectId: string) {
    const id = currentUserId(req);
    if (!id) throw new DomainError("unauthorized", "로그인이 필요합니다");
    return resolveActor(this.db, id, projectId);
  }

  @Get("notion-tickets")
  async status(@Req() req: FastifyRequest, @Param("projectId") p: string) {
    return this.notion.status(await this.actor(req, p));
  }

  @Post("notion-tickets")
  async connect(@Req() req: FastifyRequest, @Param("projectId") p: string, @Body() body: unknown) {
    return this.notion.connect(await this.actor(req, p), parse(ConnectNotion, body));
  }

  @Patch("notion-tickets")
  async update(@Req() req: FastifyRequest, @Param("projectId") p: string, @Body() body: unknown) {
    return this.notion.update(await this.actor(req, p), parse(UpdateNotion, body));
  }

  @Delete("notion-tickets")
  async disconnect(@Req() req: FastifyRequest, @Param("projectId") p: string) {
    return this.notion.disconnect(await this.actor(req, p));
  }

  @Post("notion-tickets/sync")
  async syncAll(@Req() req: FastifyRequest, @Param("projectId") p: string) {
    return this.notion.syncAll(await this.actor(req, p));
  }

  /** 기획서 데이터베이스 연결 (같은 데이터베이스로 다시 부르면 가져올 상태만 바꾼다) */
  @Put("notion-tickets/specs")
  async connectSpecs(@Req() req: FastifyRequest, @Param("projectId") p: string, @Body() body: unknown) {
    return this.notion.connectSpecs(await this.actor(req, p), parse(ConnectSpecs, body));
  }

  @Delete("notion-tickets/specs")
  async disconnectSpecs(@Req() req: FastifyRequest, @Param("projectId") p: string) {
    return this.notion.disconnectSpecs(await this.actor(req, p));
  }

  @Get("tickets/:id/notion")
  async page(@Req() req: FastifyRequest, @Param("projectId") p: string, @Param("id") id: string) {
    return this.notion.pageOf(await this.actor(req, p), id);
  }

  @Post("tickets/:id/notion")
  async syncOne(@Req() req: FastifyRequest, @Param("projectId") p: string, @Param("id") id: string) {
    return this.notion.syncOne(await this.actor(req, p), id);
  }
}
