/**
 * GitHub App API 클라이언트.
 * - App JWT(RS256, 9분)로 설치 토큰을 받고, 설치 토큰으로 저장소 API를 부른다.
 * - 설치 토큰은 필요한 권한·저장소로 좁혀서 받고, 만료 5분 전까지 재사용한다.
 */
import { HostError } from "../repo/errors.js";
import { createHmac, createSign, timingSafeEqual } from "node:crypto";
import type { GithubAppConfig } from "./config.js";

/** Control Plane 이 만드는 보호 규칙 이름 (다시 연결해도 이 이름으로 찾아 하나만 둔다) */
export const OUR_RULESET = "control-plane: 기본 브랜치 보호";

export class GithubError extends HostError {
  constructor(status: number, message: string) {
    super(status, message, "GitHub");
  }
}

const b64url = (v: string | Buffer) => Buffer.from(v).toString("base64url");

export function appJwt(cfg: GithubAppConfig, now = Date.now()): string {
  const iat = Math.floor(now / 1000) - 60; // 시계 오차 대비
  const header = b64url(JSON.stringify({ alg: "RS256", typ: "JWT" }));
  const payload = b64url(JSON.stringify({ iat, exp: iat + 540, iss: cfg.appId }));
  const sig = createSign("RSA-SHA256").update(`${header}.${payload}`).sign(cfg.privateKey);
  return `${header}.${payload}.${b64url(sig)}`;
}

/** X-Hub-Signature-256 검증 (상수 시간 비교) */
export function verifyWebhookSignature(secret: string, raw: Buffer, header: string | undefined): boolean {
  if (!header?.startsWith("sha256=")) return false;
  const expected = Buffer.from(`sha256=${createHmac("sha256", secret).update(raw).digest("hex")}`);
  const got = Buffer.from(header);
  return got.length === expected.length && timingSafeEqual(got, expected);
}

export interface Repo {
  id: number;
  full_name: string;
  default_branch: string;
  private: boolean;
}

type Perms = Record<string, "read" | "write">;

/** 브랜치 이름의 / 는 그대로 두고 나머지만 주소용으로 바꾼다 */
const refPath = (r: string) => r.split("/").map(encodeURIComponent).join("/");

/** GitHub 저장소 기본 역할 번호: admin = 5 (maintain 2, write 4) */
export const ADMIN_ROLE_ID = 5;
/** GitHub Actions(GITHUB_TOKEN 으로 도는 워크플로) 의 App 번호 */
export const ACTIONS_APP_ID = 15368;

export interface RulesetInfo {
  id: number;
  enforcement: string;
  rules?: { type: string; parameters?: Record<string, unknown> }[];
  bypass_actors?: { actor_id: number | null; actor_type: string; bypass_mode?: string }[];
}

export class GithubAppClient {
  private cache = new Map<string, { token: string; expiresAt: number }>();

  constructor(readonly cfg: GithubAppConfig) {}

  private async req<T>(method: string, path: string, auth: string, body?: unknown): Promise<T> {
    const res = await fetch(`${this.cfg.apiBase}${path}`, {
      method,
      headers: {
        authorization: `Bearer ${auth}`,
        accept: "application/vnd.github+json",
        "x-github-api-version": "2022-11-28",
        "user-agent": "control-plane",
        ...(body !== undefined ? { "content-type": "application/json" } : {}),
      },
      body: body !== undefined ? JSON.stringify(body) : undefined,
    });
    const json = (await res.json().catch(() => ({}))) as T & { message?: string };
    if (!res.ok) throw new GithubError(res.status, json.message ?? `GitHub API 오류 (${res.status})`);
    return json;
  }

  async installation(id: number) {
    return this.req<{ id: number; account: { login: string } }>("GET", `/app/installations/${id}`, appJwt(this.cfg));
  }

