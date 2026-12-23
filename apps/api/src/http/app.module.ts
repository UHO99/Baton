import { Readable } from "node:stream";
import {
  type ArgumentsHost,
  Body,
  Catch,
  Controller,
  createParamDecorator,
  type ExceptionFilter,
  type ExecutionContext,
  Get,
  HttpException,
  Inject,
  Module,
  Param,
  Patch,
  Post,
  Put,
  Delete,
  Query,
  UnauthorizedException,
} from "@nestjs/common";
import type { NestFastifyApplication } from "@nestjs/platform-fastify";
import type { FastifyReply, FastifyRequest } from "fastify";
import { z } from "zod";
import { DraftAnswers, Priority, TicketStatus, TicketTemplateInput } from "@cp/shared";
import { asc, eq } from "drizzle-orm";
import type { Db } from "../db/client.js";
import * as schema from "../db/schema.js";
import { resolveActor } from "../domain/access.js";
import { AuthService } from "../auth/auth.service.js";
import { type AuthConfig, CSRF_HEADER, readAuthConfig, SESSION_COOKIE } from "../auth/config.js";
import { DomainError } from "../domain/errors.js";
import { GithubService } from "../domain/github.service.js";
import { SubmissionsService } from "../domain/submissions.service.js";
import { GithubAppClient } from "../github/app-client.js";
import { type GithubAppConfig, readGithubAppConfig } from "../github/config.js";
import { GithubController } from "./github.controller.js";
import { GitlabService } from "../domain/gitlab.service.js";
import { GitlabController } from "./gitlab.controller.js";
import { AzureService } from "../domain/azure.service.js";
import { AzureController } from "./azure.controller.js";
import { BitbucketService } from "../domain/bitbucket.service.js";
import { BitbucketController } from "./bitbucket.controller.js";
import { RealtimeController } from "./realtime.controller.js";
import { installAudit } from "./audit.js";
import { AuditController } from "./audit.controller.js";
import { DeployController } from "./deploy.controller.js";
import { DevAccountsController } from "./dev-accounts.controller.js";
import { ReportsController } from "./reports.controller.js";
import { NotionTicketsController } from "./notion-tickets.controller.js";
import { ConnectController, KitController } from "./kit.controller.js";
import { ConnectService } from "../domain/connect.service.js";
import { ProjectsController } from "./projects.controller.js";
import { ApprovalsController } from "./approvals.controller.js";
import { DbCopiesController } from "./db-copies.controller.js";
import { LogsController } from "./logs.controller.js";
import { ToolsController } from "./tools.controller.js";
import { installWebFiles, isWebFile } from "./web-files.js";
import { defaultSetupDeps, SETUP_DEPS, SetupController, type SetupDeps } from "../setup/setup.controller.js";
import { LogsService } from "../deploy/logs.service.js";
import { DbCopiesService } from "../domain/db-copies.service.js";
import { DbPipelineService } from "../domain/db-pipeline.service.js";
import { OnboardingService } from "../domain/onboarding.service.js";
import { VercelIntegrationService } from "../deploy/vercel-integration.js";
import { VercelController } from "./vercel.controller.js";
import { MindmapService } from "../domain/mindmap.service.js";
import { TimelineService } from "../domain/timeline.service.js";
import { AgentReport, AgentsService } from "../domain/agents.service.js";
import { ApprovalsService } from "../domain/approvals.service.js";
import { DevAccountsService } from "../domain/dev-accounts.service.js";
import { ReportsService } from "../domain/reports.service.js";
import { NotionTicketsService } from "../domain/notion-tickets.service.js";
import { IssueImportService, LinkJira } from "../domain/issue-import.service.js";
import { KitService } from "../domain/kit.service.js";
import { ProjectsService } from "../domain/projects.service.js";
import { DeployService } from "../deploy/deploy.service.js";
import { type DeployBases, readDeployBases } from "../deploy/adapters.js";
import { RealtimeService } from "../domain/realtime.service.js";
import { MembersService } from "../domain/members.service.js";
import { AUTH_CONFIG, AuthController, currentUserId, DB_TOKEN, MembersController, readCookie } from "./auth.controller.js";
import { SpecsService } from "../domain/specs.service.js";
import { TicketsService } from "../domain/tickets.service.js";

