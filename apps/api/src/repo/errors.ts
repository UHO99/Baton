/** 저장소 호스트(GitHub·GitLab·Azure DevOps·Bitbucket)와 Jira API 오류. status 는 그 서비스가 돌려준 HTTP 상태 */
export class HostError extends Error {
  constructor(
    readonly status: number,
    message: string,
    /** 화면 문구에 쓰는 이름 */
    readonly host: "GitHub" | "GitLab" | "Azure DevOps" | "Bitbucket" | "Jira" = "GitHub",
  ) {
    super(message);
  }
}
