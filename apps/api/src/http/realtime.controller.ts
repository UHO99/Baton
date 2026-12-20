/** 실시간 갱신(SSE)과 알림 */
import { Body, Controller, Get, Inject, OnModuleDestroy, OnModuleInit, Param, Post, Req, Res } from "@nestjs/common";
import type { FastifyReply, FastifyRequest } from "fastify";
import { z } from "zod";
import type { Db } from "../db/client.js";
import { resolveActor } from "../domain/access.js";
import { DomainError } from "../domain/errors.js";
import { RealtimeService } from "../domain/realtime.service.js";
import { currentUserId, DB_TOKEN } from "./auth.controller.js";

@Controller("projects/:projectId")
export class RealtimeController implements OnModuleInit, OnModuleDestroy {
  constructor(
    @Inject(DB_TOKEN) private readonly db: Db,
    @Inject(RealtimeService) private readonly rt: RealtimeService,
  ) {}

  onModuleInit() {
    this.rt.start();
  }

  onModuleDestroy() {
    this.rt.stop();
  }

  private async actor(req: FastifyRequest, projectId: string) {
    const id = currentUserId(req);
    if (!id) throw new DomainError("unauthorized", "로그인이 필요합니다");
    return resolveActor(this.db, id, projectId);
  }

  @Get("notifications")
  async list(@Req() req: FastifyRequest, @Param("projectId") projectId: string) {
    return this.rt.list(await this.actor(req, projectId));
  }

  @Post("notifications/read")
  async read(@Req() req: FastifyRequest, @Param("projectId") projectId: string, @Body() body: unknown) {
    const r = z.object({ ids: z.array(z.uuid()).max(200).optional() }).safeParse(body ?? {});
    if (!r.success) throw new DomainError("invalid", "읽음 표시할 알림 형식이 올바르지 않습니다");
    return this.rt.markRead(await this.actor(req, projectId), r.data.ids);
  }

  /**
   * 이 프로젝트의 변경과 내 알림을 서버가 바로 밀어 준다 (text/event-stream).
   * 브라우저 EventSource는 머리글을 못 붙이므로 화면은 fetch로 읽는다. (쿠키·토큰 인증 그대로)
   */
  @Get("stream")
  async stream(@Req() req: FastifyRequest, @Res() reply: FastifyReply, @Param("projectId") projectId: string) {
    const actor = await this.actor(req, projectId);
    reply.hijack();
    const res = reply.raw;
    const headers: Record<string, string> = {};
    for (const [k, v] of Object.entries(reply.getHeaders())) if (typeof v === "string") headers[k] = v; // CORS 머리글
    res.writeHead(200, {
      ...headers,
      "content-type": "text/event-stream; charset=utf-8",
      "cache-control": "no-cache, no-transform",
      connection: "keep-alive",
      "x-accel-buffering": "no",
    });
    const send = (event: string, data: unknown) => res.write(`event: ${event}\ndata: ${JSON.stringify(data)}\n\n`);
    send("hello", { projectId });
    const off = this.rt.subscribe((m) => {
      if (m.projectId !== actor.projectId) return;
      if (m.kind === "change") send("change", { ticketId: m.ticketId, type: m.type });
      else if (m.userId === actor.userId) send("notification", m.notification);
    });
    const ping = setInterval(() => res.write(": ping\n\n"), 25_000);
    ping.unref();
    req.raw.on("close", () => {
      clearInterval(ping);
      off();
    });
  }
}
