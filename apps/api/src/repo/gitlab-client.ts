/**
 * GitLab REST v4 클라이언트 (gitlab.com · 사내 GitLab).
 * 팀장이 넣은 프로젝트(또는 그룹) 액세스 토큰으로 부른다. 토큰은 DB 에 봉인해 두고 쓸 때만 연다.
 * 필요한 것: 토큰 범위 api, 역할 Maintainer (보호 브랜치·웹훅·배포 토큰을 만들기 때문).
 */
import { HostError } from "./errors.js";

/** MR 승인 규칙 이름 */
export const APPROVAL_RULE = "Baton";
export const isOurApprovalRule = (name: string) => name === APPROVAL_RULE || name === "Control Plane";

export class GitlabError extends HostError {
  constructor(status: number, message: string) {
    super(status, message, "GitLab");
  }
}

/**
 * GitLab 주소를 정리한다. https 만 받는다.
 * http 는 GITLAB_ALLOW_HTTP=1 일 때, 또는 운영이 아닐 때(NODE_ENV≠production) 내 PC 의 시험 서버만.
 * (운영 서버가 팀장이 넣은 주소로 자기 안쪽 서비스를 부르지 않게)
 */
export function normalizeBaseUrl(raw: string, env: NodeJS.ProcessEnv = process.env): string {
  let u: URL;
  try {
    u = new URL(raw.trim());
  } catch {
    throw new GitlabError(400, "GitLab 주소가 올바르지 않습니다 (예: https://gitlab.com)");
  }
  const loopback = ["localhost", "127.0.0.1", "[::1]"].includes(u.hostname);
  const devLoopback = loopback && env.NODE_ENV !== "production";
  if (u.protocol !== "https:" && !(u.protocol === "http:" && (devLoopback || env.GITLAB_ALLOW_HTTP === "1"))) {
    throw new GitlabError(400, "GitLab 주소는 https:// 로 시작해야 합니다");
  }
  if (u.username || u.password || u.search || u.hash) throw new GitlabError(400, "GitLab 주소에는 계정·쿼리를 넣지 않습니다");
  return `${u.origin}${u.pathname.replace(/\/+$/, "").replace(/\/api\/v4$/, "")}`;
}

export interface GlProject {
  id: number;
  path_with_namespace: string;
  default_branch: string | null;
  web_url: string;
  http_url_to_repo: string;
}
export interface GlMergeRequest {
  iid: number;
  web_url: string;
  title: string;
  state: "opened" | "closed" | "merged" | "locked";
  draft?: boolean;
  work_in_progress?: boolean;
  merge_commit_sha?: string | null;
  squash_commit_sha?: string | null;
  created_at: string;
  source_branch: string;
}
type TreeEntry = { id: string; name: string; type: "blob" | "tree" | "commit"; path: string; mode: string };

const enc = encodeURIComponent;
/** 한 번에 받는 파일 목록 한도 (100개씩 200쪽). 넘으면 필요한 폴더만 따로 읽는다 */
const MAX_TREE_PAGES = 200;

export class GitlabClient {
  readonly api: string;
  constructor(
    readonly baseUrl: string,
    private readonly token: string,
  ) {
    this.api = `${baseUrl}/api/v4`;
  }

  private async raw(method: string, pathOrUrl: string, body?: unknown): Promise<Response> {
    const url = pathOrUrl.startsWith("http") ? pathOrUrl : `${this.api}${pathOrUrl}`;
    // 다음 쪽 주소(Link 헤더)는 GitLab 이 주지만, 다른 곳으로 토큰을 보내지 않도록 같은 주소인지 본다
    if (!url.startsWith(`${this.api}/`)) throw new GitlabError(400, "GitLab 이 다른 주소로 안내했습니다");
    let res: Response;
    try {
      res = await fetch(url, {
        method,
        headers: {
          "private-token": this.token,
          "user-agent": "baton",
          ...(body !== undefined ? { "content-type": "application/json" } : {}),
        },
        body: body !== undefined ? JSON.stringify(body) : undefined,
      });
    } catch (e) {
      throw new GitlabError(502, `GitLab 에 닿지 않습니다 (${this.baseUrl}): ${(e as Error).message}`);
    }
    if (!res.ok) {
      const j = (await res.json().catch(() => ({}))) as { message?: unknown; error?: unknown };
      const m = j.message ?? j.error;
      const text = typeof m === "string" ? m : m && typeof m === "object" ? Object.values(m as Record<string, unknown>).flat().join(", ") : "";
      throw new GitlabError(res.status, text || `GitLab API 오류 (${res.status})`);
    }
    return res;
  }

