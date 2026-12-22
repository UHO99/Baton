/**
 * 이미 쓰던 이슈를 티켓으로 가져오기: 프로젝트에 연결된 저장소(GitHub 이슈·GitLab 이슈·Azure Boards 작업 항목)의 열린 것만.
 * 팀장이 목록을 보고 골라서 가져온다. 한 번 옮겨 오는 것이라 가져온 뒤에는 맞추지 않고, 같은 이슈는 두 번 가져오지 않는다.
 */
import { and, eq, inArray } from "drizzle-orm";
import type { Priority } from "@cp/shared";
import type { Db } from "../db/client.js";
import { z } from "zod";
import { azureLinks, bitbucketLinks, gitlabLinks, jiraLinks, memberships, projects, repoLinks, ticketImports, tickets, users } from "../db/schema.js";
import { open, seal } from "../deploy/secrets.js";
import type { GithubAppClient } from "../github/app-client.js";
import { AzureClient } from "../repo/azure-client.js";
import { HostError } from "../repo/errors.js";
import { GitlabClient } from "../repo/gitlab-client.js";
import { JiraClient, normalizeJiraUrl } from "../repo/jira-client.js";
import { type Actor, require } from "./access.js";
import { DomainError, forbidden, invalid, notFound } from "./errors.js";
import { matchTopic, matchTopics, parsePriority } from "./notion-read.js";
import type { TicketsService } from "./tickets.service.js";

export type ImportSource = "github" | "gitlab" | "azure" | "jira";

/** 바깥 이슈 하나 (출처마다 다른 모양을 이것으로 맞춘다) */
export interface ExternalIssue {
  /** 출처 안에서 유일한 값 (중복 확인용). 예: team/shop#12 */
  externalId: string;
  /** 화면에 보일 짧은 번호. 예: #12, ACME-31 */
  ref: string;
  title: string;
  body: string;
  criteria: string[];
  labels: string[];
  /** 첫 담당자를 가리키는 이름들 (아이디·표시 이름·메일 앞부분). 멤버 이름이나 GitHub 아이디와 맞춰 본다 */
  assignee: string[] | null;
  priority: Priority | null;
  url: string;
  /** 작업 항목 종류 (Azure: Bug·User Story, Jira: 버그·작업) */
  kind?: string;
}

export interface IssueSourceInfo {
  kind: ImportSource;
  /** 저장소·프로젝트 이름 */
  name: string;
}

/** 한 번에 보이고 가져오는 최대 개수 */
export const MAX_ISSUES = 300;
const NAME: Record<ImportSource, string> = { github: "GitHub", gitlab: "GitLab", azure: "Azure Boards", jira: "Jira" };

const cut = (s: string, n: number) => (s.length > n ? `${s.slice(0, n - 1)}…` : s);
const nrm = (s: string) => s.toLowerCase().replace(/[\s_\-·.:/]/g, "");

/** 마크다운 체크 목록(- [ ] …)은 완료 조건으로 옮긴다 (본문은 그대로 둔다) */
export function taskList(md: string): string[] {
  return [...md.matchAll(/^\s*[-*]\s+\[[ xX]\]\s+(.+?)\s*$/gm)].map((m) => m[1]!).filter(Boolean);
}

/** 체크 목록 줄을 뺀 본문 (그 줄들은 완료 조건으로 옮긴다) */
const withoutTasks = (md: string) => md.replace(/^\s*[-*]\s+\[[ xX]\]\s+.+$\n?/gm, "");

const ENTITIES: Record<string, string> = { nbsp: " ", amp: "&", lt: "<", gt: ">", quot: '"', apos: "'", "#39": "'" };
/** Azure·Jira 가 주는 HTML → 읽을 수 있는 글 (목록은 - 로) */
export function htmlToText(html: string | null | undefined): string {
  if (!html) return "";
  return html
    .replace(/<br\s*\/?>/gi, "\n")
    .replace(/<li[^>]*>/gi, "\n- ")
    .replace(/<\/(p|div|h[1-6]|tr|ul|ol)>/gi, "\n")
    .replace(/<[^>]+>/g, "")
    .replace(/&(#\d+|#x[0-9a-f]+|[a-z]+\d*);/gi, (all, e: string) => {
      const k = e.toLowerCase();
      if (ENTITIES[k]) return ENTITIES[k]!;
      if (k.startsWith("#x")) return String.fromCodePoint(parseInt(k.slice(2), 16));
      if (k.startsWith("#")) return String.fromCodePoint(Number(k.slice(1)));
      return all;
    })
    .replace(/[ \t]+\n/g, "\n")
    .replace(/\n{3,}/g, "\n\n")
    .trim();
}

