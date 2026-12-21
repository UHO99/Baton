/** Jira Cloud REST API (v3). 메일 + API 토큰(Basic). 이슈 가져오기에 쓰는 읽기만 한다 */
import { HostError } from "./errors.js";

export class JiraError extends HostError {
  constructor(status: number, message: string) {
    super(status, message, "Jira");
  }
}

/** https://acme.atlassian.net/jira/… 같은 주소 → https://acme.atlassian.net (내 PC 시험 서버는 http 도) */
export function normalizeJiraUrl(raw: string, env: NodeJS.ProcessEnv = process.env): string {
  let u: URL;
  try {
    u = new URL(raw.trim());
  } catch {
    throw new JiraError(400, "Jira 주소가 올바르지 않습니다 (예: https://acme.atlassian.net)");
  }
  const loopback = ["localhost", "127.0.0.1", "[::1]"].includes(u.hostname);
  if (u.protocol !== "https:" && !(u.protocol === "http:" && loopback && env.NODE_ENV !== "production")) {
    throw new JiraError(400, "Jira 주소는 https:// 로 시작해야 합니다");
  }
  if (u.username || u.password) throw new JiraError(400, "Jira 주소에는 계정을 넣지 않습니다");
  // 사이트 주소만 쓴다 (Jira Cloud 는 사이트 바로 아래에 /rest/api/3 이 있다)
  return u.origin;
}

export interface JiraIssue {
  id: string;
  key: string;
  fields: {
    summary?: string;
    description?: unknown;
    labels?: string[];
    priority?: { name?: string } | null;
    issuetype?: { name?: string } | null;
    assignee?: { displayName?: string; emailAddress?: string } | null;
  };
}

export class JiraClient {
  constructor(
    readonly baseUrl: string,
    private readonly email: string,
    private readonly token: string,
  ) {}

  private async req<T>(path: string): Promise<T> {
    let res: Response;
    try {
      res = await fetch(`${this.baseUrl}${path}`, {
        headers: {
          authorization: `Basic ${Buffer.from(`${this.email}:${this.token}`).toString("base64")}`,
          accept: "application/json",
          "user-agent": "control-plane",
        },
        redirect: "manual",
      });
    } catch (e) {
      throw new JiraError(502, `Jira 에 닿지 않습니다 (${this.baseUrl}): ${(e as Error).message}`);
    }
    if (res.status >= 300 && res.status < 400) throw new JiraError(401, "Jira 가 로그인 화면으로 보냈습니다. 메일과 API 토큰을 확인하세요");
    if (!res.ok) {
      const j = (await res.json().catch(() => ({}))) as { errorMessages?: string[]; message?: string };
      throw new JiraError(res.status, j.errorMessages?.join(", ") || j.message || `Jira API 오류 (${res.status})`);
    }
    return (await res.json()) as T;
  }

  myself() {
    return this.req<{ accountId: string; displayName: string }>("/rest/api/3/myself");
  }

  project(key: string) {
    return this.req<{ id: string; key: string; name: string }>(`/rest/api/3/project/${encodeURIComponent(key)}`);
  }

  /** 끝나지 않은(상태 분류가 «완료»가 아닌) 이슈, 최근 것부터 최대 max 개 */
  async openIssues(projectKey: string, max = 300): Promise<JiraIssue[]> {
    const jql = `project = "${projectKey}" AND statusCategory != Done ORDER BY created DESC`;
    const fields = "summary,description,labels,priority,issuetype,assignee";
    const out: JiraIssue[] = [];
    let next: string | undefined;
    for (let page = 0; page < 10 && out.length < max; page++) {
      const q = new URLSearchParams({ jql, fields, maxResults: "100" });
      if (next) q.set("nextPageToken", next);
      const r = await this.req<{ issues: JiraIssue[]; nextPageToken?: string; isLast?: boolean }>(`/rest/api/3/search/jql?${q}`);
      out.push(...r.issues);
      if (r.isLast || !r.nextPageToken) break;
      next = r.nextPageToken;
    }
    return out.slice(0, max);
  }
}