  private async req<T>(method: string, path: string, body?: unknown): Promise<T> {
    const res = await this.raw(method, path, body);
    if (res.status === 204) return undefined as T;
    return (await res.json().catch(() => ({}))) as T;
  }

  private p(id: number | string) {
    return `/projects/${enc(String(id))}`;
  }

  project(idOrPath: number | string) {
    return this.req<GlProject>("GET", this.p(idOrPath));
  }

  /** 열린 이슈 (최근 것부터, 최대 max 개) */
  async openIssues(pid: number, max = 300) {
    type GlIssue = { iid: number; title: string; description: string | null; web_url: string; labels: string[]; assignees?: { username: string; name: string }[] };
    const out: GlIssue[] = [];
    for (let page = 1; out.length < max; page++) {
      const res = await this.raw("GET", `${this.p(pid)}/issues?state=opened&order_by=created_at&sort=desc&per_page=100&page=${page}`);
      const items = (await res.json()) as GlIssue[];
      out.push(...items);
      if (!res.headers.get("x-next-page") || !items.length) break;
    }
    return out.slice(0, max);
  }

  async branchSha(pid: number, branch: string): Promise<string> {
    return (await this.req<{ commit: { id: string } }>("GET", `${this.p(pid)}/repository/branches/${enc(branch)}`)).commit.id;
  }

  async createBranch(pid: number, name: string, sha: string) {
    try {
      await this.req("POST", `${this.p(pid)}/repository/branches?branch=${enc(name)}&ref=${enc(sha)}`);
      return { created: true };
    } catch (e) {
      if (e instanceof GitlabError && e.status === 400 && /already exists/i.test(e.message)) return { created: false };
      throw e;
    }
  }

  /** 한 폴더(또는 recursive 면 전부)의 목록. 쪽을 넘기며 다 받는다. 너무 많으면 null */
  private async list(pid: number, ref: string, opts: { path?: string; recursive?: boolean }): Promise<TreeEntry[] | null> {
    const q = new URLSearchParams({ ref, per_page: "100", pagination: "keyset" });
    if (opts.recursive) q.set("recursive", "true");
    if (opts.path) q.set("path", opts.path);
    let url: string | null = `${this.api}${this.p(pid)}/repository/tree?${q}`;
    const out: TreeEntry[] = [];
    for (let page = 0; url; page++) {
      if (page >= MAX_TREE_PAGES) return null;
      let res: Response;
      try {
        res = await this.raw("GET", url);
      } catch (e) {
        // 없는 폴더는 빈 목록
        if (e instanceof GitlabError && e.status === 404 && opts.path) return [];
        throw e;
      }
      out.push(...((await res.json()) as TreeEntry[]));
      url = /<([^>]+)>;\s*rel="next"/.exec(res.headers.get("link") ?? "")?.[1] ?? null;
    }
    return out;
  }

