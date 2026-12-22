import {
  type AnyPgColumn,
  bigint,
  boolean,
  index,
  integer,
  jsonb,
  pgTable,
  primaryKey,
  text,
  timestamp,
  uniqueIndex,
  uuid,
} from "drizzle-orm/pg-core";
import type { TicketTemplate } from "@cp/shared";

// 모든 테넌트 데이터 테이블은 org_id를 가진다. (RLS 정책은 다음 단계에서 마이그레이션으로 추가)

export const organizations = pgTable("organizations", {
  id: uuid("id").primaryKey().defaultRandom(),
  name: text("name").notNull(),
  createdAt: timestamp("created_at", { withTimezone: true }).notNull().defaultNow(),
});

export const users = pgTable("users", {
  id: uuid("id").primaryKey().defaultRandom(),
  /** GitHub 아이디. 초대할 때 이 값으로 먼저 만들고, 첫 로그인 때 github_id를 채운다. */
  githubLogin: text("github_login").notNull().unique(),
  /** GitHub의 변하지 않는 사용자 번호. 아이디(login)는 바뀔 수 있어 로그인 대조는 이 값을 우선한다. */
  githubId: bigint("github_id", { mode: "number" }).unique(),
  name: text("name").notNull(),
});

/** 로그인 세션. 토큰 원문은 저장하지 않고 SHA-256 해시만 둔다. (DB가 새도 세션을 훔칠 수 없게) */
export const sessions = pgTable("sessions", {
  tokenHash: text("token_hash").primaryKey(),
  userId: uuid("user_id").notNull().references(() => users.id),
  createdAt: timestamp("created_at", { withTimezone: true }).notNull().defaultNow(),
  expiresAt: timestamp("expires_at", { withTimezone: true }).notNull(),
  lastUsedAt: timestamp("last_used_at", { withTimezone: true }).notNull().defaultNow(),
});

/** OAuth 시작 때 만든 state. 콜백에서 한 번만 쓸 수 있다. */
export const oauthStates = pgTable("oauth_states", {
  stateHash: text("state_hash").primaryKey(),
  /** web = 브라우저 세션 쿠키, desktop = 데스크톱 앱 루프백으로 일회용 코드 전달 */
  kind: text("kind", { enum: ["web", "desktop"] }).notNull(),
  redirect: text("redirect").notNull(),
  expiresAt: timestamp("expires_at", { withTimezone: true }).notNull(),
  usedAt: timestamp("used_at", { withTimezone: true }),
});

/** 데스크톱 로그인용 일회용 코드. 60초 안에 한 번만 세션 토큰으로 바꿀 수 있다. */
export const loginCodes = pgTable("login_codes", {
  codeHash: text("code_hash").primaryKey(),
  userId: uuid("user_id").notNull().references(() => users.id),
  expiresAt: timestamp("expires_at", { withTimezone: true }).notNull(),
  usedAt: timestamp("used_at", { withTimezone: true }),
});

export const projects = pgTable(
  "projects",
  {
    id: uuid("id").primaryKey().defaultRandom(),
    orgId: uuid("org_id").notNull().references(() => organizations.id),
    key: text("key").notNull(),
    name: text("name").notNull(),
    ticketTemplate: jsonb("ticket_template").$type<TicketTemplate>().notNull(),
    ticketSeq: integer("ticket_seq").notNull().default(0),
  },
  (t) => [uniqueIndex("projects_org_key").on(t.orgId, t.key)],
);

export const memberships = pgTable(
  "memberships",
  {
    projectId: uuid("project_id").notNull().references(() => projects.id),
    userId: uuid("user_id").notNull().references(() => users.id),
    orgId: uuid("org_id").notNull().references(() => organizations.id),
    role: text("role", { enum: ["lead", "developer", "planner"] }).notNull(),
  },
  (t) => [primaryKey({ columns: [t.projectId, t.userId] })],
);

export const specs = pgTable("specs", {
  id: uuid("id").primaryKey().defaultRandom(),
  orgId: uuid("org_id").notNull().references(() => organizations.id),
  projectId: uuid("project_id").notNull().references(() => projects.id),
  authorId: uuid("author_id").notNull().references(() => users.id),
  title: text("title").notNull(),
  body: text("body").notNull(),
  status: text("status", { enum: ["submitted", "drafted", "approved", "rejected"] })
    .notNull()
    .default("submitted"),
  createdAt: timestamp("created_at", { withTimezone: true }).notNull().defaultNow(),
});

export const specDrafts = pgTable("spec_drafts", {
  id: uuid("id").primaryKey().defaultRandom(),
  orgId: uuid("org_id").notNull().references(() => organizations.id),
  specId: uuid("spec_id").notNull().references(() => specs.id),
  templateVersion: integer("template_version").notNull(),
  skillVersion: text("skill_version"),
  /** skill = 로컬 Claude Code 스킬, manual = 수동 입력 폼 */
  generatedBy: text("generated_by", { enum: ["skill", "manual"] }).notNull(),
  outputJson: jsonb("output_json").notNull(),
  editedJson: jsonb("edited_json"),
  /** 이 초안의 질문에 작성자가 단 답변 [{question, answer}] */
  answers: jsonb("answers").$type<{ question: string; answer: string }[]>(),
  /** 답변을 반영해 다시 만든 초안이면, 기준이 된 이전 초안 */
  basedOnDraftId: uuid("based_on_draft_id"),
  /** superseded = 결정 전에 새 초안이 올라와 대체됨 (팀장이 예전 초안을 승인하지 못하게) */
  decision: text("decision", { enum: ["approved", "changes_requested", "rejected", "superseded"] }),
  decidedBy: uuid("decided_by").references(() => users.id),
  /** 수정 요청·반려 사유. 기획자에게 보이고, 다시 만들 때 스킬에도 넘긴다. */
  decisionNote: text("decision_note"),
  createdAt: timestamp("created_at", { withTimezone: true }).notNull().defaultNow(),
});

