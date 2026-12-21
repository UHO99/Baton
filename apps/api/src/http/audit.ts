/**
 * 감사 로그 기록: 상태를 바꾸는 요청(과 로그인·설치 완료)이 끝나면 한 줄 남긴다. 성공·거부 모두.
 * 어떤 요청을 무엇으로 부를지, 본문에서 어떤 칸만 남길지는 아래 표로 정한다. 표에 없는 요청은 남기지 않는다.
 */
import type { FastifyInstance, FastifyRequest } from "fastify";
import { eq } from "drizzle-orm";
import type { Db } from "../db/client.js";
import { auditLogs, azureLinks, bitbucketLinks, devAccounts, gitlabLinks, repoLinks, tickets } from "../db/schema.js";

interface Rule {
  action: string;
  /** 쿼리에서 남길 칸 (GET 기록용) */
  query?: string[];
  /** 이 조건이면 남기지 않는다 (예: 화면이 몇 초마다 다시 부르는 요청) */
  skip?: (q: Record<string, string>) => boolean;
  /** 본문에서 남길 칸 (그 밖은 버린다: 파일 내용·토큰·비밀값이 섞이지 않게) */
  body?: string[];
}

const RULES: Record<string, Rule> = {
  "POST /projects/:projectId/tickets": { action: "ticket.create", body: ["title"] },
  "POST /projects/:projectId/tickets/:id/children": { action: "ticket.create_child", body: ["title"] },
  "POST /projects/:projectId/tickets/:id/claim": { action: "ticket.claim" },
  "POST /projects/:projectId/tickets/:id/assign": { action: "ticket.assign", body: ["assigneeId"] },
  "PATCH /projects/:projectId/tickets/:id/status": { action: "ticket.status", body: ["status"] },
  "PUT /projects/:projectId/ticket-template": { action: "template.update" },
  "POST /projects/:projectId/specs": { action: "spec.submit", body: ["title"] },
  "POST /projects/:projectId/specs/:id/drafts": { action: "draft.upload" },
  "PUT /projects/:projectId/drafts/:draftId/answers": { action: "draft.answer" },
  "POST /projects/:projectId/drafts/:draftId/decision": { action: "draft.decide", body: ["decision", "note"] },
  "POST /projects/:projectId/tickets/:ticketId/submissions": { action: "submission.create", body: ["message"] },
  "POST /projects/:projectId/submissions/:id/review": { action: "submission.review", body: ["decision", "note"] },
  "POST /projects/:projectId/github/install": { action: "github.install_start" },
  "POST /projects/:projectId/github/connect": { action: "github.connect_start" },
  "POST /projects/:projectId/github/pick": { action: "github.pick", body: ["installationIds"] },
  "GET /github/setup": { action: "github.install_complete" },
  "POST /projects/:projectId/github/link": { action: "github.link", body: ["installationId", "repoId"] },
  "POST /projects/:projectId/github/protect": { action: "github.protect", body: ["approvals", "bypass"] },
  "POST /projects/:projectId/github/read-token": { action: "github.read_token" },
  "POST /projects/:projectId/tickets/:ticketId/branch": { action: "github.branch_create", body: ["existing"] },
  "POST /projects/:projectId/tickets/:ticketId/catch-up": { action: "github.catch_up" },
  "POST /github/webhook": { action: "github.webhook" },
  "POST /projects/:projectId/gitlab/link": { action: "gitlab.link", body: ["baseUrl", "project"] },
  "DELETE /projects/:projectId/gitlab": { action: "gitlab.unlink" },
  "POST /projects/:projectId/gitlab/protect": { action: "gitlab.protect", body: ["approvals", "bypass"] },
  "POST /gitlab/webhook": { action: "gitlab.webhook" },
  "POST /projects/:projectId/azure/link": { action: "azure.link", body: ["baseUrl", "repo"] },
  "DELETE /projects/:projectId/azure": { action: "azure.unlink" },
  "POST /projects/:projectId/azure/protect": { action: "azure.protect", body: ["approvals", "bypass"] },
  "POST /azure/webhook": { action: "azure.webhook" },
  "POST /projects/:projectId/bitbucket/link": { action: "bitbucket.link", body: ["repo"] },
  "DELETE /projects/:projectId/bitbucket": { action: "bitbucket.unlink" },
  "POST /projects/:projectId/bitbucket/protect": { action: "bitbucket.protect", body: ["approvals", "bypass"] },
  "POST /bitbucket/webhook": { action: "bitbucket.webhook" },
  "POST /projects/:projectId/deploy/targets": { action: "deploy.target_add", body: ["name", "environment", "provider", "externalId"] },
  "DELETE /projects/:projectId/deploy/targets/:id": { action: "deploy.target_remove" },
  "PUT /projects/:projectId/vercel/integration": { action: "vercel.integration_save", body: ["slug", "clientId"] },
  "POST /projects/:projectId/vercel/connect": { action: "vercel.connect" },
  "DELETE /projects/:projectId/vercel/connections/:id": { action: "vercel.disconnect" },
  "POST /projects/:projectId/db/pipeline/install": { action: "db.pipeline_install", body: ["apiUrl", "runner", "rotateToken"] },
  "PATCH /projects/:projectId/deploy/targets/:id": { action: "deploy.target_update", body: ["name", "environment", "externalId"] },
  "POST /projects/:projectId/deploy/targets/:id/sync": { action: "deploy.sync" },
  "POST /projects/:projectId/approvals/enable": { action: "approval.enable", body: ["environment"] },
  "POST /projects/:projectId/approvals/:id/decide": { action: "approval.decide", body: ["decision", "comment"] },
  // 로그는 저장하지 않지만 누가 언제 어떤 로그를 봤는지는 남긴다 (따라가기로 다시 부르는 것은 빼고)
  "GET /projects/:projectId/deploy/targets/:id/logs": { action: "logs.view", query: ["since", "until", "level", "q"], skip: (q) => q.follow === "1" },
  "POST /projects/:projectId/tickets/:id/logs": { action: "logs.attach", body: ["targetId", "note"] },
  "PATCH /projects/:projectId/tickets/:id/structure": { action: "ticket.move", body: ["parentId", "topic"] },
  // 설명·완료 조건 원문은 남기지 않는다
  "PATCH /projects/:projectId/tickets/:id": { action: "ticket.edit", body: ["title", "sourceSpecId"] },
  "POST /projects/:projectId/issue-import": { action: "ticket.import", body: ["source", "ids"] },
  // 메일·토큰은 남기지 않는다
  "PUT /projects/:projectId/jira": { action: "jira.link", body: ["baseUrl", "projectKey"] },
  "DELETE /projects/:projectId/jira": { action: "jira.unlink" },
  "PUT /projects/:projectId/db/rules": { action: "db.rules_update" },
  "POST /projects/:projectId/db/snapshots": { action: "db.snapshot", body: ["source", "label"] },
  "POST /projects/:projectId/new-project": { action: "project.create", body: ["key", "name"] },
  "PATCH /projects/:projectId": { action: "project.rename", body: ["name"] },
  "POST /projects/:projectId/kit": { action: "kit.install", body: ["modules"] },
  "POST /projects/:projectId/github/setup": { action: "github.setup", body: ["protection", "kit"] },
  "POST /projects/:projectId/notion-tickets": { action: "notion_tickets.connect", body: ["autoSync", "importTickets", "importExisting"] },
  "PATCH /projects/:projectId/notion-tickets": { action: "notion_tickets.update", body: ["autoSync", "importTickets"] },
  "PUT /projects/:projectId/notion-tickets/specs": { action: "notion_tickets.specs_connect", body: ["submitStatus", "importExisting"] },
  "DELETE /projects/:projectId/notion-tickets/specs": { action: "notion_tickets.specs_disconnect" },
  "DELETE /projects/:projectId/notion-tickets": { action: "notion_tickets.disconnect" },
  "POST /projects/:projectId/notion-tickets/sync": { action: "notion_tickets.sync" },
  "POST /projects/:projectId/tickets/:id/notion": { action: "ticket.notion" },
  "POST /projects/:projectId/reports": { action: "report.create", body: ["kind", "date"] },
  "DELETE /projects/:projectId/reports/:id": { action: "report.remove" },
  "POST /projects/:projectId/reports/:id/publish": { action: "report.publish", body: ["channelIds"] },
  "POST /projects/:projectId/report-channels": { action: "report_channel.create", body: ["provider", "label", "autoDaily", "autoWeekly"] },
  "PATCH /projects/:projectId/report-channels/:id": { action: "report_channel.update", body: ["label", "autoDaily", "autoWeekly"] },
  "DELETE /projects/:projectId/report-channels/:id": { action: "report_channel.remove" },
  "POST /projects/:projectId/report-channels/:id/test": { action: "report_channel.test" },
  "POST /projects/:projectId/dev-accounts": { action: "devaccount.create", body: ["label", "environment", "service"] },
  "PATCH /projects/:projectId/dev-accounts/:id": { action: "devaccount.update", body: ["label", "service"] },
  "DELETE /projects/:projectId/dev-accounts/:id": { action: "devaccount.remove" },
  "POST /projects/:projectId/dev-accounts/:id/reveal": { action: "devaccount.reveal", body: ["purpose"] },
  "GET /auth/github/callback": { action: "auth.login" },
  "POST /auth/desktop/exchange": { action: "auth.desktop_login" },
  "POST /auth/cli/exchange": { action: "auth.cli_login", body: ["name"] },
  "POST /auth/dev/token": { action: "auth.dev_token", body: ["login", "name"] },
  "POST /auth/tokens": { action: "auth.token_create", body: ["name", "days"] },
  "POST /auth/tokens/revoke": { action: "auth.token_revoke", body: ["id"] },
  "POST /auth/logout": { action: "auth.logout" },
  "POST /projects/:projectId/members": { action: "member.invite", body: ["login", "role"] },
  "PATCH /projects/:projectId/members/:userId": { action: "member.role", body: ["role"] },
  "DELETE /projects/:projectId/members/:userId": { action: "member.remove" },
};

