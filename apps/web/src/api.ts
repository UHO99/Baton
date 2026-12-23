import type { Priority, Role, TicketDraft, TicketStatus, TicketTemplate } from "@cp/shared";

// VITE_API_URL=same-origin(팀 서버용 빌드)이거나 빌드에 주소가 없으면, 화면을 내보낸 서버를 부른다
const ENV_API = import.meta.env.VITE_API_URL;
const BASE = ENV_API && ENV_API !== "same-origin" ? ENV_API : import.meta.env.DEV && !ENV_API ? "http://localhost:4000" : location.origin;
/** 내려받기 링크용 API 주소 */
export const API_BASE = BASE;
/** 서버에 닿지 않을 때 (팀 서버 PC 가 꺼졌거나 사내망 밖) */
const OFFLINE = import.meta.env.DEV ? "서버에 연결할 수 없습니다. API가 실행 중인지 확인하세요." : "팀 서버에 연결되지 않았습니다. 팀 서버 PC 가 켜져 있는지 확인하세요";

/** setup: 팀 서버의 처음 설정 전 (로그인 없음) */
export type AuthMode = "dev" | "github" | "setup";
let mode: AuthMode = "dev";
/** dev 모드에서만 x-user-id 헤더를 보낸다. github 모드는 세션 쿠키로 인증한다. */
export function setAuthMode(m: AuthMode) {
  mode = m;
}

export interface Member {
  userId: string;
  name: string;
  role: Role;
  login?: string;
}
export interface ProjectMember {
  userId: string;
  login: string;
  name: string;
  role: Role;
  /** 한 번이라도 GitHub으로 로그인했는지 */
  joined: boolean;
}
export interface MeResponse {
  user: { id: string; login: string; name: string };
  projects: (Project & { role: Role })[];
}
export interface Project {
  id: string;
  key: string;
  name: string;
  /** 티켓을 한 번이라도 만들었으면 true: 키를 바꿀 수 없다 */
  keyFixed?: boolean;
  members: Member[];
}
export interface Ticket {
  id: string;
  key: string;
  title: string;
  description: string;
  status: TicketStatus;
  priority: Priority;
  topics: string[];
  assigneeId: string | null;
  parentId: string | null;
  version: number;
  branch: string | null;
  prNumber: number | null;
  prUrl: string | null;
  /** 지금 상태가 된 때 (목록에서만 온다). 보드의 정렬과 «최근 완료»에 쓴다 */
  statusAt?: string;
}
export interface Submission {
  id: string;
  number: number;
  authorId: string;
  message: string;
  baseSha: string;
  status: "pending" | "accepted" | "rejected" | "superseded";
  reviewNote: string | null;
  reviewedBy: string | null;
  commitSha: string | null;
  createdAt: string;
  files: {
    path: string;
    action: "add" | "modify" | "delete";
    additions: number;
    deletions: number;
    binary: boolean;
    patch: string;
    /** git 파일 모드가 일반 파일(100644)이 아닐 때, modeFrom 은 권한이 바뀌었을 때 원래 모드 */
    mode?: string;
    modeFrom?: string;
  }[];
}
export type GithubStatus =
  | { configured: false }
  | {
      configured: true;
      installations: { id: number; account: string; lastWebhookAt: string | null }[];
      link: { fullName: string; defaultBranch: string; protected: boolean } | null;
    };
/** 연결한 GitLab 저장소 (토큰은 서버에만 봉인되어 있고 여기에는 오지 않는다) */
export interface GitlabLink {
  baseUrl: string;
  fullName: string;
  webUrl: string;
  defaultBranch: string;
  protected: boolean;
  webhook: boolean;
  lastWebhookAt: string | null;
}
/** 연결한 Azure DevOps 저장소 (토큰은 서버에만 봉인되어 있고 여기에는 오지 않는다) */
export interface AzureLink {
  baseUrl: string;
  project: string;
  repo: string;
  /** 작업 폴더 이름에도 쓰는 프로젝트/저장소 (공백 등은 -) */
  fullName: string;
  webUrl: string;
  defaultBranch: string;
  protected: boolean;
  webhook: boolean;
  lastWebhookAt: string | null;
}
/** 연결한 Bitbucket Cloud 저장소 (토큰·이메일은 서버에만 봉인되어 있고 여기에는 오지 않는다) */
export interface BitbucketLink {
  /** 워크스페이스/저장소 */
  fullName: string;
  webUrl: string;
  defaultBranch: string;
  /** access: 저장소·워크스페이스 액세스 토큰, api: Atlassian API 토큰(+이메일) */
  tokenKind: "access" | "api";
  protected: boolean;
  webhook: boolean;
  lastWebhookAt: string | null;
}
/** draft 브랜치와 기본 브랜치 비교 (main 따라잡기·충돌 경고) */
export interface BranchStatus {
  branch: string;
  defaultBranch: string;
  /** main에만 있는 커밋 수 */
  behindBy: number;
  aheadBy: number;
  mainFiles: string[];
  draftFiles: string[];
  /** main과 이 draft가 둘 다 고친 파일 */
  overlap: string[];
  /** 같은 파일을 고치는 다른 진행 중 티켓 */
  others: { key: string; title: string; files: string[] }[];
}

export interface GithubRepo {
  installationId: number;
  id: number;
  fullName: string;
  defaultBranch: string;
  private: boolean;
}
export interface TicketEvent {
  id: string;
  type: string;
  actorId: string | null;
  payload: Record<string, unknown>;
  createdAt: string;
}
export interface TicketDetail {
  ticket: Ticket & { acceptanceCriteria: string[] };
  events: TicketEvent[];
  children: Ticket[];
  /** 이 티켓을 만든 기획서 원문 (볼 권한이 없으면 hidden) */
  spec?: TicketSpec | null;
}
export type TicketSpec =
  | { id: string; hidden: true }
  | { id: string; hidden: false; title: string; body: string; author: string; createdAt: string };