export const tickets = pgTable(
  "tickets",
  {
    id: uuid("id").primaryKey().defaultRandom(),
    orgId: uuid("org_id").notNull().references(() => organizations.id),
    projectId: uuid("project_id").notNull().references(() => projects.id),
    key: text("key").notNull(),
    title: text("title").notNull(),
    description: text("description").notNull().default(""),
    acceptanceCriteria: jsonb("acceptance_criteria").$type<string[]>().notNull().default([]),
    topics: jsonb("topics").$type<string[]>().notNull().default([]),
    status: text("status", {
      enum: ["backlog", "assigned", "in_progress", "review", "done", "on_hold", "cancelled"],
    })
      .notNull()
      .default("backlog"),
    priority: text("priority", { enum: ["low", "medium", "high", "urgent"] })
      .notNull()
      .default("medium"),
    assigneeId: uuid("assignee_id").references(() => users.id),
    /** 그룹 풀(예: "frontend"). 비어 있으면 프로젝트 전체 풀 */
    poolGroup: text("pool_group"),
    /** GitHub draft 브랜치 이름 (draft/PRJ-12-kim). 만들기 전에는 비어 있다. */
    branch: text("branch"),
    /** 이 티켓과 연결된 마지막 PR */
    prNumber: integer("pr_number"),
    prUrl: text("pr_url"),
    /** PR이 머지된 커밋. 배포에 이 티켓이 들어갔는지 볼 때 쓴다 */
    mergeSha: text("merge_sha"),
    parentId: uuid("parent_id").references((): AnyPgColumn => tickets.id),
    sourceSpecId: uuid("source_spec_id").references(() => specs.id),
    /** 낙관적 잠금용 버전 */
    version: integer("version").notNull().default(1),
    createdAt: timestamp("created_at", { withTimezone: true }).notNull().defaultNow(),
  },
  (t) => [uniqueIndex("tickets_project_key").on(t.projectId, t.key)],
);

export const ticketEvents = pgTable("ticket_events", {
  id: uuid("id").primaryKey().defaultRandom(),
  orgId: uuid("org_id").notNull().references(() => organizations.id),
  ticketId: uuid("ticket_id").notNull().references(() => tickets.id),
  type: text("type").notNull(),
  actorId: uuid("actor_id").references(() => users.id),
  payload: jsonb("payload").notNull().default({}),
  createdAt: timestamp("created_at", { withTimezone: true }).notNull().defaultNow(),
});

/** 사람에게 보내는 알림. 티켓 이력(ticket_events) 한 줄에서 받는 사람마다 한 줄 만든다. */
export const notifications = pgTable(
  "notifications",
  {
    id: uuid("id").primaryKey().defaultRandom(),
    orgId: uuid("org_id").notNull().references(() => organizations.id),
    projectId: uuid("project_id").notNull().references(() => projects.id),
    userId: uuid("user_id").notNull().references(() => users.id),
    eventId: uuid("event_id").notNull().references(() => ticketEvents.id),
    createdAt: timestamp("created_at", { withTimezone: true }).notNull().defaultNow(),
    readAt: timestamp("read_at", { withTimezone: true }),
  },
  (t) => [uniqueIndex("notifications_event_user").on(t.eventId, t.userId), index("notifications_user").on(t.userId, t.createdAt)],
);

/**
 * 기획서 알림: 티켓이 아직 없는 기획서 단계의 일 (초안이 올라옴 → 팀장, 결정됨 → 작성자).
 * 티켓 알림(notifications)과 함께 알림 목록에 보이고, 읽음도 같이 처리한다.
 */
export const specNotices = pgTable(
  "spec_notices",
  {
    id: uuid("id").primaryKey().defaultRandom(),
    orgId: uuid("org_id").notNull().references(() => organizations.id),
    projectId: uuid("project_id").notNull().references(() => projects.id),
    userId: uuid("user_id").notNull().references(() => users.id),
    specId: uuid("spec_id").notNull().references(() => specs.id),
    draftId: uuid("draft_id").references(() => specDrafts.id),
    /** draft_ready = 결정할 초안이 올라옴, draft_approved·draft_changes_requested·draft_rejected = 팀장 결정 */
    type: text("type", { enum: ["draft_ready", "draft_approved", "draft_changes_requested", "draft_rejected"] }).notNull(),
    actorId: uuid("actor_id").references(() => users.id),
    /** 결정 사유·만든 티켓 수 같은 짧은 값만 */
    payload: jsonb("payload").$type<Record<string, unknown>>().notNull().default({}),
    createdAt: timestamp("created_at", { withTimezone: true }).notNull().defaultNow(),
    readAt: timestamp("read_at", { withTimezone: true }),
  },
  (t) => [index("spec_notices_user").on(t.userId, t.createdAt)],
);

/**
 * 감사 로그: 누가 언제 무엇을 바꾸려 했는지 (성공·거부 모두). 앱 코드에는 고치거나 지우는 길이 없다.
 * 본문은 허용한 몇 칸만 남긴다 (파일 내용·토큰·비밀값은 남기지 않음).
 */