/** 글의 줄들 → 완료 조건 목록 (머리 기호 - * 1. 은 뗀다) */
export function lines(text: string): string[] {
  return text
    .split("\n")
    .map((l) => l.replace(/^\s*(?:(?:[-*•]|\d+[.)])\s+)+/, "").trim())
    .filter(Boolean);
}

/** 라벨에서 우선순위 찾기: «priority: high», «P1», «긴급» … */
export function priorityOf(labels: string[]): Priority | null {
  for (const l of labels) {
    const p = parsePriority(l.replace(/^(priority|prio|우선순위)\s*[:/=\-]?\s*/i, ""));
    if (p) return p;
  }
  return null;
}

const AZ_PRIORITY: Record<number, Priority> = { 1: "high", 2: "medium", 3: "low", 4: "low" };
/** Jira 기본 우선순위 이름 (바꾼 이름은 라벨처럼 맞춰 본다) */
const JIRA_PRIORITY: Record<string, Priority> = { highest: "urgent", blocker: "urgent", critical: "urgent", high: "high", major: "high", medium: "medium", low: "low", lowest: "low", minor: "low", trivial: "low" };

type Adf = { type?: string; text?: string; content?: Adf[]; attrs?: Record<string, unknown> };
/**
 * Jira 설명(ADF) → 마크다운에 가까운 글. 할 일 목록(체크 상자)은 완료 조건으로 따로 모은다.
 * 모르는 종류는 안의 글만 꺼낸다.
 */
export function adfToText(doc: unknown, criteria: string[] = []): string {
  const inline = (n: Adf): string => {
    if (n.type === "text") return n.text ?? "";
    if (n.type === "hardBreak") return "\n";
    if (n.type === "mention" || n.type === "emoji" || n.type === "status") return String(n.attrs?.text ?? n.attrs?.shortName ?? "");
    if (n.type === "inlineCard") return String(n.attrs?.url ?? "");
    return (n.content ?? []).map(inline).join("");
  };
  const block = (n: Adf, depth = 0): string => {
    const kids = n.content ?? [];
    switch (n.type) {
      case "doc":
        return kids.map((k) => block(k, depth)).filter(Boolean).join("\n\n");
      case "paragraph":
        return kids.map(inline).join("");
      case "heading":
        return `${"#".repeat(Math.min(Number(n.attrs?.level ?? 2), 6))} ${kids.map(inline).join("")}`;
      case "bulletList":
      case "orderedList":
        return kids.map((k, i) => `${"  ".repeat(depth)}${n.type === "orderedList" ? `${i + 1}.` : "-"} ${block(k, depth + 1).trimStart()}`).join("\n");
      case "listItem":
        return kids.map((k) => block(k, depth)).join("\n");
      case "taskList":
        return kids.map((k) => block(k, depth)).join("\n");
      case "taskItem": {
        const t = kids.map(inline).join("").trim();
        if (t) criteria.push(t);
        return `- [${n.attrs?.state === "DONE" ? "x" : " "}] ${t}`;
      }
      case "codeBlock":
        return `\`\`\`\n${kids.map(inline).join("")}\n\`\`\``;
      case "blockquote":
        return kids.map((k) => `> ${block(k, depth)}`).join("\n");
      case "rule":
        return "---";
      case "table":
        return kids.map((row) => (row.content ?? []).map((c) => (c.content ?? []).map((k) => block(k, depth)).join(" ")).join(" | ")).join("\n");
      default:
        return kids.length ? kids.map((k) => block(k, depth)).join("\n") : inline(n);
    }
  };
  if (!doc || typeof doc !== "object") return typeof doc === "string" ? doc : "";
  return block(doc as Adf).replace(/\n{3,}/g, "\n\n").trim();
}

export const LinkJira = z.object({
  baseUrl: z.string().trim().min(1, "Jira 주소를 넣으세요").max(300),
  email: z.email("Atlassian 계정 메일을 넣으세요").max(300),
  token: z.string().trim().min(10, "API 토큰을 넣으세요").max(500),
  projectKey: z
    .string()
    .trim()
    .toUpperCase()
    .regex(/^[A-Z][A-Z0-9_]{0,49}$/, "Jira 프로젝트 키는 ACME 처럼 영문 대문자로 시작합니다"),
});

