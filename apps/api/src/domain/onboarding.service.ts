/**
 * 시작하기 점검표: 설정이 어디까지 됐는지 DB만 보고 빠르게 알려 준다 (GitHub·플랫폼을 부르지 않는다).
 * 화면은 각 항목의 "가기"로 그 설정이 있는 탭을 연다.
 */
import { and, count, eq, isNull, lt } from "drizzle-orm";
import type { Db } from "../db/client.js";
import { auditLogs, dbSettings, deployTargets, memberships, repoLinks, schemaSnapshots, tickets } from "../db/schema.js";
import type { Actor } from "./access.js";

export type OnboardingTab = "settings" | "deploys" | "db" | "board" | "accounts";
export interface OnboardingItem {
  id: string;
  title: string;
  done: boolean;
  /** 없어도 쓸 수 있는 것 */
  optional: boolean;
  detail: string;
  tab: OnboardingTab;
}

export class OnboardingService {
  constructor(
    private readonly db: Db,
    private readonly githubApp: boolean,
  ) {}

  async list(actor: Actor): Promise<{ items: OnboardingItem[]; remaining: number }> {
    const p = actor.projectId;
    const [link] = await this.db.select().from(repoLinks).where(eq(repoLinks.projectId, p));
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
      {
        id: "github_app",
        title: "GitHub App",
        done: this.githubApp,
        optional: false,
        detail: this.githubApp ? "설정됨" : "설정 → GitHub App 만들기 (버튼 한 번)",
        tab: "settings",
      },
      {
        id: "repo",
        title: "저장소 연결",
        done: !!link,
        optional: false,
        detail: link ? link.fullName : "설정 → GitHub 저장소에서 App을 설치하고 저장소를 고르세요",
        tab: "settings",
      },
      {
        id: "protection",
        title: "기본 브랜치 보호 (PR 거치기·승인 수)",
        done: !!link?.rulesetId,
        optional: false,
        detail: link?.rulesetId ? "보호 규칙 적용됨" : "설정 → GitHub 저장소 → 한 번에 설정",
        tab: "settings",
      },
      {
        id: "members",
        title: "팀원 초대",
        done: members > 1,
        optional: false,
        detail: members > 1 ? `${members}명` : "설정 → 멤버에서 GitHub 아이디로 초대",
        tab: "settings",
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
      },
      {
        id: "approval",
        title: "운영 배포 승인",
        done: !!link?.approvalEnv,
        optional: true,
        detail: link?.approvalEnv ? `${link.approvalEnv} 환경 승인 연결됨` : "설정 → 배포 승인 연결 (production 배포를 Control Plane에서 승인)",
        tab: "settings",
      },
      {
        id: "db_pipeline",
        title: "DB 파이프라인 (dev DB 구조가 올라옴)",
        done: !!dev,
        optional: true,
        detail: dev ? `마지막 ${dev.createdAt.toISOString()}` : "DB 탭 → DB 파이프라인 설치 → PR 머지 → Actions에서 한 번 실행",
        tab: "db",
      },
      {
        id: "claude_kit",
        title: "Claude 공통 키트 (규칙·QA 스킬·안전 훅)",
        done: !!kit,
        optional: true,
        detail: kit ? "PR 을 열었습니다. 저장소에서 머지하면 들어갑니다" : "설정 → Claude 공통 키트에서 PR 로 넣거나, 내 PC 에서 cplane kit",
        tab: "settings",
      },
      {
        id: "mask_rules",
        title: "마스킹 규칙 확인",
        done: !!rules && Object.keys(rules.maskRules).length > 0,
        optional: true,
        detail: rules && Object.keys(rules.maskRules).length ? `규칙 ${Object.keys(rules.maskRules).length}개` : "기본(칸 이름으로 자동)으로 가립니다. DB 탭에서 칸별로 정할 수 있습니다",
        tab: "db",
      },
    ];
    return { items, remaining: items.filter((i) => !i.done && !i.optional).length };
  }
}