  /** 설치 토큰. permissions·repositoryIds로 범위를 좁힌다. */
  async installationToken(id: number, opts: { permissions?: Perms; repositoryIds?: number[] } = {}) {
    const key = JSON.stringify([id, opts]);
    const hit = this.cache.get(key);
    if (hit && hit.expiresAt - Date.now() > 5 * 60_000) return hit;
    const r = await this.req<{ token: string; expires_at: string }>("POST", `/app/installations/${id}/access_tokens`, appJwt(this.cfg), {
      ...(opts.repositoryIds ? { repository_ids: opts.repositoryIds } : {}),
      ...(opts.permissions ? { permissions: opts.permissions } : {}),
    });
    const v = { token: r.token, expiresAt: Date.parse(r.expires_at) };
    this.cache.set(key, v);
    return v;
  }

  async repos(installationId: number): Promise<Repo[]> {
    const { token } = await this.installationToken(installationId, { permissions: { metadata: "read" } });
    const r = await this.req<{ repositories: Repo[] }>("GET", "/installation/repositories?per_page=100", token);
    return r.repositories;
  }

  async branchSha(installationId: number, repoId: number, fullName: string, branch: string): Promise<string> {
    const { token } = await this.installationToken(installationId, { repositoryIds: [repoId], permissions: { contents: "read" } });
    const r = await this.req<{ object: { sha: string } }>("GET", `/repos/${fullName}/git/ref/heads/${encodeURIComponent(branch)}`, token);
    return r.object.sha;
  }

  /** 브랜치를 만든다. 이미 있으면 그대로 둔다(created: false). */
  async createBranch(installationId: number, repoId: number, fullName: string, name: string, sha: string) {
    const { token } = await this.installationToken(installationId, { repositoryIds: [repoId], permissions: { contents: "write" } });
    try {
      await this.req("POST", `/repos/${fullName}/git/refs`, token, { ref: `refs/heads/${name}`, sha });
      return { created: true };
    } catch (e) {
      if (e instanceof GithubError && e.status === 422 && /already exists/i.test(e.message)) return { created: false };
      throw e;
    }
  }

  async ruleset(installationId: number, repoId: number, fullName: string, id: number) {
    const { token } = await this.installationToken(installationId, { repositoryIds: [repoId], permissions: { administration: "read" } });
    return this.req<RulesetInfo>("GET", `/repos/${fullName}/rulesets/${id}`, token);
  }

  /** 저장소에 걸린 규칙 목록 (조직 규칙 포함). 이름·대상·적용 여부만 */
  async rulesets(installationId: number, repoId: number, fullName: string) {
    const { token } = await this.installationToken(installationId, { repositoryIds: [repoId], permissions: { administration: "read" } });
    return this.req<{ id: number; name: string; target?: string; enforcement: string; source_type?: string }[]>("GET", `/repos/${fullName}/rulesets?per_page=100`, token);
  }

  /** 예전 방식의 브랜치 보호가 그 브랜치에 있는지 (없으면 GitHub 이 404 "Branch not protected") */
  async hasClassicProtection(installationId: number, repoId: number, fullName: string, branch: string): Promise<boolean> {
    const { token } = await this.installationToken(installationId, { repositoryIds: [repoId], permissions: { administration: "read" } });
    try {
      await this.req("GET", `/repos/${fullName}/branches/${encodeURIComponent(branch)}/protection`, token);
      return true;
    } catch (e) {
      if (e instanceof GithubError && e.status === 404) return false;
      throw e;
    }
  }

