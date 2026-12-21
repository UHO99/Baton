/**
 * 시작하기 점검표: 설정이 어디까지 됐는지 DB만 보고 빠르게 알려 준다 (GitHub·플랫폼을 부르지 않는다).
 * 화면은 각 항목의 "가기"로 그 설정이 있는 탭을 연다.
 */
import { and, count, eq, isNull, lt } from "drizzle-orm";
import type { Db } from "../db/client.js";
import { auditLogs, azureLinks, bitbucketLinks, dbSettings, deployTargets, gitlabLinks, memberships, repoLinks, schemaSnapshots, specDrafts, specs, submissions, tickets } from "../db/schema.js";
import type { Actor } from "./access.js";

/** specs = 티켓 화면의 기획서 창 */
export type OnboardingTab = "settings" | "deploys" | "db" | "board" | "accounts" | "specs";
export interface OnboardingItem {
  id: string;
  title: string;
  done: boolean;
  /** 없어도 쓸 수 있는 것 */
  optional: boolean;
  detail: string;
  tab: OnboardingTab;
  /** 그 탭에서 보여 줄 카드 (화면의 section aria-label) */
  card?: string;
}

type Host = "github" | "gitlab" | "azure" | "bitbucket";
const HOST_LABEL: Record<Host, string> = { github: "GitHub", gitlab: "GitLab", azure: "Azure DevOps", bitbucket: "Bitbucket" };
/** 저장소 카드 이름 (설정 탭의 section aria-label) */
const HOST_CARD: Record<Host, string> = { github: "GitHub 저장소", gitlab: "GitLab 저장소", azure: "Azure DevOps 저장소", bitbucket: "Bitbucket 저장소" };
/** 호스트마다 DB 파이프라인을 처음 한 번 돌리는 곳 */
const RUN_ONCE: Record<Host, string> = {
  github: "Actions 에서 한 번 실행",
  gitlab: "CI/CD → 파이프라인에서 한 번 실행",
  azure: "Pipelines 에서 한 번 실행",
  bitbucket: "머지 뒤 한 번 더 설치하면 일정이 생기고, Pipelines 에서 한 번 실행",
};

export class OnboardingService {
  constructor(
    private readonly db: Db,
    private readonly githubApp: boolean,
  ) {}