/** 이미 쓰던 이슈 가져오기 (연결된 저장소) */
export interface IssueImportItem {
  externalId: string;
  ref: string;
  title: string;
  url: string;
  kind: string | null;
  labels: string[];
  priority: Priority | null;
  criteria: number;
  excerpt: string;
  assignee: string | null;
  assigneeMember: { id: string; name: string } | null;
  importedAs: string | null;
}
export interface IssueImportPreview {
  source: { kind: "github" | "gitlab" | "azure" | "jira"; name: string; label: string };
  truncated: boolean;
  items: IssueImportItem[];
}
export type IssueFrom = "repo" | "jira";
export interface IssueSources {
  repo: IssueImportPreview["source"] | null;
  jira: IssueImportPreview["source"] | null;
}
export interface JiraLink {
  baseUrl: string;
  email: string;
  projectKey: string;
  projectName: string;
  createdAt: string;
}
export interface IssueImportResult {
  created: { id: string; key: string; title: string; assignee: string | null }[];
  skipped: number;
  missing: number;
}

export interface Spec {
  id: string;
  title: string;
  body: string;
  status: "submitted" | "drafted" | "approved" | "rejected";
  authorId: string;
}
export type DraftTicket = Omit<TicketDraft["ticket"], "children">;
export interface SpecDraft {
  id: string;
  generatedBy: "skill" | "manual";
  outputJson: TicketDraft;
  editedJson: TicketDraft | null;
  decisionNote: string | null;
  decision: "approved" | "changes_requested" | "rejected" | "superseded" | null;
  answers: { question: string; answer: string }[] | null;
  basedOnDraftId: string | null;
}

export interface Approval {
  id: string;
  environment: string;
  sha: string | null;
  ref: string | null;
  tickets: { id: string; key: string; title: string }[];
  requestedBy: string | null;
  status: "pending" | "approved" | "rejected" | "failed";
  decidedBy: string | null;
  decidedAt: string | null;
  comment: string;
  error: string | null;
  createdAt: string;
}
export interface ApprovalList {
  linked: boolean;
  environment: string | null;
  items: Approval[];
}
export interface DevAccount {
  id: string;
  label: string;
  environment: "dev" | "local-copy";
  service: string;
  loginUrl: string | null;
  username: string;
  note: string;
  needsRotation: string | null;
  createdBy: string | null;
  updatedBy: string | null;
  secretUpdatedAt: string;
}
export interface NewDevAccount {
  label: string;
  environment: "dev" | "local-copy";
  service: string;
  loginUrl?: string;
  username: string;
  note: string;
  secret: string;
}
export type DeployProvider = "vercel" | "render" | "netlify" | "github" | "fake";
export interface DeployTarget {
  id: string;
  projectId: string;
  name: string;
  environment: "dev" | "prod";
  provider: DeployProvider;
  externalId: string;
  teamId: string | null;
  hasToken: boolean;
  connectionId: string | null;
  lastSyncAt: string | null;
  lastError: string | null;
}
/** 키만 넣으면: 토큰으로 볼 수 있는 서비스·프로젝트 */
export interface DeployDiscover {
  items: { id: string; name: string; detail: string | null; suggestedName: string; linked: boolean }[];
  teams?: { id: string; slug: string; name: string }[];
  team?: string | null;
}

export interface VercelInfo {
  configured: boolean;
  slug: string | null;
  clientId: string | null;
  source: "env" | "setup" | null;
  redirectUrl: string;
  consoleUrl: string;
  connections: { id: string; teamId: string | null; label: string; createdAt: string }[];
}

export interface NewDeployTarget {
  /** Vercel Integration 연결 (토큰 대신) */
  connectionId?: string;
  name: string;
  environment: "dev" | "prod";
  provider: DeployProvider;
  externalId: string;
  teamId?: string;
  token?: string;
}
export interface Deployment {
  id: string;
  externalId: string;
  status: "queued" | "building" | "ready" | "error" | "canceled";
  commitSha: string | null;
  branch: string | null;
  url: string | null;
  startedAt: string;
  target: { id: string; name: string; environment: string; provider: DeployProvider };
  tickets: { id: string; key: string; title: string }[];
}
export interface TicketDeploys {
  merged: boolean;
  targets: { id: string; name: string; environment: string; provider?: DeployProvider; deployedAt: string | null; url: string | null }[];
}
export interface AuditEntry {
  id: string;
  at: string;
  action: string;
  status: number;
  detail: Record<string, unknown>;
  ip: string | null;
  userAgent: string | null;
  actorId: string | null;
  actorName: string | null;
  actorLogin: string | null;
}
export interface AuditPage {
  items: AuditEntry[];
  next: string | null;
}
export interface AppNotification {
  id: string;
  type: string;
  /** 기획서 알림이면 비어 있고 specId 가 있다 */
  ticketId: string;
  specId?: string;
  ticketKey: string;
  ticketTitle: string;
  actorName: string | null;
  payload: Record<string, unknown>;
  createdAt: string;
  readAt: string | null;
}
export interface NotificationList {
  items: AppNotification[];
  unread: number;
}
export type StreamEvent =
  | { event: "hello"; data: { projectId: string } }
  | { event: "change"; data: { ticketId: string; type: string } }
  | { event: "notification"; data: AppNotification };

/**
 * 서버가 밀어 주는 변경·알림을 읽는다 (text/event-stream). EventSource는 머리글을 못 붙여 fetch로 읽는다.
 * 끊기면 resolve된다. 다시 여는 것은 부르는 쪽이 한다.
 */