  /**
   * 기본 브랜치 보호 규칙을 만들거나(id 없음) 고친다(id 있음).
   * 기본 브랜치는 PR 을 거쳐야 바뀌고(승인 수는 고를 수 있다), 강제 푸시와 삭제는 막는다.
   * bypass: 규칙을 건너뛸 수 있는 쪽. 기존 저장소의 배포·릴리스 봇이 main 에 직접 push 하면 여기에 넣어야 막히지 않는다.
   */
  async saveDefaultBranchRuleset(installationId: number, repoId: number, fullName: string, p: { approvals: number; bypass: { admins: boolean; actions: boolean; deployKeys: boolean }; userIds: number[] }, id?: number) {
    const { token } = await this.installationToken(installationId, { repositoryIds: [repoId], permissions: { administration: "write" } });
    const bypass_actors = [
      ...(p.bypass.admins ? [{ actor_id: ADMIN_ROLE_ID, actor_type: "RepositoryRole", bypass_mode: "always" }] : []),
      ...(p.bypass.actions ? [{ actor_id: ACTIONS_APP_ID, actor_type: "Integration", bypass_mode: "always" }] : []),
      ...(p.bypass.deployKeys ? [{ actor_id: null, actor_type: "DeployKey", bypass_mode: "always" }] : []),
      ...p.userIds.map((u) => ({ actor_id: u, actor_type: "User", bypass_mode: "always" })),
    ];
    const body = {
      name: OUR_RULESET,
      target: "branch",
      enforcement: "active",
      bypass_actors,
      conditions: { ref_name: { include: ["~DEFAULT_BRANCH"], exclude: [] } },
      rules: [
        {
          type: "pull_request",
          parameters: {
            required_approving_review_count: p.approvals,
            dismiss_stale_reviews_on_push: true,
            require_code_owner_review: false,
            require_last_push_approval: false,
            required_review_thread_resolution: false,
          },
        },
        { type: "non_fast_forward" },
        { type: "deletion" },
      ],
    };
    return id === undefined
      ? this.req<{ id: number }>("POST", `/repos/${fullName}/rulesets`, token, body)
      : this.req<{ id: number }>("PUT", `/repos/${fullName}/rulesets/${id}`, token, body);
  }

  /** 저장소 번호로 지금 이름·기본 브랜치 (이름이 바뀌어도 번호는 그대로) */
  /** 열린 이슈 (PR 은 뺀다, 최근 것부터 최대 max 개). 설치에 Issues 읽기 권한이 있어야 한다 */
  async openIssues(installationId: number, repoId: number, fullName: string, max = 300) {
    type GhIssue = { number: number; title: string; body: string | null; html_url: string; labels: ({ name?: string } | string)[]; assignees?: { login: string }[]; pull_request?: unknown };
    const token = await this.scoped(installationId, repoId, { issues: "read", metadata: "read" });
    const out: GhIssue[] = [];
    for (let page = 1; page <= 10 && out.length < max; page++) {
      const items = await this.req<GhIssue[]>("GET", `/repos/${fullName}/issues?state=open&sort=created&direction=desc&per_page=100&page=${page}`, token);
      out.push(...items.filter((i) => !i.pull_request));
      if (items.length < 100) break;
    }
    return out.slice(0, max);
  }

  async repoById(installationId: number, repoId: number) {
    const { token } = await this.installationToken(installationId, { repositoryIds: [repoId], permissions: { metadata: "read" } });
    return this.req<{ id: number; full_name: string; default_branch: string }>("GET", `/repositories/${repoId}`, token);
  }

  /** GitHub 아이디 → 번호 (보호 규칙 예외에 사람을 넣을 때) */
  async userByLogin(installationId: number, login: string) {
    const { token } = await this.installationToken(installationId, { permissions: { metadata: "read" } });
    return this.req<{ id: number; login: string }>("GET", `/users/${encodeURIComponent(login)}`, token);
  }

  async userById(installationId: number, id: number) {
    const { token } = await this.installationToken(installationId, { permissions: { metadata: "read" } });
    return this.req<{ id: number; login: string }>("GET", `/user/${id}`, token);
  }

  // ───── Git Data API: 서버에서 직접 커밋을 만든다 (저장소를 내려받지 않는다) ─────

  /** 읽기 전용 토큰은 잠깐 재사용한다 (화면 하나가 비교 여러 번을 할 때 토큰 발급 왕복을 줄인다). 쓰기 토큰은 매번 새로 */
  private readTokens = new Map<string, { token: Promise<string>; until: number }>();

  private async repoToken(installationId: number, repoId: number, write: boolean) {
    const issue = async () =>
      (await this.installationToken(installationId, { repositoryIds: [repoId], permissions: { contents: write ? "write" : "read" } })).token;
    if (write) return issue();
    const key = `${installationId}:${repoId}`;
    const hit = this.readTokens.get(key);
    if (hit && hit.until > Date.now()) return hit.token;
    const token = issue();
    this.readTokens.set(key, { token, until: Date.now() + 5 * 60_000 });
    token.catch(() => this.readTokens.delete(key));
    return token;
  }