  async treeOf(pid: number, sha: string, need?: { paths?: Iterable<string>; dirs?: Iterable<string> }) {
    const all = await this.list(pid, sha, { recursive: true });
    const files = new Map<string, string>();
    const modes = new Map<string, string>();
    const dirs = new Set<string>();
    const add = (e: TreeEntry) => {
      if (e.type === "tree") dirs.add(e.path);
      else if (e.type === "blob") {
        files.set(e.path, e.id);
        modes.set(e.path, e.mode);
      }
    };
    if (all) {
      all.forEach(add);
      return { tree: sha, files, modes, partial: false, dirs };
    }
    if (!need) throw new GitlabError(422, "저장소 파일이 너무 많아 한 번에 읽을 수 없습니다");
    const want = new Set<string>(need.dirs ?? []);
    for (const p of need.paths ?? []) want.add(p.includes("/") ? p.slice(0, p.lastIndexOf("/")) : "");
    for (const d of want) for (const e of (await this.list(pid, sha, { path: d || undefined })) ?? []) add(e);
    return { tree: sha, files, modes, partial: true, dirs };
  }

  async blob(pid: number, sha: string): Promise<Buffer> {
    const res = await this.raw("GET", `${this.p(pid)}/repository/blobs/${enc(sha)}/raw`);
    return Buffer.from(await res.arrayBuffer());
  }

  /**
   * 파일 변경을 커밋 하나로 브랜치에 올린다.
   * GitLab 커밋 API 는 부모를 정할 수 없어, 브랜치가 baseSha 에서 움직였으면 먼저 거부한다 (덮어쓰지 않음).
   */
  async commitChanges(
    pid: number,
    input: {
      branch: string;
      baseSha: string;
      message: string;
      author: { name: string; email: string };
      changes: { path: string; contentBase64: string | null; mode?: string }[];
      /** 지금 있는 파일과 모드 (만들기·고치기 구분, 실행 권한 바꾸기) */
      existing: Map<string, string>;
    },
  ): Promise<string> {
    const head = await this.branchSha(pid, input.branch);
    if (head !== input.baseSha) throw new GitlabError(422, "Update is not a fast forward");
    const actions: Record<string, unknown>[] = [];
    for (const c of input.changes) {
      if (c.mode === "120000") throw new GitlabError(422, `GitLab 으로는 심볼릭 링크를 커밋할 수 없습니다: ${c.path}`);
      const before = input.existing.get(c.path);
      if (c.contentBase64 === null) {
        if (before) actions.push({ action: "delete", file_path: c.path });
        continue;
      }
      const exec = c.mode === "100755";
      actions.push({
        action: before ? "update" : "create",
        file_path: c.path,
        content: c.contentBase64,
        encoding: "base64",
        ...(before ? {} : { execute_filemode: exec }),
      });
      if (before && (before === "100755") !== exec) actions.push({ action: "chmod", file_path: c.path, execute_filemode: exec });
    }
    const r = await this.req<{ id: string }>("POST", `${this.p(pid)}/repository/commits`, {
      branch: input.branch,
      commit_message: input.message,
      author_name: input.author.name,
      author_email: input.author.email,
      actions,
    });
    return r.id;
  }

  /** base 에서 갈라진 뒤 head 에만 있는 커밋 수와 바뀐 파일, 그리고 base 에만 있는 커밋 수 */
  async compare(pid: number, base: string, head: string) {
    type C = { commits: unknown[]; diffs: { old_path: string; new_path: string }[] };
    const q = (from: string, to: string) => `${this.p(pid)}/repository/compare?from=${enc(from)}&to=${enc(to)}`;
    const [fwd, back] = await Promise.all([this.req<C>("GET", q(base, head)), this.req<C>("GET", q(head, base))]);
    const files = [...new Set(fwd.diffs.flatMap((d) => (d.old_path !== d.new_path ? [d.new_path, d.old_path] : [d.new_path])))];
    return { aheadBy: fwd.commits.length, behindBy: back.commits.length, files };
  }

  async findMergeRequest(pid: number, source: string, target: string) {
    const list = await this.req<GlMergeRequest[]>(
      "GET",
      `${this.p(pid)}/merge_requests?state=opened&source_branch=${enc(source)}&target_branch=${enc(target)}`,
    );
    return list[0] ? { number: list[0].iid, url: list[0].web_url } : null;
  }

