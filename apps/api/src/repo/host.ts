/**
 * 저장소 호스트 하나(GitHub·GitLab·Azure DevOps·Bitbucket)에 묶인 연결.
 * 티켓 브랜치·제출 커밋·비교·키트 MR·배포 연결처럼 두 곳에서 같게 도는 흐름은 이것만 부른다.
 * GitHub 에만 있는 것(Actions 비밀·배포 승인·설치)은 지금처럼 GithubAppClient 를 직접 쓴다.
 */
import { eq } from "drizzle-orm";
import type { Db } from "../db/client.js";
import { azureLinks, bitbucketLinks, gitlabLinks, repoLinks } from "../db/schema.js";
import { open } from "../deploy/secrets.js";
import type { GithubAppClient } from "../github/app-client.js";
import { DomainError } from "../domain/errors.js";
import type { HostError } from "./errors.js";
import { AzureClient } from "./azure-client.js";
import { BitbucketClient } from "./bitbucket-client.js";
import { GitlabClient } from "./gitlab-client.js";

export interface Tree {
  /** GitHub 트리 sha (GitLab 은 커밋 sha) */
  tree: string;
  /** 경로 → blob sha */
  files: Map<string, string>;
  /** 경로 → git 모드 */
  modes: Map<string, string>;
  partial: boolean;
  dirs: Set<string>;
}

export interface RepoHost {
  kind: "github" | "gitlab" | "azure" | "bitbucket";
  label: "GitHub" | "GitLab" | "Azure DevOps" | "Bitbucket";
  /** 변경 요청을 부르는 이름 */
  pr: "PR" | "MR";
  projectId: string;
  orgId: string;
  fullName: string;
  defaultBranch: string;
  branchUrl(name: string): string;
  branchSha(branch: string): Promise<string>;
  createBranch(name: string, sha: string): Promise<{ created: boolean }>;
  treeOf(sha: string, need?: { paths?: Iterable<string>; dirs?: Iterable<string> }): Promise<Tree>;
  blob(sha: string): Promise<Buffer>;
  /** baseSha 위에 변경을 얹은 커밋을 만든다. 브랜치가 baseSha 에서 움직였으면 422 "not a fast forward" */
  commitChanges(input: {
    branch: string;
    baseSha: string;
    base: Tree;
    message: string;
    author: { name: string; email: string };
    changes: { path: string; contentBase64: string | null; mode?: string }[];
  }): Promise<string>;
  compare(base: string, head: string): Promise<{ aheadBy: number; behindBy: number; files: string[] }>;
  openPull(input: { head: string; base: string; title: string; body: string }): Promise<{ number: number; url: string; created: boolean }>;
  findPull(head: string, base: string): Promise<{ number: number; url: string } | null>;
}

export function githubHost(gh: GithubAppClient, link: typeof repoLinks.$inferSelect): RepoHost {
  const ids = [link.installationId, link.repoId, link.fullName] as const;
  return {
    kind: "github",
    label: "GitHub",
    pr: "PR",
    projectId: link.projectId,
    orgId: link.orgId,
    fullName: link.fullName,
    defaultBranch: link.defaultBranch,
    branchUrl: (name) => `${gh.cfg.webBase}/${link.fullName}/tree/${name}`,
    branchSha: (b) => gh.branchSha(...ids, b),
    createBranch: (n, sha) => gh.createBranch(...ids, n, sha),
    treeOf: (sha, need) => gh.treeOf(...ids, sha, need),
    blob: (sha) => gh.blob(...ids, sha),
    commitChanges: ({ base, ...i }) => gh.commitChanges(...ids, { ...i, baseTree: base.tree }),
    compare: (a, b) => gh.compare(...ids, a, b),
    openPull: (i) => gh.openPull(...ids, i),
    findPull: (h, b) => gh.findPull(...ids, h, b),
  };
}

export function gitlabClientOf(link: typeof gitlabLinks.$inferSelect) {
  return new GitlabClient(link.baseUrl, open(link.tokenSealed));
}

export function gitlabHost(link: typeof gitlabLinks.$inferSelect, gl = gitlabClientOf(link)): RepoHost {
  const pid = link.glProjectId;
  return {
    kind: "gitlab",
    label: "GitLab",
    pr: "MR",
    projectId: link.projectId,
    orgId: link.orgId,
    fullName: link.fullName,
    defaultBranch: link.defaultBranch,
    branchUrl: (name) => `${link.webUrl}/-/tree/${name}`,
    branchSha: (b) => gl.branchSha(pid, b),
    createBranch: (n, sha) => gl.createBranch(pid, n, sha),
    treeOf: (sha, need) => gl.treeOf(pid, sha, need),
    blob: (sha) => gl.blob(pid, sha),
    commitChanges: ({ base, ...i }) => gl.commitChanges(pid, { ...i, existing: base.modes }),
    compare: (a, b) => gl.compare(pid, a, b),
    openPull: (i) => gl.openMergeRequest(pid, i),
    findPull: (h, b) => gl.findMergeRequest(pid, h, b),
  };
}