  /**
   * 커밋의 파일 목록 (경로 → blob sha, 경로 → 모드).
   * 큰 저장소는 GitHub 이 한 번에 주는 목록을 잘라서(truncated) 준다. 그때는 need 에 적힌 파일과 폴더만
   * 폴더를 한 단계씩 따라 내려가 읽는다 (need 가 없으면 읽을 수 없다고 알린다).
   * need.paths: 이 파일들, need.dirs: 이 폴더 바로 아래 파일들
   */
  async treeOf(
    installationId: number,
    repoId: number,
    fullName: string,
    commitSha: string,
    need?: { paths?: Iterable<string>; dirs?: Iterable<string> },
  ): Promise<{ tree: string; files: Map<string, string>; modes: Map<string, string>; partial: boolean; dirs: Set<string> }> {
    type Entry = { path: string; type: string; sha: string; mode: string };
    const token = await this.repoToken(installationId, repoId, false);
    const c = await this.req<{ tree: { sha: string } }>("GET", `/repos/${fullName}/git/commits/${commitSha}`, token);
    const t = await this.req<{ tree: Entry[]; truncated: boolean }>("GET", `/repos/${fullName}/git/trees/${c.tree.sha}?recursive=1`, token);
    if (!t.truncated) {
      const blobs = t.tree.filter((e) => e.type === "blob");
      return {
        tree: c.tree.sha,
        files: new Map(blobs.map((e) => [e.path, e.sha])),
        modes: new Map(blobs.map((e) => [e.path, e.mode])),
        partial: false,
        dirs: new Set(t.tree.filter((e) => e.type === "tree").map((e) => e.path)),
      };
    }
    if (!need) throw new GithubError(422, "저장소 파일이 너무 많아 한 번에 읽을 수 없습니다");
    // 폴더 하나씩 (같은 폴더는 한 번만 받는다)
    const dirs = new Map<string, Promise<Entry[]>>();
    const ls = (dir: string): Promise<Entry[]> => {
      let p = dirs.get(dir);
      if (!p) {
        p = (async () => {
          let sha: string | undefined = c.tree.sha;
          if (dir) {
            const cut = dir.lastIndexOf("/");
            const [parent, name] = cut < 0 ? ["", dir] : [dir.slice(0, cut), dir.slice(cut + 1)];
            sha = (await ls(parent)).find((e) => e.type === "tree" && e.path === name)?.sha;
          }
          return sha ? (await this.req<{ tree: Entry[] }>("GET", `/repos/${fullName}/git/trees/${sha}`, token)).tree : [];
        })();
        dirs.set(dir, p);
      }
      return p;
    };
    const files = new Map<string, string>();
    const modes = new Map<string, string>();
    const seenDirs = new Set<string>();
    const put = (path: string, e: Entry) => {
      files.set(path, e.sha);
      modes.set(path, e.mode);
    };
    await Promise.all([
      ...[...(need.paths ?? [])].map(async (path) => {
        const cut = path.lastIndexOf("/");
        const e = (await ls(cut < 0 ? "" : path.slice(0, cut))).find((x) => x.type === "blob" && x.path === path.slice(cut + 1));
        if (e) put(path, e);
      }),
      ...[...(need.dirs ?? [])].map(async (dir) => {
        for (const e of await ls(dir)) {
          const full = dir ? `${dir}/${e.path}` : e.path;
          if (e.type === "blob") put(full, e);
          else if (e.type === "tree") seenDirs.add(full);
        }
      }),
    ]);
    return { tree: c.tree.sha, files, modes, partial: true, dirs: seenDirs };
  }