  async openMergeRequest(pid: number, input: { head: string; base: string; title: string; body: string }) {
    const open = await this.findMergeRequest(pid, input.head, input.base);
    if (open) return { ...open, created: false };
    const r = await this.req<GlMergeRequest>("POST", `${this.p(pid)}/merge_requests`, {
      source_branch: input.head,
      target_branch: input.base,
      title: input.title,
      description: input.body,
      remove_source_branch: true,
    });
    return { number: r.iid, url: r.web_url, created: true };
  }

  /** 이 브랜치에서 연 MR 들 (닫힌 것 포함, 최근 것부터) */
  async mergeRequestsForBranch(pid: number, branch: string) {
    const list = await this.req<GlMergeRequest[]>(
      "GET",
      `${this.p(pid)}/merge_requests?state=all&source_branch=${enc(branch)}&order_by=created_at&sort=desc&per_page=10`,
    );
    return [...list].sort((a, b) => b.iid - a.iid);
  }

  // ───────────── 보호 브랜치 ─────────────

  async protectedBranch(pid: number, name: string) {
    try {
      return await this.req<{ id: number; name: string; push_access_levels: { access_level: number }[]; allow_force_push: boolean }>(
        "GET",
        `${this.p(pid)}/protected_branches/${enc(name)}`,
      );
    } catch (e) {
      if (e instanceof GitlabError && e.status === 404) return null;
      throw e;
    }
  }

  /**
   * 기본 브랜치 보호: 직접 push 금지(관리자 예외를 켜면 Maintainer 만), 머지는 Maintainer, 강제 push 금지.
   * GitLab 무료판은 push 권한을 고칠 수 없어, 이미 보호돼 있으면 풀고 다시 건다.
   */
  async protectBranch(pid: number, name: string, opts: { pushMaintainers: boolean }) {
    const q = new URLSearchParams({
      name,
      push_access_level: opts.pushMaintainers ? "40" : "0",
      merge_access_level: "40",
      allow_force_push: "false",
    });
    const create = () => this.req<{ id: number }>("POST", `${this.p(pid)}/protected_branches?${q}`);
    try {
      return await create();
    } catch (e) {
      if (!(e instanceof GitlabError && e.status === 409)) throw e;
    }
    await this.req("DELETE", `${this.p(pid)}/protected_branches/${enc(name)}`);
    return create();
  }

  /** MR 승인 수 (GitLab Premium 이상). 무료판이면 GitLab 이 거부한다 */
  async approvalsRequired(pid: number) {
    const rules = await this.req<{ id: number; name: string; approvals_required: number }[]>("GET", `${this.p(pid)}/approval_rules`);
    return rules;
  }

  async setApprovals(pid: number, protectedBranchId: number, n: number) {
    const name = APPROVAL_RULE;
    const rules = await this.approvalsRequired(pid);
    // 이름을 바꾸기 전에 만든 규칙(Control Plane)도 우리 것: 고치면서 새 이름으로 바뀐다
    const mine = rules.find((r) => isOurApprovalRule(r.name));
    const body = { name, approvals_required: n, protected_branch_ids: [protectedBranchId] };
    if (mine) await this.req("PUT", `${this.p(pid)}/approval_rules/${mine.id}`, body);
    else await this.req("POST", `${this.p(pid)}/approval_rules`, body);
  }

  // ───────────── 웹훅 · 배포 토큰 ─────────────

  async createHook(pid: number, url: string, secret: string) {
    return this.req<{ id: number }>("POST", `${this.p(pid)}/hooks`, {
      url,
      token: secret,
      push_events: true,
      merge_requests_events: true,
      enable_ssl_verification: url.startsWith("https://"),
    });
  }

  async deleteHook(pid: number, id: number) {
    await this.req("DELETE", `${this.p(pid)}/hooks/${id}`);
  }

