/**
 * Bitbucket Cloud REST 2.0 클라이언트 (bitbucket.org). Bitbucket Data Center(사내 설치판)는 API 가 달라 다루지 않는다.
 * 팀장이 넣은 토큰으로 부른다. 토큰은 DB 에 봉인해 두고 쓸 때만 연다.
 *  - 저장소·프로젝트·워크스페이스 액세스 토큰: Bearer
 *  - Atlassian API 토큰: Basic (Atlassian 이메일:토큰). 앱 비밀번호는 Bitbucket 이 없애는 중이라 받지 않는다.
 * 필요한 권한: 저장소 읽기·쓰기, PR 쓰기, 웹훅, (보호) 저장소 관리, (DB 파이프라인) Pipelines 변수·쓰기.
 */
import { HostError } from "./errors.js";

export class BitbucketError extends HostError {
  constructor(status: number, message: string) {
    super(status, message, "Bitbucket");
  }
}

const enc = encodeURIComponent;
const SHA = /^[0-9a-f]{40}$/i;
/** 경로의 각 조각만 인코딩한다 (/ 는 그대로) */
const encPath = (p: string) => p.split("/").map(enc).join("/");

/** API 주소. 시험은 가짜 서버로 바꾼다 */
export function bitbucketApi(env: NodeJS.ProcessEnv = process.env) {
  return (env.BITBUCKET_API_URL ?? "https://api.bitbucket.org/2.0").replace(/\/+$/, "");
}