  async blob(installationId: number, repoId: number, fullName: string, blobSha: string): Promise<Buffer> {
    const token = await this.repoToken(installationId, repoId, false);
    const b = await this.req<{ content: string; encoding: string }>("GET", `/repos/${fullName}/git/blobs/${blobSha}`, token);
    return Buffer.from(b.content, b.encoding === "base64" ? "base64" : "utf8");
  }

  /**
   * baseSha 위에 파일 변경을 얹은 커밋을 만들고 브랜치를 그 커밋으로 옮긴다.
   * 브랜치가 baseSha에서 움직였으면 GitHub이 앞으로 감기가 아니라며 거부한다(덮어쓰지 않음).
   */
  async commitChanges(
    installationId: number,
    repoId: number,
    fullName: string,
    input: {
      branch: string;
      baseSha: string;
      baseTree: string;
      message: string;
      author: { name: string; email: string };
      /** mode: "100755" 면 실행 파일 (git 훅) */
      changes: { path: string; contentBase64: string | null; mode?: string }[];
    },
  ): Promise<string> {
    // 워크플로 파일을 바꾸려면 workflows 권한도 필요하다
    const token = input.changes.some((c) => c.path.startsWith(".github/workflows/"))
      ? await this.scoped(installationId, repoId, { contents: "write", workflows: "write" })
      : await this.repoToken(installationId, repoId, true);
    const tree: { path: string; mode: string; type: string; sha: string | null }[] = [];
    for (const c of input.changes) {
      if (c.contentBase64 === null) {
        tree.push({ path: c.path, mode: "100644", type: "blob", sha: null });
        continue;
      }
      const b = await this.req<{ sha: string }>("POST", `/repos/${fullName}/git/blobs`, token, {
        content: c.contentBase64,
        encoding: "base64",
      });
      tree.push({ path: c.path, mode: c.mode ?? "100644", type: "blob", sha: b.sha });
    }
    const t = await this.req<{ sha: string }>("POST", `/repos/${fullName}/git/trees`, token, { base_tree: input.baseTree, tree });
    const commit = await this.req<{ sha: string }>("POST", `/repos/${fullName}/git/commits`, token, {
      message: input.message,
      tree: t.sha,
      parents: [input.baseSha],
      author: { ...input.author, date: new Date().toISOString() },
    });
    await this.req("PATCH", `/repos/${fullName}/git/refs/heads/${input.branch}`, token, { sha: commit.sha, force: false });
    return commit.sha;
  }

  // ───────────── DB 파이프라인 원클릭 설치: 워크플로 PR · Actions 비밀 · 변수 ─────────────

  private async scoped(installationId: number, repoId: number, permissions: Perms) {
    return (await this.installationToken(installationId, { repositoryIds: [repoId], permissions })).token;
  }

  /** 파일이 있으면 내용(utf8)과 sha, 없으면 null */
  async fileAt(installationId: number, repoId: number, fullName: string, path: string, ref: string) {
    const token = await this.scoped(installationId, repoId, { contents: "read" });
    try {
      const r = await this.req<{ sha: string; content?: string }>("GET", `/repos/${fullName}/contents/${refPath(path)}?ref=${encodeURIComponent(ref)}`, token);
      return { sha: r.sha, text: Buffer.from(r.content ?? "", "base64").toString("utf8") };
    } catch (e) {
      if (e instanceof GithubError && e.status === 404) return null;
      throw e;
    }
  }

  /** 브랜치에 파일 하나를 쓴다 (워크플로 파일은 workflows 권한도 필요) */
  async putFile(installationId: number, repoId: number, fullName: string, input: { path: string; branch: string; message: string; text: string; sha?: string }) {
    const perms: Perms = input.path.startsWith(".github/workflows/") ? { contents: "write", workflows: "write" } : { contents: "write" };
    const token = await this.scoped(installationId, repoId, perms);
    return this.req<{ commit: { sha: string } }>("PUT", `/repos/${fullName}/contents/${refPath(input.path)}`, token, {
      message: input.message,
      branch: input.branch,
      content: Buffer.from(input.text, "utf8").toString("base64"),
      ...(input.sha ? { sha: input.sha } : {}),
    });
  }

