/**
 * Azure DevOps REST 7.1 클라이언트 (dev.azure.com · 사내 Azure DevOps Server).
 * 팀장이 넣은 개인 액세스 토큰(PAT)으로 부른다 (Basic, 사용자 이름 없이). 토큰은 DB 에 봉인해 두고 쓸 때만 연다.
 * 필요한 범위: Code (Read & write) + Build (Read & execute, 파이프라인 등록·변수) + 보호를 걸려면 프로젝트 관리자(브랜치 정책) + 서비스 훅을 만들려면 Service Hooks 편집 권한.
 */
import { HostError } from "./errors.js";

export class AzureError extends HostError {
  constructor(status: number, message: string) {
    super(status, message, "Azure DevOps");
  }
}

const V = "api-version=7.1";
const ZERO = "0".repeat(40);
const enc = encodeURIComponent;
const SHA = /^[0-9a-f]{40}$/i;

/**
 * 조직(컬렉션) 주소를 정리한다. https 만 받는다 (내 PC 시험 서버는 운영이 아닐 때 http 도).
 * 예: https://dev.azure.com/contoso · https://contoso.visualstudio.com · https://tfs.example.co.kr/tfs/DefaultCollection
 */
export function normalizeAzureUrl(raw: string, env: NodeJS.ProcessEnv = process.env): string {
  let u: URL;
  try {
    u = new URL(raw.trim());
  } catch {
    throw new AzureError(400, "Azure DevOps 주소가 올바르지 않습니다 (예: https://dev.azure.com/내조직)");
  }
  const loopback = ["localhost", "127.0.0.1", "[::1]"].includes(u.hostname);
  if (u.protocol !== "https:" && !(u.protocol === "http:" && ((loopback && env.NODE_ENV !== "production") || env.AZURE_ALLOW_HTTP === "1"))) {
    throw new AzureError(400, "Azure DevOps 주소는 https:// 로 시작해야 합니다");
  }
  if (u.username || u.password || u.search || u.hash) throw new AzureError(400, "Azure DevOps 주소에는 계정·쿼리를 넣지 않습니다");
  const path = u.pathname.replace(/\/+$/, "").replace(/\/_apis.*$/, "");
  if (u.hostname === "dev.azure.com" && !/^\/[^/]+$/.test(path)) throw new AzureError(400, "조직 이름까지 넣으세요 (예: https://dev.azure.com/내조직)");
  return `${u.origin}${path}`;
}