export class IssueImportService {
  constructor(
    private readonly db: Db,
    private readonly gh: GithubAppClient | null,
    private readonly tickets: TicketsService,
  ) {}

  // ───────────── Jira 연결 (팀장) ─────────────

  private async jiraRow(projectId: string) {
    const [l] = await this.db.select().from(jiraLinks).where(eq(jiraLinks.projectId, projectId));
    return l ?? null;
  }

  /** 연결 상태. 토큰은 내보내지 않는다 */
  async jira(actor: Actor) {
    require(actor, "ticket.create");
    const l = await this.jiraRow(actor.projectId);
    return { link: l ? { baseUrl: l.baseUrl, email: l.email, projectKey: l.jiraProject, projectName: l.jiraProjectName, createdAt: l.createdAt } : null };
  }

  /** 메일·토큰으로 들어가 보고, 프로젝트가 보이면 봉인해 둔다 */
  async linkJira(actor: Actor, input: z.infer<typeof LinkJira>) {
    require(actor, "repo.manage");
    let baseUrl: string;
    try {
      baseUrl = normalizeJiraUrl(input.baseUrl);
    } catch (e) {
      throw invalid((e as Error).message);
    }
    const jira = new JiraClient(baseUrl, input.email, input.token);
    let name: string;
    try {
      await jira.myself();
      name = (await jira.project(input.projectKey)).name;
    } catch (e) {
      if (!(e instanceof HostError)) throw e;
      if (e.status === 401 || e.status === 403) throw invalid("Jira 가 메일·API 토큰을 받지 않습니다. id.atlassian.com 의 보안 > API 토큰에서 만든 토큰과, 그 계정의 메일인지 확인하세요");
      if (e.status === 404) throw invalid(`Jira 프로젝트 ${input.projectKey} 를 찾을 수 없습니다. 키가 맞는지, 이 계정이 그 프로젝트를 볼 수 있는지 확인하세요`);
      throw invalid(e.message);
    }
    const row = { orgId: actor.orgId, baseUrl, email: input.email, tokenSealed: seal(input.token), jiraProject: input.projectKey, jiraProjectName: name, linkedBy: actor.userId, createdAt: new Date() };
    await this.db.insert(jiraLinks).values({ projectId: actor.projectId, ...row }).onConflictDoUpdate({ target: jiraLinks.projectId, set: row });
    return this.jira(actor);
  }

  /** 연결 끊기. 이미 가져온 티켓은 그대로 (같은 이슈를 다시 이으면 중복으로 가져오지 않는다) */
  async unlinkJira(actor: Actor) {
    require(actor, "repo.manage");
    await this.db.delete(jiraLinks).where(eq(jiraLinks.projectId, actor.projectId));
    return { link: null };
  }

  private async jiraSource(projectId: string): Promise<IssueSourceInfo & { load: () => Promise<ExternalIssue[]> }> {
    const l = await this.jiraRow(projectId);
    if (!l) throw notFound("연결된 Jira 가 없습니다. 설정의 Jira 카드에서 먼저 연결하세요");
    return {
      kind: "jira",
      name: `${l.jiraProject} ${l.jiraProjectName}`,
      load: async () =>
        (await new JiraClient(l.baseUrl, l.email, open(l.tokenSealed)).openIssues(l.jiraProject, MAX_ISSUES)).map((i) => {
          const criteria: string[] = [];
          const body = adfToText(i.fields.description, criteria);
          const labels = i.fields.labels ?? [];
          const who = i.fields.assignee;
          const mail = who?.emailAddress ?? "";
          return {
            // 키(ACME-12)는 다른 프로젝트로 옮기면 바뀌므로 Jira 의 이슈 번호로 가리킨다
            externalId: i.id,
            ref: i.key,
            title: i.fields.summary ?? "",
            body,
            criteria: criteria.length ? criteria : taskList(body),
            labels,
            assignee: who ? [who.displayName ?? "", mail, mail.split("@")[0] ?? ""].filter(Boolean) : null,
            priority: JIRA_PRIORITY[(i.fields.priority?.name ?? "").toLowerCase()] ?? priorityOf([i.fields.priority?.name ?? "", ...labels]),
            url: `${l.baseUrl}/browse/${i.key}`,
            kind: i.fields.issuetype?.name ?? undefined,
          };
        }),
    };
  }