  /** 열린 PR이 있으면 그것, 없으면 새로 */
  async openPull(installationId: number, repoId: number, fullName: string, input: { head: string; base: string; title: string; body: string }) {
    const token = await this.scoped(installationId, repoId, { pull_requests: "write" });
    const owner = fullName.split("/")[0]!;
    const open = await this.req<{ number: number; html_url: string }[]>(
      "GET",
      `/repos/${fullName}/pulls?state=open&head=${encodeURIComponent(`${owner}:${input.head}`)}&base=${encodeURIComponent(input.base)}`,
      token,
    );
    if (open[0]) return { number: open[0].number, url: open[0].html_url, created: false };
    const r = await this.req<{ number: number; html_url: string }>("POST", `/repos/${fullName}/pulls`, token, input);
    return { number: r.number, url: r.html_url, created: true };
  }

  async findPull(installationId: number, repoId: number, fullName: string, head: string, base: string) {
    const token = await this.scoped(installationId, repoId, { pull_requests: "read" });
    const owner = fullName.split("/")[0]!;
    const open = await this.req<{ number: number; html_url: string }[]>(
      "GET",
      `/repos/${fullName}/pulls?state=open&head=${encodeURIComponent(`${owner}:${head}`)}&base=${encodeURIComponent(base)}`,
      token,
    );
    return open[0] ? { number: open[0].number, url: open[0].html_url } : null;
  }

  /** 이 브랜치에서 연 PR 들 (닫힌 것 포함, 최근 것부터). 웹훅이 오지 않는 설치에서 상태를 맞출 때 */
  async pullsForBranch(installationId: number, repoId: number, fullName: string, branch: string) {
    const token = await this.scoped(installationId, repoId, { pull_requests: "read" });
    const owner = fullName.split("/")[0]!;
    const list = await this.req<
      { number: number; html_url: string; title: string; state: "open" | "closed"; draft?: boolean; merged_at: string | null; merge_commit_sha?: string | null; created_at: string }[]
    >("GET", `/repos/${fullName}/pulls?state=all&sort=created&direction=desc&per_page=10&head=${encodeURIComponent(`${owner}:${branch}`)}`, token);
    return [...list].sort((a, b) => b.number - a.number);
  }

  async secretNames(installationId: number, repoId: number, fullName: string): Promise<string[]> {
    const token = await this.scoped(installationId, repoId, { secrets: "read" });
    const r = await this.req<{ secrets: { name: string }[] }>("GET", `/repos/${fullName}/actions/secrets?per_page=100`, token);
    return r.secrets.map((x) => x.name);
  }

  /** Actions 비밀: 저장소 공개 키로 봉인(sealed box)해서 보낸다. 값은 GitHub도 우리도 다시 읽을 수 없다 */
  async putSecret(installationId: number, repoId: number, fullName: string, name: string, value: string) {
    const token = await this.scoped(installationId, repoId, { secrets: "write" });
    const key = await this.req<{ key_id: string; key: string }>("GET", `/repos/${fullName}/actions/secrets/public-key`, token);
    const sodium = (await import("libsodium-wrappers")).default;
    await sodium.ready;
    const sealed = sodium.crypto_box_seal(sodium.from_string(value), sodium.from_base64(key.key, sodium.base64_variants.ORIGINAL));
    await this.req("PUT", `/repos/${fullName}/actions/secrets/${encodeURIComponent(name)}`, token, {
      encrypted_value: sodium.to_base64(sealed, sodium.base64_variants.ORIGINAL),
      key_id: key.key_id,
    });
  }

  async variables(installationId: number, repoId: number, fullName: string): Promise<Record<string, string>> {
    const token = await this.scoped(installationId, repoId, { actions_variables: "read" });
    const r = await this.req<{ variables: { name: string; value: string }[] }>("GET", `/repos/${fullName}/actions/variables?per_page=30`, token);
    return Object.fromEntries(r.variables.map((v) => [v.name, v.value]));
  }

