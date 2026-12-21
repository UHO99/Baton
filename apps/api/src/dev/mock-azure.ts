/**
 * 테스트·로컬 시연용 가짜 Azure DevOps (REST 7.1 일부).
 * 저장소·refs·커밋·트리·blob·push·비교·PR·브랜치 정책·파이프라인·파일 글·서비스 훅을 메모리에서 흉내 낸다.
 * - 조직 주소: <url>/contoso · 토큰(Basic, 사용자 이름 없이): AZ_ADMIN(프로젝트 관리자), AZ_CONTRIB(기여자: 정책·훅·파이프라인 403), 그 밖은 401
 * - 프로젝트 "Shop App"(공백 있음)의 저장소 shop (main), 빈 저장소 empty
 * - /_mock/push: 개발자가 git push 한 것처럼 브랜치에 커밋을 올린다 · /_mock/complete: PR 을 머지한다
 * 직접 실행: MOCK_AZURE_PORT=4997 tsx src/dev/mock-azure.ts
 */
import { createHash, randomBytes, randomUUID } from "node:crypto";
import { createServer, type IncomingMessage, type Server, type ServerResponse } from "node:http";
import { pathToFileURL } from "node:url";

export const AZ_ADMIN = "azpat-admin-0123456789abcdef0123456789";
export const AZ_CONTRIB = "azpat-contrib-0123456789abcdef012345678";
export const AZ_ORG = "contoso";

type File = { blob: string; mode: string };
interface Pull {
  pullRequestId: number;
  sourceRefName: string;
  targetRefName: string;
  title: string;
  description: string;
  status: "active" | "abandoned" | "completed";
  isDraft: boolean;
  creationDate: string;
  lastMergeCommit: { commitId: string } | null;
}
interface Repo {
  id: string;
  name: string;
  branches: Record<string, string>;
  defaultBranch: string | null;
  pulls: Pull[];
}
export interface MockAzureState {
  project: { id: string; name: string };
  repos: Repo[];
  commits: Record<string, { files: Record<string, File>; parents: string[]; message: string; tree: string; author?: { name: string; email: string } }>;
  blobs: Record<string, string>;
  policies: { id: number; isEnabled: boolean; isBlocking: boolean; type: { id: string }; settings: Record<string, any> }[];
  pipelines: { id: number; name: string; folder: string; path: string; repoId: string; revision: number; variables: Record<string, { value: string | null; isSecret?: boolean }> }[];
  hooks: { id: string; eventType: string; url: string; headers: string; projectId: string; repository: string }[];
  /** 내 PC 주소로 가는 서비스 훅을 막는다 */
  rejectLocalHooks: boolean;
  /** 작업 항목 (가져오기 시험용). fields 는 Azure 가 주는 이름 그대로 */
  workItems: { id: number; fields: Record<string, unknown> }[];
  /** 작업 항목 읽기 권한이 없는 토큰 흉내 */
  denyWorkItems?: boolean;
  log: string[];
}

const TYPES = [
  { id: "fa4e907d-c16b-4a4c-9dfa-4906e5d171dd", displayName: "Minimum number of reviewers" },
  { id: "fa4e907d-c16b-4a4c-9dfa-4916e5d171ab", displayName: "Require a merge strategy" },
  { id: "0609b952-1397-4640-95ec-e00a01b2c241", displayName: "Build" },
  { id: "40e92b44-2fe1-4dd6-b3d8-74a9c21d0c6e", displayName: "Work item linking" },
];