export const DB = DB_TOKEN;

/**
 * 로그인 사용자. 요청 훅(configureApp)이 github 모드에서는 세션 쿠키로, dev 모드에서는 x-user-id 헤더로 채운다.
 */
const UserId = createParamDecorator((_: unknown, ctx: ExecutionContext): string => {
  const id = currentUserId(ctx.switchToHttp().getRequest<FastifyRequest>());
  if (!id) throw new UnauthorizedException("로그인이 필요합니다");
  return id;
});

function parse<T extends z.ZodType>(schema: T, input: unknown): z.infer<T> {
  const r = schema.safeParse(input);
  if (!r.success) throw new DomainError("invalid", "요청 형식이 올바르지 않습니다", z.treeifyError(r.error));
  return r.data;
}

const STATUS_BY_CODE = { forbidden: 403, not_found: 404, conflict: 409, invalid: 400, unauthorized: 401 } as const;

@Catch()
export class ErrorFilter implements ExceptionFilter {
  catch(err: unknown, host: ArgumentsHost) {
    const reply = host.switchToHttp().getResponse<FastifyReply>();
    if (err instanceof DomainError) {
      return reply.status(STATUS_BY_CODE[err.code]).send({ error: err.code, message: err.message, details: err.details });
    }
    if (err instanceof HttpException) {
      return reply.status(err.getStatus()).send({ error: "http", message: err.message });
    }
    console.error(err);
    return reply.status(500).send({ error: "internal", message: "서버 오류" });
  }
}

@Controller()
class HealthController {
  @Get("health")
  health() {
    // 앱과 서버 버전이 맞는지 데스크톱 앱이 본다 (서버 묶음을 만들 때 넣음, 개발 실행은 null)
    return { ok: true, version: process.env.CP_VERSION || null };
  }
}

const TicketBody = z.object({
  title: z.string().min(1),
  description: z.string().optional(),
  acceptanceCriteria: z.array(z.string()).optional(),
  topics: z.array(z.string()).optional(),
  priority: Priority.optional(),
  poolGroup: z.string().nullable().optional(),
});

/** 개발용: 로그인 없이 사용자 전환 목록을 준다. 운영에서는 404. */
@Controller("dev")
class DevController {
  constructor(
    @Inject(DB) private readonly db: Db,
    @Inject(AUTH_CONFIG) private readonly cfg: AuthConfig,
  ) {}

  @Get("projects")
  async projects() {
    // 로그인 없이 모든 프로젝트·멤버를 보여 주므로 개발 모드에서만 연다.
    if (this.cfg.mode !== "dev") throw new DomainError("not_found", "없음");
    const ps = await this.db.select().from(schema.projects).orderBy(asc(schema.projects.key));
    const ms = await this.db
      .select({ projectId: schema.memberships.projectId, userId: schema.users.id, name: schema.users.name, role: schema.memberships.role })
      .from(schema.memberships)
      .innerJoin(schema.users, eq(schema.users.id, schema.memberships.userId));
    const order = { lead: 0, developer: 1, planner: 2 } as const;
    return ps.map((p) => ({
      id: p.id,
      key: p.key,
      name: p.name,
      keyFixed: p.ticketSeq > 0,
      members: ms
        .filter((m) => m.projectId === p.id)
        .sort((a, b) => order[a.role] - order[b.role] || a.name.localeCompare(b.name, "ko")),
    }));
  }
}

@Controller("projects/:projectId")
class TicketsController {
  constructor(
    @Inject(DB) private readonly db: Db,
    @Inject(TicketsService) private readonly tickets: TicketsService,
    @Inject(MindmapService) private readonly mindmap: MindmapService,
    @Inject(TimelineService) private readonly timeline: TimelineService,
    @Inject(AgentsService) private readonly agents: AgentsService,
    @Inject(OnboardingService) private readonly onboardingSvc: OnboardingService,
    @Inject(IssueImportService) private readonly issues: IssueImportService,
  ) {}