export const auditLogs = pgTable(
  "audit_logs",
  {
    id: uuid("id").primaryKey().defaultRandom(),
    projectId: uuid("project_id").references(() => projects.id),
    actorId: uuid("actor_id").references(() => users.id),
    action: text("action").notNull(),
    method: text("method").notNull(),
    route: text("route").notNull(),
    status: integer("status").notNull(),
    detail: jsonb("detail").$type<Record<string, unknown>>().notNull().default({}),
    ip: text("ip"),
    userAgent: text("user_agent"),
    createdAt: timestamp("created_at", { withTimezone: true }).notNull().defaultNow(),
  },
  (t) => [index("audit_logs_project").on(t.projectId, t.createdAt), index("audit_logs_actor").on(t.actorId, t.createdAt)],
);

/**
 * 배포 대상: 프로젝트의 Deployable(web·api 등) × 환경(dev·prod) 하나. 배포 플랫폼의 프로젝트/서비스와 이어 둔다.
 * 플랫폼 토큰은 봉투 암호화(secrets.ts)로만 저장하고 화면에는 돌려주지 않는다.
 */
export const deployTargets = pgTable(
  "deploy_targets",
  {
    id: uuid("id").primaryKey().defaultRandom(),
    orgId: uuid("org_id").notNull().references(() => organizations.id),
    projectId: uuid("project_id").notNull().references(() => projects.id),
    name: text("name").notNull(),
    environment: text("environment", { enum: ["dev", "prod"] }).notNull(),
    provider: text("provider", { enum: ["vercel", "render", "netlify", "github", "fake"] }).notNull(),
    /** Vercel 프로젝트 ID·Render 서비스 ID·가짜 서버의 대상 이름 */
    externalId: text("external_id").notNull(),
    /** Vercel 팀 ID (선택) */
    teamId: text("team_id"),
    tokenSealed: text("token_sealed"),
    /** Vercel Integration 연결로 만든 대상이면 그 연결 (다시 연결하면 토큰을 함께 바꾼다) */
    connectionId: uuid("connection_id"),
    lastSyncAt: timestamp("last_sync_at", { withTimezone: true }),
    lastError: text("last_error"),
    createdBy: uuid("created_by").references(() => users.id),
    createdAt: timestamp("created_at", { withTimezone: true }).notNull().defaultNow(),
  },
  (t) => [uniqueIndex("deploy_targets_name_env").on(t.projectId, t.name, t.environment)],
);

/** 플랫폼에서 읽어 온 배포 하나 (Release Group: 이 배포로 처음 나간 티켓들이 ticket_deployments로 묶인다) */
export const deployments = pgTable(
  "deployments",
  {
    id: uuid("id").primaryKey().defaultRandom(),
    targetId: uuid("target_id").notNull().references(() => deployTargets.id),
    externalId: text("external_id").notNull(),
    status: text("status", { enum: ["queued", "building", "ready", "error", "canceled"] }).notNull(),
    commitSha: text("commit_sha"),
    branch: text("branch"),
    url: text("url"),
    startedAt: timestamp("started_at", { withTimezone: true }).notNull(),
    /** 티켓 묶기를 마친 때 (성공 배포만) */
    linkedAt: timestamp("linked_at", { withTimezone: true }),
  },
  (t) => [uniqueIndex("deployments_target_external").on(t.targetId, t.externalId), index("deployments_target_started").on(t.targetId, t.startedAt)],
);

export const ticketDeployments = pgTable(
  "ticket_deployments",
  {
    ticketId: uuid("ticket_id").notNull().references(() => tickets.id),
    targetId: uuid("target_id").notNull().references(() => deployTargets.id),
    deploymentId: uuid("deployment_id").notNull().references(() => deployments.id),
    createdAt: timestamp("created_at", { withTimezone: true }).notNull().defaultNow(),
  },
  (t) => [primaryKey({ columns: [t.ticketId, t.targetId] })],
);

/**
 * 개발 계정: dev·local-copy 환경의 테스트 로그인 계정과 외부 서비스 샌드박스 계정. 운영(prod) 계정은 받지 않는다.
 * 비밀번호·키는 봉투 암호화(deploy/secrets.ts)로만 저장하고, [보기]·[복사] 때만 풀어 주며 그때마다 감사 로그에 남긴다.
 */
export const devAccounts = pgTable("dev_accounts", {
  id: uuid("id").primaryKey().defaultRandom(),
  orgId: uuid("org_id").notNull().references(() => organizations.id),
  projectId: uuid("project_id").notNull().references(() => projects.id),
  label: text("label").notNull(),
  environment: text("environment", { enum: ["dev", "local-copy"] }).notNull(),
  service: text("service").notNull().default(""),
  loginUrl: text("login_url"),
  username: text("username").notNull().default(""),
  secretSealed: text("secret_sealed").notNull(),
  note: text("note").notNull().default(""),
  /** 교체가 필요한 이유 (열람한 사람이 나갔거나 권한이 줄었을 때). 비밀값을 바꾸면 비운다 */
  needsRotation: text("needs_rotation"),
  createdBy: uuid("created_by").references(() => users.id),
  updatedBy: uuid("updated_by").references(() => users.id),
  createdAt: timestamp("created_at", { withTimezone: true }).notNull().defaultNow(),
  secretUpdatedAt: timestamp("secret_updated_at", { withTimezone: true }).notNull().defaultNow(),
});

/** 누가 어느 개발 계정의 비밀값을 본 적이 있나 (퇴사·권한 변경 때 교체 알림용) */
export const devAccountReveals = pgTable(
  "dev_account_reveals",
  {
    accountId: uuid("account_id").notNull().references(() => devAccounts.id),
    userId: uuid("user_id").notNull().references(() => users.id),
    lastAt: timestamp("last_at", { withTimezone: true }).notNull().defaultNow(),
  },
  (t) => [primaryKey({ columns: [t.accountId, t.userId] })],
);