  /** 가져올 수 있는 곳 (바깥에 묻지 않고 연결만 본다) */
  async sources(actor: Actor) {
    require(actor, "ticket.create");
    const id = actor.projectId;
    const [gh] = await this.db.select({ n: repoLinks.fullName }).from(repoLinks).where(eq(repoLinks.projectId, id));
    const [gl] = await this.db.select({ n: gitlabLinks.fullName }).from(gitlabLinks).where(eq(gitlabLinks.projectId, id));
    const [az] = await this.db.select({ n: azureLinks.adoProject }).from(azureLinks).where(eq(azureLinks.projectId, id));
    const repo = gh ? { kind: "github" as const, name: gh.n } : gl ? { kind: "gitlab" as const, name: gl.n } : az ? { kind: "azure" as const, name: az.n } : null;
    const j = await this.jiraRow(id);
    return {
      repo: repo ? { ...repo, label: NAME[repo.kind] } : null,
      jira: j ? { kind: "jira" as const, name: `${j.jiraProject} ${j.jiraProjectName}`, label: NAME.jira } : null,
    };
  }

  private source(projectId: string, from: "repo" | "jira") {
    return from === "jira" ? this.jiraSource(projectId) : this.repoSource(projectId);
  }

  /** 연결된 저장소와, 그 저장소의 열린 이슈를 읽는 방법 */
  private async repoSource(projectId: string): Promise<IssueSourceInfo & { load: () => Promise<ExternalIssue[]> }> {
    const [gh] = await this.db.select().from(repoLinks).where(eq(repoLinks.projectId, projectId));
    if (gh) {
      const client = this.gh;
      if (!client) throw new DomainError("not_found", "GitHub App이 설정되지 않았습니다. 관리자에게 GITHUB_APP_ID 등 설정을 요청하세요");
      return {
        kind: "github",
        name: gh.fullName,
        load: async () =>
          (await client.openIssues(gh.installationId, gh.repoId, gh.fullName, MAX_ISSUES)).map((i) => {
            const labels = i.labels.map((l) => (typeof l === "string" ? l : (l.name ?? ""))).filter(Boolean);
            const body = i.body ?? "";
            return {
              externalId: `${gh.fullName}#${i.number}`,
              ref: `#${i.number}`,
              title: i.title,
              body,
              criteria: taskList(body),
              labels,
              assignee: i.assignees?.[0] ? [i.assignees[0].login] : null,
              priority: priorityOf(labels),
              url: i.html_url,
            };
          }),
      };
    }
    const [gl] = await this.db.select().from(gitlabLinks).where(eq(gitlabLinks.projectId, projectId));
    if (gl) {
      return {
        kind: "gitlab",
        name: gl.fullName,
        load: async () =>
          (await new GitlabClient(gl.baseUrl, open(gl.tokenSealed)).openIssues(gl.glProjectId, MAX_ISSUES)).map((i) => {
            const body = i.description ?? "";
            const a = i.assignees?.[0];
            return {
              // 저장소 이름은 바뀔 수 있어 GitLab 프로젝트 번호로 가리킨다
              externalId: `${gl.glProjectId}#${i.iid}`,
              ref: `#${i.iid}`,
              title: i.title,
              body,
              criteria: taskList(body),
              labels: i.labels,
              assignee: a ? [a.username, a.name] : null,
              priority: priorityOf(i.labels),
              url: i.web_url,
            };
          }),
      };
    }
    const [az] = await this.db.select().from(azureLinks).where(eq(azureLinks.projectId, projectId));
    if (az) {
      return {
        kind: "azure",
        name: az.adoProject,
        load: async () =>
          (await new AzureClient(az.baseUrl, open(az.tokenSealed)).openWorkItems(az.adoProject, MAX_ISSUES)).map((w) => {
            const f = w.fields;
            const labels = String(f["System.Tags"] ?? "")
              .split(";")
              .map((t) => t.trim())
              .filter(Boolean);
            const who = f["System.AssignedTo"] as { displayName?: string; uniqueName?: string } | undefined;
            const unique = who?.uniqueName ?? "";
            return {
              externalId: `${az.adoProjectId}#${w.id}`,
              ref: `#${w.id}`,
              title: String(f["System.Title"] ?? ""),
              body: htmlToText(f["System.Description"] ?? f["Microsoft.VSTS.TCM.ReproSteps"]),
              criteria: lines(htmlToText(f["Microsoft.VSTS.Common.AcceptanceCriteria"])),
              labels,
              assignee: who ? [who.displayName ?? "", unique, unique.split("@")[0] ?? ""].filter(Boolean) : null,
              priority: priorityOf(labels) ?? AZ_PRIORITY[Number(f["Microsoft.VSTS.Common.Priority"])] ?? null,
              url: `${az.baseUrl}/${encodeURIComponent(az.adoProject)}/_workitems/edit/${w.id}`,
              kind: f["System.WorkItemType"] ? String(f["System.WorkItemType"]) : undefined,
            };
          }),
      };
    }
    const [bb] = await this.db.select({ p: bitbucketLinks.projectId }).from(bitbucketLinks).where(eq(bitbucketLinks.projectId, projectId));
    if (bb) throw invalid("Bitbucket 저장소에는 가져올 이슈가 없습니다. 이슈를 Jira 에서 관리하면 Jira 에서 가져오세요");
    throw notFound("연결된 저장소가 없습니다. 설정에서 저장소를 먼저 연결하세요");
  }