export async function readStream(userId: string, projectId: string, onEvent: (e: StreamEvent) => void, signal: AbortSignal) {
  const res = await fetch(`${BASE}/projects/${projectId}/stream`, {
    credentials: "include",
    headers: mode === "dev" ? { "x-user-id": userId } : {},
    signal,
  });
  if (!res.ok || !res.body) throw new ApiError(res.status, `실시간 연결 실패 (${res.status})`);
  const reader = res.body.getReader();
  const dec = new TextDecoder();
  let buf = "";
  for (;;) {
    const { value, done } = await reader.read();
    if (done) return;
    buf += dec.decode(value, { stream: true }).replace(/\r\n/g, "\n");
    let i;
    while ((i = buf.indexOf("\n\n")) >= 0) {
      const block = buf.slice(0, i);
      buf = buf.slice(i + 2);
      const event = /^event: (.*)$/m.exec(block)?.[1];
      const data = /^data: (.*)$/m.exec(block)?.[1];
      if (!event || !data) continue;
      try {
        onEvent({ event, data: JSON.parse(data) } as StreamEvent);
      } catch {
        /* 모르는 형식은 건너뛴다 */
      }
    }
  }
}

export class ApiError extends Error {
  constructor(
    readonly status: number,
    message: string,
    readonly details?: unknown,
  ) {
    super(message);
  }
}

export interface SnapshotMeta {
  id: string;
  source: "dev" | "copy";
  label: string;
  user: string | null;
  createdAt: string;
  tables: number;
}
export interface SchemaColumn {
  name: string;
  type: string;
  nullable: boolean;
  default: string | null;
}
export interface SchemaTable {
  name: string;
  columns: SchemaColumn[];
  primaryKey: string[];
  uniques: { name: string; columns: string[] }[];
  foreignKeys: { name: string; columns: string[]; refTable: string; refColumns: string[]; onDelete: string }[];
  indexes: { name: string; def: string }[];
}
export interface SchemaSnapshot {
  version: 1;
  schema: string;
  enums: { name: string; values: string[] }[];
  sequences: { name: string; ownedBy: string | null }[];
  tables: SchemaTable[];
}
export interface MindmapTicket {
  id: string;
  key: string;
  title: string;
  status: TicketStatus;
  priority: Priority;
  topics: string[];
  parentId: string | null;
  prNumber: number | null;
  prUrl: string | null;
  branch: string | null;
  version: number;
  assignee: { id: string; login: string; name: string; role: "lead" | "developer" | "planner" } | null;
  submissions: { number: number; status: "pending" | "accepted" | "rejected" | "superseded" }[];
}
export interface TimelineItem {
  at: string;
  group: "plan" | "work" | "deploy";
  type: string;
  actor: { id: string; login: string; name: string } | null;
  payload: Record<string, unknown>;
}
export interface LogLine {
  at: string;
  level: "debug" | "info" | "warn" | "error";
  message: string;
  deployment: string | null;
  source: "build" | "runtime";
}
export interface LogTarget {
  id: string;
  name: string;
  environment: "dev" | "prod";
  provider: string;
}
export interface SchemaPreview {
  submissionId: string;
  number: number;
  ticket: { id: string; key: string };
  hasMigrations: boolean;
  base?: SnapshotMeta | null;
  files?: { path: string; action: string; partial: boolean }[];
  after?: SchemaSnapshot;
  changes?: DriftChange[];
  error?: string | null;
}
export interface DriftChange {
  kind: string;
  text: string;
}
export interface DbDrift {
  dev: SnapshotMeta | null;
  devChanges: { since: SnapshotMeta; changes: DriftChange[] } | null;
  copies: (SnapshotMeta & { mine: boolean; changes: DriftChange[] })[];
}

export type ReportKind = "daily" | "weekly";
export interface ReportDraft {
  kind: ReportKind;
  title: string;
  body: string;
  stats: Record<string, number>;
  periodStart: string;
  periodEnd: string;
}
export interface ReportDelivery {
  channelId: string;
  provider: "slack" | "notion";
  label: string;
  at: string;
  ok: boolean;
  url?: string;
  error?: string;
}
export interface Report extends ReportDraft {
  id: string;
  createdBy: string | null;
  createdAt: string;
  deliveries: ReportDelivery[];
}
export interface ReportChannel {
  id: string;
  provider: "slack" | "notion";
  label: string;
  notionParent: string | null;
  autoDaily: boolean;
  autoWeekly: boolean;
  lastAuto: { daily?: string; weekly?: string };
  createdAt: string;
}
export type NewReportChannel =
  | { provider: "slack"; label: string; webhookUrl: string; autoDaily: boolean; autoWeekly: boolean }
  | { provider: "notion"; label: string; token: string; parentPage: string; autoDaily: boolean; autoWeekly: boolean };

export type NotionTicketStatus =
  | { connected: false }
  | {
      connected: true;
      databaseTitle: string;
      databaseUrl: string | null;
      mapping: Record<string, string>;
      unmapped: string[];
      autoSync: boolean;
      total: number;
      synced: number;
      failed: number;
      lastSyncedAt: string | null;
      importTickets: boolean;
      canImport: boolean;
      imported: number;
      notes: number;
      pulledAt: string | null;
      pullError: string | null;
      specs: NotionSpecSource | null;
    };