  /** 이미 쓰던 이슈 가져오기: 연결된 저장소의 열린 이슈 목록 (팀장) */
  @Get("issue-import")
  async issuePreview(@UserId() userId: string, @Param("projectId") projectId: string, @Query() q: Record<string, string>) {
    const { source } = parse(z.object({ source: z.enum(["repo", "jira"]).default("repo") }), q);
    return this.issues.preview(await resolveActor(this.db, userId, projectId), source);
  }

  /** 가져올 수 있는 곳: 연결된 저장소·Jira (바깥에 묻지 않는다) */
  @Get("issue-import/sources")
  async issueSources(@UserId() userId: string, @Param("projectId") projectId: string) {
    return this.issues.sources(await resolveActor(this.db, userId, projectId));
  }

  /** Jira 연결 (팀장). 토큰은 봉인해 두고 내보내지 않는다 */
  @Get("jira")
  async jira(@UserId() userId: string, @Param("projectId") projectId: string) {
    return this.issues.jira(await resolveActor(this.db, userId, projectId));
  }

  @Put("jira")
  async linkJira(@UserId() userId: string, @Param("projectId") projectId: string, @Body() body: unknown) {
    return this.issues.linkJira(await resolveActor(this.db, userId, projectId), parse(LinkJira, body));
  }

  @Delete("jira")
  async unlinkJira(@UserId() userId: string, @Param("projectId") projectId: string) {
    return this.issues.unlinkJira(await resolveActor(this.db, userId, projectId));
  }

  /** 고른 이슈를 티켓으로 (팀장). 같은 이슈는 두 번 가져오지 않는다 */
  @Post("issue-import")
  async issueImport(@UserId() userId: string, @Param("projectId") projectId: string, @Body() body: unknown) {
    const actor = await resolveActor(this.db, userId, projectId);
    const b = parse(z.object({ ids: z.array(z.string().min(1).max(300)).min(1).max(300), source: z.enum(["repo", "jira"]).default("repo") }), body);
    return this.issues.import(actor, b.ids, b.source);
  }

  /** AI 에이전트 상태 보고 (데스크톱 앱의 Herdr 연동) */
  @Post("tickets/:id/agent")
  async agentReport(@UserId() userId: string, @Param("projectId") projectId: string, @Param("id") id: string, @Body() body: unknown) {
    return this.agents.report(await resolveActor(this.db, userId, projectId), id, parse(AgentReport, body));
  }

  /** 시작하기 점검표 */
  @Get("onboarding")
  async onboarding(@UserId() userId: string, @Param("projectId") projectId: string) {
    return this.onboardingSvc.list(await resolveActor(this.db, userId, projectId));
  }

  @Get("agents")
  async agentList(@UserId() userId: string, @Param("projectId") projectId: string) {
    return this.agents.list(await resolveActor(this.db, userId, projectId));
  }

  /** 마인드맵 편집: 상위 티켓 바꾸기·토픽 바꾸기 */
  @Patch("tickets/:id/structure")
  async move(@UserId() userId: string, @Param("projectId") projectId: string, @Param("id") id: string, @Body() body: unknown) {
    const actor = await resolveActor(this.db, userId, projectId);
    const b = parse(
      z.object({ parentId: z.uuid().nullable().optional(), topic: z.string().min(1).max(100).nullable().optional(), version: z.number().int() }),
      body,
    );
    return this.tickets.move(actor, id, b);
  }

  /** 티켓 통합 타임라인: 기획서·초안·이력·하위 티켓·배포 승인 */
  @Get("tickets/:id/timeline")
  async timelineView(@UserId() userId: string, @Param("projectId") projectId: string, @Param("id") id: string) {
    return this.timeline.get(await resolveActor(this.db, userId, projectId), id);
  }

  /** 마인드맵: 토픽 → 티켓 → 하위 티켓 → 제출·PR (보기 전용) */
  @Get("mindmap")
  async mindmapView(@UserId() userId: string, @Param("projectId") projectId: string) {
    return this.mindmap.get(await resolveActor(this.db, userId, projectId));
  }