/**
 * 배포 승인 요청: GitHub이 보호된 환경(production 등)으로 가는 배포를 멈추고 우리 App에 물어 온 것.
 * 팀장이 승인·거절하면 deployment_callback_url로 답한다. 결정은 한 번뿐이다.
 */
export const deploymentApprovals = pgTable(
  "deployment_approvals",
  {
    id: uuid("id").primaryKey().defaultRandom(),
    orgId: uuid("org_id").notNull().references(() => organizations.id),
    projectId: uuid("project_id").notNull().references(() => projects.id),
    environment: text("environment").notNull(),
    sha: text("sha"),
    ref: text("ref"),
    /** GitHub이 준 답장 주소 (이 저장소의 actions/runs/{id}/deployment_protection_rule) */
    callbackUrl: text("callback_url").notNull(),
    /** 이 배포에 처음 들어갈 티켓 (요청 때 계산해 둔다) */
    tickets: jsonb("tickets").$type<{ id: string; key: string; title: string }[]>().notNull().default([]),
    requestedBy: text("requested_by"),
    status: text("status", { enum: ["pending", "approved", "rejected", "failed"] }).notNull().default("pending"),
    decidedBy: uuid("decided_by").references(() => users.id),
    decidedAt: timestamp("decided_at", { withTimezone: true }),
    comment: text("comment").notNull().default(""),
    error: text("error"),
    createdAt: timestamp("created_at", { withTimezone: true }).notNull().defaultNow(),
  },
  (t) => [uniqueIndex("deployment_approvals_callback").on(t.callbackUrl, t.environment), index("deployment_approvals_project").on(t.projectId, t.createdAt)],
);

/** 조직에 설치된 GitHub App. 설치한 사람이 그 설치에 접근할 수 있는지 GitHub에 확인한 뒤에만 저장한다. */
export const githubInstallations = pgTable("github_installations", {
  installationId: bigint("installation_id", { mode: "number" }).primaryKey(),
  orgId: uuid("org_id").notNull().references(() => organizations.id),
  accountLogin: text("account_login").notNull(),
  createdBy: uuid("created_by").references(() => users.id),
  createdAt: timestamp("created_at", { withTimezone: true }).notNull().defaultNow(),
  /** 이 설치로 마지막으로 웹훅을 받은 때 (설정 화면에서 웹훅이 오는지 확인용) */
  lastWebhookAt: timestamp("last_webhook_at", { withTimezone: true }),
});

/** 프로젝트에 연결한 저장소 (MVP: 프로젝트당 하나) */
export const repoLinks = pgTable("repo_links", {
  projectId: uuid("project_id").primaryKey().references(() => projects.id),
  orgId: uuid("org_id").notNull().references(() => organizations.id),
  installationId: bigint("installation_id", { mode: "number" }).notNull(),
  repoId: bigint("repo_id", { mode: "number" }).notNull(),
  fullName: text("full_name").notNull(),
  defaultBranch: text("default_branch").notNull(),
  /** 우리가 만든 기본 브랜치 보호 규칙(Ruleset) */
  rulesetId: bigint("ruleset_id", { mode: "number" }),
  /** 배포 승인을 건 GitHub 환경 이름 (예: production). 비어 있으면 승인 연동 안 함 */
  approvalEnv: text("approval_env"),
  linkedBy: uuid("linked_by").references(() => users.id),
  createdAt: timestamp("created_at", { withTimezone: true }).notNull().defaultNow(),
});

/**
 * 프로젝트에 연결한 GitLab 저장소 (gitlab.com 또는 사내 GitLab). 한 프로젝트는 GitHub·GitLab 중 하나만 연결한다.
 * 토큰(프로젝트·그룹 액세스 토큰, 범위 api, Maintainer)·웹훅 비밀·읽기용 배포 토큰은 봉투 암호화(deploy/secrets.ts)로만 둔다.
 */
export const gitlabLinks = pgTable(
  "gitlab_links",
  {
    projectId: uuid("project_id").primaryKey().references(() => projects.id),
    orgId: uuid("org_id").notNull().references(() => organizations.id),
    /** 예: https://gitlab.com, https://git.example.co.kr */
    baseUrl: text("base_url").notNull(),
    tokenSealed: text("token_sealed").notNull(),
    /** GitLab 프로젝트 번호 */
    glProjectId: bigint("gl_project_id", { mode: "number" }).notNull(),
    /** 예: group/sub/repo */
    fullName: text("full_name").notNull(),
    webUrl: text("web_url").notNull(),
    cloneUrl: text("clone_url").notNull(),
    defaultBranch: text("default_branch").notNull(),
    hookId: bigint("hook_id", { mode: "number" }),
    hookSecretSealed: text("hook_secret_sealed"),
    /** 우리가 기본 브랜치를 보호했는지 */
    protected: boolean("protected").notNull().default(false),
    /** clone 용 읽기 배포 토큰 (만료 전까지 다시 쓴다) */
    readTokenSealed: text("read_token_sealed"),
    readTokenUser: text("read_token_user"),
    readTokenExpiresAt: timestamp("read_token_expires_at", { withTimezone: true }),
    lastWebhookAt: timestamp("last_webhook_at", { withTimezone: true }),
    linkedBy: uuid("linked_by").references(() => users.id),
    createdAt: timestamp("created_at", { withTimezone: true }).notNull().defaultNow(),
  },
  (t) => [uniqueIndex("gitlab_links_project").on(t.baseUrl, t.glProjectId)],
);