export interface NotionSpecSource {
  databaseId: string;
  databaseTitle: string;
  databaseUrl: string | null;
  statusProperty: string | null;
  authorProperty: string | null;
  statusOptions: string[];
  submitStatus: string | null;
  needsSubmitStatus: boolean;
  imported: number;
  pulledAt: string | null;
}
export interface NotionPullResult {
  imported: number;
  statusApplied: number;
  statusRejected: number;
  specsImported: number;
  specsUpdated: number;
  errors: string[];
}
export type KitModule = "claude" | "githooks" | "ci" | "pr";
export interface KitOptions {
  modules: KitModule[];
  packageManager: string;
  nodeVersion: string;
  checkCommand: string;
  lintCommand: string;
  testCommand: string;
  protectedBranches: string[];
  dbGuard: boolean;
  stack?: string;
  /** 루트와 다른 언어의 하위 폴더 (그 폴더에서 따로 검사) */
  parts?: { dir: string; stack?: string; checkCommand: string; lintCommand: string; testCommand: string }[];
  /** CI 가 hadolint 로 검사할 Dockerfile */
  dockerfiles?: string[];
  /** CI 가 검사할 인프라 파일·폴더 */
  infra?: { compose?: string[]; charts?: string[]; kustomize?: string[]; manifests?: string[] };
}
export interface KitStatus {
  host: "github" | "gitlab" | "azure" | "bitbucket";
  repo: string;
  branch: string;
  installed: string | null;
  latest: string;
  options: KitOptions;
  modules: Record<KitModule, { label: string; detail: string }>;
  files: { path: string; action: "create" | "update" | "merge" | "same" | "skip"; note: string | null }[];
  pull: { number: number; url: string } | null;
}
/** 저장소 연결 뒤 한 번에 설정: 추천값 */
export interface SetupSuggestion {
  repo: string;
  defaultBranch: string;
  /** others: 저장소에 원래 있던 보호 (다른 규칙·조직 규칙·예전 방식 브랜치 보호) */
  protection: { current: Protection | null; suggested: Protection; reasons: string[]; others?: string[] };
  kit:
    | {
        ok: true;
        installed: string | null;
        latest: string;
        pull: { number: number; url: string } | null;
        options: KitOptions;
        changes: number;
        /** 키트가 건너뛰어 사람이 직접 할 일 */
        skipped?: { path: string; note: string }[];
      }
    | { ok: false; message: string };
  webhook: { lastWebhookAt: string | null };
}
export interface SetupResult {
  ok: boolean;
  results: { step: "protection" | "kit"; ok: boolean; message: string; url?: string }[];
}
export interface TicketNotionPage {
  connected: boolean;
  url: string | null;
  syncedAt: string | null;
  error: string | null;
  /** Notion 에서 만든 행을 가져온 티켓 */
  imported: boolean;
  /** Notion 에서 바꾼 상태를 받지 않은 이유 */
  note: string | null;
}