const UUID = /^[0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12}$/i;
const MAX_TEXT = 300;

type AuditReq = FastifyRequest & { cpUserId?: string; cpAuditUserId?: string; cpAuditAccount?: { account: string; environment: string } };

/** 로그인처럼 요청을 받은 뒤에야 누구인지 알게 되는 경우, 처리 중에 알려 준다 */
export function auditUser(req: FastifyRequest, userId: string) {
  (req as AuditReq).cpAuditUserId = userId;
}

function pick(body: unknown, keys: string[] | undefined): Record<string, unknown> {
  const out: Record<string, unknown> = {};
  if (!keys || !body || typeof body !== "object") return out;
  for (const k of keys) {
    const v = (body as Record<string, unknown>)[k];
    if (v === undefined) continue;
    out[k] = typeof v === "string" && v.length > MAX_TEXT ? `${v.slice(0, MAX_TEXT)}…` : v;
  }
  return out;
}

export function installAudit(fastify: FastifyInstance, db: Db) {
  // 지우는 요청은 끝난 뒤엔 이름을 찾을 수 없으므로, 개발 계정 이름은 처리 전에 적어 둔다
  fastify.addHook("preHandler", async (req) => {
    const route = req.routeOptions?.url ?? "";
    const id = (req.params as Record<string, string> | undefined)?.id;
    if (!route.includes("/dev-accounts/:id") || !id || !UUID.test(id)) return;
    try {
      const [a] = await db.select({ label: devAccounts.label, environment: devAccounts.environment }).from(devAccounts).where(eq(devAccounts.id, id));
      if (a) (req as AuditReq).cpAuditAccount = { account: a.label, environment: a.environment };
    } catch {
      /* 기록용일 뿐 */
    }
  });
  fastify.addHook("onResponse", async (req, reply) => {
    const route = req.routeOptions?.url;
    if (!route) return;
    const rule = RULES[`${req.method} ${route}`];
    if (!rule) return;
    const query = (req.query ?? {}) as Record<string, string>;
    if (rule.skip?.(query)) return;
    const r = req as AuditReq;
    const params = (req.params ?? {}) as Record<string, string>;
    const detail: Record<string, unknown> = { ...pick(req.body, rule.body), ...pick(query, rule.query) };
    let projectId = UUID.test(params.projectId ?? "") ? params.projectId! : null;
    // 대상 티켓은 키로도 남긴다 (나중에 지워지거나 이름이 바뀌어도 알아보게)
    const tid = params.ticketId ?? (route.includes("/tickets/:id") ? params.id : undefined);
    try {
      if (tid && UUID.test(tid)) {
        const [t] = await db.select({ key: tickets.key, projectId: tickets.projectId }).from(tickets).where(eq(tickets.id, tid));
        if (t && t.projectId === projectId) detail.ticket = t.key;
      }
      if (params.userId && UUID.test(params.userId)) detail.userId = params.userId;
      if (r.cpAuditAccount) Object.assign(detail, r.cpAuditAccount);
      if (rule.action === "devaccount.update" && req.body && typeof req.body === "object" && "secret" in req.body) detail.secretChanged = true;
      if (rule.action === "db.rules_update") {
        const rules = (req.body as { rules?: unknown } | null)?.rules;
        if (rules && typeof rules === "object") detail.rules = Object.keys(rules).length;
      }
      if (params.id && !tid && UUID.test(params.id)) detail.id = params.id;
      if (params.draftId && UUID.test(params.draftId)) detail.draftId = params.draftId;
      if (rule.action === "github.webhook") {
        const b = (req.body ?? {}) as Record<string, any>;
        detail.event = String(req.headers["x-github-event"] ?? "");
        if (typeof b.action === "string") detail.webhookAction = b.action;
        if (b.repository?.full_name) detail.repo = String(b.repository.full_name);
        if (b.pull_request?.number) detail.pr = b.pull_request.number;
        if (typeof b.ref === "string") detail.ref = b.ref;
        const repoId = Number(b.repository?.id);
        if (Number.isSafeInteger(repoId)) {
          const [l] = await db.select({ projectId: repoLinks.projectId }).from(repoLinks).where(eq(repoLinks.repoId, repoId));
          projectId = l?.projectId ?? null;
        }
      }
      if (rule.action === "gitlab.webhook") {
        const b = (req.body ?? {}) as Record<string, any>;
        detail.event = String(req.headers["x-gitlab-event"] ?? "");
        if (typeof b.object_attributes?.action === "string") detail.webhookAction = b.object_attributes.action;
        if (b.project?.path_with_namespace) detail.repo = String(b.project.path_with_namespace);
        if (b.object_kind === "merge_request" && b.object_attributes?.iid) detail.mr = b.object_attributes.iid;
        if (typeof b.ref === "string") detail.ref = b.ref;
        const pid = Number(b.project?.id);
        if (Number.isSafeInteger(pid)) {
          const ls = await db.select({ projectId: gitlabLinks.projectId }).from(gitlabLinks).where(eq(gitlabLinks.glProjectId, pid));
          // 같은 번호가 다른 GitLab 에도 있으면 어느 프로젝트인지 적지 않는다
          projectId = ls.length === 1 ? ls[0]!.projectId : null;
        }
      }
      if (rule.action === "azure.webhook") {
        const b = (req.body ?? {}) as Record<string, any>;
        const res = (b.resource ?? {}) as Record<string, any>;
        detail.event = String(b.eventType ?? "");
        if (typeof res.status === "string") detail.webhookAction = res.status;
        if (res.repository?.name) detail.repo = String(res.repository.name);
        if (typeof res.pullRequestId === "number") detail.pr = res.pullRequestId;
        if (typeof res.refUpdates?.[0]?.name === "string") detail.ref = res.refUpdates[0].name;
        if (typeof res.repository?.id === "string") {
          const ls = await db.select({ projectId: azureLinks.projectId }).from(azureLinks).where(eq(azureLinks.repoId, res.repository.id));
          projectId = ls.length === 1 ? ls[0]!.projectId : null;
        }
      }
      if (rule.action === "bitbucket.webhook") {
        const b = (req.body ?? {}) as Record<string, any>;
        const ev = req.headers["x-event-key"];
        detail.event = typeof ev === "string" ? ev : "";
        if (typeof ev === "string" && ev.startsWith("pullrequest:")) detail.webhookAction = ev.slice("pullrequest:".length);
        if (b.repository?.full_name) detail.repo = String(b.repository.full_name);
        if (typeof b.pullrequest?.id === "number") detail.pr = b.pullrequest.id;
        const ch = b.push?.changes?.[0];
        if (typeof (ch?.new ?? ch?.old)?.name === "string") detail.ref = `refs/heads/${(ch.new ?? ch.old).name}`;
        if (typeof b.repository?.uuid === "string") {
          const ls = await db.select({ projectId: bitbucketLinks.projectId }).from(bitbucketLinks).where(eq(bitbucketLinks.repoUuid, b.repository.uuid));
          projectId = ls.length === 1 ? ls[0]!.projectId : null;
        }
      }
    } catch {
      /* 대상 이름을 못 찾아도 기록은 남긴다 */
    }
    const actor = r.cpAuditUserId ?? r.cpUserId ?? null;
    const ua = req.headers["user-agent"];
    const row = {
      projectId,
      actorId: actor && UUID.test(actor) ? actor : null,
      action: rule.action,
      method: req.method,
      route,
      status: reply.statusCode,
      detail,
      ip: req.ip ?? null,
      userAgent: typeof ua === "string" ? ua.slice(0, 200) : null,
    };
    try {
      await db.insert(auditLogs).values(row);
    } catch {
      // 없는 프로젝트·사용자 id로 온 요청(거부된 것)도 남긴다: 연결 칸을 비우고 원래 값은 내용에 둔다
      try {
        await db.insert(auditLogs).values({
          ...row,
          projectId: null,
          actorId: null,
          detail: { ...detail, claimedProjectId: params.projectId, claimedUserId: actor },
        });
      } catch {
        // 그래도 실패하면 이미 끝난 요청을 되돌릴 수는 없다
      }
    }
  });
}