/**
 * 프로젝트에 연결한 Azure DevOps 저장소 (dev.azure.com 또는 사내 Azure DevOps Server). 한 프로젝트는 저장소 하나만 연결한다.
 * 개인 액세스 토큰(PAT)·서비스 훅 비밀은 봉투 암호화(deploy/secrets.ts)로만 둔다.
 */
export const azureLinks = pgTable(
  "azure_links",
  {
    projectId: uuid("project_id").primaryKey().references(() => projects.id),
    orgId: uuid("org_id").notNull().references(() => organizations.id),
    /** 조직(컬렉션) 주소. 예: https://dev.azure.com/contoso, https://tfs.example.co.kr/tfs/DefaultCollection */
    baseUrl: text("base_url").notNull(),
    tokenSealed: text("token_sealed").notNull(),
    /** Azure DevOps 프로젝트 ID·이름 */
    adoProjectId: text("ado_project_id").notNull(),
    adoProject: text("ado_project").notNull(),
    /** 저장소 ID(GUID)·이름 */
    repoId: text("repo_id").notNull(),
    repoName: text("repo_name").notNull(),
    /** 작업 폴더 이름에도 쓰는 프로젝트/저장소 (영문·숫자·._- 만, 나머지는 -) */
    fullName: text("full_name").notNull(),
    webUrl: text("web_url").notNull(),
    cloneUrl: text("clone_url").notNull(),
    defaultBranch: text("default_branch").notNull(),
    /** 만든 서비스 훅 구독 ID 들 */
    hookIds: jsonb("hook_ids").$type<string[]>().notNull().default([]),
    hookSecretSealed: text("hook_secret_sealed"),
    /** 우리가 만든 브랜치 정책 ID 들 (보호를 걸었으면 비어 있지 않다) */
    policyIds: jsonb("policy_ids").$type<number[]>().notNull().default([]),
    lastWebhookAt: timestamp("last_webhook_at", { withTimezone: true }),
    linkedBy: uuid("linked_by").references(() => users.id),
    createdAt: timestamp("created_at", { withTimezone: true }).notNull().defaultNow(),
  },
  (t) => [uniqueIndex("azure_links_repo").on(t.baseUrl, t.repoId)],
);

/** 프로젝트에 연결한 Bitbucket Cloud 저장소 (GitHub·GitLab·Azure DevOps 대신, 한 프로젝트에 저장소 하나) */
export const bitbucketLinks = pgTable(
  "bitbucket_links",
  {
    projectId: uuid("project_id").primaryKey().references(() => projects.id),
    orgId: uuid("org_id").notNull().references(() => organizations.id),
    tokenSealed: text("token_sealed").notNull(),
    /** Atlassian API 토큰이면 그 계정 이메일 (봉인). 액세스 토큰이면 null */
    emailSealed: text("email_sealed"),
    workspace: text("workspace").notNull(),
    repoSlug: text("repo_slug").notNull(),
    /** 저장소 UUID ({…} 포함, 웹훅에서 저장소를 찾을 때) */
    repoUuid: text("repo_uuid").notNull(),
    /** 워크스페이스/저장소 */
    fullName: text("full_name").notNull(),
    webUrl: text("web_url").notNull(),
    cloneUrl: text("clone_url").notNull(),
    defaultBranch: text("default_branch").notNull(),
    hookUuid: text("hook_uuid"),
    hookSecretSealed: text("hook_secret_sealed"),
    /** 우리가 만든 브랜치 제한 ID 들 (보호를 걸었으면 비어 있지 않다) */
    restrictionIds: jsonb("restriction_ids").$type<number[]>().notNull().default([]),
    lastWebhookAt: timestamp("last_webhook_at", { withTimezone: true }),
    linkedBy: uuid("linked_by").references(() => users.id),
    createdAt: timestamp("created_at", { withTimezone: true }).notNull().defaultNow(),
  },
  (t) => [uniqueIndex("bitbucket_links_repo").on(t.repoUuid)],
);

/** 팀장이 시작한 App 설치 요청. 설치 후 돌아올 때 어느 프로젝트·사용자의 요청인지 확인한다. */
export const githubInstallStates = pgTable("github_install_states", {
  stateHash: text("state_hash").primaryKey(),
  projectId: uuid("project_id").notNull().references(() => projects.id),
  userId: uuid("user_id").notNull().references(() => users.id),
  redirect: text("redirect").notNull(),
  expiresAt: timestamp("expires_at", { withTimezone: true }).notNull(),
  usedAt: timestamp("used_at", { withTimezone: true }),
  /** "이미 설치한 App 가져오기"에서 GitHub이 확인해 준, 이 사용자가 고를 수 있는 설치들. 고르면 비운다 */
  candidates: jsonb("candidates").$type<{ id: number; account: string }[]>(),
});

/** 처리한 웹훅. GitHub은 같은 이벤트를 다시 보낼 수 있어 X-GitHub-Delivery로 한 번만 처리한다. */
export const webhookDeliveries = pgTable("webhook_deliveries", {
  deliveryId: text("delivery_id").primaryKey(),
  event: text("event").notNull(),
  receivedAt: timestamp("received_at", { withTimezone: true }).notNull().defaultNow(),
});

/**
 * 6단계 제출: 기획자가 작업 폴더의 변경을 티켓에 묶어 올린 것.
 * diff는 서버가 GitHub의 원본(baseSha)과 제출된 실제 파일 내용을 비교해 만든다. (보여 준 것과 커밋될 것이 같게)
 */
