/**
 * 가짜 Jira Cloud (시험용). 메일+API 토큰(Basic)으로 들어오고, 내 정보·프로젝트·JQL 검색(다음 쪽 토큰)만 흉내 낸다.
 * 설명은 Jira 처럼 ADF(Atlassian Document Format)로 준다.
 */
import { createServer, type Server, type ServerResponse } from "node:http";

export const JIRA_EMAIL = "lead@example.com";
export const JIRA_TOKEN = "ATATT3xFfGF0-mock-jira-token";

export interface MockJiraIssue {
  id: string;
  key: string;
  project: string;
  summary: string;
  /** ADF 문서 (없으면 null) */
  description?: unknown;
  status: "To Do" | "In Progress" | "Done";
  labels?: string[];
  priority?: string;
  issuetype?: string;
  assignee?: { displayName: string; emailAddress?: string } | null;
}

export interface MockJiraState {
  projects: { key: string; name: string }[];
  issues: MockJiraIssue[];
  /** 한 쪽에 몇 개씩 줄지 (다음 쪽 토큰을 시험하려고 줄일 수 있다) */
  pageSize: number;
  log: string[];
}

export async function startMockJira(port = 0): Promise<{ url: string; close: () => Promise<void>; server: Server; state: MockJiraState }> {
  const state: MockJiraState = { projects: [{ key: "ACME", name: "Acme 웹" }], issues: [], pageSize: 100, log: [] };
  const send = (res: ServerResponse, status: number, data: unknown) => {
    res.writeHead(status, { "content-type": "application/json" });
    res.end(JSON.stringify(data));
  };
  const server = createServer((req, res) => {
    const u = new URL(req.url ?? "/", "http://x");
    state.log.push(`${req.method} ${u.pathname}${u.search}`);
    const basic = Buffer.from((req.headers.authorization ?? "").replace(/^Basic /, ""), "base64").toString();
    if (basic !== `${JIRA_EMAIL}:${JIRA_TOKEN}`) return send(res, 401, { errorMessages: ["Client must be authenticated to access this resource."] });

    if (req.method === "GET" && u.pathname === "/rest/api/3/myself") return send(res, 200, { accountId: "acc-1", displayName: "팀장", emailAddress: JIRA_EMAIL });
    const proj = /^\/rest\/api\/3\/project\/([^/]+)$/.exec(u.pathname);
    if (req.method === "GET" && proj) {
      const p = state.projects.find((x) => x.key === decodeURIComponent(proj[1]!));
      return p ? send(res, 200, { id: "10000", key: p.key, name: p.name }) : send(res, 404, { errorMessages: ["No project could be found with key."] });
    }
    if (req.method === "GET" && u.pathname === "/rest/api/3/search/jql") {
      const jql = u.searchParams.get("jql") ?? "";
      const key = /project\s*=\s*"?([A-Z][A-Z0-9_]*)"?/.exec(jql)?.[1];
      if (!key) return send(res, 400, { errorMessages: ["JQL 에 project 가 없습니다"] });
      const notDone = /statusCategory\s*!=\s*Done/i.test(jql);
      const all = state.issues.filter((i) => i.project === key && (!notDone || i.status !== "Done")).sort((a, b) => Number(b.id) - Number(a.id));
      const per = Math.min(Number(u.searchParams.get("maxResults") ?? 50), state.pageSize);
      const start = Number(u.searchParams.get("nextPageToken") ?? 0);
      const page = all.slice(start, start + per);
      const isLast = start + per >= all.length;
      return send(res, 200, {
        issues: page.map((i) => ({
          id: i.id,
          key: i.key,
          fields: {
            summary: i.summary,
            description: i.description ?? null,
            labels: i.labels ?? [],
            priority: i.priority ? { name: i.priority } : null,
            issuetype: { name: i.issuetype ?? "작업" },
            assignee: i.assignee ?? null,
            status: { name: i.status },
          },
        })),
        ...(isLast ? { isLast: true } : { isLast: false, nextPageToken: String(start + per) }),
      });
    }
    send(res, 404, { errorMessages: ["not found"] });
  });
  await new Promise<void>((r) => server.listen(port, "127.0.0.1", r));
  const addr = server.address() as { port: number };
  return { url: `http://127.0.0.1:${addr.port}`, server, state, close: () => new Promise<void>((r) => server.close(() => r())) };
}