  @Get("tickets")
  async list(
    @UserId() userId: string,
    @Param("projectId") projectId: string,
    @Query() q: Record<string, string>,
  ) {
    const actor = await resolveActor(this.db, userId, projectId);
    const f = parse(
      z.object({
        status: TicketStatus.optional(),
        assigneeId: z.uuid().optional(),
        topic: z.string().optional(),
        root: z.enum(["true", "false"]).optional(),
      }),
      q,
    );
    const [list, times] = await Promise.all([
      this.tickets.list(actor, { ...f, parentId: f.root === "true" ? null : undefined }),
      this.tickets.statusTimes(actor),
    ]);
    // statusAt: 지금 상태가 된 때 (이력이 없으면 만든 때)
    return list.map((t) => ({ ...t, statusAt: times.get(t.id) ?? t.createdAt }));
  }

  @Post("tickets")
  async create(@UserId() userId: string, @Param("projectId") projectId: string, @Body() body: unknown) {
    const actor = await resolveActor(this.db, userId, projectId);
    return this.tickets.create(actor, parse(TicketBody, body));
  }

  @Get("tickets/:id")
  async get(@UserId() userId: string, @Param("projectId") projectId: string, @Param("id") id: string) {
    const actor = await resolveActor(this.db, userId, projectId);
    const [ticket, events, children] = await Promise.all([
      this.tickets.get(actor, id),
      this.tickets.events(actor, id),
      this.tickets.list(actor, { parentId: id }),
    ]);
    return { ticket, events, children, spec: await this.tickets.sourceSpec(actor, ticket) };
  }

  @Post("tickets/:id/children")
  async child(
    @UserId() userId: string,
    @Param("projectId") projectId: string,
    @Param("id") id: string,
    @Body() body: unknown,
  ) {
    const actor = await resolveActor(this.db, userId, projectId);
    return this.tickets.createChild(actor, id, parse(TicketBody, body));
  }

  @Post("tickets/:id/claim")
  async claim(@UserId() userId: string, @Param("projectId") projectId: string, @Param("id") id: string) {
    const actor = await resolveActor(this.db, userId, projectId);
    return this.tickets.claim(actor, id);
  }

  @Post("tickets/:id/assign")
  async assign(
    @UserId() userId: string,
    @Param("projectId") projectId: string,
    @Param("id") id: string,
    @Body() body: unknown,
  ) {
    const actor = await resolveActor(this.db, userId, projectId);
    const { assigneeId } = parse(z.object({ assigneeId: z.uuid() }), body);
    return this.tickets.assign(actor, id, assigneeId);
  }

  /** 티켓 내용 고치기 (제목·설명·완료 조건, 팀장은 기획서 연결도) */
  @Patch("tickets/:id")
  async edit(@UserId() userId: string, @Param("projectId") projectId: string, @Param("id") id: string, @Body() body: unknown) {
    const actor = await resolveActor(this.db, userId, projectId);
    const b = parse(
      z.object({
        title: z.string().max(300).optional(),
        description: z.string().max(20_000).optional(),
        acceptanceCriteria: z.array(z.string().max(1000)).max(50).optional(),
        sourceSpecId: z.uuid().nullable().optional(),
        version: z.number().int(),
      }),
      body,
    );
    return this.tickets.edit(actor, id, b);
  }

  @Patch("tickets/:id/status")
  async status(
    @UserId() userId: string,
    @Param("projectId") projectId: string,
    @Param("id") id: string,
    @Body() body: unknown,
  ) {
    const actor = await resolveActor(this.db, userId, projectId);
    const b = parse(z.object({ status: TicketStatus, version: z.number().int() }), body);
    return this.tickets.updateStatus(actor, id, b.status, b.version);
  }
}

@Controller("projects/:projectId")
class SpecsController {
  constructor(
    @Inject(DB) private readonly db: Db,
    @Inject(SpecsService) private readonly specs: SpecsService,
  ) {}

  /** 데스크톱 앱이 스킬 실행 전에 받아가는 템플릿과 JSON Schema */
  @Get("ticket-template")
  async template(@UserId() userId: string, @Param("projectId") projectId: string) {
    return this.specs.template(await resolveActor(this.db, userId, projectId));
  }