export const submissions = pgTable(
  "submissions",
  {
    id: uuid("id").primaryKey().defaultRandom(),
    orgId: uuid("org_id").notNull().references(() => organizations.id),
    projectId: uuid("project_id").notNull().references(() => projects.id),
    ticketId: uuid("ticket_id").notNull().references(() => tickets.id),
    /** 티켓 안에서의 순번 (#1, #2 …) */
    number: integer("number").notNull(),
    authorId: uuid("author_id").notNull().references(() => users.id),
    branch: text("branch").notNull(),
    baseSha: text("base_sha").notNull(),
    message: text("message").notNull(),
    /** 파일별 요약과 서버가 만든 diff */
    files: jsonb("files")
      .$type<
        { path: string; action: "add" | "modify" | "delete"; additions: number; deletions: number; binary: boolean; patch: string; mode?: string; modeFrom?: string }[]
      >()
      .notNull(),
    status: text("status", { enum: ["pending", "accepted", "rejected", "superseded"] }).notNull().default("pending"),
    reviewNote: text("review_note"),
    reviewedBy: uuid("reviewed_by").references(() => users.id),
    commitSha: text("commit_sha"),
    createdAt: timestamp("created_at", { withTimezone: true }).notNull().defaultNow(),
  },
  (t) => [uniqueIndex("submissions_ticket_number").on(t.ticketId, t.number)],
);

/** 제출된 파일 내용(base64). 삭제는 내용이 없다. 수락할 때 이 내용 그대로 커밋한다. */
export const submissionFiles = pgTable(
  "submission_files",
  {
    submissionId: uuid("submission_id").notNull().references(() => submissions.id),
    path: text("path").notNull(),
    action: text("action", { enum: ["add", "modify", "delete"] }).notNull(),
    contentBase64: text("content_base64"),
    /** git 파일 모드 (100644·100755·120000). 예전 제출은 null = 원본 모드 그대로 */
    mode: text("mode"),
  },
  (t) => [primaryKey({ columns: [t.submissionId, t.path] })],
);

/**
 * 개인 API 토큰 (CLI·VS Code 확장·herdr 플러그인용). 쿠키가 아니라 Authorization: Bearer 로 보낸다.
 * 원문은 발급할 때 한 번만 보여 주고, DB에는 해시만 둔다.
 */
export const apiTokens = pgTable("api_tokens", {
  id: uuid("id").primaryKey().defaultRandom(),
  tokenHash: text("token_hash").notNull().unique(),
  userId: uuid("user_id").notNull().references(() => users.id),
  /** 어디서 쓰는 토큰인지 (예: "cplane on DESKTOP-1") */
  name: text("name").notNull(),
  createdAt: timestamp("created_at", { withTimezone: true }).notNull().defaultNow(),
  lastUsedAt: timestamp("last_used_at", { withTimezone: true }),
  expiresAt: timestamp("expires_at", { withTimezone: true }).notNull(),
  revokedAt: timestamp("revoked_at", { withTimezone: true }),
});

/**
 * DB 구조 스냅샷 (8단계 드리프트 감지). 테이블·칸·제약 정의만 들어 있다. 데이터 행은 절대 받지 않는다.
 * source=dev: 팀 dev DB (덤프 파이프라인이나 팀장이 올림), copy: 개발자 PC의 사본 DB.
 */
export const schemaSnapshots = pgTable(
  "schema_snapshots",
  {
    id: uuid("id").primaryKey().defaultRandom(),
    orgId: uuid("org_id").notNull().references(() => organizations.id),
    projectId: uuid("project_id").notNull().references(() => projects.id),
    source: text("source", { enum: ["dev", "copy"] }).notNull(),
    userId: uuid("user_id").references(() => users.id),
    /** 어디서 읽었는지 사람이 보는 이름 (예: customer-pg / 내 사본). 접속 주소·비밀번호는 받지 않는다 */
    label: text("label").notNull().default(""),
    /** 구조가 같으면 같은 값 (같은 스냅샷을 거듭 올려도 한 줄만 남긴다) */
    hash: text("hash").notNull(),
    snapshot: jsonb("snapshot").notNull(),
    createdAt: timestamp("created_at", { withTimezone: true }).notNull().defaultNow(),
  },
  (t) => [index("schema_snapshots_project").on(t.projectId, t.source, t.createdAt)],
);

/** 프로젝트의 DB 사본 설정: 마스킹 규칙 ("테이블.칸" → 전략). 팀장이 정하고 덤프할 때 받아 쓴다 */
export const dbSettings = pgTable("db_settings", {
  projectId: uuid("project_id").primaryKey().references(() => projects.id),
  orgId: uuid("org_id").notNull().references(() => organizations.id),
  maskRules: jsonb("mask_rules").$type<Record<string, string>>().notNull().default({}),
  updatedBy: uuid("updated_by").references(() => users.id),
  updatedAt: timestamp("updated_at", { withTimezone: true }).notNull().defaultNow(),
});

/**
 * 티켓의 AI 에이전트 상태 (9단계 Herdr 연동). 데스크톱 앱이 Herdr 탭을 지켜보다가 바뀔 때만 알린다.
 * 마지막 상태 한 줄만 둔다 (이력은 입력 대기·끝남만 ticket_events에 남긴다).
 */
