/** Vercel Integration (OAuth) 연결 HTTP */
import { Body, Controller, Delete, Get, Inject, Param, Post, Put, Query, Req, Res } from "@nestjs/common";
import type { FastifyReply, FastifyRequest } from "fastify";
import type { AuthConfig } from "../auth/config.js";
import type { Db } from "../db/client.js";
import { IntegrationBody, VercelIntegrationService } from "../deploy/vercel-integration.js";
import { resolveActor } from "../domain/access.js";
import { DomainError } from "../domain/errors.js";
import { AUTH_CONFIG, currentUserId, DB_TOKEN } from "./auth.controller.js";

@Controller()
export class VercelController {
  constructor(
    @Inject(DB_TOKEN) private readonly db: Db,
    @Inject(VercelIntegrationService) private readonly vercel: VercelIntegrationService,
    @Inject(AUTH_CONFIG) private readonly cfg: AuthConfig,
  ) {}

  private async actor(req: FastifyRequest, projectId: string) {
    const id = currentUserId(req);
    if (!id) throw new DomainError("unauthorized", "로그인이 필요합니다");
    return resolveActor(this.db, id, projectId);
  }

  @Get("projects/:projectId/vercel")
  async info(@Req() req: FastifyRequest, @Param("projectId") p: string) {
    return this.vercel.info(await this.actor(req, p));
  }

  @Put("projects/:projectId/vercel/integration")
  async save(@Req() req: FastifyRequest, @Param("projectId") p: string, @Body() body: unknown) {
    const r = IntegrationBody.safeParse(body ?? {});
    if (!r.success) throw new DomainError("invalid", r.error.issues[0]?.message ?? "형식이 올바르지 않습니다");
    return this.vercel.saveIntegration(await this.actor(req, p), r.data);
  }

  @Post("projects/:projectId/vercel/connect")
  async connect(@Req() req: FastifyRequest, @Param("projectId") p: string) {
    return this.vercel.connectUrl(await this.actor(req, p));
  }

  @Delete("projects/:projectId/vercel/connections/:id")
  async disconnect(@Req() req: FastifyRequest, @Param("projectId") p: string, @Param("id") id: string) {
    return this.vercel.disconnect(await this.actor(req, p), id);
  }

  /**
   * Vercel 설치 화면이 돌려보내는 곳 (로그인 없이: state가 누가·어느 프로젝트인지 안다).
   * 설치를 마치려면 Vercel이 준 next로 보내야 한다 (안 보내면 Vercel이 설치를 취소한다). next가 없으면 웹 화면으로.
   */
  @Get("vercel/callback")
  async callback(@Query() q: Record<string, string>, @Res() reply: FastifyReply) {
    const web = this.cfg.webOrigins[0] ?? "http://localhost:5173";
    const back = (p: Record<string, string>) => reply.status(302).header("location", `${web}/?${new URLSearchParams(p)}`).send();
    try {
      const r = await this.vercel.callback(q);
      const next = q.next && /^https:\/\/([a-z0-9-]+\.)*vercel\.com\//.test(q.next) ? q.next : null;
      if (next) return reply.status(302).header("location", next).send();
      return back({ vercel: r.reconnected ? "reconnected" : "connected", label: r.label });
    } catch (e) {
      return back({ vercel_error: (e as Error).message });
    }
  }
}
