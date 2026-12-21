/**
 * 테스트·로컬 시연용 가짜 Bitbucket Cloud (REST 2.0 일부).
 * 저장소·브랜치·커밋·src(목록·원문·multipart 커밋)·커밋 목록·diffstat·PR·브랜치 제한·웹훅·Pipelines 설정을 메모리에서 흉내 낸다.
 * - API 주소: <url>/2.0 · 토큰: Bearer BB_ADMIN(저장소 관리자), Bearer BB_WRITER(쓰기만: 제한·웹훅·Pipelines 403), Basic BB_EMAIL:BB_API_TOKEN, 그 밖은 401
 * - 워크스페이스 acme 의 저장소 shop (main), 빈 저장소 empty
 * - 목록은 한 쪽에 3개씩 (next 를 따라가는지 본다)
 * - /_mock/push: 개발자가 git push 한 것처럼 브랜치에 커밋을 올린다 · /_mock/merge: PR 을 머지한다
 * 직접 실행: MOCK_BITBUCKET_PORT=4996 tsx src/dev/mock-bitbucket.ts
 */
import { randomBytes, randomUUID } from "node:crypto";
import { createServer, type IncomingMessage, type Server, type ServerResponse } from "node:http";
import { pathToFileURL } from "node:url";

export const BB_ADMIN = "bbat-admin-0123456789abcdef0123456789";
export const BB_WRITER = "bbat-writer-0123456789abcdef012345678";
export const BB_EMAIL = "lead@example.test";
export const BB_API_TOKEN = "ATATT-api-0123456789abcdef0123456789";
export const BB_WS = "acme";
const PAGE = 3;

type File = { text: Buffer; attr?: "executable" | "link" };
interface Pull {
  id: number;
  title: string;
  description: string;
  state: "OPEN" | "MERGED" | "DECLINED" | "SUPERSEDED";
  draft: boolean;
  source: string;
  destination: string;
  created_on: string;
  merge_commit: string | null;
}
interface Repo {
  uuid: string;
  slug: string;
  branches: Record<string, string>;
  mainbranch: string | null;
  pulls: Pull[];
}
export interface MockBitbucketState {
  repos: Repo[];
  commits: Record<string, { files: Record<string, File>; parents: string[]; message: string; author?: string }>;
  restrictions: { id: number; kind: string; branch_match_kind: string; pattern: string; value?: number | null; users: unknown[]; groups: unknown[] }[];
  hooks: { uuid: string; url: string; secret: string; events: string[]; repo: string }[];
  variables: { uuid: string; key: string; value: string; secured: boolean }[];
  schedules: { uuid: string; enabled: boolean; cron_pattern: string; target: Record<string, any> }[];
  pipelinesEnabled: boolean;
  /** 내 PC 주소로 가는 웹훅을 막는다 (bitbucket.org 는 내부 주소에 보내지 않는다) */
  rejectLocalHooks: boolean;
  log: string[];
}