/** 저장소 칸: "프로젝트/저장소", 저장소 주소(…/프로젝트/_git/저장소), 또는 저장소 이름만(프로젝트 이름과 같을 때) */
export function repoRef(baseUrl: string, raw: string): { project: string; repo: string } {
  let v = raw.trim();
  if (v.startsWith(baseUrl)) v = v.slice(baseUrl.length);
  else if (/^https?:\/\//.test(v)) throw new AzureError(400, "저장소 주소가 위의 Azure DevOps 주소로 시작하지 않습니다");
  v = v.replace(/^\/+|\/+$/g, "").replace(/\?.*$/, "");
  const git = /^([^/]+)\/_git\/([^/]+)/.exec(v);
  const parts = git ? [git[1]!, git[2]!] : v.split("/");
  const [project, repo] = parts.length === 1 ? [parts[0]!, parts[0]!] : parts;
  if (parts.length > 2 || !project || !repo) throw new AzureError(400, "저장소는 프로젝트/저장소 또는 저장소 주소로 넣으세요");
  const dec = (s: string) => {
    try {
      return decodeURIComponent(s);
    } catch {
      return s;
    }
  };
  return { project: dec(project), repo: dec(repo).replace(/\.git$/, "") };
}

export interface AzRepo {
  id: string;
  name: string;
  defaultBranch?: string;
  webUrl: string;
  remoteUrl: string;
  project: { id: string; name: string };
}
export interface AzPull {
  pullRequestId: number;
  title: string;
  status: "active" | "abandoned" | "completed" | "notSet" | "all";
  isDraft?: boolean;
  creationDate: string;
  sourceRefName: string;
  targetRefName: string;
  lastMergeCommit?: { commitId: string } | null;
}
export interface AzPolicy {
  id: number;
  isEnabled: boolean;
  isBlocking: boolean;
  type: { id: string; displayName?: string };
  settings: Record<string, any>;
}
/** 빌드 정의 (나머지 칸은 받은 그대로 다시 보낸다) */
export interface AzBuildDefinition {
  id: number;
  revision: number;
  name: string;
  variables?: Record<string, { value: string | null; isSecret?: boolean; allowOverride?: boolean }>;
  [k: string]: unknown;
}

const head = (b: string) => (b.startsWith("refs/") ? b : `refs/heads/${b}`);
export const branchOf = (ref: string) => ref.replace(/^refs\/heads\//, "");

export class AzureClient {
  constructor(
    readonly baseUrl: string,
    private readonly token: string,
  ) {}

  private async raw(method: string, path: string, body?: unknown, accept = "application/json"): Promise<Response> {
    const url = `${this.baseUrl}${path}${path.includes("?") ? "&" : "?"}${V}`;
    let res: Response;
    try {
      res = await fetch(url, {
        method,
        headers: {
          authorization: `Basic ${Buffer.from(`:${this.token}`).toString("base64")}`,
          accept,
          "user-agent": "control-plane",
          // 로그인 화면으로 돌려보내지 말고 401 을 달라
          "x-tfs-fedauthredirect": "Suppress",
          ...(body !== undefined ? { "content-type": "application/json" } : {}),
        },
        body: body !== undefined ? JSON.stringify(body) : undefined,
        redirect: "manual",
      });
    } catch (e) {
      throw new AzureError(502, `Azure DevOps 에 닿지 않습니다 (${this.baseUrl}): ${(e as Error).message}`);
    }
    // 토큰이 틀리면 로그인 페이지(203·302)로 보낼 때가 있다
    if (res.status === 203 || (res.status >= 300 && res.status < 400)) throw new AzureError(401, "Azure DevOps 가 토큰을 받지 않습니다");
    if (!res.ok) {
      const j = (await res.json().catch(() => ({}))) as { message?: unknown };
      throw new AzureError(res.status, typeof j.message === "string" && j.message ? j.message : `Azure DevOps API 오류 (${res.status})`);
    }
    return res;
  }

  private async req<T>(method: string, path: string, body?: unknown): Promise<T> {
    const res = await this.raw(method, path, body);
    if (res.status === 204) return undefined as T;
    return (await res.json().catch(() => ({}))) as T;
  }

  private r(project: string, repoId: string) {
    return `/${enc(project)}/_apis/git/repositories/${enc(repoId)}`;
  }

  /** 닫히지 않은 작업 항목 (최근에 바뀐 것부터, 최대 max 개). 테스트용 항목·검토 요청 같은 것은 뺀다 */
  async openWorkItems(project: string, max = 300) {
    const query =
      "SELECT [System.Id] FROM WorkItems WHERE [System.TeamProject] = @project" +
      " AND [System.State] NOT IN ('Closed', 'Done', 'Removed', 'Resolved')" +
      " AND [System.WorkItemType] NOT IN ('Test Case', 'Test Plan', 'Test Suite', 'Shared Steps', 'Shared Parameter', 'Code Review Request', 'Code Review Response', 'Feedback Request', 'Feedback Response')" +
      " ORDER BY [System.ChangedDate] DESC";
    const found = await this.req<{ workItems: { id: number }[] }>("POST", `/${enc(project)}/_apis/wit/wiql?$top=${max}`, { query });
    const ids = found.workItems.map((w) => w.id).slice(0, max);
    const fields = [
      "System.Id",
      "System.Title",
      "System.Description",
      "System.Tags",
      "System.AssignedTo",
      "System.State",
      "System.WorkItemType",
      "Microsoft.VSTS.Common.AcceptanceCriteria",
      "Microsoft.VSTS.Common.Priority",
      "Microsoft.VSTS.TCM.ReproSteps",
    ];
    const out: { id: number; fields: Record<string, any> }[] = [];
    // 한 번에 200개까지
    for (let i = 0; i < ids.length; i += 200) {
      const r = await this.req<{ value: { id: number; fields: Record<string, any> }[] }>(
        "GET",
        `/${enc(project)}/_apis/wit/workitems?ids=${ids.slice(i, i + 200).join(",")}&fields=${fields.join(",")}&errorPolicy=omit`,
      );
      out.push(...r.value.filter(Boolean));
    }
    // WIQL 순서대로
    const order = new Map(ids.map((id, n) => [id, n]));
    return out.sort((a, b) => order.get(a.id)! - order.get(b.id)!);
  }

  repository(project: string, repo: string) {
    return this.req<AzRepo>("GET", this.r(project, repo));
  }

  async branchSha(project: string, repoId: string, branch: string): Promise<string> {
    const r = await this.req<{ value: { name: string; objectId: string }[] }>("GET", `${this.r(project, repoId)}/refs?filter=${enc(head(branch).slice(5))}`);
    const ref = r.value.find((x) => x.name === head(branch));
    if (!ref) throw new AzureError(404, `브랜치가 없습니다: ${branch}`);
    return ref.objectId;
  }

  async createBranch(project: string, repoId: string, name: string, sha: string) {
    try {
      await this.branchSha(project, repoId, name);
      return { created: false };
    } catch (e) {
      if (!(e instanceof AzureError && e.status === 404)) throw e;
    }
    const r = await this.req<{ value: { success: boolean; updateStatus: string; customMessage?: string }[] }>("POST", `${this.r(project, repoId)}/refs`, [
      { name: head(name), oldObjectId: ZERO, newObjectId: sha },
    ]);
    const x = r.value[0];
    if (!x?.success) throw new AzureError(422, x?.customMessage || `브랜치를 만들지 못했습니다 (${x?.updateStatus ?? "unknown"})`);
    return { created: true };
  }

  /** 커밋의 파일 목록 (트리 API, 모드 포함) */
  async treeOf(project: string, repoId: string, sha: string) {
    const c = await this.req<{ treeId: string }>("GET", `${this.r(project, repoId)}/commits/${enc(sha)}`);
    const t = await this.req<{ treeEntries: { relativePath: string; mode: string; objectId: string; gitObjectType: string }[] }>(
      "GET",
      `${this.r(project, repoId)}/trees/${enc(c.treeId)}?recursive=true`,
    );
    const files = new Map<string, string>();
    const modes = new Map<string, string>();
    const dirs = new Set<string>();
    for (const e of t.treeEntries) {
      if (e.gitObjectType === "tree") dirs.add(e.relativePath);
      else if (e.gitObjectType === "blob") {
        files.set(e.relativePath, e.objectId);
        modes.set(e.relativePath, e.mode.padStart(6, "0"));
      }
    }
    return { tree: sha, files, modes, partial: false, dirs };
  }

  async blob(project: string, repoId: string, sha: string): Promise<Buffer> {
    const res = await this.raw("GET", `${this.r(project, repoId)}/blobs/${enc(sha)}?$format=octetStream`, undefined, "application/octet-stream");
    return Buffer.from(await res.arrayBuffer());
  }

  /**
   * 파일 변경을 커밋 하나로 브랜치에 올린다 (push API). oldObjectId 를 baseSha 로 걸어,
   * 브랜치가 그새 움직였으면 Azure DevOps 가 거부한다 (덮어쓰지 않음). 실행 권한(모드)은 push API 로 바꿀 수 없다.
   */
  async commitChanges(
    project: string,
    repoId: string,
    input: {
      branch: string;
      baseSha: string;
      message: string;
      author: { name: string; email: string };
      changes: { path: string; contentBase64: string | null; mode?: string }[];
      existing: Map<string, string>;
    },
  ): Promise<string> {
    const changes: Record<string, unknown>[] = [];
    for (const c of input.changes) {
      if (c.mode === "120000") throw new AzureError(422, `Azure DevOps 로는 심볼릭 링크를 커밋할 수 없습니다: ${c.path}`);
      const before = input.existing.has(c.path);
      const item = { path: `/${c.path}` };
      if (c.contentBase64 === null) {
        if (before) changes.push({ changeType: "delete", item });
        continue;
      }
      changes.push({ changeType: before ? "edit" : "add", item, newContent: { content: c.contentBase64, contentType: "base64encoded" } });
    }
    try {
      const r = await this.req<{ commits: { commitId: string }[] }>("POST", `${this.r(project, repoId)}/pushes`, {
        refUpdates: [{ name: head(input.branch), oldObjectId: input.baseSha }],
        commits: [{ comment: input.message, author: { name: input.author.name, email: input.author.email }, changes }],
      });
      return r.commits[0]!.commitId;
    } catch (e) {
      // TF401028: 브랜치가 baseSha 에서 움직였다
      if (e instanceof AzureError && e.status === 409) throw new AzureError(422, "Update is not a fast forward");
      throw e;
    }
  }

  /** base 에서 갈라진 뒤 head 에만 있는 커밋 수와 바뀐 파일, 그리고 base 에만 있는 커밋 수 */
  async compare(project: string, repoId: string, base: string, headRef: string) {
    const t = (v: string) => (SHA.test(v) ? "commit" : "branch");
    const q = new URLSearchParams({
      baseVersion: base,
      baseVersionType: t(base),
      targetVersion: headRef,
      targetVersionType: t(headRef),
      diffCommonCommit: "true",
      $top: "2000",
    });
    const r = await this.req<{ aheadCount: number; behindCount: number; changes?: { item: { path: string; gitObjectType?: string; isFolder?: boolean }; sourceServerItem?: string }[] }>(
      "GET",
      `${this.r(project, repoId)}/diffs/commits?${q}`,
    );
    const files = new Set<string>();
    for (const c of r.changes ?? []) {
      if (c.item.isFolder || c.item.gitObjectType === "tree") continue;
      files.add(c.item.path.replace(/^\//, ""));
      if (c.sourceServerItem) files.add(c.sourceServerItem.replace(/^\//, ""));
    }
    return { aheadBy: r.aheadCount, behindBy: r.behindCount, files: [...files] };
  }

  pullUrl(webUrl: string, id: number) {
    return `${webUrl}/pullrequest/${id}`;
  }

  async pulls(project: string, repoId: string, q: { source?: string; target?: string; status?: "active" | "all" }, top = 10) {
    const p = new URLSearchParams({ "searchCriteria.status": q.status ?? "active", $top: String(top) });
    if (q.source) p.set("searchCriteria.sourceRefName", head(q.source));
    if (q.target) p.set("searchCriteria.targetRefName", head(q.target));
    const r = await this.req<{ value: AzPull[] }>("GET", `${this.r(project, repoId)}/pullrequests?${p}`);
    return [...r.value].sort((a, b) => b.pullRequestId - a.pullRequestId);
  }

  async openPull(project: string, repoId: string, webUrl: string, input: { head: string; base: string; title: string; body: string }) {
    const [open] = await this.pulls(project, repoId, { source: input.head, target: input.base });
    if (open) return { number: open.pullRequestId, url: this.pullUrl(webUrl, open.pullRequestId), created: false };
    // 설명은 4000자까지 받는다
    const description = input.body.length > 4000 ? `${input.body.slice(0, 3990)}\n\n(생략)` : input.body;
    const r = await this.req<AzPull>("POST", `${this.r(project, repoId)}/pullrequests`, {
      sourceRefName: head(input.head),
      targetRefName: head(input.base),
      title: input.title.slice(0, 400),
      description,
    });
    return { number: r.pullRequestId, url: this.pullUrl(webUrl, r.pullRequestId), created: true };
  }

  // ───────────── 브랜치 정책 ─────────────

  /** 정책 종류 (이름 → ID). 서버마다 ID 가 같지만 이름으로 찾아 둔다 */
  async policyTypes(project: string) {
    const r = await this.req<{ value: { id: string; displayName: string }[] }>("GET", `/${enc(project)}/_apis/policy/types`);
    return new Map(r.value.map((t) => [t.displayName, t.id]));
  }

  async policy(project: string, id: number): Promise<AzPolicy | null> {
    try {
      return await this.req<AzPolicy>("GET", `/${enc(project)}/_apis/policy/configurations/${id}`);
    } catch (e) {
      if (e instanceof AzureError && e.status === 404) return null;
      throw e;
    }
  }

  createPolicy(project: string, body: Omit<AzPolicy, "id">) {
    return this.req<AzPolicy>("POST", `/${enc(project)}/_apis/policy/configurations`, body);
  }

  updatePolicy(project: string, id: number, body: Omit<AzPolicy, "id">) {
    return this.req<AzPolicy>("PUT", `/${enc(project)}/_apis/policy/configurations/${id}`, body);
  }

  async deletePolicy(project: string, id: number) {
    try {
      await this.req("DELETE", `/${enc(project)}/_apis/policy/configurations/${id}`);
    } catch (e) {
      if (!(e instanceof AzureError && e.status === 404)) throw e;
    }
  }

  // ───────────── 파이프라인 ─────────────

  pipelines(project: string) {
    return this.req<{ value: { id: number; name: string; folder: string }[] }>("GET", `/${enc(project)}/_apis/pipelines?$top=200`).then((r) => r.value);
  }

  /** 저장소의 YAML 파일로 파이프라인을 등록한다 */
  createPipeline(project: string, input: { name: string; folder: string; path: string; repoId: string; repoName: string }) {
    return this.req<{ id: number; name: string }>("POST", `/${enc(project)}/_apis/pipelines`, {
      name: input.name,
      folder: input.folder,
      configuration: { type: "yaml", path: input.path, repository: { id: input.repoId, name: input.repoName, type: "azureReposGit" } },
    });
  }

  /** 파이프라인(빌드 정의) 전체. 비밀 변수의 값은 null 로 온다 */
  buildDefinition(project: string, id: number) {
    return this.req<AzBuildDefinition>("GET", `/${enc(project)}/_apis/build/definitions/${id}`);
  }

  /**
   * 파이프라인 변수 바꾸기. 정의 전체를 revision 과 함께 다시 보낸다.
   * 값이 null 인 비밀 변수는 secretsSource(같은 정의의 지금 판)에서 옛 값을 가져와 그대로 둔다.
   */
  updateBuildDefinition(project: string, def: AzBuildDefinition) {
    const q = new URLSearchParams({ secretsSourceDefinitionId: String(def.id), secretsSourceDefinitionRevision: String(def.revision) });
    return this.req<AzBuildDefinition>("PUT", `/${enc(project)}/_apis/build/definitions/${def.id}?${q}`, def);
  }

  /** 브랜치의 파일 글 (없으면 null) */
  async fileAt(project: string, repoId: string, path: string, branch: string): Promise<string | null> {
    try {
      const q = new URLSearchParams({ path: `/${path}`, "versionDescriptor.version": branch, "versionDescriptor.versionType": "branch", includeContent: "true" });
      return (await this.req<{ content?: string }>("GET", `${this.r(project, repoId)}/items?${q}`)).content ?? "";
    } catch (e) {
      if (e instanceof AzureError && e.status === 404) return null;
      throw e;
    }
  }

  // ───────────── 서비스 훅 ─────────────

  /** 이 저장소의 이벤트를 우리 주소로 보내는 구독. 비밀은 헤더로 함께 보낸다 */
  createHook(projectId: string, repoId: string, eventType: string, url: string, secret: string) {
    return this.req<{ id: string }>("POST", "/_apis/hooks/subscriptions", {
      publisherId: "tfs",
      eventType,
      resourceVersion: "1.0",
      consumerId: "webHooks",
      consumerActionId: "httpRequest",
      publisherInputs: { projectId, repository: repoId },
      consumerInputs: { url, httpHeaders: `X-CP-Token: ${secret}` },
    });
  }

  async deleteHook(id: string) {
    try {
      await this.req("DELETE", `/_apis/hooks/subscriptions/${enc(id)}`);
    } catch (e) {
      if (!(e instanceof AzureError && e.status === 404)) throw e;
    }
  }
}