export const ticketAgents = pgTable("ticket_agents", {
  ticketId: uuid("ticket_id").primaryKey().references(() => tickets.id),
  projectId: uuid("project_id").notNull().references(() => projects.id),
  orgId: uuid("org_id").notNull().references(() => organizations.id),
  userId: uuid("user_id").notNull().references(() => users.id),
  tool: text("tool").notNull().default("herdr"),
  state: text("state", { enum: ["working", "idle", "blocked", "done", "stopped", "unknown"] }).notNull(),
  updatedAt: timestamp("updated_at", { withTimezone: true }).notNull().defaultNow(),
});

/**
 * 배포 플랫폼 계정 연결 (Vercel Integration OAuth). 팀장이 "Vercel 연결"로 설치하면 그 팀(또는 개인 계정) 범위 토큰을
 * 봉투 암호화해 둔다. 배포 대상은 토큰을 직접 넣는 대신 이 연결을 골라 쓸 수 있다.
 */
export const platformConnections = pgTable("platform_connections", {
  id: uuid("id").primaryKey().defaultRandom(),
  orgId: uuid("org_id").notNull().references(() => organizations.id),
  projectId: uuid("project_id").notNull().references(() => projects.id),
  provider: text("provider", { enum: ["vercel"] }).notNull(),
  /** Vercel 팀 ID (개인 계정이면 null) */
  teamId: text("team_id"),
  /** 보여 줄 이름 (팀 이름 또는 개인 계정) */
  label: text("label").notNull(),
  configurationId: text("configuration_id"),
  tokenSealed: text("token_sealed").notNull(),
  createdBy: uuid("created_by").references(() => users.id),
  createdAt: timestamp("created_at", { withTimezone: true }).notNull().defaultNow(),
});

/**
 * 보고서 보낼 곳 (Slack 웹훅·Notion 페이지). 웹훅 주소·통합 토큰은 봉투 암호화(deploy/secrets.ts)로만 둔다.
 * autoDaily·autoWeekly 를 켜면 서버가 정해진 시각에 보고서를 만들어 보낸다 (lastAuto 에 마지막으로 보낸 날을 적는다).
 */
export const reportChannels = pgTable("report_channels", {
  id: uuid("id").primaryKey().defaultRandom(),
  orgId: uuid("org_id").notNull().references(() => organizations.id),
  projectId: uuid("project_id").notNull().references(() => projects.id),
  provider: text("provider", { enum: ["slack", "notion"] }).notNull(),
  label: text("label").notNull(),
  secretSealed: text("secret_sealed").notNull(),
  /** Notion: 보고서 페이지를 만들 상위 페이지 ID */
  notionParent: text("notion_parent"),
  autoDaily: boolean("auto_daily").notNull().default(false),
  autoWeekly: boolean("auto_weekly").notNull().default(false),
  lastAuto: jsonb("last_auto").$type<{ daily?: string; weekly?: string }>().notNull().default({}),
  createdBy: uuid("created_by").references(() => users.id),
  createdAt: timestamp("created_at", { withTimezone: true }).notNull().defaultNow(),
});

/** 만든 보고서 (일일·주간). body 는 마크다운. 어디로 보냈는지는 deliveries 에 쌓는다 */
export const reports = pgTable(
  "reports",
  {
    id: uuid("id").primaryKey().defaultRandom(),
    orgId: uuid("org_id").notNull().references(() => organizations.id),
    projectId: uuid("project_id").notNull().references(() => projects.id),
    kind: text("kind", { enum: ["daily", "weekly"] }).notNull(),
    periodStart: timestamp("period_start", { withTimezone: true }).notNull(),
    periodEnd: timestamp("period_end", { withTimezone: true }).notNull(),
    title: text("title").notNull(),
    body: text("body").notNull(),
    stats: jsonb("stats").$type<Record<string, number>>().notNull().default({}),
    /** 비어 있으면 서버가 자동으로 만든 것 */
    createdBy: uuid("created_by").references(() => users.id),
    deliveries: jsonb("deliveries")
      .$type<{ channelId: string; provider: "slack" | "notion"; label: string; at: string; ok: boolean; url?: string; error?: string }[]>()
      .notNull()
      .default([]),
    createdAt: timestamp("created_at", { withTimezone: true }).notNull().defaultNow(),
  },
  (t) => [index("reports_project_created").on(t.projectId, t.createdAt)],
);

/**
 * 티켓을 Notion 데이터베이스에 기록하기 (프로젝트마다 하나). 통합 토큰은 봉투 암호화.
 * mapping = 우리 칸 → 그 데이터베이스의 속성 이름 (연결할 때 이름·종류로 맞춰 두고, 못 맞춘 칸은 본문에만 쓴다)
 */
export const notionTicketSync = pgTable("notion_ticket_sync", {
  projectId: uuid("project_id").primaryKey().references(() => projects.id),
  orgId: uuid("org_id").notNull().references(() => organizations.id),
  tokenSealed: text("token_sealed").notNull(),
  databaseId: text("database_id").notNull(),
  databaseTitle: text("database_title").notNull().default(""),
  databaseUrl: text("database_url"),
  mapping: jsonb("mapping").$type<Record<string, string>>().notNull().default({}),
  autoSync: boolean("auto_sync").notNull().default(true),
  createdBy: uuid("created_by").references(() => users.id),
  createdAt: timestamp("created_at", { withTimezone: true }).notNull().defaultNow(),
  /** Notion 에서 새로 만든 행을 티켓으로 가져올지 */
  importTickets: boolean("import_tickets").notNull().default(true),
  /** 이 시각 뒤에 만든 행만 가져온다 (연결할 때 «이미 있는 행도»를 고르면 아주 옛날) */
  importSince: timestamp("import_since", { withTimezone: true }),
  /** 마지막으로 Notion 을 읽은 시각 (이 무렵 뒤에 바뀐 행만 다시 읽는다) */
  pulledAt: timestamp("pulled_at", { withTimezone: true }),
  pullError: text("pull_error"),
  /** 기획서 데이터베이스 (같은 통합 토큰으로 읽는다) */
  specDatabaseId: text("spec_database_id"),
  specDatabaseTitle: text("spec_database_title"),
  specDatabaseUrl: text("spec_database_url"),
  specMapping: jsonb("spec_mapping").$type<Record<string, string>>().notNull().default({}),
  /** 이 상태가 된 기획서만 가져온다. 상태 속성이 없으면 새 행 모두 */
  specSubmitStatus: text("spec_submit_status"),
  /** 기획서 상태 속성의 선택지 (화면에서 «가져올 상태»를 고를 때) */
  specStatusOptions: jsonb("spec_status_options").$type<string[]>().notNull().default([]),
  specImportSince: timestamp("spec_import_since", { withTimezone: true }),
  specPulledAt: timestamp("spec_pulled_at", { withTimezone: true }),
});