  /** 팀장 전용: 토픽·하위 티켓 최대 수·완료 조건 필수 여부를 고친다. version은 읽어 간 값을 그대로 보낸다. */
  @Put("ticket-template")
  async updateTemplate(@UserId() userId: string, @Param("projectId") projectId: string, @Body() body: unknown) {
    const actor = await resolveActor(this.db, userId, projectId);
    const b = parse(TicketTemplateInput.extend({ version: z.number().int().positive() }), body);
    return this.specs.updateTemplate(actor, b);
  }

  @Get("specs")
  async list(@UserId() userId: string, @Param("projectId") projectId: string) {
    return this.specs.list(await resolveActor(this.db, userId, projectId));
  }

  @Post("specs")
  async submit(@UserId() userId: string, @Param("projectId") projectId: string, @Body() body: unknown) {
    const actor = await resolveActor(this.db, userId, projectId);
    return this.specs.submit(actor, parse(z.object({ title: z.string(), body: z.string() }), body));
  }

  @Get("specs/:id/drafts")
  async drafts(@UserId() userId: string, @Param("projectId") projectId: string, @Param("id") id: string) {
    return this.specs.drafts(await resolveActor(this.db, userId, projectId), id);
  }

  @Post("specs/:id/drafts")
  async upload(
    @UserId() userId: string,
    @Param("projectId") projectId: string,
    @Param("id") id: string,
    @Body() body: unknown,
  ) {
    const actor = await resolveActor(this.db, userId, projectId);
    const b = parse(
      z.object({
        output: z.unknown(),
        generatedBy: z.enum(["skill", "manual"]),
        skillVersion: z.string().optional(),
        basedOnDraftId: z.string().optional(),
      }),
      body,
    );
    return this.specs.uploadDraft(actor, id, b);
  }

  @Put("drafts/:draftId/answers")
  async answer(
    @UserId() userId: string,
    @Param("projectId") projectId: string,
    @Param("draftId") draftId: string,
    @Body() body: unknown,
  ) {
    const actor = await resolveActor(this.db, userId, projectId);
    const b = parse(z.object({ answers: DraftAnswers }), body);
    return this.specs.answer(actor, draftId, b.answers);
  }

  @Post("drafts/:draftId/decision")
  async decide(
    @UserId() userId: string,
    @Param("projectId") projectId: string,
    @Param("draftId") draftId: string,
    @Body() body: unknown,
  ) {
    const actor = await resolveActor(this.db, userId, projectId);
    const b = parse(
      z.object({
        decision: z.enum(["approved", "changes_requested", "rejected"]),
        edited: z.unknown().optional(),
        note: z.string().max(2000).optional(),
      }),
      body,
    );
    return this.specs.decide(actor, draftId, b);
  }
}