/** 저장소 칸: "워크스페이스/저장소" 또는 저장소 주소(https://bitbucket.org/워크스페이스/저장소, …/src/main 같은 꼬리·.git 은 버린다) */
export function bbRepoRef(raw: string): { workspace: string; slug: string } {
  let v = raw.trim();
  const m = /^(?:https?:\/\/)?(?:[^@/]+@)?bitbucket\.org[/:](.+)$/i.exec(v);
  if (m) v = m[1]!;
  else if (/^[a-z]+:\/\//i.test(v)) throw new BitbucketError(400, "Bitbucket Cloud(bitbucket.org) 저장소 주소만 받습니다");
  v = v.replace(/[?#].*$/, "").replace(/^\/+|\/+$/g, "");
  const [workspace, slugRaw] = v.split("/");
  const slug = slugRaw?.replace(/\.git$/, "");
  if (!workspace || !slug || !/^[A-Za-z0-9_.-]+$/.test(workspace) || !/^[A-Za-z0-9_.-]+$/.test(slug)) {
    throw new BitbucketError(400, "저장소는 워크스페이스/저장소 또는 bitbucket.org 저장소 주소로 넣으세요");
  }
  return { workspace, slug: slug.toLowerCase() };
}

export interface BbRepo {
  uuid: string;
  full_name: string;
  name: string;
  slug?: string;
  mainbranch?: { name: string } | null;
  links: { html: { href: string }; clone?: { name: string; href: string }[] };
}
export interface BbPull {
  id: number;
  title: string;
  state: "OPEN" | "MERGED" | "DECLINED" | "SUPERSEDED";
  draft?: boolean;
  source: { branch: { name: string } };
  destination: { branch: { name: string } };
  merge_commit?: { hash: string } | null;
  links?: { html?: { href: string } };
  created_on: string;
}
export interface BbRestriction {
  id: number;
  kind: string;
  branch_match_kind: string;
  pattern?: string;
  value?: number | null;
  users?: unknown[];
  groups?: unknown[];
}
export interface BbVariable {
  uuid: string;
  key: string;
  value?: string;
  secured: boolean;
}
export interface BbSchedule {
  uuid: string;
  enabled: boolean;
  cron_pattern: string;
  target: { ref_name?: string; selector?: { type?: string; pattern?: string } };
}

export class BitbucketClient {
  constructor(
    private readonly token: string,
    /** 있으면 Atlassian API 토큰(Basic), 없으면 액세스 토큰(Bearer) */
    private readonly email: string | null = null,
    private readonly api = bitbucketApi(),
  ) {}

  private auth() {
    return this.email ? `Basic ${Buffer.from(`${this.email}:${this.token}`).toString("base64")}` : `Bearer ${this.token}`;
  }

  private async raw(method: string, path: string, init: { json?: unknown; body?: BodyInit; type?: string; accept?: string } = {}): Promise<Response> {
    const url = /^https?:\/\//.test(path) ? path : `${this.api}${path}`;
    let res: Response;
    try {
      res = await fetch(url, {
        method,
        headers: {
          authorization: this.auth(),
          accept: init.accept ?? "application/json",
          "user-agent": "control-plane",
          ...(init.json !== undefined ? { "content-type": "application/json" } : init.type ? { "content-type": init.type } : {}),
        },
        body: init.json !== undefined ? JSON.stringify(init.json) : init.body,
        // LFS 파일은 다른 주소로 돌려보낸다 (다른 주소로 갈 때 fetch 는 authorization 을 떼고 보낸다)
        redirect: "follow",
      });
    } catch (e) {
      throw new BitbucketError(502, `Bitbucket 에 닿지 않습니다: ${(e as Error).message}`);
    }
    if (!res.ok) {
      const j = (await res.json().catch(() => ({}))) as { error?: { message?: string; detail?: unknown } };
      const msg = j.error?.message ? `${j.error.message}${typeof j.error.detail === "string" ? ` (${j.error.detail})` : ""}` : `Bitbucket API 오류 (${res.status})`;
      throw new BitbucketError(res.status, msg);
    }
    return res;
  }

  private async req<T>(method: string, path: string, json?: unknown): Promise<T> {
    const res = await this.raw(method, path, { json });
    if (res.status === 204) return undefined as T;
    return (await res.json().catch(() => ({}))) as T;
  }

  /** 쪽을 넘기며 다 모은다 (next 주소를 따라간다) */
  private async all<T>(path: string, limit = 5000): Promise<T[]> {
    const out: T[] = [];
    let next: string | undefined = path;
    while (next && out.length < limit) {
      const page: { values: T[]; next?: string } = await this.req("GET", next);
      out.push(...page.values);
      next = page.next;
    }
    return out;
  }

  private r(ws: string, slug: string) {
    return `/repositories/${enc(ws)}/${enc(slug)}`;
  }

  repository(ws: string, slug: string) {
    return this.req<BbRepo>("GET", this.r(ws, slug));
  }

  async branchSha(ws: string, slug: string, branch: string) {
    if (SHA.test(branch)) return branch;
    return (await this.req<{ target: { hash: string } }>("GET", `${this.r(ws, slug)}/refs/branches/${enc(branch)}`)).target.hash;
  }

  async createBranch(ws: string, slug: string, name: string, sha: string) {
    try {
      await this.branchSha(ws, slug, name);
      return { created: false };
    } catch (e) {
      if (!(e instanceof BitbucketError && e.status === 404)) throw e;
    }
    await this.req("POST", `${this.r(ws, slug)}/refs/branches`, { name, target: { hash: sha } });
    return { created: true };
  }

  /** 짧은 해시·브랜치 이름을 40자 커밋 해시로 */
  async commitSha(ws: string, slug: string, rev: string) {
    if (SHA.test(rev)) return rev;
    return (await this.req<{ hash: string }>("GET", `${this.r(ws, slug)}/commit/${enc(rev)}`)).hash;
  }

  /**
   * 커밋의 파일 목록. Bitbucket 은 파일마다 blob sha 를 주지 않아 "커밋:경로" 를 blob 자리에 둔다 (blob() 이 그것으로 받는다).
   * 한 번에 깊게 받다가 너무 크면(555) 폴더마다 나눠 받는다.
   */
  async treeOf(ws: string, slug: string, sha: string) {
    const files = new Map<string, string>();
    const modes = new Map<string, string>();
    const dirs = new Set<string>();
    type Item = { type: "commit_file" | "commit_directory"; path: string; attributes?: string[] };
    const take = (it: Item) => {
      if (it.type === "commit_directory") return dirs.add(it.path);
      const a = it.attributes ?? [];
      if (a.includes("subrepository")) return;
      files.set(it.path, `${sha}:${it.path}`);
      modes.set(it.path, a.includes("link") ? "120000" : a.includes("executable") ? "100755" : "100644");
    };
    try {
      for (const it of await this.all<Item>(`${this.r(ws, slug)}/src/${sha}/?max_depth=50&pagelen=100`, 100_000)) take(it);
    } catch (e) {
      if (!(e instanceof BitbucketError && e.status === 555)) throw e;
      files.clear();
      modes.clear();
      dirs.clear();
      const queue = [""];
      while (queue.length) {
        const d = queue.shift()!;
        for (const it of await this.all<Item>(`${this.r(ws, slug)}/src/${sha}/${d ? `${encPath(d)}/` : ""}?pagelen=100`, 100_000)) {
          take(it);
          if (it.type === "commit_directory") queue.push(it.path);
        }
      }
    }
    return { tree: sha, files, modes, partial: false, dirs };
  }

  /** treeOf 가 준 "커밋:경로" 의 내용 */
  async blob(ws: string, slug: string, id: string) {
    const i = id.indexOf(":");
    const res = await this.raw("GET", `${this.r(ws, slug)}/src/${id.slice(0, i)}/${encPath(id.slice(i + 1))}`, { accept: "*/*" });
    return Buffer.from(await res.arrayBuffer());
  }

  /** 브랜치의 파일 글 (없으면 null) */
  async fileAt(ws: string, slug: string, path: string, branch: string): Promise<string | null> {
    try {
      const sha = await this.branchSha(ws, slug, branch);
      return (await this.blob(ws, slug, `${sha}:${path}`)).toString("utf8");
    } catch (e) {
      if (e instanceof BitbucketError && e.status === 404) return null;
      throw e;
    }
  }

  /**
   * baseSha 위에 바꾼 파일을 얹은 커밋 하나 (POST /src, multipart). 실행 권한·심볼릭 링크는 x-attributes 로.
   * parents 를 baseSha 로 주고, 그 전에 브랜치 머리가 baseSha 인지 본다 (움직였으면 422 "not a fast forward").
   */
  async commitChanges(
    ws: string,
    slug: string,
    input: {
      branch: string;
      baseSha: string;
      message: string;
      author: { name: string; email: string };
      changes: { path: string; contentBase64: string | null; mode?: string }[];
      existing: Map<string, string>;
    },
  ): Promise<string> {
    if ((await this.branchSha(ws, slug, input.branch)) !== input.baseSha) throw new BitbucketError(422, "Update is not a fast forward");
    const boundary = `----cp${Date.now().toString(36)}${Math.random().toString(36).slice(2)}`;
    const parts: Buffer[] = [];
    const field = (name: string, value: string) =>
      parts.push(Buffer.from(`--${boundary}\r\nContent-Disposition: form-data; name="${name}"\r\n\r\n${value}\r\n`, "utf8"));
    field("message", input.message);
    field("author", `${input.author.name.replace(/[<>\r\n]/g, "")} <${input.author.email.replace(/[<>\r\n]/g, "")}>`);
    field("branch", input.branch);
    field("parents", input.baseSha);
    for (const c of input.changes) {
      if (c.contentBase64 === null) {
        if (input.existing.has(c.path)) field("files", c.path);
        continue;
      }
      const mode = c.mode ?? input.existing.get(c.path) ?? "100644";
      const attr = mode === "120000" ? '; x-attributes:"link"' : mode === "100755" ? '; x-attributes:"executable"' : "";
      const name = c.path.replace(/"/g, "%22");
      const file = (c.path.split("/").pop() ?? c.path).replace(/"/g, "%22");
      parts.push(Buffer.from(`--${boundary}\r\nContent-Disposition: form-data; name="${name}"; filename="${file}"${attr}\r\nContent-Type: application/octet-stream\r\n\r\n`, "utf8"));
      parts.push(Buffer.from(c.contentBase64, "base64"));
      parts.push(Buffer.from("\r\n"));
    }
    parts.push(Buffer.from(`--${boundary}--\r\n`));
    let res: Response;
    try {
      res = await this.raw("POST", `${this.r(ws, slug)}/src`, { body: Buffer.concat(parts), type: `multipart/form-data; boundary=${boundary}` });
    } catch (e) {
      // 그 사이에 브랜치가 움직였다
      if (e instanceof BitbucketError && (e.status === 409 || (e.status === 400 && /parent|head|fast.?forward/i.test(e.message)))) throw new BitbucketError(422, "Update is not a fast forward");
      throw e;
    }
    // 새 커밋은 Location 의 끝에 있다. 없으면 브랜치 머리를 다시 읽는다
    const loc = /\/commit\/([0-9a-f]{40})/i.exec(res.headers.get("location") ?? "")?.[1];
    return loc ?? this.branchSha(ws, slug, input.branch);
  }

  private async count(ws: string, slug: string, include: string, exclude: string) {
    return (await this.all<unknown>(`${this.r(ws, slug)}/commits/${enc(include)}?exclude=${enc(exclude)}&pagelen=100`, 2000)).length;
  }

  /** base 에서 갈라진 뒤 head 에만 있는 커밋 수와 바뀐 파일, 그리고 base 에만 있는 커밋 수 */
  async compare(ws: string, slug: string, base: string, head: string) {
    const [b, h] = await Promise.all([this.commitSha(ws, slug, base), this.commitSha(ws, slug, head)]);
    const [aheadBy, behindBy, stat] = await Promise.all([
      this.count(ws, slug, h, b),
      this.count(ws, slug, b, h),
      // 앞 커밋이 바뀐 쪽, 뒤 커밋이 비교 기준 (git diff 와 반대 순서). topic=true 면 갈라진 지점과 비교
      this.all<{ old?: { path: string } | null; new?: { path: string } | null }>(`${this.r(ws, slug)}/diffstat/${h}..${b}?topic=true&pagelen=500`, 5000),
    ]);
    const files = new Set<string>();
    for (const s of stat) {
      if (s.new?.path) files.add(s.new.path);
      if (s.old?.path) files.add(s.old.path);
    }
    return { aheadBy, behindBy, files: [...files] };
  }

  // ───────────── PR ─────────────

  pullUrl(webUrl: string, id: number) {
    return `${webUrl}/pull-requests/${id}`;
  }

  /** 최근 것부터. state 를 안 주면 열린 것만 */
  async pulls(ws: string, slug: string, q: { source?: string; target?: string; all?: boolean }, top = 10) {
    const filters: string[] = [];
    if (q.source) filters.push(`source.branch.name="${q.source.replace(/"/g, '\\"')}"`);
    if (q.target) filters.push(`destination.branch.name="${q.target.replace(/"/g, '\\"')}"`);
    const p = new URLSearchParams({ pagelen: String(top), sort: "-id" });
    if (filters.length) p.set("q", filters.join(" AND "));
    const states = q.all ? ["OPEN", "MERGED", "DECLINED", "SUPERSEDED"] : ["OPEN"];
    const qs = `${p}&${states.map((s) => `state=${s}`).join("&")}`;
    const r = await this.req<{ values: BbPull[] }>("GET", `${this.r(ws, slug)}/pullrequests?${qs}`);
    return [...r.values].sort((a, b) => b.id - a.id);
  }

  async openPull(ws: string, slug: string, webUrl: string, input: { head: string; base: string; title: string; body: string }) {
    const [open] = await this.pulls(ws, slug, { source: input.head, target: input.base });
    if (open) return { number: open.id, url: this.pullUrl(webUrl, open.id), created: false };
    const r = await this.req<BbPull>("POST", `${this.r(ws, slug)}/pullrequests`, {
      title: input.title.slice(0, 255),
      description: input.body,
      source: { branch: { name: input.head } },
      destination: { branch: { name: input.base } },
    });
    return { number: r.id, url: this.pullUrl(webUrl, r.id), created: true };
  }

  // ───────────── 브랜치 제한 ─────────────

  async restrictions(ws: string, slug: string) {
    return this.all<BbRestriction>(`${this.r(ws, slug)}/branch-restrictions?pagelen=100`);
  }

  createRestriction(ws: string, slug: string, body: Omit<BbRestriction, "id">) {
    return this.req<BbRestriction>("POST", `${this.r(ws, slug)}/branch-restrictions`, body);
  }

  updateRestriction(ws: string, slug: string, id: number, body: Omit<BbRestriction, "id">) {
    return this.req<BbRestriction>("PUT", `${this.r(ws, slug)}/branch-restrictions/${id}`, body);
  }

  async deleteRestriction(ws: string, slug: string, id: number) {
    try {
      await this.req("DELETE", `${this.r(ws, slug)}/branch-restrictions/${id}`);
    } catch (e) {
      if (!(e instanceof BitbucketError && e.status === 404)) throw e;
    }
  }

  // ───────────── 웹훅 ─────────────

  createHook(ws: string, slug: string, url: string, secret: string, events: readonly string[]) {
    return this.req<{ uuid: string }>("POST", `${this.r(ws, slug)}/hooks`, { description: "Control Plane", url, active: true, secret, events });
  }

  async deleteHook(ws: string, slug: string, uuid: string) {
    try {
      await this.req("DELETE", `${this.r(ws, slug)}/hooks/${enc(uuid)}`);
    } catch (e) {
      if (!(e instanceof BitbucketError && e.status === 404)) throw e;
    }
  }

  // ───────────── Pipelines ─────────────

  variables(ws: string, slug: string) {
    return this.all<BbVariable>(`${this.r(ws, slug)}/pipelines_config/variables?pagelen=100`);
  }

  /** 같은 이름이 있으면 고치고 없으면 만든다 */
  async putVariable(ws: string, slug: string, key: string, value: string, secured = false) {
    const cur = (await this.variables(ws, slug)).find((v) => v.key === key);
    if (cur) return this.req<BbVariable>("PUT", `${this.r(ws, slug)}/pipelines_config/variables/${enc(cur.uuid)}`, { key, value, secured });
    return this.req<BbVariable>("POST", `${this.r(ws, slug)}/pipelines_config/variables`, { key, value, secured });
  }

  async deleteVariable(ws: string, slug: string, key: string) {
    const cur = (await this.variables(ws, slug)).find((v) => v.key === key);
    if (cur) await this.req("DELETE", `${this.r(ws, slug)}/pipelines_config/variables/${enc(cur.uuid)}`);
  }

  schedules(ws: string, slug: string) {
    return this.all<BbSchedule>(`${this.r(ws, slug)}/pipelines_config/schedules?pagelen=100`);
  }

  createSchedule(ws: string, slug: string, input: { branch: string; pipeline: string; cron: string }) {
    return this.req<BbSchedule>("POST", `${this.r(ws, slug)}/pipelines_config/schedules`, {
      type: "pipeline_schedule",
      enabled: true,
      cron_pattern: input.cron,
      target: { type: "pipeline_ref_target", ref_type: "branch", ref_name: input.branch, selector: { type: "custom", pattern: input.pipeline } },
    });
  }

  /** Pipelines 가 켜져 있는지 */
  async pipelinesEnabled(ws: string, slug: string) {
    return !!(await this.req<{ enabled?: boolean }>("GET", `${this.r(ws, slug)}/pipelines_config`)).enabled;
  }

  enablePipelines(ws: string, slug: string) {
    return this.req("PUT", `${this.r(ws, slug)}/pipelines_config`, { enabled: true });
  }
}