/** Notion 기획서 페이지 → 기획서. hash 가 같으면 다시 고치지 않는다. notifiedAt: 승인 결과를 Notion 에 알린 때 */
export const specNotionPages = pgTable(
  "spec_notion_pages",
  {
    specId: uuid("spec_id").primaryKey().references(() => specs.id),
    projectId: uuid("project_id").notNull().references(() => projects.id),
    pageId: text("page_id").notNull(),
    url: text("url"),
    hash: text("hash"),
    syncedAt: timestamp("synced_at", { withTimezone: true }),
    notifiedAt: timestamp("notified_at", { withTimezone: true }),
  },
  (t) => [uniqueIndex("spec_notion_pages_page").on(t.projectId, t.pageId)],
);

/** 티켓마다 만든 Notion 페이지. hash 가 같으면 다시 보내지 않는다 */
/**
 * 프로젝트에 이은 Jira Cloud 프로젝트 (이슈 가져오기용). 토큰은 봉인해 두고 응답에 내보내지 않는다.
 * 저장소 연결과 따로라, Bitbucket·GitHub 저장소를 쓰면서 이슈는 Jira 에서 가져올 수 있다.
 */
export const jiraLinks = pgTable("jira_links", {
  projectId: uuid("project_id").primaryKey().references(() => projects.id),
  orgId: uuid("org_id").notNull().references(() => organizations.id),
  /** 예: https://acme.atlassian.net */
  baseUrl: text("base_url").notNull(),
  /** API 토큰을 만든 Atlassian 계정 메일 (Basic 인증에 같이 쓴다) */
  email: text("email").notNull(),
  tokenSealed: text("token_sealed").notNull(),
  /** Jira 프로젝트 키·이름. 예: ACME */
  jiraProject: text("jira_project").notNull(),
  jiraProjectName: text("jira_project_name").notNull(),
  linkedBy: uuid("linked_by").references(() => users.id),
  createdAt: timestamp("created_at", { withTimezone: true }).notNull().defaultNow(),
});

/**
 * 다른 곳(저장소 이슈·Jira)에서 가져온 티켓. 같은 이슈를 두 번 가져오지 않게 (프로젝트, 출처, 바깥 번호)가 하나뿐이다.
 * 가져온 뒤에는 따로 맞추지 않는다 (한 번 옮겨 오는 것).
 */
export const ticketImports = pgTable(
  "ticket_imports",
  {
    ticketId: uuid("ticket_id").primaryKey().references(() => tickets.id),
    projectId: uuid("project_id").notNull().references(() => projects.id),
    source: text("source", { enum: ["github", "gitlab", "azure", "jira"] }).notNull(),
    /** 출처 안에서 이슈를 가리키는 값. 예: team/shop#12, 42#7, Shop App#120, ACME-31 */
    externalId: text("external_id").notNull(),
    url: text("url"),
    importedBy: uuid("imported_by").references(() => users.id),
    createdAt: timestamp("created_at", { withTimezone: true }).notNull().defaultNow(),
  },
  (t) => [uniqueIndex("ticket_imports_external").on(t.projectId, t.source, t.externalId)],
);

export const ticketNotionPages = pgTable("ticket_notion_pages", {
  ticketId: uuid("ticket_id").primaryKey().references(() => tickets.id),
  projectId: uuid("project_id").notNull().references(() => projects.id),
  pageId: text("page_id"),
  url: text("url"),
  hash: text("hash"),
  syncedAt: timestamp("synced_at", { withTimezone: true }),
  error: text("error"),
  /** Notion 쪽 상태로 마지막에 알던 값 (우리가 쓴 값이거나 Notion 에서 읽은 값). 달라지면 Notion 에서 바꾼 것 */
  notionStatus: text("notion_status"),
  /** false 면 Notion 에서 가져온 페이지라 본문은 건드리지 않고 속성만 고친다 */
  bodyManaged: boolean("body_managed").notNull().default(true),
  /** Notion 에서 바꾼 상태를 받지 않은 이유 같은 알림 */
  note: text("note"),
});

/**
 * 서버 전체 설정 (한 팀에 한 서버라 조직별로 나누지 않는다). key = "setup": 처음 설정(GitHub App 등).
 * 비밀값은 value 안에서 seal 된 채로 둔다. 디스크가 없는 클라우드에서도 재배포 뒤 남게 DB 에 둔다.
 */
export const serverSettings = pgTable("server_settings", {
  key: text("key").primaryKey(),
  value: jsonb("value").notNull(),
  updatedAt: timestamp("updated_at", { withTimezone: true }).notNull().defaultNow(),
});