export async function startMockBitbucket(port = 0): Promise<{ url: string; api: string; close: () => Promise<void>; server: Server; state: MockBitbucketState }> {
  const sha = () => randomBytes(20).toString("hex");
  const state: MockBitbucketState = { repos: [], commits: {}, restrictions: [], hooks: [], variables: [], schedules: [], pipelinesEnabled: false, rejectLocalHooks: false, log: [] };
  let url = "";
  let nextId = 1;

  const commit = (files: Record<string, File>, parents: string[], message: string, author?: string) => {
    const c = sha();
    state.commits[c] = { files, parents, message, author };
    return c;
  };
  const textFiles = (m: Record<string, string | null>, base: Record<string, File> = {}) => {
    const out = { ...base };
    for (const [p, t] of Object.entries(m)) {
      if (t === null) delete out[p];
      else out[p] = { text: Buffer.from(t) };
    }
    return out;
  };
  const init = commit(textFiles({ "README.md": "# shop\n", "screens/cart.md": "장바구니\n", "package.json": '{"name":"shop","scripts":{"test":"vitest"}}\n' }), [], "init");
  state.commits[init]!.files["scripts/run.sh"] = { text: Buffer.from("#!/bin/sh\necho hi\n"), attr: "executable" };
  state.repos.push(
    { uuid: `{${randomUUID()}}`, slug: "shop", branches: { main: init }, mainbranch: "main", pulls: [] },
    { uuid: `{${randomUUID()}}`, slug: "empty", branches: {}, mainbranch: null, pulls: [] },
  );

  const ancestors = (c: string) => {
    const seen = new Set<string>();
    const st = [c];
    while (st.length) {
      const x = st.pop()!;
      if (seen.has(x) || !state.commits[x]) continue;
      seen.add(x);
      st.push(...state.commits[x]!.parents);
    }
    return seen;
  };
  /** 최근 것부터 (부모를 따라 넓게) */
  const history = (c: string) => {
    const out: string[] = [];
    const seen = new Set<string>();
    const q = [c];
    while (q.length) {
      const x = q.shift()!;
      if (seen.has(x) || !state.commits[x]) continue;
      seen.add(x);
      out.push(x);
      q.push(...state.commits[x]!.parents);
    }
    return out;
  };
  const mergeBase = (a: string, b: string) => {
    const bs = ancestors(b);
    return history(a).find((x) => bs.has(x)) ?? null;
  };
  const resolve = (r: Repo, rev: string) => {
    if (r.branches[rev]) return r.branches[rev]!;
    if (/^[0-9a-f]{7,40}$/.test(rev)) {
      const all = Object.keys(state.commits).filter((c) => c.startsWith(rev));
      if (all.length === 1) return all[0]!;
    }
    return null;
  };
  const web = (r: Repo) => `${url}/web/${BB_WS}/${r.slug}`;
  const view = (r: Repo) => ({
    type: "repository",
    uuid: r.uuid,
    full_name: `${BB_WS}/${r.slug}`,
    name: r.slug,
    slug: r.slug,
    mainbranch: r.mainbranch ? { type: "branch", name: r.mainbranch } : null,
    links: {
      html: { href: web(r) },
      clone: [
        { name: "https", href: `https://lead-user@bitbucket.org/${BB_WS}/${r.slug}.git` },
        { name: "ssh", href: `git@bitbucket.org:${BB_WS}/${r.slug}.git` },
      ],
    },
  });
  const pullView = (r: Repo, p: Pull) => ({
    type: "pullrequest",
    id: p.id,
    title: p.title,
    description: p.description,
    state: p.state,
    draft: p.draft,
    source: { branch: { name: p.source }, repository: { uuid: r.uuid } },
    destination: { branch: { name: p.destination } },
    // Bitbucket 은 머지 커밋을 짧은 해시로 줄 때가 있다
    merge_commit: p.merge_commit ? { hash: p.merge_commit.slice(0, 12) } : null,
    links: { html: { href: `${web(r)}/pull-requests/${p.id}` } },
    created_on: p.created_on,
  });

  async function body(req: IncomingMessage): Promise<Buffer> {
    const chunks: Buffer[] = [];
    for await (const c of req) chunks.push(c as Buffer);
    return Buffer.concat(chunks);
  }
  const send = (res: ServerResponse, status: number, data?: unknown, headers: Record<string, string> = {}) => {
    res.writeHead(status, { ...(data !== undefined ? { "content-type": "application/json" } : {}), ...headers });
    res.end(data !== undefined ? JSON.stringify(data) : undefined);
  };
  const err = (res: ServerResponse, status: number, message: string, detail?: string) => send(res, status, { type: "error", error: { message, ...(detail ? { detail } : {}) } });
  /** values 를 쪽으로 나눈다 */
  const page = (res: ServerResponse, u: URL, values: unknown[]) => {
    const n = Number(u.searchParams.get("page") ?? 1);
    const size = Math.min(PAGE, Number(u.searchParams.get("pagelen") ?? PAGE));
    const slice = values.slice((n - 1) * size, n * size);
    const next = n * size < values.length ? (() => {
      const x = new URL(u);
      x.searchParams.set("page", String(n + 1));
      return x.toString();
    })() : undefined;
    send(res, 200, { pagelen: size, page: n, size: values.length, values: slice, ...(next ? { next } : {}) });
  };

  /** multipart/form-data 를 나눈다 (Bitbucket /src 커밋) */
  const multipart = (buf: Buffer, boundary: string) => {
    const out: { name: string; attrs: string; value: Buffer }[] = [];
    const sep = Buffer.from(`--${boundary}`);
    let i = buf.indexOf(sep);
    while (i >= 0) {
      const start = i + sep.length;
      if (buf.slice(start, start + 2).toString() === "--") break;
      const next = buf.indexOf(sep, start);
      if (next < 0) break;
      const part = buf.slice(start + 2, next - 2);
      const h = part.indexOf("\r\n\r\n");
      const head = part.slice(0, h).toString("utf8");
      const name = /name="([^"]*)"/.exec(head)?.[1] ?? "";
      out.push({ name: name.replace(/%22/g, '"'), attrs: /x-attributes:"([^"]+)"/.exec(head)?.[1] ?? "", value: part.slice(h + 4) });
      i = next;
    }
    return out;
  };

  const server = createServer(async (req, res) => {
    const u = new URL(req.url!, url);
    const p = u.pathname;
    const method = req.method!;
    state.log.push(`${method} ${p}${u.search}`);
    try {
      // ── 시험용 ──
      if (p === "/_mock/push" && method === "POST") {
        const b = JSON.parse((await body(req)).toString() || "{}") as { repo?: string; branch: string; files: Record<string, string | null> };
        const r = state.repos.find((x) => x.slug === (b.repo ?? "shop"))!;
        const parent = r.branches[b.branch] ?? r.branches[r.mainbranch!]!;
        r.branches[b.branch] = commit(textFiles(b.files, state.commits[parent]!.files), [parent], "push");
        return send(res, 200, { sha: r.branches[b.branch] });
      }
      if (p === "/_mock/merge" && method === "POST") {
        const b = JSON.parse((await body(req)).toString() || "{}") as { repo?: string; id: number };
        const r = state.repos.find((x) => x.slug === (b.repo ?? "shop"))!;
        const pr = r.pulls.find((x) => x.id === b.id)!;
        const head = r.branches[pr.source]!;
        const base = r.branches[pr.destination]!;
        const m = commit({ ...state.commits[base]!.files, ...state.commits[head]!.files }, [base, head], `Merged in ${pr.source} (pull request #${pr.id})`);
        r.branches[pr.destination] = m;
        pr.state = "MERGED";
        pr.merge_commit = m;
        return send(res, 200, { sha: m });
      }
      if (!p.startsWith("/2.0/")) return err(res, 404, "Resource not found");

      // ── 인증 ──
      const auth = req.headers.authorization ?? "";
      let who: "admin" | "writer" | null = null;
      if (auth === `Bearer ${BB_ADMIN}`) who = "admin";
      else if (auth === `Bearer ${BB_WRITER}`) who = "writer";
      else if (auth === `Basic ${Buffer.from(`${BB_EMAIL}:${BB_API_TOKEN}`).toString("base64")}`) who = "admin";
      if (!who) return err(res, 401, "Token is invalid, expired, or not supported for this endpoint.");

      const m = /^\/2\.0\/repositories\/([^/]+)\/([^/]+)(\/.*)?$/.exec(p);
      if (!m) return err(res, 404, "Resource not found");
      const r = state.repos.find((x) => decodeURIComponent(m[1]!) === BB_WS && x.slug === decodeURIComponent(m[2]!));
      if (!r) return err(res, 404, "Repository not found");
      const rest = m[3] ?? "";
      const admin = () => {
        if (who === "admin") return true;
        err(res, 403, "Your credentials lack one or more required privilege scopes.", "admin:repository");
        return false;
      };

      if (rest === "" && method === "GET") return send(res, 200, view(r));

      // 브랜치
      let mm = /^\/refs\/branches\/(.+)$/.exec(rest);
      if (mm && method === "GET") {
        const name = decodeURIComponent(mm[1]!);
        if (!r.branches[name]) return err(res, 404, `Branch "${name}" does not exist`);
        return send(res, 200, { type: "branch", name, target: { hash: r.branches[name] } });
      }
      if (rest === "/refs/branches" && method === "POST") {
        const b = JSON.parse((await body(req)).toString());
        if (r.branches[b.name]) return err(res, 400, `Branch "${b.name}" already exists`);
        if (!state.commits[b.target?.hash]) return err(res, 400, "Invalid target");
        r.branches[b.name] = b.target.hash;
        return send(res, 201, { name: b.name, target: { hash: b.target.hash } });
      }
      mm = /^\/commit\/([^/]+)$/.exec(rest);
      if (mm && method === "GET") {
        const c = resolve(r, decodeURIComponent(mm[1]!));
        return c ? send(res, 200, { hash: c, message: state.commits[c]!.message }) : err(res, 404, "Commit not found");
      }
      mm = /^\/commits\/([^/]+)$/.exec(rest);
      if (mm && method === "GET") {
        const inc = resolve(r, decodeURIComponent(mm[1]!));
        if (!inc) return err(res, 404, "Commit not found");
        const ex = u.searchParams.get("exclude");
        const exSet = ex ? ancestors(resolve(r, ex) ?? "") : new Set<string>();
        return page(res, u, history(inc).filter((c) => !exSet.has(c)).map((hash) => ({ hash })));
      }
      // diffstat A..B: A 가 바뀐 쪽, B 가 기준. topic=true 면 갈라진 지점과
      mm = /^\/diffstat\/([^/.]+)\.\.([^/.]+)$/.exec(rest);
      if (mm && method === "GET") {
        const a = resolve(r, mm[1]!);
        let b = resolve(r, mm[2]!);
        if (!a || !b) return err(res, 404, "Commit not found");
        if (u.searchParams.get("topic") === "true") b = mergeBase(a, b) ?? b;
        const fa = state.commits[a]!.files;
        const fb = state.commits[b]!.files;
        const out: unknown[] = [];
        for (const path of new Set([...Object.keys(fa), ...Object.keys(fb)])) {
          const x = fa[path];
          const y = fb[path];
          if (x && y && x.text.equals(y.text) && x.attr === y.attr) continue;
          out.push({ status: !y ? "added" : !x ? "removed" : "modified", old: y ? { path } : null, new: x ? { path } : null });
        }
        return page(res, u, out);
      }

      // src: 목록·원문
      mm = /^\/src\/([0-9a-f]{40})\/(.*)$/.exec(rest);
      if (mm && method === "GET") {
        const c = state.commits[mm[1]!];
        if (!c) return err(res, 404, "Commit not found");
        const path = decodeURIComponent(mm[2]!);
        const dir = path === "" || path.endsWith("/") ? path.replace(/\/$/, "") : null;
        if (dir === null && c.files[path]) {
          res.writeHead(200, { "content-type": "application/octet-stream" });
          return res.end(c.files[path]!.text);
        }
        const d = dir ?? path;
        const pre = d ? `${d}/` : "";
        const depth = Number(u.searchParams.get("max_depth") ?? 1);
        const items = new Map<string, unknown>();
        for (const [fp, f] of Object.entries(c.files)) {
          if (!fp.startsWith(pre)) continue;
          const segs = fp.slice(pre.length).split("/");
          for (let i = 1; i < Math.min(segs.length, depth); i++) {
            const dp = pre + segs.slice(0, i).join("/");
            items.set(dp, { type: "commit_directory", path: dp });
          }
          if (segs.length <= depth) items.set(fp, { type: "commit_file", path: fp, attributes: f.attr ? [f.attr] : [] });
          else items.set(pre + segs.slice(0, depth).join("/"), { type: "commit_directory", path: pre + segs.slice(0, depth).join("/") });
        }
        if (!items.size && d) return err(res, 404, "No such file or directory");
        return page(res, u, [...items.entries()].sort(([a], [b]) => a.localeCompare(b)).map(([, v]) => v));
      }
      if (rest === "/src" && method === "POST") {
        const ct = req.headers["content-type"] ?? "";
        const boundary = /boundary=(.+)$/.exec(ct)?.[1];
        if (!boundary) return err(res, 400, "multipart/form-data 가 아닙니다");
        const parts = multipart(await body(req), boundary);
        const get = (k: string) => parts.find((x) => x.name === k)?.value.toString("utf8");
        const branch = get("branch") ?? r.mainbranch!;
        const parent = get("parents") ?? r.branches[branch];
        if (r.branches[branch] && parent !== r.branches[branch]) return err(res, 409, "parents does not match the head of the branch");
        if (!parent || !state.commits[parent]) return err(res, 400, "Invalid parents");
        const files = { ...state.commits[parent]!.files };
        for (const x of parts.filter((x) => x.name === "files")) delete files[x.value.toString("utf8")];
        for (const x of parts) {
          if (["message", "author", "branch", "parents", "files"].includes(x.name)) continue;
          files[x.name] = { text: x.value, ...(x.attrs ? { attr: x.attrs as "executable" | "link" } : {}) };
        }
        const c = commit(files, [parent], get("message") ?? "", get("author"));
        r.branches[branch] = c;
        return send(res, 201, undefined, { location: `${url}/2.0/repositories/${BB_WS}/${r.slug}/commit/${c}` });
      }

      // PR
      if (rest === "/pullrequests" && method === "GET") {
        const states = u.searchParams.getAll("state");
        const q = u.searchParams.get("q") ?? "";
        const src = /source\.branch\.name="([^"]*)"/.exec(q)?.[1];
        const dst = /destination\.branch\.name="([^"]*)"/.exec(q)?.[1];
        const list = r.pulls
          .filter((x) => (states.length ? states.includes(x.state) : x.state === "OPEN") && (!src || x.source === src) && (!dst || x.destination === dst))
          .sort((a, b) => b.id - a.id);
        return page(res, u, list.map((x) => pullView(r, x)));
      }
      if (rest === "/pullrequests" && method === "POST") {
        const b = JSON.parse((await body(req)).toString());
        const s = b.source?.branch?.name;
        const d = b.destination?.branch?.name ?? r.mainbranch;
        if (!r.branches[s]) return err(res, 400, "source branch not found");
        if (r.pulls.some((x) => x.state === "OPEN" && x.source === s && x.destination === d)) return err(res, 400, "There are already open pull requests");
        const pr: Pull = { id: r.pulls.length + 1, title: b.title, description: b.description ?? "", state: "OPEN", draft: !!b.draft, source: s, destination: d, created_on: new Date().toISOString(), merge_commit: null };
        r.pulls.push(pr);
        return send(res, 201, pullView(r, pr));
      }

      // 브랜치 제한
      if (rest === "/branch-restrictions" && method === "GET") return admin() && page(res, u, state.restrictions);
      if (rest === "/branch-restrictions" && method === "POST") {
        if (!admin()) return;
        const b = JSON.parse((await body(req)).toString());
        if (state.restrictions.some((x) => x.kind === b.kind && x.pattern === b.pattern)) return err(res, 409, "Branch restriction with this kind and pattern already exists");
        if ((b.kind === "push" || b.kind === "restrict_merges") && (!Array.isArray(b.users) || !Array.isArray(b.groups))) return err(res, 400, "users and groups are required");
        const x = { id: nextId++, kind: b.kind, branch_match_kind: b.branch_match_kind, pattern: b.pattern, value: b.value ?? null, users: b.users ?? [], groups: b.groups ?? [] };
        state.restrictions.push(x);
        return send(res, 201, x);
      }
      mm = /^\/branch-restrictions\/(\d+)$/.exec(rest);
      if (mm) {
        if (!admin()) return;
        const i = state.restrictions.findIndex((x) => x.id === Number(mm![1]));
        if (i < 0) return err(res, 404, "Branch restriction not found");
        if (method === "DELETE") {
          state.restrictions.splice(i, 1);
          return send(res, 204);
        }
        if (method === "PUT") {
          const b = JSON.parse((await body(req)).toString());
          state.restrictions[i] = { ...state.restrictions[i]!, ...b, id: state.restrictions[i]!.id };
          return send(res, 200, state.restrictions[i]);
        }
      }

      // 웹훅
      if (rest === "/hooks" && method === "POST") {
        if (!admin()) return;
        const b = JSON.parse((await body(req)).toString());
        if (state.rejectLocalHooks && /\/\/(localhost|127\.|10\.|192\.168\.)/.test(b.url)) return err(res, 400, "Invalid URL: must not be an internal address");
        const h = { uuid: `{${randomUUID()}}`, url: b.url, secret: b.secret, events: b.events, repo: r.uuid };
        state.hooks.push(h);
        return send(res, 201, { uuid: h.uuid, url: h.url, events: h.events, active: true });
      }
      mm = /^\/hooks\/(.+)$/.exec(rest);
      if (mm && method === "DELETE") {
        if (!admin()) return;
        const id = decodeURIComponent(mm[1]!);
        const i = state.hooks.findIndex((h) => h.uuid === id);
        if (i < 0) return err(res, 404, "Hook not found");
        state.hooks.splice(i, 1);
        return send(res, 204);
      }

      // Pipelines 설정
      if (rest === "/pipelines_config" && method === "GET") return admin() && send(res, 200, { enabled: state.pipelinesEnabled });
      if (rest === "/pipelines_config" && method === "PUT") {
        if (!admin()) return;
        state.pipelinesEnabled = !!JSON.parse((await body(req)).toString()).enabled;
        return send(res, 200, { enabled: state.pipelinesEnabled });
      }
      if (rest === "/pipelines_config/variables" && method === "GET") return admin() && page(res, u, state.variables.map((v) => (v.secured ? { uuid: v.uuid, key: v.key, secured: true } : v)));
      if (rest === "/pipelines_config/variables" && method === "POST") {
        if (!admin()) return;
        const b = JSON.parse((await body(req)).toString());
        if (state.variables.some((v) => v.key === b.key)) return err(res, 409, "Variable with this key already exists");
        const v = { uuid: `{${randomUUID()}}`, key: b.key, value: b.value, secured: !!b.secured };
        state.variables.push(v);
        return send(res, 201, v.secured ? { uuid: v.uuid, key: v.key, secured: true } : v);
      }
      mm = /^\/pipelines_config\/variables\/(.+)$/.exec(rest);
      if (mm) {
        if (!admin()) return;
        const i = state.variables.findIndex((v) => v.uuid === decodeURIComponent(mm![1]!));
        if (i < 0) return err(res, 404, "Variable not found");
        if (method === "DELETE") {
          state.variables.splice(i, 1);
          return send(res, 204);
        }
        if (method === "PUT") {
          const b = JSON.parse((await body(req)).toString());
          state.variables[i] = { ...state.variables[i]!, key: b.key, value: b.value, secured: !!b.secured };
          return send(res, 200, { uuid: state.variables[i]!.uuid, key: b.key, secured: !!b.secured });
        }
      }
      if (rest === "/pipelines_config/schedules" && method === "GET") return admin() && page(res, u, state.schedules);
      if (rest === "/pipelines_config/schedules" && method === "POST") {
        if (!admin()) return;
        const b = JSON.parse((await body(req)).toString());
        // 그 브랜치의 bitbucket-pipelines.yml 에 custom 파이프라인이 있어야 고를 수 있다
        const ref = r.branches[b.target?.ref_name];
        const yml = ref ? state.commits[ref]!.files["bitbucket-pipelines.yml"]?.text.toString() : undefined;
        const name = b.target?.selector?.pattern;
        if (!yml || !new RegExp(`^\\s+custom:[\\s\\S]*^\\s+${String(name).replace(/[.*+?^${}()|[\]\\]/g, "\\$&")}:`, "m").test(yml)) return err(res, 400, `custom pipeline "${name}" not found in bitbucket-pipelines.yml`);
        if (!/^\S+ \S+ \S+ \S+ \S+ \S+ \S+$/.test(b.cron_pattern ?? "")) return err(res, 400, "cron_pattern must have 7 fields");
        const s = { uuid: `{${randomUUID()}}`, enabled: !!b.enabled, cron_pattern: b.cron_pattern, target: b.target };
        state.schedules.push(s);
        return send(res, 201, s);
      }
      return err(res, 404, `가짜 Bitbucket 에 없는 길: ${method} ${rest}`);
    } catch (e) {
      return err(res, 500, (e as Error).message);
    }
  });

  await new Promise<void>((r) => server.listen(port, "127.0.0.1", r));
  url = `http://127.0.0.1:${(server.address() as { port: number }).port}`;
  return { url, api: `${url}/2.0`, server, state, close: () => new Promise((r) => server.close(() => r())) };
}

if (import.meta.url === pathToFileURL(process.argv[1] ?? "").href) {
  const m = await startMockBitbucket(Number(process.env.MOCK_BITBUCKET_PORT ?? 4996));
  console.log(`가짜 Bitbucket: BITBUCKET_API_URL=${m.api}`);
}