export function client(userId: string) {
  async function call<T>(method: string, path: string, body?: unknown): Promise<T> {
    let res: Response;
    try {
      res = await fetch(`${BASE}${path}`, {
        method,
        // 세션 쿠키를 보내고, 상태를 바꾸는 요청에는 CSRF 방지 헤더를 붙인다.
        credentials: "include",
        headers: {
          "x-cp-csrf": "1",
          ...(mode === "dev" ? { "x-user-id": userId } : {}),
          ...(body !== undefined ? { "content-type": "application/json" } : {}),
        },
        body: body !== undefined ? JSON.stringify(body) : undefined,
      });
    } catch {
      throw new ApiError(0, OFFLINE);
    }
    const json = await res.json().catch(() => ({}));
    if (!res.ok) {
      const lines = Array.isArray(json.details)
        ? json.details.map((d: { path: string; message: string; where?: string }) => `${d.where ?? (d.path || "(전체)")}: ${d.message}`)
        : [];
      throw new ApiError(res.status, [json.message ?? res.statusText, ...lines].join("\n"), json.details);
    }
    return json as T;
  }
  return {
    tickets: (projectId: string, q: Record<string, string> = {}) =>
      call<Ticket[]>("GET", `/projects/${projectId}/tickets?${new URLSearchParams(q)}`),
    createTicket: (projectId: string, body: { title: string; topics?: string[] }) =>
      call<Ticket>("POST", `/projects/${projectId}/tickets`, body),
    ticket: (projectId: string, id: string) => call<TicketDetail>("GET", `/projects/${projectId}/tickets/${id}`),
    createChild: (projectId: string, parentId: string, body: { title: string; topics?: string[] }) =>
      call<Ticket>("POST", `/projects/${projectId}/tickets/${parentId}/children`, body),
    assign: (projectId: string, id: string, assigneeId: string) =>
      call<Ticket>("POST", `/projects/${projectId}/tickets/${id}/assign`, { assigneeId }),
    claim: (projectId: string, id: string) => call<Ticket>("POST", `/projects/${projectId}/tickets/${id}/claim`),
    issueSources: (projectId: string) => call<IssueSources>("GET", `/projects/${projectId}/issue-import/sources`),
    issuePreview: (projectId: string, source: IssueFrom) => call<IssueImportPreview>("GET", `/projects/${projectId}/issue-import?source=${source}`),
    importIssues: (projectId: string, source: IssueFrom, ids: string[]) => call<IssueImportResult>("POST", `/projects/${projectId}/issue-import`, { source, ids }),
    jira: (projectId: string) => call<{ link: JiraLink | null }>("GET", `/projects/${projectId}/jira`),
    linkJira: (projectId: string, body: { baseUrl: string; email: string; token: string; projectKey: string }) =>
      call<{ link: JiraLink | null }>("PUT", `/projects/${projectId}/jira`, body),
    unlinkJira: (projectId: string) => call<{ link: null }>("DELETE", `/projects/${projectId}/jira`),
    /** 티켓 내용 고치기: 제목·설명·완료 조건 (팀장·담당자), 기획서 연결 (팀장) */
    editTicket: (
      projectId: string,
      t: Ticket,
      body: { title?: string; description?: string; acceptanceCriteria?: string[]; sourceSpecId?: string | null },
    ) => call<Ticket>("PATCH", `/projects/${projectId}/tickets/${t.id}`, { ...body, version: t.version }),
    setStatus: (projectId: string, t: Ticket, status: TicketStatus) =>
      call<Ticket>("PATCH", `/projects/${projectId}/tickets/${t.id}/status`, { status, version: t.version }),
    template: (projectId: string) => call<{ template: TicketTemplate }>("GET", `/projects/${projectId}/ticket-template`),
    updateTemplate: (projectId: string, body: TicketTemplate) =>
      call<TicketTemplate>("PUT", `/projects/${projectId}/ticket-template`, body),
    specs: (projectId: string) => call<Spec[]>("GET", `/projects/${projectId}/specs`),
    submitSpec: (projectId: string, body: { title: string; body: string }) =>
      call<Spec>("POST", `/projects/${projectId}/specs`, body),
    drafts: (projectId: string, specId: string) => call<SpecDraft[]>("GET", `/projects/${projectId}/specs/${specId}/drafts`),
    uploadDraft: (projectId: string, specId: string, output: unknown, basedOnDraftId?: string) =>
      call<SpecDraft>("POST", `/projects/${projectId}/specs/${specId}/drafts`, { output, generatedBy: "manual", basedOnDraftId }),
    answerDraft: (projectId: string, draftId: string, answers: { question: string; answer: string }[]) =>
      call<SpecDraft>("PUT", `/projects/${projectId}/drafts/${draftId}/answers`, { answers }),
    github: (projectId: string) => call<GithubStatus>("GET", `/projects/${projectId}/github`),
    githubInstall: (projectId: string, redirect: string) =>
      call<{ url: string }>("POST", `/projects/${projectId}/github/install`, { redirect }),
    githubConnect: (projectId: string, redirect: string) =>
      call<{ url: string }>("POST", `/projects/${projectId}/github/connect`, { redirect }),
    githubPickCandidates: (projectId: string, token: string) =>
      call<{ id: number; account: string }[]>("GET", `/projects/${projectId}/github/pick?token=${encodeURIComponent(token)}`),
    githubPick: (projectId: string, token: string, installationIds: number[]) =>
      call<unknown>("POST", `/projects/${projectId}/github/pick`, { token, installationIds }),
    githubRepos: (projectId: string) => call<GithubRepo[]>("GET", `/projects/${projectId}/github/repos`),
    githubLink: (projectId: string, installationId: number, repoId: number) =>
      call<unknown>("POST", `/projects/${projectId}/github/link`, { installationId, repoId }),
    githubProtection: (projectId: string) => call<{ settings: Protection | null; others?: string[] }>("GET", `/projects/${projectId}/github/protect`),
    githubProtect: (projectId: string, settings: Protection) =>
      call<{ protected: boolean; created: boolean }>("POST", `/projects/${projectId}/github/protect`, settings),
    gitlab: (projectId: string) => call<{ link: GitlabLink | null }>("GET", `/projects/${projectId}/gitlab`),
    gitlabLink: (projectId: string, body: { baseUrl: string; project: string; token: string }) =>
      call<{ link: GitlabLink; note: string | null }>("POST", `/projects/${projectId}/gitlab/link`, body),
    gitlabUnlink: (projectId: string) => call<{ ok: true }>("DELETE", `/projects/${projectId}/gitlab`),
    azure: (projectId: string) => call<{ link: AzureLink | null }>("GET", `/projects/${projectId}/azure`),
    azureLink: (projectId: string, body: { baseUrl: string; repo: string; token: string }) =>
      call<{ link: AzureLink; note: string | null }>("POST", `/projects/${projectId}/azure/link`, body),
    azureUnlink: (projectId: string) => call<{ ok: true }>("DELETE", `/projects/${projectId}/azure`),
    azureProtection: (projectId: string) => call<{ settings: (Protection & { checks: boolean }) | null }>("GET", `/projects/${projectId}/azure/protect`),
    azureProtect: (projectId: string, settings: Protection) =>
      call<{ protected: boolean; created: boolean; note: string | null }>("POST", `/projects/${projectId}/azure/protect`, settings),
    bitbucket: (projectId: string) => call<{ link: BitbucketLink | null }>("GET", `/projects/${projectId}/bitbucket`),
    bitbucketLink: (projectId: string, body: { repo: string; token: string; email?: string }) =>
      call<{ link: BitbucketLink; note: string | null }>("POST", `/projects/${projectId}/bitbucket/link`, body),
    bitbucketUnlink: (projectId: string) => call<{ ok: true }>("DELETE", `/projects/${projectId}/bitbucket`),
    bitbucketProtection: (projectId: string) => call<{ settings: (Protection & { checks: boolean }) | null }>("GET", `/projects/${projectId}/bitbucket/protect`),
    bitbucketProtect: (projectId: string, settings: Protection) =>
      call<{ protected: boolean; created: boolean; note: string | null }>("POST", `/projects/${projectId}/bitbucket/protect`, settings),
    gitlabProtection: (projectId: string) => call<{ settings: Protection | null }>("GET", `/projects/${projectId}/gitlab/protect`),
    gitlabProtect: (projectId: string, settings: Protection) =>
      call<{ protected: boolean; created: boolean; note: string | null }>("POST", `/projects/${projectId}/gitlab/protect`, settings),
    approvals: (projectId: string) => call<ApprovalList>("GET", `/projects/${projectId}/approvals`),
    enableApprovals: (projectId: string, environment: string) =>
      call<{ environment: string; enabled: boolean }>("POST", `/projects/${projectId}/approvals/enable`, { environment }),
    decideApproval: (projectId: string, id: string, decision: "approved" | "rejected", comment: string) =>
      call<Approval>("POST", `/projects/${projectId}/approvals/${id}/decide`, { decision, comment }),
    dbRules: (projectId: string) => call<{ rules: Record<string, string>; updatedAt: string | null }>("GET", `/projects/${projectId}/db/rules`),
    setDbRules: (projectId: string, rules: Record<string, string>) =>
      call<{ rules: Record<string, string>; updatedAt: string }>("PUT", `/projects/${projectId}/db/rules`, { rules }),
    timeline: (projectId: string, ticketId: string) =>
      call<{ ticket: { id: string; key: string; title: string; description: string }; items: TimelineItem[] }>(
        "GET",
        `/projects/${projectId}/tickets/${ticketId}/timeline`,
      ),
    dbSchema: (projectId: string) => call<SnapshotMeta & { snapshot: SchemaSnapshot }>("GET", `/projects/${projectId}/db/schema`),
    logTargets: (projectId: string) => call<LogTarget[]>("GET", `/projects/${projectId}/logs/targets`),
    logs: (projectId: string, targetId: string, q: Record<string, string>) =>
      call<{ target: LogTarget; since: string; until: string; lines: LogLine[]; stored: false }>(
        "GET",
        `/projects/${projectId}/deploy/targets/${targetId}/logs?${new URLSearchParams(q)}`,
      ),
    attachLogs: (projectId: string, ticketId: string, body: { targetId: string; note: string; lines: Pick<LogLine, "at" | "level" | "message">[] }) =>
      call<{ id: string; lines: number }>("POST", `/projects/${projectId}/tickets/${ticketId}/logs`, body),
    schemaPreview: (projectId: string, submissionId: string) =>
      call<SchemaPreview>("GET", `/projects/${projectId}/db/submissions/${submissionId}/schema-preview`),
    moveTicket: (projectId: string, id: string, body: { parentId?: string | null; topic?: string | null; version: number }) =>
      call<Ticket>("PATCH", `/projects/${projectId}/tickets/${id}/structure`, body),
    agents: (projectId: string) => call<AgentStatus[]>("GET", `/projects/${projectId}/agents`),
    mindmap: (projectId: string) => call<{ tickets: MindmapTicket[] }>("GET", `/projects/${projectId}/mindmap`),
    dbSnapshots: (projectId: string, source?: "dev" | "copy") =>
      call<SnapshotMeta[]>("GET", `/projects/${projectId}/db/snapshots${source ? `?source=${source}` : ""}`),
    dbSnapshot: (projectId: string, id: string) => call<SnapshotMeta & { snapshot: SchemaSnapshot }>("GET", `/projects/${projectId}/db/snapshots/${id}`),
    dbDrift: (projectId: string) => call<DbDrift>("GET", `/projects/${projectId}/db/drift`),
    createProject: (projectId: string, body: { key: string; name: string; topics?: string[] }) => call<{ id: string; key: string; name: string }>("POST", `/projects/${projectId}/new-project`, body),
    renameProject: (projectId: string, name: string, key?: string) =>
      call<{ id: string; key: string; name: string; keyFixed: boolean }>("PATCH", `/projects/${projectId}`, key ? { name, key } : { name }),
    kit: (projectId: string) => call<KitStatus>("GET", `/projects/${projectId}/kit`),
    setupSuggest: (projectId: string) => call<SetupSuggestion>("GET", `/projects/${projectId}/github/setup`),
    setupApply: (projectId: string, body: { protection?: Protection | null; kit?: { modules: KitModule[] } | null }) =>
      call<SetupResult>("POST", `/projects/${projectId}/github/setup`, body),
    installKit: (projectId: string, body: Partial<Omit<KitOptions, "packageManager" | "nodeVersion">> & { modules: KitModule[] }) =>
      call<{ ok: boolean; pull: { number: number; url: string; created: boolean } | null; message: string }>("POST", `/projects/${projectId}/kit`, body),
    notionTickets: (projectId: string) => call<NotionTicketStatus>("GET", `/projects/${projectId}/notion-tickets`),
    connectNotionTickets: (projectId: string, body: { token: string; database?: string; parentPage?: string; autoSync: boolean; importTickets: boolean; importExisting: boolean }) =>
      call<NotionTicketStatus>("POST", `/projects/${projectId}/notion-tickets`, body),
    updateNotionTickets: (projectId: string, body: { autoSync?: boolean; importTickets?: boolean }) => call<NotionTicketStatus>("PATCH", `/projects/${projectId}/notion-tickets`, body),
    connectNotionSpecs: (projectId: string, body: { database: string; submitStatus?: string | null; importExisting?: boolean }) =>
      call<NotionTicketStatus>("PUT", `/projects/${projectId}/notion-tickets/specs`, body),
    disconnectNotionSpecs: (projectId: string) => call<NotionTicketStatus>("DELETE", `/projects/${projectId}/notion-tickets/specs`),
    disconnectNotionTickets: (projectId: string) => call<unknown>("DELETE", `/projects/${projectId}/notion-tickets`),
    syncNotionTickets: (projectId: string) =>
      call<{ created: number; updated: number; unchanged: number; failed: number; errors: string[]; pulled: NotionPullResult }>("POST", `/projects/${projectId}/notion-tickets/sync`),
    ticketNotion: (projectId: string, ticketId: string) => call<TicketNotionPage>("GET", `/projects/${projectId}/tickets/${ticketId}/notion`),
    syncTicketNotion: (projectId: string, ticketId: string) =>
      call<TicketNotionPage & { result: "created" | "updated" | "unchanged" }>("POST", `/projects/${projectId}/tickets/${ticketId}/notion`),
    reports: (projectId: string) => call<Report[]>("GET", `/projects/${projectId}/reports`),
    previewReport: (projectId: string, kind: ReportKind, date?: string) => call<ReportDraft>("POST", `/projects/${projectId}/reports/preview`, { kind, ...(date ? { date } : {}) }),
    saveReport: (projectId: string, body: { kind: ReportKind; date?: string; body?: string }) => call<Report>("POST", `/projects/${projectId}/reports`, body),
    removeReport: (projectId: string, id: string) => call<unknown>("DELETE", `/projects/${projectId}/reports/${id}`),
    publishReport: (projectId: string, id: string, channelIds: string[]) =>
      call<{ report: Report; results: ReportDelivery[] }>("POST", `/projects/${projectId}/reports/${id}/publish`, { channelIds }),
    reportChannels: (projectId: string) => call<ReportChannel[]>("GET", `/projects/${projectId}/report-channels`),
    addReportChannel: (projectId: string, body: NewReportChannel) => call<ReportChannel>("POST", `/projects/${projectId}/report-channels`, body),
    updateReportChannel: (projectId: string, id: string, body: Partial<{ label: string; autoDaily: boolean; autoWeekly: boolean; secret: string; parentPage: string }>) =>
      call<ReportChannel>("PATCH", `/projects/${projectId}/report-channels/${id}`, body),
    removeReportChannel: (projectId: string, id: string) => call<unknown>("DELETE", `/projects/${projectId}/report-channels/${id}`),
    testReportChannel: (projectId: string, id: string) => call<{ ok: boolean; url?: string; error?: string }>("POST", `/projects/${projectId}/report-channels/${id}/test`),
    devAccounts: (projectId: string) => call<DevAccount[]>("GET", `/projects/${projectId}/dev-accounts`),
    addDevAccount: (projectId: string, body: NewDevAccount) => call<DevAccount>("POST", `/projects/${projectId}/dev-accounts`, body),
    updateDevAccount: (projectId: string, id: string, body: Partial<NewDevAccount>) =>
      call<DevAccount>("PATCH", `/projects/${projectId}/dev-accounts/${id}`, body),
    removeDevAccount: (projectId: string, id: string) => call<unknown>("DELETE", `/projects/${projectId}/dev-accounts/${id}`),
    revealDevAccount: (projectId: string, id: string, purpose: "view" | "copy") =>
      call<{ secret: string }>("POST", `/projects/${projectId}/dev-accounts/${id}/reveal`, { purpose }),
    devAccountViewers: (projectId: string, id: string) =>
      call<{ userId: string; name: string; login: string; lastAt: string }[]>("GET", `/projects/${projectId}/dev-accounts/${id}/viewers`),
    deployTargets: (projectId: string) => call<DeployTarget[]>("GET", `/projects/${projectId}/deploy/targets`),
    addDeployTarget: (projectId: string, body: NewDeployTarget) => call<DeployTarget>("POST", `/projects/${projectId}/deploy/targets`, body),
    updateDeployTarget: (projectId: string, id: string, body: Partial<Omit<NewDeployTarget, "provider">>) =>
      call<DeployTarget>("PATCH", `/projects/${projectId}/deploy/targets/${id}`, body),
    discoverDeploy: (projectId: string, body: { provider: DeployProvider; token?: string; teamId?: string; targetId?: string; connectionId?: string }) =>
      call<DeployDiscover>("POST", `/projects/${projectId}/deploy/discover`, body),
    onboarding: (projectId: string) => call<{ items: OnboardingItem[]; remaining: number }>("GET", `/projects/${projectId}/onboarding`),
    dbPipeline: (projectId: string) => call<DbPipelineStatus>("GET", `/projects/${projectId}/db/pipeline`),
    installDbPipeline: (projectId: string, body: { apiUrl: string; devDbUrl?: string; runner?: string; rotateToken?: boolean }) =>
      call<DbPipelineResult>("POST", `/projects/${projectId}/db/pipeline/install`, body),
    vercelInfo: (projectId: string) => call<VercelInfo>("GET", `/projects/${projectId}/vercel`),
    saveVercelIntegration: (projectId: string, body: { slug: string; clientId: string; clientSecret: string }) =>
      call<{ saved: boolean }>("PUT", `/projects/${projectId}/vercel/integration`, body),
    vercelConnect: (projectId: string) => call<{ url: string }>("POST", `/projects/${projectId}/vercel/connect`),
    vercelDisconnect: (projectId: string, id: string) => call<unknown>("DELETE", `/projects/${projectId}/vercel/connections/${id}`),
    removeDeployTarget: (projectId: string, id: string) => call<unknown>("DELETE", `/projects/${projectId}/deploy/targets/${id}`),
    syncDeployTarget: (projectId: string, id: string) =>
      call<{ fetched: number; linked: number; error: string | null; target: DeployTarget }>("POST", `/projects/${projectId}/deploy/targets/${id}/sync`),
    deployments: (projectId: string) => call<Deployment[]>("GET", `/projects/${projectId}/deploy/deployments`),
    deployBoard: (projectId: string) => call<Record<string, { name: string; environment: string }[]>>("GET", `/projects/${projectId}/deploy/board`),
    ticketDeployments: (projectId: string, ticketId: string) => call<TicketDeploys>("GET", `/projects/${projectId}/tickets/${ticketId}/deployments`),
    audit: (projectId: string, q: Record<string, string>) =>
      call<AuditPage>("GET", `/projects/${projectId}/audit?${new URLSearchParams(q)}`),
    notifications: (projectId: string) => call<NotificationList>("GET", `/projects/${projectId}/notifications`),
    markRead: (projectId: string, ids?: string[]) =>
      call<NotificationList>("POST", `/projects/${projectId}/notifications/read`, ids ? { ids } : {}),
    branchStatus: (projectId: string, ticketId: string) =>
      call<BranchStatus>("GET", `/projects/${projectId}/tickets/${ticketId}/branch-status`),
    catchUp: (projectId: string, ticketId: string) =>
      call<{ result: "merged"; sha: string } | { result: "upToDate" }>("POST", `/projects/${projectId}/tickets/${ticketId}/catch-up`),
    createBranch: (projectId: string, ticketId: string) =>
      call<{ branch: string; created: boolean; url: string }>("POST", `/projects/${projectId}/tickets/${ticketId}/branch`),
    /** 이미 있는 브랜치(feature/login 등)를 티켓에 연결 */
    linkBranch: (projectId: string, ticketId: string, existing: string) =>
      call<{ branch: string; linked: boolean; url: string }>("POST", `/projects/${projectId}/tickets/${ticketId}/branch`, { existing }),
    submissions: (projectId: string, ticketId: string) =>
      call<Submission[]>("GET", `/projects/${projectId}/tickets/${ticketId}/submissions`),
    reviewSubmission: (projectId: string, id: string, decision: "accept" | "reject", note?: string) =>
      call<Submission>("POST", `/projects/${projectId}/submissions/${id}/review`, { decision, note }),
    members: (projectId: string) => call<ProjectMember[]>("GET", `/projects/${projectId}/members`),
    addMember: (projectId: string, body: { login: string; role: Role }) =>
      call<ProjectMember>("POST", `/projects/${projectId}/members`, body),
    changeRole: (projectId: string, userId: string, role: Role) =>
      call<unknown>("PATCH", `/projects/${projectId}/members/${userId}`, { role }),
    removeMember: (projectId: string, userId: string) => call<unknown>("DELETE", `/projects/${projectId}/members/${userId}`),
    decide: (
      projectId: string,
      draftId: string,
      body: { decision: "approved" | "rejected" | "changes_requested"; note?: string; edited?: TicketDraft },
    ) => call<unknown>("POST", `/projects/${projectId}/drafts/${draftId}/decision`, body),
  };
}

