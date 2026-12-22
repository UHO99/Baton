import { mkdirSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
/**
 * Control Plane API 클라이언트 (CLI·VS Code 확장·herdr 플러그인 공용).
 * 개인 API 토큰(cpat_)을 Authorization: Bearer 로 보낸다.
 */
export interface Project {
  id: string;
  key: string;
  name: string;
  role: "lead" | "developer" | "planner";
  members: { userId: string; login: string; name: string; role: string }[];
}
export interface Ticket {
  id: string;
  key: string;
  title: string;
  description: string;
  status: string;
  priority: string;
  topics: string[];
  assigneeId: string | null;
  parentId: string | null;
  branch: string | null;
  prUrl: string | null;
  prNumber: number | null;
  acceptanceCriteria?: string[];
}
export interface Submission {
  id: string;
  number: number;
  authorId: string;
  message: string;
  status: "pending" | "accepted" | "rejected" | "superseded";
  reviewNote: string | null;
  commitSha: string | null;
  baseSha: string;
  files: { path: string; action: string; additions: number; deletions: number; binary: boolean; patch: string }[];
}

export class ApiError extends Error {
  constructor(
    readonly status: number,
    message: string,
  ) {
    super(message);
  }
}

export const STATUS_LABEL: Record<string, string> = {
  backlog: "백로그",
  assigned: "할당됨",
  in_progress: "진행 중",
  review: "리뷰",
  done: "완료",
  on_hold: "보류",
  cancelled: "취소",
};

/** draft 브랜치와 기본 브랜치 비교 */
export interface BranchStatus {
  branch: string;
  defaultBranch: string;
  behindBy: number;
  aheadBy: number;
  mainFiles: string[];
  draftFiles: string[];
  overlap: string[];
  others: { key: string; title: string; files: string[] }[];
}

export interface SnapshotMeta {
  id: string;
  source: "dev" | "copy";
  label: string;
  user: string | null;
  createdAt: string;
  tables: number;
}
export interface DbDrift {
  dev: SnapshotMeta | null;
  devChanges: { since: SnapshotMeta; changes: { kind: string; text: string }[] } | null;
  copies: (SnapshotMeta & { mine: boolean; changes: { kind: string; text: string }[] })[];
}

export class CpClient {
  constructor(
    readonly apiUrl: string,
    private readonly token: string,
    private readonly fetchImpl: typeof fetch = fetch,
  ) {}

  async call<T>(method: string, path: string, body?: unknown): Promise<T> {
    let res: Response;
    try {
      res = await this.fetchImpl(`${this.apiUrl}${path}`, {
        method,
        headers: {
          authorization: `Bearer ${this.token}`,
          ...(body !== undefined ? { "content-type": "application/json" } : {}),
        },
        body: body !== undefined ? JSON.stringify(body) : undefined,
      });
    } catch {
      throw new ApiError(0, `Control Plane 서버(${this.apiUrl})에 연결할 수 없습니다`);
    }
    const json = (await res.json().catch(() => ({}))) as { message?: string; details?: { path: string; message: string; where?: string }[] };
    if (!res.ok) {
      const lines = Array.isArray(json.details) ? json.details.map((d) => `  ${d.where ?? d.path}: ${d.message}`) : [];
      throw new ApiError(res.status, [json.message ?? `API 오류 (${res.status})`, ...lines].join("\n"));
    }
    return json as T;
  }

  me() {
    return this.call<{ user: { id: string; login: string; name: string }; projects: Project[] }>("GET", "/me");
  }
  tickets(projectId: string, q: Record<string, string> = {}) {
    return this.call<Ticket[]>("GET", `/projects/${projectId}/tickets?${new URLSearchParams(q)}`);
  }
  ticket(projectId: string, id: string) {
    return this.call<{ ticket: Ticket & { acceptanceCriteria: string[] }; children: Ticket[]; spec?: TicketSpec | null }>("GET", `/projects/${projectId}/tickets/${id}`);
  }
  github(projectId: string) {
    return this.call<{ configured: boolean; link?: { fullName: string; defaultBranch: string } | null }>("GET", `/projects/${projectId}/github`);
  }
  /** 연결된 저장소 (GitHub, 없으면 GitLab, Azure DevOps, Bitbucket 순서). 없으면 link 가 null */
  async repo(projectId: string): Promise<{ link: { fullName: string; defaultBranch: string } | null }> {
    const gh = await this.github(projectId).catch(() => null);
    if (gh?.link) return { link: gh.link };
    const gl = await this.call<{ link: { fullName: string; defaultBranch: string } | null }>("GET", `/projects/${projectId}/gitlab`).catch(() => null);
    if (gl?.link) return { link: gl.link };
    const az = await this.call<{ link: { fullName: string; defaultBranch: string } | null }>("GET", `/projects/${projectId}/azure`).catch(() => null);
    if (az?.link) return { link: az.link };
    const bb = await this.call<{ link: { fullName: string; defaultBranch: string } | null }>("GET", `/projects/${projectId}/bitbucket`).catch(() => null);
    return { link: bb?.link ?? null };
  }
  /** clone 용 읽기 토큰. username 은 git 에 함께 보낼 이름 (GitLab 배포 토큰). Azure DevOps·Bitbucket 은 token 이 null (이 PC 의 Git 로그인으로) */
  readToken(projectId: string) {
    return this.call<{ token: string | null; cloneUrl: string; fullName: string; expiresAt: string | null; username?: string; note?: string }>("POST", `/projects/${projectId}/github/read-token`);
  }
  createBranch(projectId: string, ticketId: string) {
    return this.call<{ branch: string; created: boolean }>("POST", `/projects/${projectId}/tickets/${ticketId}/branch`);
  }
  branchStatus(projectId: string, ticketId: string) {
    return this.call<BranchStatus>("GET", `/projects/${projectId}/tickets/${ticketId}/branch-status`);
  }
  catchUp(projectId: string, ticketId: string) {
    return this.call<{ result: "merged"; sha: string } | { result: "upToDate" }>("POST", `/projects/${projectId}/tickets/${ticketId}/catch-up`);
  }
  submissions(projectId: string, ticketId: string) {
    return this.call<Submission[]>("GET", `/projects/${projectId}/tickets/${ticketId}/submissions`);
  }
  submit(projectId: string, ticketId: string, body: { baseSha: string; message: string; changes: unknown[] }) {
    return this.call<Submission>("POST", `/projects/${projectId}/tickets/${ticketId}/submissions`, body);
  }
  review(projectId: string, submissionId: string, decision: "accept" | "reject", note?: string) {
    return this.call<Submission>("POST", `/projects/${projectId}/submissions/${submissionId}/review`, { decision, note });
  }
  dbRules(projectId: string) {
    return this.call<{ rules: Record<string, string>; updatedAt: string | null }>("GET", `/projects/${projectId}/db/rules`);
  }
  uploadSnapshot(projectId: string, body: { source: "dev" | "copy"; label: string; snapshot: unknown }) {
    return this.call<{ id: string; unchanged: boolean }>("POST", `/projects/${projectId}/db/snapshots`, body);
  }
  dbDrift(projectId: string) {
    return this.call<DbDrift>("GET", `/projects/${projectId}/db/drift`);
  }
  /** 프로젝트 키(PRJ)로 내 프로젝트 찾기 */
  async findProject(key: string): Promise<Project> {
    const me = await this.me();
    const p = me.projects.find((x) => x.key.toUpperCase() === key.trim().toUpperCase());
    if (!p) throw new ApiError(404, `내가 속한 프로젝트 중에 ${key} 이(가) 없습니다`);
    return p;
  }
  logout() {
    return this.call("POST", "/auth/tokens/revoke", {});
  }

  /**
   * 티켓 키(PRJ-12)로 프로젝트와 티켓을 찾는다. 키의 앞부분이 프로젝트 키다.
   * 내 프로젝트에 없으면 오류.
   */
  async findTicket(key: string): Promise<{ project: Project; ticket: Ticket & { acceptanceCriteria: string[] }; spec: TicketSpec | null; me: { id: string; login: string } }> {
    const m = /^([A-Za-z][A-Za-z0-9]*)-(\d+)$/.exec(key.trim());
    if (!m) throw new ApiError(400, `티켓 키 형식이 아닙니다: ${key} (예: PRJ-12)`);
    const me = await this.me();
    const project = me.projects.find((p) => p.key.toUpperCase() === m[1]!.toUpperCase());
    if (!project) throw new ApiError(404, `내가 속한 프로젝트 중에 ${m[1]} 이(가) 없습니다`);
    const all = await this.tickets(project.id);
    const hit = all.find((t) => t.key.toUpperCase() === key.trim().toUpperCase());
    if (!hit) throw new ApiError(404, `티켓이 없습니다: ${key}`);
    const { ticket, spec } = await this.ticket(project.id, hit.id);
    return { project, ticket, spec: spec ?? null, me: me.user };
  }
}

/** 티켓을 만든 기획서 (볼 권한이 없으면 hidden) */
export type TicketSpec =
  | { id: string; hidden: true }
  | { id: string; hidden: false; title: string; body: string; author: string; createdAt: string };

/** 맥락에 넣는 기획서 원문 최대 길이 (너무 길면 앞부분만, 나머지는 화면에서) */
export const SPEC_CONTEXT_LIMIT = 20_000;

/**
 * Claude Code 등 AI 에이전트에게 넘길 티켓 맥락. (작업 폴더에 파일로 쓰지 않는다: 쓰면 제출 대상에 섞인다)
 * 기획서에서 나온 티켓이면 기획서 원문을 함께 넣고, 원문을 기준으로 일하게 한다.
 */
export function ticketContext(
  t: Ticket & { acceptanceCriteria?: string[] },
  extra: { repo?: string; dir?: string; spec?: TicketSpec | null } = {},
): string {
  const spec = extra.spec && !extra.spec.hidden ? extra.spec : null;
  const body = spec ? (spec.body.length > SPEC_CONTEXT_LIMIT ? `${spec.body.slice(0, SPEC_CONTEXT_LIMIT)}\n\n…(길어서 여기까지. 나머지는 Control Plane 티켓 상세의 기획서에서 보세요)` : spec.body) : "";
  return [
    `# 작업 중인 티켓: ${t.key} ${t.title}`,
    "",
    `- 상태: ${STATUS_LABEL[t.status] ?? t.status}`,
    t.topics.length ? `- 토픽: ${t.topics.join(", ")}` : null,
    t.branch ? `- 브랜치: ${t.branch}` : null,
    extra.repo ? `- 저장소: ${extra.repo}` : null,
    spec ? `- 출처 기획서: ${spec.title} (${spec.author})` : null,
    t.parentId && spec ? "- 이 티켓은 위 기획서를 나눈 하위 티켓입니다. 기획서 전체가 아니라 이 티켓의 범위만 합니다." : null,
    "",
    t.description ? `## 배경\n\n${t.description}\n` : null,
    t.acceptanceCriteria?.length ? `## 완료 조건\n\n${t.acceptanceCriteria.map((c) => `- [ ] ${c}`).join("\n")}\n` : null,
    spec ? `## 기획서 원문: ${spec.title}\n\n<spec>\n${body}\n</spec>\n` : null,
    extra.spec?.hidden ? "## 기획서\n\n이 티켓은 기획서에서 나왔지만 볼 권한이 없습니다. 필요하면 팀장에게 내용을 요청하세요.\n" : null,
    "## 작업 규칙",
    "",
    "- 이 티켓의 완료 조건에 해당하는 변경만 한다.",
    spec ? "- 시작하기 전에 기획서 원문을 읽고, 무엇을 만들지 두세 줄로 요약해 사용자에게 확인받는다." : null,
    spec ? "- 기획서 원문이 기준이다. 완료 조건·배경과 원문이 다르거나 원문에 없는 결정이 필요하면, 추측하지 말고 먼저 묻는다." : null,
    "- git commit·push는 하지 않는다. 변경은 Control Plane의 '제출'로 올리고, 검토를 거쳐 커밋된다.",
    "- 완료 조건을 다 채웠다고 판단되면 무엇을 바꿨는지 요약해 알려 준다.",
  ]
    .filter((l): l is string => l !== null)
    .filter((l, i, a) => !(l === "" && a[i - 1] === ""))
    .join("\n")
    .trim();
}

/**
 * 티켓 맥락을 임시 파일로 쓴다. 작업 폴더(저장소) 밖에 두어 제출 대상에 섞이지 않게 한다.
 * Claude Code에는 --append-system-prompt-file 로 넘긴다. (여러 줄 인자는 Windows 셸에서 깨질 수 있다)
 */
export function writeContextFile(key: string, text: string, dir = join(tmpdir(), "control-plane-context")): string {
  mkdirSync(dir, { recursive: true });
  const file = join(dir, `${key.replace(/[^A-Za-z0-9-]/g, "_")}.md`);
  writeFileSync(file, text);
  return file;
}
