/** DB 사본 HTTP (8단계 마스킹 규칙·스키마 스냅샷·드리프트) */
import { Body, Controller, Get, Inject, Param, Post, Put, Query, Req } from "@nestjs/common";
import type { FastifyRequest } from "fastify";
import type { z } from "zod";
import type { Db } from "../db/client.js";
import { resolveActor } from "../domain/access.js";
import { DbCopiesService, MaskRules, UploadSnapshot } from "../domain/db-copies.service.js";
import { DbPipelineService, InstallBody } from "../domain/db-pipeline.service.js";
import { DomainError } from "../domain/errors.js";
import { currentUserId, DB_TOKEN } from "./auth.controller.js";

function parse<T extends z.ZodTypeAny>(schema: T, body: unknown): z.infer<T> {
  const r = schema.safeParse(body ?? {});
  if (!r.success) {
    const i = r.error.issues[0];
    throw new DomainError("invalid", i ? `${i.path.join(".") || "본문"}: ${i.message}` : "형식이 올바르지 않습니다");
  }
  return r.data;
}

@Controller("projects/:projectId/db")
export class DbCopiesController {
  constructor(
    @Inject(DB_TOKEN) private readonly db: Db,
    @Inject(DbCopiesService) private readonly copies: DbCopiesService,
    @Inject(DbPipelineService) private readonly pipeline: DbPipelineService,
  ) {}

  /** DB 파이프라인 원클릭 설치: 상태 */
  @Get("pipeline")
  async pipelineStatus(@Req() req: FastifyRequest, @Param("projectId") p: string) {
    return this.pipeline.status(await this.actor(req, p));
  }

  /** DB 파이프라인 원클릭 설치: 변수·비밀·CI 토큰을 넣고 워크플로 PR을 연다 */
  @Post("pipeline/install")
  async pipelineInstall(@Req() req: FastifyRequest, @Param("projectId") p: string, @Body() body: unknown) {
    return this.pipeline.install(await this.actor(req, p), parse(InstallBody, body));
  }

  private async actor(req: FastifyRequest, projectId: string) {
    const id = currentUserId(req);
    if (!id) throw new DomainError("unauthorized", "로그인이 필요합니다");
    return resolveActor(this.db, id, projectId);
  }

  @Get("rules")
  async rules(@Req() req: FastifyRequest, @Param("projectId") p: string) {
    return this.copies.rules(await this.actor(req, p));
  }

  @Put("rules")
  async setRules(@Req() req: FastifyRequest, @Param("projectId") p: string, @Body() body: unknown) {
    const rules = parse(MaskRules, (body as { rules?: unknown } | null)?.rules ?? {});
    return this.copies.setRules(await this.actor(req, p), rules);
  }

  @Post("snapshots")
  async upload(@Req() req: FastifyRequest, @Param("projectId") p: string, @Body() body: unknown) {
    return this.copies.upload(await this.actor(req, p), parse(UploadSnapshot, body));
  }

  @Get("snapshots")
  async list(@Req() req: FastifyRequest, @Param("projectId") p: string, @Query("source") source?: string) {
    if (source !== undefined && source !== "dev" && source !== "copy") throw new DomainError("invalid", "source는 dev 또는 copy입니다");
    return this.copies.list(await this.actor(req, p), source);
  }

  @Get("snapshots/:id")
  async get(@Req() req: FastifyRequest, @Param("projectId") p: string, @Param("id") id: string) {
    return this.copies.get(await this.actor(req, p), id);
  }

  @Get("submissions/:id/schema-preview")
  async preview(@Req() req: FastifyRequest, @Param("projectId") p: string, @Param("id") id: string) {
    return this.copies.submissionPreview(await this.actor(req, p), id);
  }

  @Get("schema")
  async schema(@Req() req: FastifyRequest, @Param("projectId") p: string) {
    return this.copies.schema(await this.actor(req, p));
  }

  @Get("drift")
  async drift(@Req() req: FastifyRequest, @Param("projectId") p: string) {
    return this.copies.drift(await this.actor(req, p));
  }
}