  async putVariable(installationId: number, repoId: number, fullName: string, name: string, value: string) {
    const token = await this.scoped(installationId, repoId, { actions_variables: "write" });
    try {
      await this.req("PATCH", `/repos/${fullName}/actions/variables/${encodeURIComponent(name)}`, token, { name, value });
    } catch (e) {
      if (!(e instanceof GithubError) || e.status !== 404) throw e;
      await this.req("POST", `/repos/${fullName}/actions/variables`, token, { name, value });
    }
  }

  async deleteVariable(installationId: number, repoId: number, fullName: string, name: string) {
    const token = await this.scoped(installationId, repoId, { actions_variables: "write" });
    try {
      await this.req("DELETE", `/repos/${fullName}/actions/variables/${encodeURIComponent(name)}`, token);
    } catch (e) {
      if (!(e instanceof GithubError) || e.status !== 404) throw e;
    }
  }

  // ───────────── 배포 승인 (사용자 지정 배포 보호 규칙) ─────────────

  /** 환경을 만든다 (있으면 그대로) */
  async ensureEnvironment(installationId: number, repoId: number, fullName: string, env: string) {
    const { token } = await this.installationToken(installationId, { repositoryIds: [repoId], permissions: { administration: "write" } });
    return this.req<{ id: number; name: string }>("PUT", `/repos/${fullName}/environments/${encodeURIComponent(env)}`, token, {});
  }

  /** 이 환경에 걸린 사용자 지정 보호 규칙(앱) */
  async protectionRules(installationId: number, repoId: number, fullName: string, env: string) {
    const { token } = await this.installationToken(installationId, { repositoryIds: [repoId], permissions: { administration: "read" } });
    const r = await this.req<{ custom_deployment_protection_rules: { id: number; enabled: boolean; app: { id: number } }[] }>(
      "GET",
      `/repos/${fullName}/environments/${encodeURIComponent(env)}/deployment_protection_rules`,
      token,
    );
    return r.custom_deployment_protection_rules;
  }

  /** 이 App을 환경의 배포 보호 규칙으로 건다: 그 환경으로 가는 배포는 우리가 승인해야 진행된다 */
  async addProtectionRule(installationId: number, repoId: number, fullName: string, env: string) {
    const { token } = await this.installationToken(installationId, { repositoryIds: [repoId], permissions: { administration: "write" } });
    return this.req<{ id: number }>("POST", `/repos/${fullName}/environments/${encodeURIComponent(env)}/deployment_protection_rules`, token, {
      integration_id: Number(this.cfg.appId),
    });
  }

  /**
   * 배포 승인·거절을 GitHub에 알린다. callbackUrl은 웹훅에 온 deployment_callback_url.
   * 토큰이 다른 곳으로 새지 않도록 이 저장소의 GitHub API 주소만 받는다.
   */
  async reviewDeployment(
    installationId: number,
    repoId: number,
    fullName: string,
    callbackUrl: string,
    input: { environment: string; state: "approved" | "rejected"; comment: string },
  ) {
    const base = new URL(this.cfg.apiBase);
    const u = new URL(callbackUrl);
    const root = base.pathname.replace(/\/$/, "");
    const prefix = `${root}/repos/${fullName}/actions/runs/`.toLowerCase();
    const rest = u.pathname.toLowerCase().startsWith(prefix) ? u.pathname.slice(prefix.length) : "";
    if (u.origin !== base.origin || u.search || !/^\d+\/deployment_protection_rule$/.test(rest)) {
      throw new GithubError(400, "알 수 없는 승인 주소입니다");
    }
    const { token } = await this.installationToken(installationId, { repositoryIds: [repoId], permissions: { deployments: "write" } });
    await this.req<unknown>("POST", u.pathname.slice(root.length), token, {
      environment_name: input.environment,
      state: input.state,
      comment: input.comment,
    });
  }

  /** base...head 비교: head에만 있는 커밋 수, base에만 있는 커밋 수, 갈라진 뒤 head에서 바뀐 파일 */
  // ───── 배포 대상 "GitHub Actions": 배포 워크플로의 실행을 배포로 본다 (App 권한 actions: read) ─────