  async list(actor: Actor): Promise<{ items: OnboardingItem[]; remaining: number }> {
    const p = actor.projectId;
    const [link] = await this.db.select().from(repoLinks).where(eq(repoLinks.projectId, p));
    // 한 프로젝트는 저장소 호스트 하나만 연결한다. 어느 쪽이든 연결과 보호를 같게 센다
    const [gl] = link ? [] : await this.db.select({ fullName: gitlabLinks.fullName, protected: gitlabLinks.protected }).from(gitlabLinks).where(eq(gitlabLinks.projectId, p));
    const [az] = link || gl ? [] : await this.db.select({ fullName: azureLinks.fullName, policyIds: azureLinks.policyIds }).from(azureLinks).where(eq(azureLinks.projectId, p));
    const [bb] = link || gl || az ? [] : await this.db.select({ fullName: bitbucketLinks.fullName, restrictionIds: bitbucketLinks.restrictionIds }).from(bitbucketLinks).where(eq(bitbucketLinks.projectId, p));
    const repo: { host: Host; fullName: string; protected: boolean } | null = link
      ? { host: "github", fullName: link.fullName, protected: !!link.rulesetId }
      : gl
        ? { host: "gitlab", fullName: gl.fullName, protected: gl.protected }
        : az
          ? { host: "azure", fullName: az.fullName, protected: az.policyIds.length > 0 }
          : bb
            ? { host: "bitbucket", fullName: bb.fullName, protected: bb.restrictionIds.length > 0 }
            : null;
    const host = repo?.host;
    if (actor.role === "planner") return this.planner(actor);
    if (actor.role === "developer") return this.developer(actor, !!repo);
    const [{ n: members } = { n: 0 }] = await this.db.select({ n: count() }).from(memberships).where(eq(memberships.projectId, p));
    const targets = await this.db.select({ lastError: deployTargets.lastError, lastSyncAt: deployTargets.lastSyncAt }).from(deployTargets).where(eq(deployTargets.projectId, p));
    const [dev] = await this.db
      .select({ createdAt: schemaSnapshots.createdAt })
      .from(schemaSnapshots)
      .where(and(eq(schemaSnapshots.projectId, p), eq(schemaSnapshots.source, "dev")))
      .limit(1);
    const [rules] = await this.db.select({ maskRules: dbSettings.maskRules }).from(dbSettings).where(eq(dbSettings.projectId, p));
    const [{ n: ticketCount } = { n: 0 }] = await this.db.select({ n: count() }).from(tickets).where(and(eq(tickets.projectId, p), isNull(tickets.parentId)));
    const [kit] = await this.db
      .select({ createdAt: auditLogs.createdAt })
      .from(auditLogs)
      .where(and(eq(auditLogs.projectId, p), eq(auditLogs.action, "kit.install"), lt(auditLogs.status, 300)))
      .limit(1);
    const okTargets = targets.filter((t) => !t.lastError);
    const items: OnboardingItem[] = [
      // GitHub App 은 GitHub 저장소를 쓸 때만 필요하다 (다른 호스트는 토큰으로 연결)
      ...(!host || host === "github"
        ? [
            {
              id: "github_app",
              title: "GitHub App",
              done: this.githubApp,
              optional: false,
              detail: this.githubApp ? "설정됨" : "GitHub 저장소를 쓸 때만: 설정 → GitHub 저장소 → GitHub App 만들기 (버튼 한 번). GitLab·Azure DevOps·Bitbucket 은 필요 없습니다",
              tab: "settings" as const,
              card: HOST_CARD.github,
            },
          ]
        : []),
      {
        id: "repo",
        title: "저장소 연결",
        done: !!repo,
        optional: false,
        detail: repo
          ? `${HOST_LABEL[repo.host]} · ${repo.fullName}`
          : "설정에서 GitHub(App 설치 후 저장소 고르기)·GitLab·Azure DevOps·Bitbucket(주소·토큰) 중 하나를 연결하세요",
        tab: "settings",
        card: host ? HOST_CARD[host] : this.githubApp ? HOST_CARD.github : undefined,
      },
      {
        id: "protection",
        title: "기본 브랜치 보호 (PR 거치기·승인 수)",
        done: !!repo?.protected,
        optional: false,
        detail: repo?.protected
          ? "보호 규칙 적용됨"
          : host === "github" || !host
            ? "설정 → GitHub 저장소 → 한 번에 설정 (다른 호스트는 그 저장소 카드의 기본 브랜치 보호)"
            : `설정 → ${HOST_CARD[host]} → 기본 브랜치 보호`,
        tab: "settings",
        card: host ? HOST_CARD[host] : undefined,
      },
      {
        id: "members",
        title: "팀원 초대",
        done: members > 1,
        optional: false,
        detail: members > 1 ? `${members}명` : "설정 → 멤버에서 GitHub 아이디로 초대 (역할을 꼭 고르세요: 기획자·개발자·팀장)",
        tab: "settings",
        card: "멤버",
      },
      {
        id: "first_ticket",
        title: "첫 티켓",
        done: ticketCount > 0,
        optional: false,
        detail: ticketCount > 0 ? `티켓 ${ticketCount}개` : "티켓 탭에서 만들거나, 기획서를 올려 AI 초안으로",
        tab: "board",
      },
      {
        id: "deploy",
        title: "배포 대상 연결 (Vercel·Render)",
        done: okTargets.length > 0,
        optional: true,
        detail: !targets.length ? "설정 → 배포 대상: 키만 넣고 서비스를 고르세요" : okTargets.length ? `${okTargets.length}개 연결됨` : "연결했지만 배포를 읽지 못합니다 (토큰·ID 확인)",
        tab: "settings",
        card: "배포 대상",
      },
      // 배포 승인은 GitHub 환경(Environments)으로만 묻는다
      ...(!host || host === "github"
        ? [
            {
              id: "approval",
              title: "운영 배포 승인",
              done: !!link?.approvalEnv,
              optional: true,
              detail: link?.approvalEnv ? `${link.approvalEnv} 환경 승인 연결됨` : "GitHub 저장소만: 설정 → 배포 승인 연결 (production 배포를 Control Plane에서 승인)",
              tab: "settings" as const,
              card: "배포 승인 연결",
            },
          ]
        : []),
      {
        id: "db_pipeline",
        title: "DB 파이프라인 (dev DB 구조가 올라옴)",
        done: !!dev,
        optional: true,
        detail: dev ? `마지막 ${dev.createdAt.toISOString()}` : `DB 탭 → DB 파이프라인 설치 → PR 머지 → ${RUN_ONCE[host ?? "github"]}`,
        tab: "db",
        card: "DB 파이프라인 설치",
      },
      {
        id: "claude_kit",
        title: "Claude 공통 키트 (규칙·QA 스킬·안전 훅)",
        done: !!kit,
        optional: true,
        detail: kit ? "PR 을 열었습니다. 저장소에서 머지하면 들어갑니다" : "설정 → Claude 공통 키트에서 PR 로 넣거나, 내 PC 에서 cplane kit",
        tab: "settings",
        card: "Claude 공통 키트",
      },
      {
        id: "mask_rules",
        title: "마스킹 규칙 확인",
        done: !!rules && Object.keys(rules.maskRules).length > 0,
        optional: true,
        detail: rules && Object.keys(rules.maskRules).length ? `규칙 ${Object.keys(rules.maskRules).length}개` : "기본(칸 이름으로 자동)으로 가립니다. DB 탭에서 칸별로 정할 수 있습니다",
        tab: "db",
        card: "마스킹 규칙",
      },
    ];
    return { items, remaining: items.filter((i) => !i.done && !i.optional).length };
  }

