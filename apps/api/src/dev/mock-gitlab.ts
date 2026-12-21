/**
 * 테스트·로컬 시연용 가짜 GitLab (REST v4 일부).
 * 프로젝트·브랜치·파일 목록(쪽 넘김)·blob·커밋(actions)·비교·MR·보호 브랜치·승인 규칙·웹훅·배포 토큰을 메모리에서 흉내 낸다.
 * - 토큰: glpat-maintainer (Maintainer), glpat-developer (Developer: 웹훅·보호·배포 토큰 403), 그 밖은 401
 * - 프로젝트: 42 team/shop (main), 43 team/empty (빈 저장소)
 * - /_mock/push: 개발자가 git push 한 것처럼 브랜치에 커밋을 올린다 · /_mock/merge: MR 을 머지한다
 * 직접 실행: MOCK_GITLAB_PORT=4996 tsx src/dev/mock-gitlab.ts
 */
import { createHash, randomBytes } from "node:crypto";
import { createServer, type IncomingMessage, type Server, type ServerResponse } from "node:http";
import { pathToFileURL } from "node:url";

export const GL_MAINTAINER = "glpat-maintainer";
export const GL_DEVELOPER = "glpat-developer";

type File = { blob: string; mode: string };
interface Mr {
  iid: number;
  source_branch: string;
  target_branch: string;
  title: string;
  description: string;
  state: "opened" | "closed" | "merged";
  draft: boolean;
  merge_commit_sha: string | null;
  created_at: string;
}
interface Project {
  id: number;
  path: string;
  branches: Record<string, string>;
  defaultBranch: string | null;
  mrs: Mr[];
  /** 이슈 (가져오기 시험용) */
  issues: { iid: number; title: string; description?: string | null; state: "opened" | "closed"; labels?: string[]; assignees?: { username: string; name: string }[] }[];
  protected: Record<string, { id: number; push: number; merge: number; allow_force_push: boolean }>;
  approvalRules: { id: number; name: string; approvals_required: number; protected_branch_ids: number[] }[];
  hooks: { id: number; url: string; token: string; push_events: boolean; merge_requests_events: boolean }[];
  deployTokens: { id: number; username: string; token: string; scopes: string[]; expires_at: string }[];
  variables: { key: string; value: string; masked: boolean; hidden: boolean; protected: boolean; raw: boolean }[];
  schedules: { id: number; description: string; ref: string; cron: string; cron_timezone: string; active: boolean; next_run_at: string; variables: { key: string; value: string }[] }[];
}
export interface MockGitlabState {
  projects: Project[];
  commits: Record<string, { files: Record<string, File>; parents: string[]; message: string; author?: { name: string; email: string } }>;
  blobs: Record<string, string>;
  /** Premium 흉내 (false 면 승인 규칙 API 가 403) */
  premium: boolean;
  /** 내 PC 주소로 가는 웹훅을 막는다 (실제 GitLab 의 기본값처럼) */
  rejectLocalHooks: boolean;
  /** 파일 목록 한 쪽 크기 (쪽 넘김 시험용으로 작게) */
  treePageSize: number;
  /** 받은 요청 (방법 경로) */
  log: string[];
  /** 예전 GitLab 처럼 가릴 수 있는 글자를 좁힌다 (Base64·@:.~ 만, 8자 이상) */
  strictMask: boolean;
}