export function buildAppModule(
  db: Db,
  cfg: AuthConfig = readAuthConfig(),
  githubApp: GithubAppConfig | null = readGithubAppConfig(),
  deployBases: DeployBases = readDeployBases(),
  setupDeps: SetupDeps = defaultSetupDeps(),
) {
  @Module({
    controllers: [
      HealthController,
      VercelController,
      AuthController,
      DevController,
      TicketsController,
      SpecsController,
      MembersController,
      GithubController,
      GitlabController,
      AzureController,
      BitbucketController,
      RealtimeController,
      AuditController,
      DeployController,
      DevAccountsController,
      ReportsController,
      NotionTicketsController,
      KitController,
      ConnectController,
      ProjectsController,
      ApprovalsController,
      DbCopiesController,
      LogsController,
      ToolsController,
      SetupController,
    ],
    providers: [
      { provide: SETUP_DEPS, useValue: setupDeps },
      { provide: GithubAppClient, useValue: githubApp ? new GithubAppClient(githubApp) : null },
      { provide: GithubService, useFactory: (c: GithubAppClient | null) => new GithubService(db, c), inject: [GithubAppClient] },
      { provide: GitlabService, useFactory: () => new GitlabService(db, cfg.apiPublicUrl) },
      { provide: AzureService, useFactory: () => new AzureService(db, cfg.apiPublicUrl) },
      { provide: BitbucketService, useFactory: () => new BitbucketService(db, cfg.apiPublicUrl) },
      {
        provide: SubmissionsService,
        useFactory: (c: GithubAppClient | null) => new SubmissionsService(db, c),
        inject: [GithubAppClient],
      },
      { provide: RealtimeService, useFactory: () => new RealtimeService(db) },
      { provide: DevAccountsService, useFactory: () => new DevAccountsService(db) },
      { provide: ReportsService, useFactory: () => new ReportsService(db) },
      { provide: NotionTicketsService, useFactory: () => new NotionTicketsService(db) },
      {
        provide: IssueImportService,
        useFactory: (c: GithubAppClient | null, t: TicketsService) => new IssueImportService(db, c, t),
        inject: [GithubAppClient, TicketsService],
      },
      { provide: ProjectsService, useFactory: () => new ProjectsService(db) },
      { provide: KitService, useFactory: (c: GithubAppClient | null) => new KitService(db, c), inject: [GithubAppClient] },
      {
        provide: ConnectService,
        useFactory: (c: GithubAppClient | null, g: GithubService, k: KitService) => new ConnectService(db, c, g, k),
        inject: [GithubAppClient, GithubService, KitService],
      },
      { provide: DbCopiesService, useFactory: () => new DbCopiesService(db) },
      {
        provide: DbPipelineService,
        useFactory: (c: GithubAppClient | null, a: AuthService) => new DbPipelineService(db, c, a),
        inject: [GithubAppClient, AuthService],
      },
      { provide: MindmapService, useFactory: () => new MindmapService(db) },
      { provide: TimelineService, useFactory: () => new TimelineService(db) },
      { provide: AgentsService, useFactory: () => new AgentsService(db) },
      { provide: VercelIntegrationService, useFactory: () => new VercelIntegrationService(db, deployBases, (process.env.VERCEL_WEB_BASE ?? "https://vercel.com").replace(/\/$/, ""), cfg.apiPublicUrl) },
      { provide: OnboardingService, useFactory: () => new OnboardingService(db, !!githubApp) },
      { provide: LogsService, useFactory: () => new LogsService(db, deployBases) },
      { provide: ApprovalsService, useFactory: (c: GithubAppClient | null) => new ApprovalsService(db, c), inject: [GithubAppClient] },
      {
        provide: DeployService,
        useFactory: (c: GithubAppClient | null, v: VercelIntegrationService) => new DeployService(db, c, deployBases, v),
        inject: [GithubAppClient, VercelIntegrationService],
      },
      { provide: DB, useValue: db },
      { provide: AUTH_CONFIG, useValue: cfg },
      { provide: AuthService, useFactory: () => new AuthService(db, cfg) },
      { provide: MembersService, useFactory: () => new MembersService(db, cfg.mode === "github" ? githubLoginExists(cfg.github.apiBase) : undefined) },
      { provide: TicketsService, useFactory: () => new TicketsService(db) },
      {
        provide: SpecsService,
        useFactory: (t: TicketsService) => new SpecsService(db, t),
        inject: [TicketsService],
      },
    ],
  })
  class AppModule {}
  return AppModule;
}

/** 요청 본문 한도. 제출(파일 내용, 최대 5MB를 base64로)을 받으려면 기본 1MB보다 커야 한다. */
/** 요청 본문 한도: 제출 20MB 를 base64(약 4/3배)로 보내도 들어가게 */
export const BODY_LIMIT = 32 << 20;