export async function devProjects(): Promise<Project[]> {
  let res: Response;
  try {
    res = await fetch(`${BASE}/dev/projects`);
  } catch {
    throw new Error(
      `API 서버(${BASE})에 연결할 수 없습니다. 서버 창에 오류가 있는지 확인하세요. ` +
        `(자세한 기록: apps/api/.data/api-start.log)`,
    );
  }
  if (!res.ok) throw new Error(`API 서버가 오류를 돌려주었습니다 (${res.status}).`);
  return res.json();
}

const unreachable = () =>
  new Error(
    import.meta.env.DEV
      ? `API 서버(${BASE})에 연결할 수 없습니다. 서버 창에 오류가 있는지 확인하세요. (자세한 기록: apps/api/.data/api-start.log)`
      : `서버(${BASE})에 연결되지 않았습니다. 팀 서버 PC 가 켜져 있는지 확인하세요`,
  );

/** 처음 설정: GitHub App 자동 만들기 (로그인 없이, 처음 설정 코드로) */
export async function setupGithubStart(body: { code: string; adminLogin: string; owner?: string; projectKey?: string; projectName?: string }): Promise<{ action: string; manifest: string }> {
  let res: Response;
  try {
    res = await fetch(`${BASE}/setup/github/start`, { method: "POST", headers: { "content-type": "application/json", "x-cp-csrf": "1" }, body: JSON.stringify(body) });
  } catch {
    throw unreachable();
  }
  const j = await res.json().catch(() => ({}));
  if (!res.ok) throw new Error(j.message ?? `오류 (${res.status})`);
  return j;
}