  /** clone 용 읽기 전용 배포 토큰 (read_repository, 만료 시각을 건다) */
  async createReadToken(pid: number, expiresAt: Date) {
    return this.req<{ id: number; username: string; token: string; expires_at: string }>("POST", `${this.p(pid)}/deploy_tokens`, {
      name: `baton-read-${expiresAt.toISOString().slice(0, 13)}`,
      scopes: ["read_repository"],
      expires_at: expiresAt.toISOString(),
    });
  }

  /** 브랜치의 파일 글 (없으면 null) */
  async fileAt(pid: number, path: string, ref: string): Promise<string | null> {
    try {
      const res = await this.raw("GET", `${this.p(pid)}/repository/files/${enc(path)}/raw?ref=${enc(ref)}`);
      return await res.text();
    } catch (e) {
      if (e instanceof GitlabError && e.status === 404) return null;
      throw e;
    }
  }

  /** CI/CD 변수: 이름 → 값 (가린·숨긴 변수는 값을 쓰지 않는다) */
  async variables(pid: number): Promise<{ key: string; value: string | null; masked: boolean; protected: boolean }[]> {
    const out: { key: string; value: string | null; masked: boolean; protected: boolean }[] = [];
    for (let page = 1; page <= 20; page++) {
      const r = await this.req<{ key: string; value?: string | null; masked?: boolean; hidden?: boolean; protected?: boolean }[]>("GET", `${this.p(pid)}/variables?per_page=100&page=${page}`);
      for (const v of r) out.push({ key: v.key, value: v.masked || v.hidden ? null : (v.value ?? null), masked: !!v.masked, protected: !!v.protected });
      if (r.length < 100) break;
    }
    return out;
  }

  /**
   * 변수를 넣거나 고친다. secret 이면 가리고(숨기고) 보호한다.
   * 예전 GitLab 은 가릴 수 있는 글자가 정해져 있어 가리기를 거절하면, 가리지 않고 보호만 해서 넣고 masked:false 를 돌려준다
   */
  async putVariable(pid: number, key: string, value: string, opts: { secret?: boolean } = {}): Promise<{ masked: boolean }> {
    const exists = (await this.variables(pid)).find((v) => v.key === key);
    const base = { value, raw: true, protected: !!opts.secret };
    const send = (masked: boolean) =>
      exists
        ? this.req("PUT", `${this.p(pid)}/variables/${enc(key)}`, { ...base, masked })
        : this.req("POST", `${this.p(pid)}/variables`, { key, ...base, masked, ...(masked ? { masked_and_hidden: true } : {}) });
    if (!opts.secret) {
      await send(false);
      return { masked: false };
    }
    try {
      await send(true);
      return { masked: true };
    } catch (e) {
      if (!(e instanceof GitlabError) || e.status !== 400 || !/mask|invalid/i.test(e.message)) throw e;
      await send(false);
      return { masked: false };
    }
  }

  async deleteVariable(pid: number, key: string) {
    try {
      await this.req("DELETE", `${this.p(pid)}/variables/${enc(key)}`);
    } catch (e) {
      if (!(e instanceof GitlabError) || e.status !== 404) throw e;
    }
  }

  schedules(pid: number) {
    return this.req<{ id: number; description: string; ref: string; cron: string; cron_timezone: string; next_run_at: string | null; active: boolean }[]>(
      "GET",
      `${this.p(pid)}/pipeline_schedules?per_page=100`,
    );
  }

  /** 파이프라인 일정을 만들고 변수를 붙인다 */
  async createSchedule(pid: number, input: { description: string; ref: string; cron: string; timezone: string; variables: Record<string, string> }) {
    const s = await this.req<{ id: number; next_run_at: string | null }>("POST", `${this.p(pid)}/pipeline_schedules`, {
      description: input.description,
      ref: input.ref,
      cron: input.cron,
      cron_timezone: input.timezone,
      active: true,
    });
    for (const [key, value] of Object.entries(input.variables)) await this.req("POST", `${this.p(pid)}/pipeline_schedules/${s.id}/variables`, { key, value });
    return s;
  }
}
