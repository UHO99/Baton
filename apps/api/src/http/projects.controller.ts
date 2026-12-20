/** 프로젝트 만들기 · 이름 바꾸기 */
import { Body, Controller, Inject, Param, Patch, Post, Req } from "@nestjs/common";
import type { FastifyRequest } from "fastify";
import type { z } from "zod";
import type { Db } from "../db/client.js";
import { resolveActor } from "../domain/access.js";
import { DomainError } from "../domain/errors.js";
import { NewProject, ProjectsService, RenameProject } from "../domain/projects.service.js";
import { currentUserId, DB_TOKEN } from "./auth.controller.js";

function parse<T extends z.ZodTypeAny>(schema: T, body: unknown): z.infer<T> {
  const r = schema.safeParse(body ?? {});
  if (!r.success) throw new DomainError("invalid", r.error.issues[0]?.message ?? "형식이 올바르지 않습니다");
  return r.data;
}

@Controller("projects/:projectId")
export class ProjectsController {
  constructor(
    @Inject(DB_TOKEN) private readonly db: Db,
    @Inject(ProjectsService) private readonly projects: ProjectsService,
  ) {}

  private async actor(req: FastifyRequest, projectId: string) {
    const id = currentUserId(req);
    if (!id) throw new DomainError("unauthorized", "로그인이 필요합니다");
    return resolveActor(this.db, id, projectId);
  }

  /** 지금 프로젝트와 같은 조직에 새 프로젝트 (만든 사람이 팀장) */
  @Post("new-project")
  async create(@Req() req: FastifyRequest, @Param("projectId") p: string, @Body() body: unknown) {
    return this.projects.create(await this.actor(req, p), parse(NewProject, body));
  }

  @Patch()
  async rename(@Req() req: FastifyRequest, @Param("projectId") p: string, @Body() body: unknown) {
    return this.projects.rename(await this.actor(req, p), parse(RenameProject, body));
  }
}