/** 브라우저가 GitHub에 App 설정(manifest)을 폼으로 보낸다 (GitHub 화면으로 넘어간다) */
export function postManifest(action: string, manifest: string) {
  const f = document.createElement("form");
  f.method = "post";
  f.action = action;
  const i = document.createElement("input");
  i.type = "hidden";
  i.name = "manifest";
  i.value = manifest;
  f.appendChild(i);
  document.body.appendChild(f);
  f.submit();
}

export async function authConfig(): Promise<{ mode: AuthMode }> {
  let res: Response;
  try {
    res = await fetch(`${BASE}/auth/config`);
  } catch {
    throw unreachable();
  }
  if (!res.ok) throw new Error(`API 서버가 오류를 돌려주었습니다 (${res.status}).`);
  return res.json();
}

/** 로그인한 사용자. 로그인하지 않았으면 null. */
export async function fetchMe(): Promise<MeResponse | null> {
  let res: Response;
  try {
    res = await fetch(`${BASE}/me`, { credentials: "include" });
  } catch {
    throw unreachable();
  }
  if (res.status === 401) return null;
  if (!res.ok) throw new Error(`API 서버가 오류를 돌려주었습니다 (${res.status}).`);
  return res.json();
}

export async function logout(): Promise<void> {
  await fetch(`${BASE}/auth/logout`, { method: "POST", credentials: "include", headers: { "x-cp-csrf": "1" } });
}