  /** 기획자: 기획서 → AI 초안 → 팀장 결정. 일은 위임으로만 받는다 */
  private async planner(actor: Actor) {
    const mine = and(eq(specs.projectId, actor.projectId), eq(specs.authorId, actor.userId));
    const [{ n: specCount } = { n: 0 }] = await this.db.select({ n: count() }).from(specs).where(mine);
    const drafts = await this.db
      .select({ decision: specDrafts.decision })
      .from(specDrafts)
      .innerJoin(specs, eq(specs.id, specDrafts.specId))
      .where(mine);
    const decided = drafts.filter((d) => d.decision && d.decision !== "superseded");
    const approved = decided.some((d) => d.decision === "approved");
    const waiting = drafts.some((d) => !d.decision);
    const [{ n: delegated } = { n: 0 }] = await this.db
      .select({ n: count() })
      .from(tickets)
      .where(and(eq(tickets.projectId, actor.projectId), eq(tickets.assigneeId, actor.userId)));
    const items: OnboardingItem[] = [
      {
        id: "first_spec",
        title: "기획서 올리기",
        done: specCount > 0,
        optional: false,
        detail: specCount > 0 ? `기획서 ${specCount}개` : "티켓 화면 → 기획서 → 제목과 기획 내용을 쓰고 제출",
        tab: "specs",
      },
      {
        id: "first_draft",
        title: "AI 로 티켓 초안 만들기",
        done: drafts.length > 0,
        optional: false,
        detail: drafts.length
          ? `초안 ${drafts.length}개`
          : "기획서 창 → 'Claude 스킬로 티켓 초안 만들기' (데스크톱 앱). 브라우저에서는 '수동 양식으로 티켓 초안 올리기'",
        tab: "specs",
      },
      {
        id: "decision",
        title: "팀장 결정 받기",
        done: approved,
        optional: false,
        detail: approved
          ? "승인되어 티켓이 만들어졌습니다"
          : waiting
            ? "팀장이 초안을 보고 있습니다. 결정되면 알림이 옵니다"
            : decided.length
              ? "수정 요청·반려를 받았습니다. 기획서 창에서 사유를 보고 답변을 달아 초안을 다시 만드세요"
              : "초안을 올리면 팀장에게 알림이 갑니다. 승인되면 티켓이 생깁니다",
        tab: "specs",
      },
      {
        id: "delegated",
        title: "맡은 하위 티켓 작업",
        done: delegated > 0,
        optional: true,
        detail: delegated
          ? `맡은 티켓 ${delegated}개. 티켓 상세 → draft 브랜치 → 내 PC로 가져오기 → 바뀐 파일 확인 → 제출`
          : "기획자는 티켓을 직접 가져오지 않습니다. 개발자가 하위 티켓을 맡기면 알림이 옵니다",
        tab: "board",
      },
    ];
    return { items, remaining: items.filter((i) => !i.done && !i.optional).length };
  }

