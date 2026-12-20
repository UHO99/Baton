/**
 * 역할과 권한 매트릭스.
 * 기획 보고서의 "역할/권한 표 갱신"을 코드로 옮긴 것이며, 서버(API)가 최종 판단에 사용한다.
 * 클라이언트는 버튼 표시 여부에만 참고하고, 거부는 항상 서버에서 한다.
 */
export const ROLES = ["lead", "developer", "planner"] as const;
export type Role = (typeof ROLES)[number];

export const ACTIONS = [
  "spec.submit",
  "spec.viewAll",
  "draft.decide",
  "ticket.create",
  "ticket.createChild",
  "ticket.assignAny",
  "ticket.assignChildToPlanner",
  "ticket.claim",
  "ticket.updateStatusAny",
  "topic.manage",
  "member.manage",
  "repo.manage",
  "submission.review",
  "mindmap.edit",
  "erd.view",
  "logs.view.dev",
  "logs.view.prod",
  "devAccount.register",
  "devAccount.view.dev",
  "devAccount.view.localCopy",
  "audit.view",
  "deploy.approve",
  /** 내 DB 구조(데이터 없음)를 올려 드리프트를 비교 */
  "db.snapshot",
  /** 마스킹 규칙 정하기 */
  "db.rules.manage",
  /** 일일·주간 보고서 만들기·저장 */
  "report.create",
  /** 보고서 보낼 곳(Slack·Notion) 연결과 보내기·지우기 */
  "report.manage",
  /** 티켓 하나를 Notion 에 기록 */
  "ticket.export",
  /** 프로젝트 이름 바꾸기, 같은 조직에 새 프로젝트 만들기 */
  "project.manage",
] as const;
export type Action = (typeof ACTIONS)[number];

const MATRIX: Record<Role, ReadonlySet<Action>> = {
  lead: new Set<Action>(ACTIONS),
  developer: new Set<Action>([
    "spec.submit",
    "spec.viewAll",
    "ticket.createChild",
    "ticket.assignChildToPlanner",
    "ticket.claim",
    "submission.review",
    "erd.view",
    "logs.view.dev",
    "devAccount.register",
    "devAccount.view.dev",
    "devAccount.view.localCopy",
    "db.snapshot",
    "report.create",
    "ticket.export",
  ]),
  planner: new Set<Action>([
    "spec.submit",
    "erd.view",
    "devAccount.view.localCopy",
  ]),
};

export function can(role: Role, action: Action): boolean {
  return MATRIX[role].has(action);
}

/** 운영(prod) 로그는 팀장만 볼 수 있다. */
export function canViewLogs(role: Role, env: "dev" | "prod"): boolean {
  return can(role, env === "prod" ? "logs.view.prod" : "logs.view.dev");
}