export async function startMockGitlab(port = 0): Promise<{ url: string; close: () => Promise<void>; server: Server; state: MockGitlabState }> {
  const sha = () => randomBytes(20).toString("hex");
  const blobSha = (b64: string) => createHash("sha1").update(`blob:${b64}`).digest("hex");
  const state: MockGitlabState = { projects: [], commits: {}, blobs: {}, premium: false, rejectLocalHooks: false, treePageSize: 100, log: [], strictMask: false };
  let ids = 100;
  let url = "";

  const commit = (files: Record<string, File>, parents: string[], message: string, author?: { name: string; email: string }) => {
    const c = sha();
    state.commits[c] = { files, parents, message, author };
    return c;
  };
  const textFiles = (m: Record<string, string>, base: Record<string, File> = {}) => {
    const out = { ...base };
    for (const [p, t] of Object.entries(m)) {
      const b64 = Buffer.from(t).toString("base64");
      const b = blobSha(b64);
      state.blobs[b] = b64;
      out[p] = { blob: b, mode: base[p]?.mode ?? "100644" };
    }
    return out;
  };
  const init = commit(textFiles({ "README.md": "# shop\n", "screens/cart.md": "장바구니\n", "package.json": '{"name":"shop","scripts":{"test":"vitest"}}\n' }), [], "init");
  state.projects.push(
    { id: 42, path: "team/shop", branches: { main: init }, defaultBranch: "main", mrs: [], issues: [], protected: { main: { id: 1, push: 40, merge: 40, allow_force_push: false } }, approvalRules: [], hooks: [], deployTokens: [], variables: [], schedules: [] },
    { id: 43, path: "team/empty", branches: {}, defaultBranch: null, mrs: [], issues: [], protected: {}, approvalRules: [], hooks: [], deployTokens: [], variables: [], schedules: [] },
  );

  const ancestors = (c: string) => {
    const seen = new Set<string>();
    const stack = [c];
    while (stack.length) {
      const x = stack.pop()!;
      if (seen.has(x) || !state.commits[x]) continue;
      seen.add(x);
      stack.push(...state.commits[x]!.parents);
    }
    return seen;
  };
  const view = (p: Project) => ({
    id: p.id,
    path_with_namespace: p.path,
    default_branch: p.defaultBranch,
    web_url: `${url}/${p.path}`,
    http_url_to_repo: `${url}/${p.path}.git`,
  });
  const mrView = (p: Project, m: Mr) => ({ ...m, web_url: `${url}/${p.path}/-/merge_requests/${m.iid}`, work_in_progress: m.draft });
  const resolve = (p: Project, ref: string) => p.branches[ref] ?? (state.commits[ref] ? ref : null);

  async function body(req: IncomingMessage): Promise<any> {
    const chunks: Buffer[] = [];
    for await (const c of req) chunks.push(c as Buffer);
    const raw = Buffer.concat(chunks).toString("utf8");
    return raw ? JSON.parse(raw) : {};
  }
  const send = (res: ServerResponse, status: number, data?: unknown, headers: Record<string, string> = {}) => {
    res.writeHead(status, { "content-type": "application/json", ...headers });
    res.end(data === undefined ? "" : JSON.stringify(data));
  };

  const server = createServer(async (req, res) => {
    const u = new URL(req.url ?? "/", url);
    state.log.push(`${req.method} ${u.pathname}`);
    try {
      // ───── 시험 도구 ─────
      if (u.pathname === "/_mock/state") return send(res, 200, state);
      if (u.pathname === "/_mock/push" && req.method === "POST") {
        const b = await body(req);
        const p = state.projects.find((x) => x.id === b.project)!;
        const parent = p.branches[b.branch] ?? p.branches[p.defaultBranch!]!;
        p.branches[b.branch] = commit(textFiles(b.files ?? {}, state.commits[parent]!.files), [parent], b.message ?? "push");
        return send(res, 200, { sha: p.branches[b.branch] });
      }
      if (u.pathname === "/_mock/merge" && req.method === "POST") {
        const b = await body(req);
        const p = state.projects.find((x) => x.id === b.project)!;
        const m = p.mrs.find((x) => x.iid === b.iid)!;
        const src = p.branches[m.source_branch]!;
        const tgt = p.branches[m.target_branch]!;
        const mc = commit({ ...state.commits[tgt]!.files, ...state.commits[src]!.files }, [tgt, src], `Merge branch '${m.source_branch}'`);
        p.branches[m.target_branch] = mc;
        Object.assign(m, { state: "merged", merge_commit_sha: mc });
        return send(res, 200, mrView(p, m));
      }

      const m = /^\/api\/v4\/projects\/([^/]+)(\/.*)?$/.exec(u.pathname);
      if (!m) return send(res, 404, { message: "404 Not Found" });
      const token = req.headers["private-token"];
      if (token !== GL_MAINTAINER && token !== GL_DEVELOPER) return send(res, 401, { message: "401 Unauthorized" });
      const maintainer = token === GL_MAINTAINER;
      const idOrPath = decodeURIComponent(m[1]!);
      const p = state.projects.find((x) => String(x.id) === idOrPath || x.path === idOrPath);
      if (!p) return send(res, 404, { message: "404 Project Not Found" });
      const rest = m[2] ?? "";
      const M = req.method;
      const forbid = () => send(res, 403, { message: "403 Forbidden" });

      if (!rest && M === "GET") return send(res, 200, view(p));

      // 브랜치
      let r = /^\/repository\/branches\/(.+)$/.exec(rest);
      if (r && M === "GET") {
        const name = decodeURIComponent(r[1]!);
        const c = p.branches[name];
        return c ? send(res, 200, { name, commit: { id: c } }) : send(res, 404, { message: "404 Branch Not Found" });
      }
      if (rest === "/repository/branches" && M === "POST") {
        const name = u.searchParams.get("branch")!;
        const ref = resolve(p, u.searchParams.get("ref")!);
        if (!ref) return send(res, 400, { message: "Invalid reference name" });
        if (p.branches[name]) return send(res, 400, { message: "Branch already exists" });
        p.branches[name] = ref;
        return send(res, 201, { name, commit: { id: ref } });
      }

      // 파일 목록 (keyset 쪽 넘김)
      if (rest === "/repository/tree" && M === "GET") {
        const c = resolve(p, u.searchParams.get("ref") ?? p.defaultBranch ?? "");
        if (!c) return send(res, 404, { message: "404 Tree Not Found" });
        const recursive = u.searchParams.get("recursive") === "true";
        const base = u.searchParams.get("path") ?? "";
        const pre = base ? `${base}/` : "";
        const files = state.commits[c]!.files;
        const entries = new Map<string, { id: string; name: string; type: "blob" | "tree"; path: string; mode: string }>();
        for (const [path, f] of Object.entries(files)) {
          if (!path.startsWith(pre)) continue;
          const rel = path.slice(pre.length).split("/");
          for (let i = 0; i < rel.length; i++) {
            if (!recursive && i > 0) break;
            const full = pre + rel.slice(0, i + 1).join("/");
            const isFile = i === rel.length - 1;
            entries.set(full, isFile ? { id: f.blob, name: rel[i]!, type: "blob", path: full, mode: f.mode } : { id: sha(), name: rel[i]!, type: "tree", path: full, mode: "040000" });
          }
        }
        if (base && !entries.size) return send(res, 404, { message: "404 Tree Not Found" });
        const all = [...entries.values()].sort((a, b) => a.path.localeCompare(b.path));
        const size = Math.min(Number(u.searchParams.get("per_page") ?? 20), state.treePageSize);
        const from = Number(u.searchParams.get("page_token") ?? 0);
        const page = all.slice(from, from + size);
        const headers: Record<string, string> = {};
        if (from + size < all.length) {
          const next = new URL(u.toString());
          next.searchParams.set("page_token", String(from + size));
          headers.link = `<${url}${next.pathname}${next.search}>; rel="next"`;
        }
        return send(res, 200, page, headers);
      }
      r = /^\/repository\/blobs\/([0-9a-f]+)\/raw$/.exec(rest);
      if (r && M === "GET") {
        const b = state.blobs[r[1]!];
        if (b === undefined) return send(res, 404, { message: "404 Blob Not Found" });
        res.writeHead(200, { "content-type": "application/octet-stream" });
        return res.end(Buffer.from(b, "base64"));
      }

      // 커밋 (actions)
      if (rest === "/repository/commits" && M === "POST") {
        const b = await body(req);
        const head = p.branches[b.branch];
        if (!head) return send(res, 400, { message: "You can only create or edit files when you are on a branch" });
        const files = { ...state.commits[head]!.files };
        for (const a of b.actions as any[]) {
          const has = !!files[a.file_path];
          const content = a.content === undefined ? undefined : a.encoding === "base64" ? a.content : Buffer.from(a.content).toString("base64");
          if (a.action === "create") {
            if (has) return send(res, 400, { message: "A file with this name already exists" });
            const blob = blobSha(content ?? "");
            state.blobs[blob] = content ?? "";
            files[a.file_path] = { blob, mode: a.execute_filemode ? "100755" : "100644" };
          } else if (a.action === "update") {
            if (!has) return send(res, 400, { message: "A file with this name doesn't exist" });
            const blob = blobSha(content ?? "");
            state.blobs[blob] = content ?? "";
            files[a.file_path] = { ...files[a.file_path]!, blob };
          } else if (a.action === "delete") {
            if (!has) return send(res, 400, { message: "A file with this name doesn't exist" });
            delete files[a.file_path];
          } else if (a.action === "chmod") {
            if (!has) return send(res, 400, { message: "A file with this name doesn't exist" });
            files[a.file_path] = { ...files[a.file_path]!, mode: a.execute_filemode ? "100755" : "100644" };
          } else return send(res, 400, { message: `unknown action ${a.action}` });
        }
        const c = commit(files, [head], b.commit_message, { name: b.author_name, email: b.author_email });
        p.branches[b.branch] = c;
        return send(res, 201, { id: c, web_url: `${url}/${p.path}/-/commit/${c}` });
      }

      // 비교: from 에서 갈라진 뒤 to 에만 있는 커밋과 바뀐 파일
      if (rest === "/repository/compare" && M === "GET") {
        const from = resolve(p, u.searchParams.get("from")!);
        const to = resolve(p, u.searchParams.get("to")!);
        if (!from || !to) return send(res, 404, { message: "404 Ref Not Found" });
        const af = ancestors(from);
        const at = ancestors(to);
        const commits = [...at].filter((c) => !af.has(c)).map((id) => ({ id }));
        // 공통 조상: from 의 조상 중 to 에도 있는 가장 최근 것 (시험 규모에선 아무거나 하나면 된다)
        const mb = [...af].find((c) => at.has(c) && ![...at].some((x) => x !== c && af.has(x) && ancestors(x).has(c)));
        const a = mb ? state.commits[mb]!.files : {};
        const b = state.commits[to]!.files;
        const diffs = [...new Set([...Object.keys(a), ...Object.keys(b)])]
          .filter((k) => a[k]?.blob !== b[k]?.blob || a[k]?.mode !== b[k]?.mode)
          .map((k) => ({ old_path: k, new_path: k }));
        return send(res, 200, { commits, diffs });
      }

      // 이슈: 쪽마다 per_page 개, 다음 쪽이 있으면 x-next-page
      if (rest === "/issues" && M === "GET") {
        const st = u.searchParams.get("state") ?? "all";
        const per = Number(u.searchParams.get("per_page") ?? 20);
        const page = Number(u.searchParams.get("page") ?? 1);
        const all = p.issues.filter((x) => st === "all" || x.state === st).sort((a, b) => b.iid - a.iid);
        const items = all.slice((page - 1) * per, page * per).map((x) => ({
          iid: x.iid,
          title: x.title,
          description: x.description ?? null,
          state: x.state,
          web_url: `http://gitlab.test/${p.path}/-/issues/${x.iid}`,
          labels: x.labels ?? [],
          assignees: x.assignees ?? [],
        }));
        res.writeHead(200, { "content-type": "application/json", "x-next-page": page * per < all.length ? String(page + 1) : "" });
        res.end(JSON.stringify(items));
        return;
      }
      // MR
      if (rest === "/merge_requests" && M === "GET") {
        const st = u.searchParams.get("state") ?? "all";
        const src = u.searchParams.get("source_branch");
        const tgt = u.searchParams.get("target_branch");
        const list = p.mrs
          .filter((x) => (st === "all" || x.state === st) && (!src || x.source_branch === src) && (!tgt || x.target_branch === tgt))
          .sort((a, b) => b.iid - a.iid);
        return send(res, 200, list.map((x) => mrView(p, x)));
      }
      if (rest === "/merge_requests" && M === "POST") {
        const b = await body(req);
        if (!p.branches[b.source_branch]) return send(res, 400, { message: "Source branch does not exist" });
        const open = p.mrs.find((x) => x.state === "opened" && x.source_branch === b.source_branch && x.target_branch === b.target_branch);
        if (open) return send(res, 409, { message: [`Another open merge request already exists for this source branch: !${open.iid}`] });
        const mr: Mr = {
          iid: p.mrs.length + 1,
          source_branch: b.source_branch,
          target_branch: b.target_branch,
          title: b.title,
          description: b.description ?? "",
          state: "opened",
          draft: /^(draft:|\[draft\])/i.test(b.title),
          merge_commit_sha: null,
          created_at: new Date().toISOString(),
        };
        p.mrs.push(mr);
        return send(res, 201, mrView(p, mr));
      }

      // 보호 브랜치
      r = /^\/protected_branches\/(.+)$/.exec(rest);
      if (r) {
        const name = decodeURIComponent(r[1]!);
        const pb = p.protected[name];
        if (M === "GET") {
          return pb
            ? send(res, 200, { id: pb.id, name, push_access_levels: [{ access_level: pb.push }], merge_access_levels: [{ access_level: pb.merge }], allow_force_push: pb.allow_force_push })
            : send(res, 404, { message: "404 Not found" });
        }
        if (M === "DELETE") {
          if (!maintainer) return forbid();
          if (!pb) return send(res, 404, { message: "404 Not found" });
          delete p.protected[name];
          return send(res, 204);
        }
      }
      if (rest.startsWith("/protected_branches") && M === "POST") {
        if (!maintainer) return forbid();
        const name = u.searchParams.get("name")!;
        if (p.protected[name]) return send(res, 409, { message: `Protected branch '${name}' already exists` });
        p.protected[name] = { id: ++ids, push: Number(u.searchParams.get("push_access_level")), merge: Number(u.searchParams.get("merge_access_level")), allow_force_push: u.searchParams.get("allow_force_push") === "true" };
        return send(res, 201, { id: p.protected[name]!.id, name });
      }

      // 승인 규칙 (Premium)
      r = /^\/approval_rules(?:\/(\d+))?$/.exec(rest);
      if (r) {
        if (!state.premium) return forbid();
        if (M === "GET") return send(res, 200, p.approvalRules);
        if (!maintainer) return forbid();
        const b = await body(req);
        if (M === "POST") {
          const rule = { id: ++ids, name: b.name, approvals_required: b.approvals_required, protected_branch_ids: b.protected_branch_ids ?? [] };
          p.approvalRules.push(rule);
          return send(res, 201, rule);
        }
        if (M === "PUT") {
          const rule = p.approvalRules.find((x) => x.id === Number(r![1]));
          if (!rule) return send(res, 404, { message: "404 Not found" });
          Object.assign(rule, { approvals_required: b.approvals_required, protected_branch_ids: b.protected_branch_ids ?? rule.protected_branch_ids });
          return send(res, 200, rule);
        }
      }

      // 웹훅
      if (rest === "/hooks" && M === "POST") {
        if (!maintainer) return forbid();
        const b = await body(req);
        const host = new URL(b.url).hostname;
        if (state.rejectLocalHooks && ["localhost", "127.0.0.1"].includes(host)) return send(res, 422, { message: "Invalid url given" });
        const h = { id: ++ids, url: b.url, token: b.token, push_events: !!b.push_events, merge_requests_events: !!b.merge_requests_events };
        p.hooks.push(h);
        return send(res, 201, { id: h.id, url: h.url });
      }
      r = /^\/hooks\/(\d+)$/.exec(rest);
      if (r && M === "DELETE") {
        if (!maintainer) return forbid();
        p.hooks = p.hooks.filter((h) => h.id !== Number(r![1]));
        return send(res, 204);
      }

      // 파일 글
      r = /^\/repository\/files\/([^/]+)\/raw$/.exec(rest);
      if (r && M === "GET") {
        const c = resolve(p, u.searchParams.get("ref") ?? "");
        const f = c ? state.commits[c]!.files[decodeURIComponent(r[1]!)] : undefined;
        if (!f) return send(res, 404, { message: "404 File Not Found" });
        res.writeHead(200, { "content-type": "text/plain; charset=utf-8" });
        return res.end(Buffer.from(state.blobs[f.blob]!, "base64"));
      }

      // CI/CD 변수 (Maintainer 만)
      const varView = (v: Project["variables"][number]) => ({ key: v.key, value: v.hidden ? null : v.value, masked: v.masked, hidden: v.hidden, protected: v.protected, raw: v.raw, variable_type: "env_var", environment_scope: "*" });
      const maskOk = (v: string) => !state.strictMask || (v.length >= 8 && /^[A-Za-z0-9+/=@:.~_-]+$/.test(v));
      if (rest === "/variables" && (M === "GET" || M === "POST")) {
        if (!maintainer) return forbid();
        if (M === "GET") return send(res, 200, p.variables.map(varView));
        const b = await body(req);
        if (p.variables.some((v) => v.key === b.key)) return send(res, 400, { message: { key: [`(${b.key}) has already been taken`] } });
        const masked = !!b.masked || !!b.masked_and_hidden;
        if (masked && !maskOk(b.value)) return send(res, 400, { message: { value: ["is invalid"] } });
        const v = { key: b.key, value: b.value, masked, hidden: !!b.masked_and_hidden, protected: !!b.protected, raw: b.raw !== false };
        p.variables.push(v);
        return send(res, 201, varView(v));
      }
      r = /^\/variables\/([A-Za-z0-9_]+)$/.exec(rest);
      if (r && (M === "PUT" || M === "DELETE")) {
        if (!maintainer) return forbid();
        const v = p.variables.find((x) => x.key === r![1]);
        if (!v) return send(res, 404, { message: "404 Variable Not Found" });
        if (M === "DELETE") {
          p.variables = p.variables.filter((x) => x !== v);
          return send(res, 204);
        }
        const b = await body(req);
        if ((b.masked ?? v.masked) && !maskOk(b.value)) return send(res, 400, { message: { value: ["is invalid"] } });
        Object.assign(v, { value: b.value, ...(b.masked !== undefined ? { masked: !!b.masked } : {}), ...(b.protected !== undefined ? { protected: !!b.protected } : {}), ...(b.raw !== undefined ? { raw: !!b.raw } : {}) });
        return send(res, 200, varView(v));
      }

      // 파이프라인 일정
      if (rest === "/pipeline_schedules" && M === "GET") return send(res, 200, p.schedules.map(({ variables: _v, ...s }) => s));
      if (rest === "/pipeline_schedules" && M === "POST") {
        if (!maintainer) return forbid();
        const b = await body(req);
        const s = { id: ++ids, description: b.description, ref: b.ref, cron: b.cron, cron_timezone: b.cron_timezone ?? "UTC", active: b.active !== false, next_run_at: new Date(Date.now() + 86_400_000).toISOString(), variables: [] };
        p.schedules.push(s);
        return send(res, 201, s);
      }
      r = /^\/pipeline_schedules\/(\d+)\/variables$/.exec(rest);
      if (r && M === "POST") {
        if (!maintainer) return forbid();
        const s = p.schedules.find((x) => x.id === Number(r![1]));
        if (!s) return send(res, 404, { message: "404 Not found" });
        const b = await body(req);
        s.variables.push({ key: b.key, value: b.value });
        return send(res, 201, { key: b.key, value: b.value, variable_type: "env_var" });
      }

      // 배포 토큰
      if (rest === "/deploy_tokens" && M === "POST") {
        if (!maintainer) return forbid();
        const b = await body(req);
        const t = { id: ++ids, username: `gitlab+deploy-token-${ids}`, token: `gldt-${randomBytes(10).toString("hex")}`, scopes: b.scopes, expires_at: b.expires_at };
        p.deployTokens.push(t);
        return send(res, 201, t);
      }
      return send(res, 404, { message: `404 ${M} ${rest} Not Found` });
    } catch (e) {
      return send(res, 500, { message: (e as Error).message });
    }
  });
  await new Promise<void>((r) => server.listen(port, "127.0.0.1", r));
  url = `http://127.0.0.1:${(server.address() as { port: number }).port}`;
  return { url, server, state, close: () => new Promise((r) => server.close(() => r())) };
}

if (import.meta.url === pathToFileURL(process.argv[1] ?? "").href) {
  const m = await startMockGitlab(Number(process.env.MOCK_GITLAB_PORT ?? 4996));
  console.log(`가짜 GitLab: ${m.url}`);
}