  async workflows(installationId: number, repoId: number, fullName: string) {
    const token = await this.scoped(installationId, repoId, { actions: "read" });
    const r = await this.req<{ workflows: { id: number; name: string; path: string; state: string }[] }>("GET", `/repos/${fullName}/actions/workflows?per_page=100`, token);
    return r.workflows;
  }

  async workflowRuns(installationId: number, repoId: number, fullName: string, workflow: string, branch: string | null) {
    const token = await this.scoped(installationId, repoId, { actions: "read" });
    const q = new URLSearchParams({ per_page: "20", exclude_pull_requests: "true" });
    if (branch) q.set("branch", branch);
    const r = await this.req<{
      workflow_runs: { id: number; status: string; conclusion: string | null; head_sha: string; head_branch: string | null; html_url: string; created_at: string; run_started_at?: string }[];
    }>("GET", `/repos/${fullName}/actions/workflows/${encodeURIComponent(workflow)}/runs?${q}`, token);
    return r.workflow_runs;
  }

  async compare(installationId: number, repoId: number, fullName: string, base: string, head: string) {
    const token = await this.repoToken(installationId, repoId, false);
    const r = await this.req<{ ahead_by: number; behind_by: number; files?: { filename: string; previous_filename?: string }[] }>(
      "GET",
      `/repos/${fullName}/compare/${refPath(base)}...${refPath(head)}`,
      token,
    );
    const files = (r.files ?? []).flatMap((f) => (f.previous_filename ? [f.filename, f.previous_filename] : [f.filename]));
    return { aheadBy: r.ahead_by, behindBy: r.behind_by, files };
  }

  /**
   * head 브랜치를 base 브랜치에 합친다 (GitHub merges API, 합치기 커밋을 만든다).
   * 이미 들어 있으면 upToDate, 같은 파일을 서로 다르게 고쳤으면 conflict.
   */
  async merge(
    installationId: number,
    repoId: number,
    fullName: string,
    input: { base: string; head: string; message: string },
  ): Promise<{ result: "merged"; sha: string } | { result: "upToDate" } | { result: "conflict" }> {
    const token = await this.repoToken(installationId, repoId, true);
    try {
      const r = await this.req<{ sha: string } | undefined>("POST", `/repos/${fullName}/merges`, token, {
        base: input.base,
        head: input.head,
        commit_message: input.message,
      });
      return r?.sha ? { result: "merged", sha: r.sha } : { result: "upToDate" };
    } catch (e) {
      if (e instanceof GithubError && e.status === 409) return { result: "conflict" };
      throw e;
    }
  }

  /** 설치 화면(또는 App 사용자 인증)에서 돌아올 때 받은 사용자 code → 그 사용자가 접근할 수 있는 설치 목록 */
  async userInstallations(code: string): Promise<{ id: number; account: string }[]> {
    const res = await fetch(`${this.cfg.webBase}/login/oauth/access_token`, {
      method: "POST",
      headers: { accept: "application/json", "content-type": "application/json" },
      body: JSON.stringify({ client_id: this.cfg.clientId, client_secret: this.cfg.clientSecret, code }),
    });
    const j = (await res.json().catch(() => ({}))) as { access_token?: string; error_description?: string };
    if (!j.access_token) throw new GithubError(400, `GitHub 사용자 확인 실패: ${j.error_description ?? res.status}`);
    const r = await this.req<{ installations: { id: number; account: { login: string } }[] }>("GET", "/user/installations", j.access_token);
    return r.installations.map((i) => ({ id: i.id, account: i.account.login }));
  }

  async userInstallationIds(code: string): Promise<number[]> {
    return (await this.userInstallations(code)).map((i) => i.id);
  }

  /** 이미 설치된 App을 가져올 때: App의 사용자 인증 화면. 끝나면 App의 Callback URL(/github/setup)로 code·state가 온다 */
  authorizeUrl(state: string): string {
    const u = new URL(`${this.cfg.webBase}/login/oauth/authorize`);
    u.searchParams.set("client_id", this.cfg.clientId);
    u.searchParams.set("state", state);
    return u.toString();
  }
}