  /** 바깥 서비스 오류 → 무엇을 고치면 되는지 알려 주는 문구 */
  private async load(src: IssueSourceInfo & { load: () => Promise<ExternalIssue[]> }): Promise<ExternalIssue[]> {
    try {
      return await src.load();
    } catch (e) {
      if (!(e instanceof HostError)) throw e;
      const denied = e.status === 401 || e.status === 403 || (src.kind === "github" && e.status === 422);
      if (denied) {
        throw forbidden(
          src.kind === "github"
            ? "GitHub App 에 이슈 읽기 권한이 없습니다. GitHub 의 App 설정 > Permissions 에서 Issues 를 Read-only 로 켜고, 조직(또는 계정)의 설치 화면에서 새 권한을 승인하세요"
            : src.kind === "gitlab"
              ? `GitLab 이 이슈 읽기를 거부했습니다: ${e.message}. 연결에 쓴 토큰에 api(또는 read_api) 범위가 있는지 확인하세요`
              : src.kind === "jira"
                ? `Jira 가 거부했습니다: ${e.message}. API 토큰이 만료됐거나 지워졌으면 설정의 Jira 카드에서 새 토큰으로 다시 연결하세요`
                : `Azure DevOps 가 작업 항목 읽기를 거부했습니다: ${e.message}. 연결에 쓴 토큰에 Work Items (Read) 범위를 더하고 다시 연결하세요`,
        );
      }
      if (e.status === 404) throw notFound(`${e.host}에서 찾을 수 없습니다: ${e.message}`);
      throw invalid(`${e.host} 오류: ${e.message}`);
    }
  }

  /** 이미 가져온 것: 바깥 번호 → 티켓 키 */
  private async imported(projectId: string, source: ImportSource, ids: string[]) {
    if (!ids.length) return new Map<string, string>();
    const rows = await this.db
      .select({ externalId: ticketImports.externalId, key: tickets.key })
      .from(ticketImports)
      .innerJoin(tickets, eq(tickets.id, ticketImports.ticketId))
      .where(and(eq(ticketImports.projectId, projectId), eq(ticketImports.source, source), inArray(ticketImports.externalId, ids)));
    return new Map(rows.map((r) => [r.externalId, r.key]));
  }

  private async members(projectId: string) {
    return this.db
      .select({ id: users.id, name: users.name, login: users.githubLogin })
      .from(memberships)
      .innerJoin(users, eq(users.id, memberships.userId))
      .where(eq(memberships.projectId, projectId));
  }

  private static match(members: { id: string; name: string; login: string }[], names: string[] | null) {
    for (const n of names ?? []) {
      const k = nrm(n);
      if (!k) continue;
      const hit = members.find((m) => nrm(m.name) === k || nrm(m.login) === k);
      if (hit) return hit;
    }
    return null;
  }