export function azureClientOf(link: typeof azureLinks.$inferSelect) {
  return new AzureClient(link.baseUrl, open(link.tokenSealed));
}

export function azureHost(link: typeof azureLinks.$inferSelect, az = azureClientOf(link)): RepoHost {
  const ids = [link.adoProjectId, link.repoId] as const;
  return {
    kind: "azure",
    label: "Azure DevOps",
    pr: "PR",
    projectId: link.projectId,
    orgId: link.orgId,
    fullName: link.fullName,
    defaultBranch: link.defaultBranch,
    branchUrl: (name) => `${link.webUrl}?version=GB${encodeURIComponent(name)}`,
    branchSha: (b) => az.branchSha(...ids, b),
    createBranch: (n, sha) => az.createBranch(...ids, n, sha),
    treeOf: (sha) => az.treeOf(...ids, sha),
    blob: (sha) => az.blob(...ids, sha),
    commitChanges: ({ base, ...i }) => az.commitChanges(...ids, { ...i, existing: base.modes }),
    compare: (a, b) => az.compare(...ids, a, b),
    openPull: (i) => az.openPull(...ids, link.webUrl, i),
    findPull: async (h, b) => {
      const [p] = await az.pulls(...ids, { source: h, target: b });
      return p ? { number: p.pullRequestId, url: az.pullUrl(link.webUrl, p.pullRequestId) } : null;
    },
  };
}

export function bitbucketClientOf(link: typeof bitbucketLinks.$inferSelect) {
  return new BitbucketClient(open(link.tokenSealed), link.emailSealed ? open(link.emailSealed) : null);
}

export function bitbucketHost(link: typeof bitbucketLinks.$inferSelect, bb = bitbucketClientOf(link)): RepoHost {
  const ids = [link.workspace, link.repoSlug] as const;
  return {
    kind: "bitbucket",
    label: "Bitbucket",
    pr: "PR",
    projectId: link.projectId,
    orgId: link.orgId,
    fullName: link.fullName,
    defaultBranch: link.defaultBranch,
    branchUrl: (name) => `${link.webUrl}/src/${encodeURIComponent(name)}`,
    branchSha: (b) => bb.branchSha(...ids, b),
    createBranch: (n, sha) => bb.createBranch(...ids, n, sha),
    treeOf: (sha) => bb.treeOf(...ids, sha),
    blob: (sha) => bb.blob(...ids, sha),
    commitChanges: ({ base, ...i }) => bb.commitChanges(...ids, { ...i, existing: base.modes }),
    compare: (a, b) => bb.compare(...ids, a, b),
    openPull: (i) => bb.openPull(...ids, link.webUrl, i),
    findPull: async (h, b) => {
      const [p] = await bb.pulls(...ids, { source: h, target: b });
      return p ? { number: p.id, url: bb.pullUrl(link.webUrl, p.id) } : null;
    },
  };
}

/** 이 프로젝트에 연결된 저장소. GitHub 연결이 먼저, 없으면 GitLab, Azure DevOps, Bitbucket 순서. 아무것도 없으면 null */
export async function hostFor(db: Db, gh: GithubAppClient | null, projectId: string): Promise<RepoHost | null> {
  const [link] = await db.select().from(repoLinks).where(eq(repoLinks.projectId, projectId));
  if (link) {
    if (!gh) throw new DomainError("not_found", "GitHub App이 설정되지 않았습니다. 관리자에게 GITHUB_APP_ID 등 설정을 요청하세요");
    return githubHost(gh, link);
  }
  const [gl] = await db.select().from(gitlabLinks).where(eq(gitlabLinks.projectId, projectId));
  if (gl) return gitlabHost(gl);
  const [az] = await db.select().from(azureLinks).where(eq(azureLinks.projectId, projectId));
  if (az) return azureHost(az);
  const [bb] = await db.select().from(bitbucketLinks).where(eq(bitbucketLinks.projectId, projectId));
  if (bb) return bitbucketHost(bb);
  return null;
}

/** 호스트 API 오류를 사람이 읽을 문구로 */
export function hostMessage(e: HostError) {
  return `${e.host} 오류: ${e.message}`;
}