  /** 개발자: 가져오기 → draft 브랜치 → 작업 → 제출 (직접 push 하지 않음) → 다른 사람 제출 검토 */
  private async developer(actor: Actor, hasRepo: boolean) {
    const mineT = await this.db
      .select({ branch: tickets.branch })
      .from(tickets)
      .where(and(eq(tickets.projectId, actor.projectId), eq(tickets.assigneeId, actor.userId)));
    const [{ n: sent } = { n: 0 }] = await this.db
      .select({ n: count() })
      .from(submissions)
      .where(and(eq(submissions.projectId, actor.projectId), eq(submissions.authorId, actor.userId)));
    const [{ n: reviewed } = { n: 0 }] = await this.db
      .select({ n: count() })
      .from(submissions)
      .where(and(eq(submissions.projectId, actor.projectId), eq(submissions.reviewedBy, actor.userId)));
    const branched = mineT.some((t) => !!t.branch);
    const items: OnboardingItem[] = [
      {
        id: "claim",
        title: "티켓 가져오기",
        done: mineT.length > 0,
        optional: false,
        detail: mineT.length ? `맡은 티켓 ${mineT.length}개` : "티켓 화면의 백로그 카드에서 '가져오기'. 상세가 열리고 작업 안내가 보입니다",
        tab: "board",
      },
      {
        id: "branch",
        title: "draft 브랜치",
        done: branched,
        optional: false,
        detail: branched
          ? "브랜치가 있습니다"
          : hasRepo
            ? "티켓 상세 → 'draft 브랜치 만들기' (이미 있는 브랜치면 '기존 브랜치 연결'). 만들면 티켓이 진행 중이 됩니다"
            : "팀장이 아직 저장소를 연결하지 않았습니다. 연결되면 티켓 상세에서 만들 수 있습니다",
        tab: "board",
      },
      {
        id: "submit",
        title: "첫 제출",
        done: sent > 0,
        optional: false,
        detail: sent
          ? `제출 ${sent}개`
          : "티켓 상세 → 내 PC로 가져오기 → 작업 → 바뀐 파일 확인 → 제출. 직접 commit·push 하지 않고, 제출을 다른 사람이 검토해 수락하면 커밋됩니다",
        tab: "board",
      },
      {
        id: "review",
        title: "다른 사람 제출 검토",
        done: reviewed > 0,
        optional: true,
        detail: reviewed ? `검토 ${reviewed}개` : "제출 알림 → 티켓 상세의 제출 → 변경 보기 → 수락 또는 반려(사유 필수). 자기 제출은 검토할 수 없습니다",
        tab: "board",
      },
    ];
    return { items, remaining: items.filter((i) => !i.done && !i.optional).length };
  }
}