  /** 가져올 수 있는 열린 이슈 목록 (이미 가져온 것은 어느 티켓인지 함께) */
  async preview(actor: Actor, from: "repo" | "jira" = "repo") {
    require(actor, "ticket.create");
    const src = await this.source(actor.projectId, from);
    const items = await this.load(src);
    const done = await this.imported(actor.projectId, src.kind, items.map((i) => i.externalId));
    const people = await this.members(actor.projectId);
    return {
      source: { kind: src.kind, name: src.name, label: NAME[src.kind] },
      truncated: items.length >= MAX_ISSUES,
      items: items.map((i) => {
        const m = IssueImportService.match(people, i.assignee);
        return {
          externalId: i.externalId,
          ref: i.ref,
          title: i.title,
          url: i.url,
          kind: i.kind ?? null,
          labels: i.labels,
          priority: i.priority,
          criteria: i.criteria.length,
          // 미리보기도 가져온 뒤 설명과 같게: 완료 조건으로 옮길 체크 목록 줄은 뺀다
          excerpt: cut((i.criteria.length ? withoutTasks(i.body) : i.body).replace(/\s+/g, " ").trim(), 160),
          assignee: i.assignee?.[0] ?? null,
          assigneeMember: m ? { id: m.id, name: m.name } : null,
          importedAs: done.get(i.externalId) ?? null,
        };
      }),
    };
  }

  /**
   * 고른 이슈를 티켓으로. 목록은 바깥 서비스에서 다시 읽는다 (화면이 보낸 제목·본문을 믿지 않는다).
   * 담당자가 멤버와 맞으면 그 사람에게 할당, 아니면 백로그.
   */
  async import(actor: Actor, ids: string[], from: "repo" | "jira" = "repo") {
    require(actor, "ticket.create");
    const want = new Set(ids);
    if (!want.size) throw invalid("가져올 이슈를 고르세요");
    const src = await this.source(actor.projectId, from);
    const items = (await this.load(src)).filter((i) => want.has(i.externalId));
    const missing = [...want].filter((id) => !items.some((i) => i.externalId === id));
    const done = await this.imported(actor.projectId, src.kind, items.map((i) => i.externalId));
    const [p] = await this.db.select({ template: projects.ticketTemplate }).from(projects).where(eq(projects.id, actor.projectId));
    const topics = p?.template.topics ?? [];
    const people = await this.members(actor.projectId);
    const created: { id: string; key: string; title: string; assignee: string | null }[] = [];
    let skipped = 0;
    for (const i of items) {
      if (done.has(i.externalId)) {
        skipped++;
        continue;
      }
      const matched = matchTopics(i.labels, topics);
      // 토픽이 된 라벨은 설명 끝 «라벨:»에 다시 적지 않는다
      const rest = i.labels.filter((l) => !matchTopic(l, topics));
      const footer = [`원본: ${NAME[src.kind]} ${src.kind === "jira" ? "" : `${src.name} `}${i.ref} - ${i.url}`, rest.length ? `라벨: ${rest.join(", ")}` : ""].filter(Boolean).join("\n");
      // 완료 조건으로 옮긴 체크 목록 줄은 본문에서 뺀다 (두 번 보이지 않게)
      const body = (i.criteria.length ? withoutTasks(i.body) : i.body).replace(/\n{3,}/g, "\n\n").trim();
      const description = `${cut(body, 19_000)}${body ? "\n\n" : ""}${footer}`;
      let t;
      try {
        t = await this.db.transaction(async (tx) => {
          const made = await this.tickets.createInternal(tx as unknown as Db, actor, {
            title: cut(i.title.trim() || `${NAME[src.kind]} ${i.ref}`, 300),
            description,
            acceptanceCriteria: i.criteria.slice(0, 30).map((c) => cut(c, 500)),
            topics: matched,
            priority: i.priority ?? undefined,
            via: src.kind,
          });
          await tx.insert(ticketImports).values({ ticketId: made.id, projectId: actor.projectId, source: src.kind, externalId: i.externalId, url: i.url, importedBy: actor.userId });
          return made;
        });
      } catch (e) {
        // 다른 사람이 같은 이슈를 먼저 가져갔다 (한 번만)
        if (/ticket_imports_external|unique/i.test(String((e as Error).message) + String((e as { cause?: Error }).cause?.message ?? ""))) {
          skipped++;
          continue;
        }
        throw e;
      }
      const m = IssueImportService.match(people, i.assignee);
      if (m) await this.tickets.assignFromOutside(actor.projectId, t.id, m.id, "assigned", src.kind, actor.userId);
      created.push({ id: t.id, key: t.key, title: t.title, assignee: m?.name ?? null });
    }
    return { source: src.kind, created, skipped, missing: missing.length };
  }
}
