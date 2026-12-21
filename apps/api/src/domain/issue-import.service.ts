/**
 * 이미 쓰던 이슈를 티켓으로 가져오기: 프로젝트에 연결된 저장소(GitHub 이슈·GitLab 이슈·Azure Boards 작업 항목)의 열린 것만.
 * 팀장이 목록을 보고 골라서 가져온다. 한 번 옮겨 오는 것이라 가져온 뒤에는 맞추지 않고, 같은 이슈는 두 번 가져오지 않는다.
 */
import { and, eq, inArray } from "drizzle-orm";
import type { Priority } from "@cp/shared";
import type { Db } from "../db/client.js";
import { azureLinks, bitbucketLinks, gitlabLinks, memberships, projects, repoLinks, ticketImports, tickets, users } from "../db/schema.js";
import { open } from "../deploy/secrets.js";
import type { GithubAppClient } from "../github/app-client.js";
import { AzureClient } from "../repo/azure-client.js";
import { HostError } from "../repo/errors.js";
import { GitlabClient } from "../repo/gitlab-client.js";
import { type Actor, require } from "./access.js";
import { DomainError, forbidden, invalid, notFound } from "./errors.js";
import { matchTopics, parsePriority } from "./notion-read.js";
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

export class IssueImportService {
  constructor(
    private readonly db: Db,
    private readonly gh: GithubAppClient | null,
    private readonly tickets: TicketsService,
  ) {}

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
  async preview(actor: Actor) {
    require(actor, "ticket.create");
    const src = await this.repoSource(actor.projectId);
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
          excerpt: cut(i.body.replace(/\s+/g, " ").trim(), 160),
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
  async import(actor: Actor, ids: string[]) {
    require(actor, "ticket.create");
    const want = new Set(ids);
    if (!want.size) throw invalid("가져올 이슈를 고르세요");
    const src = await this.repoSource(actor.projectId);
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
      const rest = i.labels.filter((l) => !matched.some((t) => t.toLowerCase() === l.toLowerCase()));
      const footer = [`원본: ${NAME[src.kind]} ${src.name} ${i.ref} - ${i.url}`, rest.length ? `라벨: ${rest.join(", ")}` : ""].filter(Boolean).join("\n");
      const description = `${cut(i.body.trim(), 19_000)}${i.body.trim() ? "\n\n---\n" : ""}${footer}`;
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