/** 서버와 테스트가 같은 설정을 쓰도록 한곳에 둔다. */
export function configureApp(app: NestFastifyApplication): void {
  const cfg = app.get<AuthConfig>(AUTH_CONFIG);
  const auth = app.get(AuthService);
  app.useGlobalFilters(new ErrorFilter());
  // 웹 개발 서버(Vite)와 Electron 화면에서만 호출을 허용한다. 세션 쿠키를 보내도록 credentials를 켠다.
  app.enableCors({
    origin: cfg.webOrigins,
    credentials: true,
    // @fastify/cors 기본값은 GET·HEAD·POST뿐이라 PATCH(상태 변경)가 브라우저에서 막힌다. 명시한다.
    methods: ["GET", "POST", "PATCH", "PUT", "DELETE", "OPTIONS"],
    allowedHeaders: ["content-type", "x-user-id", CSRF_HEADER, "authorization"],
  });

  const fastify = app.getHttpAdapter().getInstance();
  installAudit(fastify, app.get<Db>(DB));
  installWebFiles(fastify);
  // 웹훅 서명은 받은 바이트 그대로 검증해야 한다. JSON으로 풀기 전에 원문을 보관한다. (웹훅 경로만)
  fastify.addHook("preParsing", async (req, _reply, payload) => {
    if (req.method !== "POST" || !["/github/webhook", "/bitbucket/webhook"].includes(req.url.split("?")[0]!)) return payload;
    const chunks: Buffer[] = [];
    for await (const c of payload) chunks.push(Buffer.from(c as Buffer));
    const raw = Buffer.concat(chunks);
    (req as FastifyRequest & { rawBody?: Buffer }).rawBody = raw;
    return Readable.from(raw);
  });
  fastify.addHook("preHandler", async (req, reply) => {
    const r = req as FastifyRequest & { cpUserId?: string };
    // 개인 API 토큰(CLI·VS Code·herdr): 두 모드 모두에서 받는다. 쿠키가 아니므로 CSRF 검사가 필요 없다.
    const bearer = /^Bearer (cpat_[A-Za-z0-9_-]+)$/.exec(req.headers.authorization ?? "")?.[1];
    if (bearer) {
      const uid = await auth.resolveApiToken(bearer);
      if (!uid) return reply.status(401).send({ error: "unauthorized", message: "API 토큰이 만료되었거나 폐기되었습니다. 다시 로그인하세요" });
      r.cpUserId = uid;
      return;
    }
    if (cfg.mode === "setup") {
      // 팀 서버의 처음 설정 전: 로그인도 없으니 처음 설정·상태 확인만 연다
      const path = req.url.split("?")[0]!;
      if (path === "/health" || path === "/auth/config" || path.startsWith("/setup/") || req.method === "OPTIONS") {
        if (!["GET", "HEAD", "OPTIONS"].includes(req.method) && req.headers[CSRF_HEADER] !== "1") {
          return reply.status(403).send({ error: "forbidden", message: `요청에 ${CSRF_HEADER} 헤더가 없습니다` });
        }
        return;
      }
      if (isWebFile(path)) return;
      return reply.status(503).send({ error: "setup_required", message: "처음 설정 전입니다. 팀장이 시작하기에서 GitHub App 을 만들어야 합니다" });
    }
    if (cfg.mode === "dev") {
      const id = req.headers["x-user-id"];
      if (typeof id === "string" && z.uuid().safeParse(id).success) r.cpUserId = id;
      return;
    }
    const uid = await auth.resolveSession(readCookie(req, SESSION_COOKIE));
    if (uid) r.cpUserId = uid;
    // CSRF 방지: 쿠키 인증으로 상태를 바꾸는 요청은 사용자 정의 헤더가 있어야 한다.
    // 이 헤더는 CORS 사전 요청을 거쳐야만 보낼 수 있어, 허용되지 않은 사이트는 붙일 수 없다.
    // 웹훅은 쿠키가 아니라 서명으로 인증하므로 제외한다.
    const isWebhook = req.url.split("?")[0] === "/github/webhook";
    if (!isWebhook && !["GET", "HEAD", "OPTIONS"].includes(req.method) && req.headers[CSRF_HEADER] !== "1") {
      return reply.status(403).send({ error: "forbidden", message: `요청에 ${CSRF_HEADER} 헤더가 없습니다` });
    }
  });
}

/** GitHub 에 그 아이디가 있는지 (공개 API, 토큰 없이). 404 면 false, 그 밖의 실패는 null (막지 않는다) */
export function githubLoginExists(apiBase: string) {
  return async (login: string): Promise<boolean | null> => {
    try {
      const r = await fetch(`${apiBase}/users/${encodeURIComponent(login)}`, { headers: { accept: "application/vnd.github+json" }, signal: AbortSignal.timeout(5000) });
      if (r.status === 404) return false;
      return r.ok ? true : null;
    } catch {
      return null;
    }
  };
}