/** 웹 로그인 시작 주소. 로그인 후 redirect로 돌아온다. */
export function loginUrl(redirect: string): string {
  return `${BASE}/auth/github/start?redirect=${encodeURIComponent(redirect)}`;
}

/** 티켓의 AI 에이전트 상태 (Herdr 연동) */
export type AgentState = "working" | "idle" | "blocked" | "done" | "stopped" | "unknown";
export interface AgentStatus {
  ticketId: string;
  state: AgentState;
  tool: string;
  updatedAt: string;
  user: string;
}
export const AGENT_LABEL: Record<AgentState, string> = {
  working: "AI 작업 중",
  idle: "AI 대기",
  blocked: "AI 입력 대기",
  done: "AI 끝남",
  stopped: "AI 멈춤",
  unknown: "AI 상태 모름",
};

/** DB 파이프라인 원클릭 설치 */
export interface DbPipelineStatus {
  host: "github" | "gitlab" | "azure" | "bitbucket";
  repo: string;
  project: string;
  workflow: "installed" | "outdated" | "missing" | "unknown";
  pull: { number: number; url: string } | null;
  variables: Record<string, string> | null;
  secrets: string[] | null;
  ciToken: { createdAt: string; expiresAt: string; lastUsedAt: string | null } | null;
  /** GitLab·Bitbucket: 파이프라인 일정 · Azure DevOps: 파일의 schedules */
  schedule?: { cron: string; timezone: string; nextRunAt: string | null; active: boolean } | null;
  /** Azure DevOps: 등록한 파이프라인 */
  pipeline?: { id: number; name: string; url: string } | null;
  /** 지금 쓰는 자체 러너·에이전트 풀 */
  runner?: string;
  problems: string[];
}
export interface DbPipelineResult {
  ok: boolean;
  /** pending: 아직 할 수 없어 다음 설치 때 하는 단계 (Azure DevOps: PR 머지 뒤) */
  steps: { step: "variables" | "dev_db_url" | "ci_token" | "schedule" | "workflow" | "pipeline"; ok: boolean; pending?: boolean; detail: string }[];
  pull: { number: number; url: string } | null;
  repo: string;
}

/** 시작하기 점검표 */
/** specs = 티켓 화면의 기획서 창 */
export type OnboardingTab = "settings" | "deploys" | "db" | "board" | "accounts" | "specs";
export interface OnboardingItem {
  id: string;
  title: string;
  done: boolean;
  optional: boolean;
  detail: string;
  tab: OnboardingTab;
  /** 그 탭에서 보여 줄 카드 (section aria-label) */
  card?: string;
}

/** 기본 브랜치 보호 설정 (승인 수와 규칙을 건너뛸 수 있는 쪽) */
export interface Protection {
  approvals: number;
  bypass: { admins: boolean; actions: boolean; deployKeys: boolean; users: string[] };
}