export async function startMockAzure(port = 0): Promise<{ url: string; org: string; close: () => Promise<void>; server: Server; state: MockAzureState }> {
  const sha = () => randomBytes(20).toString("hex");
  const blobSha = (b64: string) => createHash("sha1").update(`blob:${b64}`).digest("hex");
  const state: MockAzureState = {
    project: { id: randomUUID(), name: "Shop App" },
    repos: [],
    commits: {},
    blobs: {},
    policies: [],
    pipelines: [],
    hooks: [],
    rejectLocalHooks: false,
    workItems: [],
    log: [],
  };
  let ids = 10;
  let url = "";

  const commit = (files: Record<string, File>, parents: string[], message: string, author?: { name: string; email: string }) => {
    const c = sha();
    state.commits[c] = { files, parents, message, tree: sha(), author };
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
  state.repos.push({ id: randomUUID(), name: "shop", branches: { main: init }, defaultBranch: "main", pulls: [] }, { id: randomUUID(), name: "empty", branches: {}, defaultBranch: null, pulls: [] });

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
  const orgUrl = () => `${url}/${AZ_ORG}`;
  const webUrl = (r: Repo) => `${orgUrl()}/${encodeURIComponent(state.project.name)}/_git/${r.name}`;
  const view = (r: Repo) => ({
    id: r.id,
    name: r.name,
    defaultBranch: r.defaultBranch ? `refs/heads/${r.defaultBranch}` : undefined,
    webUrl: webUrl(r),
    remoteUrl: `https://${AZ_ORG}@dev.azure.test/${AZ_ORG}/${encodeURIComponent(state.project.name)}/_git/${r.name}`,
    project: state.project,
  });
  const pullView = (r: Repo, p: Pull) => ({ ...p, repository: { id: r.id, name: r.name } });
  const resolve = (r: Repo, v: string, type: string | null) => (type === "commit" ? (state.commits[v] ? v : null) : (r.branches[v] ?? (state.commits[v] ? v : null)));

  async function body(req: IncomingMessage): Promise<any> {
    const chunks: Buffer[] = [];
    for await (const c of req) chunks.push(c as Buffer);
    const raw = Buffer.concat(chunks).toString("utf8");
    return raw ? JSON.parse(raw) : {};
  }
  const send = (res: ServerResponse, status: number, data?: unknown) => {
    res.writeHead(status, { "content-type": "application/json" });
    res.end(data === undefined ? "" : JSON.stringify(data));
  };
  const err = (res: ServerResponse, status: number, message: string) => send(res, status, { $id: "1", message, typeKey: "Error" });

  const server = createServer(async (req, res) => {
    const u = new URL(req.url ?? "/", url);
    state.log.push(`${req.method} ${u.pathname}`);
    try {
      // ───── 시험 도구 ─────
      if (u.pathname === "/_mock/push" && req.method === "POST") {
        const b = await body(req);
        const r = state.repos.find((x) => x.name === (b.repo ?? "shop"))!;
        const parent = r.branches[b.branch] ?? r.branches[r.defaultBranch!]!;
        r.branches[b.branch] = commit(textFiles(b.files ?? {}, state.commits[parent]!.files), [parent], b.message ?? "push");
        return send(res, 200, { sha: r.branches[b.branch] });
      }
      if (u.pathname === "/_mock/complete" && req.method === "POST") {
        const b = await body(req);
        const r = state.repos.find((x) => x.name === (b.repo ?? "shop"))!;
        const p = r.pulls.find((x) => x.pullRequestId === b.id)!;
        const src = r.branches[p.sourceRefName.slice(11)]!;
        const tgt = r.branches[p.targetRefName.slice(11)]!;
        const mc = commit({ ...state.commits[tgt]!.files, ...state.commits[src]!.files }, [tgt, src], `Merged PR ${p.pullRequestId}`);
        r.branches[p.targetRefName.slice(11)] = mc;
        Object.assign(p, { status: "completed", lastMergeCommit: { commitId: mc } });
        return send(res, 200, pullView(r, p));
      }

      if (u.searchParams.get("api-version") !== "7.1") return err(res, 400, "api-version 이 필요합니다");
      const m = new RegExp(`^/${AZ_ORG}(/.*)$`).exec(u.pathname);
      if (!m) return err(res, 404, "organization not found");
      const auth = Buffer.from((req.headers.authorization ?? "").replace(/^Basic /, ""), "base64").toString();
      const tok = auth.startsWith(":") ? auth.slice(1) : null;
      if (tok !== AZ_ADMIN && tok !== AZ_CONTRIB) {
        // 실제 Azure DevOps 처럼 로그인 페이지로 보낸다 (fedauthredirect 를 막으면 401)
        if (req.headers["x-tfs-fedauthredirect"] === "Suppress") return err(res, 401, "TF400813: The user is not authorized to access this resource.");
        res.writeHead(203, { "content-type": "text/html" });
        return res.end("<html>sign in</html>");
      }
      const admin = tok === AZ_ADMIN;
      const forbid = () => err(res, 403, "TF401027: You need the Git 'Edit policies' permission to perform this action.");
      const M = req.method;
      let rest = m[1]!;

      // 서비스 훅 (조직 단위)
      if (rest === "/_apis/hooks/subscriptions" && M === "POST") {
        if (!admin) return err(res, 403, "Access denied. You need Edit subscriptions permissions");
        const b = await body(req);
        const host = new URL(b.consumerInputs.url).hostname;
        if (state.rejectLocalHooks && ["localhost", "127.0.0.1"].includes(host)) return err(res, 400, "The URL is not reachable");
        const h = { id: randomUUID(), eventType: b.eventType, url: b.consumerInputs.url, headers: b.consumerInputs.httpHeaders ?? "", projectId: b.publisherInputs.projectId, repository: b.publisherInputs.repository };
        state.hooks.push(h);
        return send(res, 200, { id: h.id, eventType: h.eventType });
      }
      let r = /^\/_apis\/hooks\/subscriptions\/([^/]+)$/.exec(rest);
      if (r && M === "DELETE") {
        const before = state.hooks.length;
        state.hooks = state.hooks.filter((h) => h.id !== r![1]);
        return before === state.hooks.length ? err(res, 404, "subscription not found") : send(res, 204);
      }

      // 프로젝트 (이름 또는 ID)
      const pm = /^\/([^/]+)(\/_apis\/.*)$/.exec(rest);
      if (!pm) return err(res, 404, "not found");
      const proj = decodeURIComponent(pm[1]!);
      if (proj !== state.project.name && proj !== state.project.id) return err(res, 404, `TF200016: The following project does not exist: ${proj}`);
      rest = pm[2]!;

      // 작업 항목: WIQL 로 번호를 찾고, 번호로 내용을 읽는다 (질의는 닫힌 상태만 걸러 흉내 낸다)
      if (rest === "/_apis/wit/wiql" && M === "POST") {
        if (state.denyWorkItems) return err(res, 401, "TF401444: Work Items (Read) scope is required");
        const b = await body(req);
        if (typeof b.query !== "string" || !/FROM WorkItems/i.test(b.query)) return err(res, 400, "WIQL query required");
        const closed = ["Closed", "Done", "Removed", "Resolved"];
        const top = Number(u.searchParams.get("$top") ?? 20000);
        const hits = state.workItems.filter((w) => !closed.includes(String(w.fields["System.State"]))).slice(0, top);
        return send(res, 200, { workItems: hits.map((w) => ({ id: w.id })) });
      }
      if (rest === "/_apis/wit/workitems" && M === "GET") {
        if (state.denyWorkItems) return err(res, 401, "TF401444: Work Items (Read) scope is required");
        const ids = (u.searchParams.get("ids") ?? "").split(",").filter(Boolean).map(Number);
        if (ids.length > 200) return err(res, 400, "VS402337: The number of work items requested exceeds the limit of 200");
        return send(res, 200, { count: ids.length, value: state.workItems.filter((w) => ids.includes(w.id)).map((w) => ({ id: w.id, fields: w.fields })) });
      }
      if (rest === "/_apis/policy/types" && M === "GET") return send(res, 200, { count: TYPES.length, value: TYPES });
      if (rest === "/_apis/policy/configurations" && M === "POST") {
        if (!admin) return forbid();
        const b = await body(req);
        if (!TYPES.some((t) => t.id === b.type?.id)) return err(res, 400, "unknown policy type");
        if (b.settings?.minimumApproverCount !== undefined && b.settings.minimumApproverCount < 1) return err(res, 400, "minimumApproverCount must be at least 1");
        if (b.settings?.buildDefinitionId !== undefined && !state.pipelines.some((p) => p.id === b.settings.buildDefinitionId)) return err(res, 400, "build definition not found");
        const p = { id: ++ids, isEnabled: !!b.isEnabled, isBlocking: !!b.isBlocking, type: { id: b.type.id }, settings: b.settings };
        state.policies.push(p);
        return send(res, 200, p);
      }
      r = /^\/_apis\/policy\/configurations\/(\d+)$/.exec(rest);
      if (r) {
        const p = state.policies.find((x) => x.id === Number(r![1]));
        if (M === "GET") return p ? send(res, 200, p) : err(res, 404, "policy not found");
        if (!admin) return forbid();
        if (!p) return err(res, 404, "policy not found");
        if (M === "DELETE") {
          state.policies = state.policies.filter((x) => x !== p);
          return send(res, 204);
        }
        if (M === "PUT") {
          const b = await body(req);
          Object.assign(p, { isEnabled: !!b.isEnabled, isBlocking: !!b.isBlocking, settings: b.settings });
          return send(res, 200, p);
        }
      }
      if (rest === "/_apis/pipelines" && M === "GET") return send(res, 200, { count: state.pipelines.length, value: state.pipelines.map(({ id, name, folder }) => ({ id, name, folder })) });
      if (rest === "/_apis/pipelines" && M === "POST") {
        if (!admin) return err(res, 403, "TF50309: needs Edit build pipeline permission");
        const b = await body(req);
        if (state.pipelines.some((p) => p.name === b.name && p.folder === b.folder)) return err(res, 409, "pipeline already exists");
        const p = { id: ++ids, name: b.name, folder: b.folder, path: b.configuration.path, repoId: b.configuration.repository.id, revision: 1, variables: {} };
        state.pipelines.push(p);
        return send(res, 200, { id: p.id, name: p.name, folder: p.folder });
      }

      // 빌드 정의 (파이프라인 변수). 비밀 값은 GET 에 null 로 나오고, PUT 에 null 로 보내면 secretsSource 가 맞을 때만 옛 값을 지킨다
      const dm = /^\/_apis\/build\/definitions\/(\d+)$/.exec(rest);
      if (dm) {
        const p = state.pipelines.find((x) => x.id === Number(dm[1]));
        if (!p) return err(res, 404, "definition not found");
        const view = () => ({
          id: p.id,
          name: p.name,
          revision: p.revision,
          path: p.folder,
          process: { type: 2, yamlFilename: p.path },
          repository: { id: p.repoId, type: "TfsGit" },
          variables: Object.fromEntries(Object.entries(p.variables).map(([k, v]) => [k, v.isSecret ? { value: null, isSecret: true } : { value: v.value }])),
        });
        if (M === "GET") return send(res, 200, view());
        if (M === "PUT") {
          if (!admin) return err(res, 403, "TF215106: needs Edit build pipeline permission");
          const b = await body(req);
          if (b.revision !== p.revision) return err(res, 409, "TF215032: The definition has been modified (revision mismatch)");
          // 정의의 다른 칸을 빼먹으면 진짜 Azure 는 지워 버린다: process·repository 가 없으면 거부
          if (!b.process || !b.repository) return err(res, 400, "process and repository are required");
          const keep = u.searchParams.get("secretsSourceDefinitionId") === String(p.id) && u.searchParams.get("secretsSourceDefinitionRevision") === String(p.revision);
          const next: typeof p.variables = {};
          for (const [k, v] of Object.entries((b.variables ?? {}) as Record<string, { value: string | null; isSecret?: boolean }>))
            next[k] = v.isSecret && v.value === null ? { value: keep ? (p.variables[k]?.value ?? null) : null, isSecret: true } : { value: v.value, isSecret: !!v.isSecret };
          p.variables = next;
          p.revision++;
          return send(res, 200, view());
        }
      }

      // 저장소
      const rm = /^\/_apis\/git\/repositories\/([^/]+)(\/.*)?$/.exec(rest);
      if (!rm) return err(res, 404, `${M} ${rest} not found`);
      const repo = state.repos.find((x) => x.id === decodeURIComponent(rm[1]!) || x.name === decodeURIComponent(rm[1]!));
      if (!repo) return err(res, 404, "TF401019: The Git repository with name or identifier does not exist");
      const sub = rm[2] ?? "";
      if (!sub && M === "GET") return send(res, 200, view(repo));

      if (sub === "/refs" && M === "GET") {
        const f = u.searchParams.get("filter") ?? "";
        const value = Object.entries(repo.branches)
          .map(([n, c]) => ({ name: `refs/heads/${n}`, objectId: c }))
          .filter((x) => x.name.slice(5).startsWith(f));
        return send(res, 200, { count: value.length, value });
      }
      if (sub === "/refs" && M === "POST") {
        const b = (await body(req)) as { name: string; oldObjectId: string; newObjectId: string }[];
        const value = b.map((x) => {
          const n = x.name.slice(11);
          const cur = repo.branches[n] ?? "0".repeat(40);
          if (cur !== x.oldObjectId) return { name: x.name, success: false, updateStatus: "staleOldObjectId" };
          if (!state.commits[x.newObjectId]) return { name: x.name, success: false, updateStatus: "invalidRefName" };
          repo.branches[n] = x.newObjectId;
          return { name: x.name, success: true, updateStatus: "succeeded", newObjectId: x.newObjectId };
        });
        return send(res, 200, { count: value.length, value });
      }
      r = /^\/commits\/([0-9a-f]{40})$/.exec(sub);
      if (r && M === "GET") {
        const c = state.commits[r[1]!];
        return c ? send(res, 200, { commitId: r[1], treeId: c.tree, comment: c.message }) : err(res, 404, "commit not found");
      }
      r = /^\/trees\/([0-9a-f]{40})$/.exec(sub);
      if (r && M === "GET") {
        const id = Object.keys(state.commits).find((k) => state.commits[k]!.tree === r![1]);
        if (!id) return err(res, 404, "tree not found");
        const files = state.commits[id]!.files;
        const dirs = new Set<string>();
        for (const p of Object.keys(files)) {
          const parts = p.split("/");
          for (let i = 1; i < parts.length; i++) dirs.add(parts.slice(0, i).join("/"));
        }
        const treeEntries = [
          ...[...dirs].map((d) => ({ relativePath: d, mode: "40000", objectId: sha(), gitObjectType: "tree" })),
          ...Object.entries(files).map(([p, f]) => ({ relativePath: p, mode: f.mode, objectId: f.blob, gitObjectType: "blob" })),
        ];
        return send(res, 200, { objectId: r[1], treeEntries });
      }
      r = /^\/blobs\/([0-9a-f]+)$/.exec(sub);
      if (r && M === "GET") {
        const b = state.blobs[r[1]!];
        if (b === undefined) return err(res, 404, "blob not found");
        res.writeHead(200, { "content-type": "application/octet-stream" });
        return res.end(Buffer.from(b, "base64"));
      }
      if (sub === "/items" && M === "GET") {
        const c = resolve(repo, u.searchParams.get("versionDescriptor.version") ?? repo.defaultBranch ?? "", u.searchParams.get("versionDescriptor.versionType"));
        const f = c ? state.commits[c]!.files[(u.searchParams.get("path") ?? "").replace(/^\//, "")] : undefined;
        if (!f) return err(res, 404, "TF401174: The item could not be found");
        return send(res, 200, { path: u.searchParams.get("path"), objectId: f.blob, content: Buffer.from(state.blobs[f.blob]!, "base64").toString("utf8") });
      }

      // push: oldObjectId 가 지금 브랜치와 다르면 409
      if (sub === "/pushes" && M === "POST") {
        const b = await body(req);
        const ru = b.refUpdates[0];
        const n = ru.name.slice(11);
        const cur = repo.branches[n];
        if (!cur) return err(res, 400, "branch not found");
        if (cur !== ru.oldObjectId) return err(res, 409, `TF401028: The reference '${ru.name}' has already been updated by another client`);
        const files = { ...state.commits[cur]!.files };
        for (const ch of b.commits[0].changes as any[]) {
          const p = String(ch.item.path).replace(/^\//, "");
          const has = !!files[p];
          if (ch.changeType === "add" || ch.changeType === "edit") {
            if (ch.changeType === "add" && has) return err(res, 400, `TF402454: the file ${p} already exists`);
            if (ch.changeType === "edit" && !has) return err(res, 400, `TF402455: the file ${p} does not exist`);
            if (ch.newContent.contentType !== "base64encoded") return err(res, 400, "unexpected content type");
            const blob = blobSha(ch.newContent.content);
            state.blobs[blob] = ch.newContent.content;
            files[p] = { blob, mode: files[p]?.mode ?? "100644" };
          } else if (ch.changeType === "delete") {
            if (!has) return err(res, 400, `TF402455: the file ${p} does not exist`);
            delete files[p];
          } else return err(res, 400, `unknown changeType ${ch.changeType}`);
        }
        const c = commit(files, [cur], b.commits[0].comment, b.commits[0].author);
        repo.branches[n] = c;
        return send(res, 201, { pushId: ++ids, commits: [{ commitId: c }], refUpdates: [{ name: ru.name, newObjectId: c }] });
      }

      // 비교: aheadCount = target 에만 있는 커밋, behindCount = base 에만 있는 커밋, 바뀐 것은 공통 조상 → target
      if (sub === "/diffs/commits" && M === "GET") {
        const base = resolve(repo, u.searchParams.get("baseVersion")!, u.searchParams.get("baseVersionType"));
        const tgt = resolve(repo, u.searchParams.get("targetVersion")!, u.searchParams.get("targetVersionType"));
        if (!base || !tgt) return err(res, 404, "TF401175: The version descriptor could not be resolved");
        const ab = ancestors(base);
        const at = ancestors(tgt);
        const mb = [...ab].find((c) => at.has(c) && ![...at].some((x) => x !== c && ab.has(x) && ancestors(x).has(c)));
        const a = mb ? state.commits[mb]!.files : {};
        const t = state.commits[tgt]!.files;
        const changes = [...new Set([...Object.keys(a), ...Object.keys(t)])]
          .filter((k) => a[k]?.blob !== t[k]?.blob)
          .map((k) => ({ item: { path: `/${k}`, gitObjectType: "blob" }, changeType: !a[k] ? "add" : !t[k] ? "delete" : "edit" }));
        return send(res, 200, {
          aheadCount: [...at].filter((c) => !ab.has(c)).length,
          behindCount: [...ab].filter((c) => !at.has(c)).length,
          commonCommit: mb,
          changes,
        });
      }

      // PR
      if (sub === "/pullrequests" && M === "GET") {
        const st = u.searchParams.get("searchCriteria.status") ?? "active";
        const src = u.searchParams.get("searchCriteria.sourceRefName");
        const tgt = u.searchParams.get("searchCriteria.targetRefName");
        const value = repo.pulls
          .filter((x) => (st === "all" || x.status === st) && (!src || x.sourceRefName === src) && (!tgt || x.targetRefName === tgt))
          .sort((a, b) => b.pullRequestId - a.pullRequestId)
          .slice(0, Number(u.searchParams.get("$top") ?? 100));
        return send(res, 200, { count: value.length, value: value.map((x) => pullView(repo, x)) });
      }
      if (sub === "/pullrequests" && M === "POST") {
        const b = await body(req);
        if (!repo.branches[String(b.sourceRefName).slice(11)]) return err(res, 400, "TF401398: The pull request cannot be activated because the source branch does not exist");
        if ((b.description ?? "").length > 4000) return err(res, 400, "description is too long");
        const dup = repo.pulls.find((x) => x.status === "active" && x.sourceRefName === b.sourceRefName && x.targetRefName === b.targetRefName);
        if (dup) return err(res, 409, `TF401179: An active pull request for the source and target branch already exists`);
        const p: Pull = {
          pullRequestId: ++ids,
          sourceRefName: b.sourceRefName,
          targetRefName: b.targetRefName,
          title: b.title,
          description: b.description ?? "",
          status: "active",
          isDraft: !!b.isDraft,
          creationDate: new Date().toISOString(),
          lastMergeCommit: null,
        };
        repo.pulls.push(p);
        return send(res, 201, pullView(repo, p));
      }
      return err(res, 404, `${M} ${sub} not found`);
    } catch (e) {
      return err(res, 500, (e as Error).message);
    }
  });
  await new Promise<void>((r) => server.listen(port, "127.0.0.1", r));
  url = `http://127.0.0.1:${(server.address() as { port: number }).port}`;
  return { url, org: `${url}/${AZ_ORG}`, server, state, close: () => new Promise((r) => server.close(() => r())) };
}

if (import.meta.url === pathToFileURL(process.argv[1] ?? "").href) {
  const m = await startMockAzure(Number(process.env.MOCK_AZURE_PORT ?? 4997));
  console.log(`가짜 Azure DevOps: ${m.org}`);
}
