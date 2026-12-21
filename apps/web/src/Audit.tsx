import { useInfiniteQuery } from "@tanstack/react-query";
import { useMemo, useState } from "react";
import { type AuditEntry, client, type Member, type Project } from "./api";

/** 동작 이름 → 화면 문구 */
const ACTION_LABEL: Record<string, string> = {
  "ticket.create": "티켓 만들기",
  "ticket.create_child": "하위 티켓 만들기",
  "ticket.claim": "티켓 가져가기",
  "ticket.assign": "담당자 지정",
  "ticket.status": "상태 변경",
  "template.update": "티켓 템플릿 변경",
  "spec.submit": "기획서 제출",
  "draft.upload": "초안 올리기",
  "draft.answer": "초안 질문 답변",
  "draft.decide": "초안 승인·반려",
  "submission.create": "변경 제출",
  "submission.review": "제출 수락·반려",
  "github.install_start": "App 설치 시작",
  "github.connect_start": "설치 가져오기 시작",
  "github.pick": "가져올 설치 선택",
  "github.install_complete": "App 설치 완료",
  "github.link": "저장소 연결",
  "github.protect": "기본 브랜치 보호",
  "github.read_token": "읽기 토큰 발급 (PC로 가져오기)",
  "github.branch_create": "draft 브랜치 만들기",
  "github.catch_up": "main 변경 합치기",
  "github.webhook": "GitHub 웹훅",
  "gitlab.link": "GitLab 저장소 연결",
  "gitlab.unlink": "GitLab 연결 끊기",
  "gitlab.protect": "GitLab 기본 브랜치 보호",
  "gitlab.webhook": "GitLab 웹훅",
  "azure.link": "Azure DevOps 저장소 연결",
  "azure.unlink": "Azure DevOps 연결 끊기",
  "azure.protect": "Azure DevOps 브랜치 정책",
  "azure.webhook": "Azure DevOps 서비스 훅",
  "bitbucket.link": "Bitbucket 저장소 연결",
  "bitbucket.unlink": "Bitbucket 연결 끊기",
  "bitbucket.protect": "Bitbucket 브랜치 제한",
  "bitbucket.webhook": "Bitbucket 웹훅",
  "deploy.target_add": "배포 대상 연결",
  "deploy.target_remove": "배포 대상 지우기",
  "deploy.sync": "배포 지금 확인",
  "approval.enable": "배포 승인 규칙 걸기",
  "approval.decide": "배포 승인·거절",
  "devaccount.create": "개발 계정 등록",
  "devaccount.update": "개발 계정 수정",
  "devaccount.remove": "개발 계정 지우기",
  "devaccount.reveal": "개발 계정 비밀번호 열람",
  "auth.login": "로그인 (웹)",
  "auth.desktop_login": "로그인 (데스크톱)",
  "auth.cli_login": "로그인 (CLI)",
  "auth.dev_token": "개발용 토큰 발급",
  "auth.token_revoke": "토큰 폐기",
  "auth.logout": "로그아웃",
  "member.invite": "멤버 초대",
  "member.role": "역할 변경",
  "member.remove": "멤버 내보내기",
};

const GROUPS = [
  ["", "전체"],
  ["ticket", "티켓"],
  ["submission", "제출"],
  ["spec", "기획서"],
  ["draft", "초안"],
  ["github", "GitHub"],
  ["gitlab", "GitLab"],
  ["azure", "Azure DevOps"],
  ["bitbucket", "Bitbucket"],
  ["deploy", "배포"],
  ["devaccount", "개발 계정"],
  ["approval", "배포 승인"],
  ["member", "멤버"],
  ["auth", "로그인·토큰"],
] as const;

const RESULT: Record<number, string> = { 400: "잘못된 요청", 401: "인증 실패", 403: "권한 없음", 404: "없음", 409: "충돌" };

const resultText = (s: number) => (s < 400 ? "성공" : `${RESULT[s] ?? "실패"} (${s})`);

/** 대상·내용 한 줄 */
function describe(e: AuditEntry, nameOf: (id: unknown) => string): string {
  const d = e.detail;
  const parts: string[] = [];
  if (d.ticket) parts.push(String(d.ticket));
  if (d.title) parts.push(`"${String(d.title)}"`);
  if (d.status) parts.push(`→ ${String(d.status)}`);
  if (d.assigneeId) parts.push(`→ ${nameOf(d.assigneeId)}`);
  if (d.decision) parts.push(String(d.decision));
  if (d.environment && !d.account && !d.provider) parts.push(String(d.environment));
  if (d.note) parts.push(`(${String(d.note)})`);
  if (d.message) parts.push(`"${String(d.message)}"`);
  if (d.login) parts.push(`@${String(d.login)}`);
  if (d.role) parts.push(String(d.role));
  if (d.userId) parts.push(nameOf(d.userId));
  if (d.event) parts.push(`${String(d.event)}${d.webhookAction ? `.${String(d.webhookAction)}` : ""}`);
  if (d.repo) parts.push(String(d.repo));
  if (d.pr) parts.push(`PR #${String(d.pr)}`);
  if (d.ref) parts.push(String(d.ref));
  if (d.repoId) parts.push(`저장소 ${String(d.repoId)}`);
  if (d.account) parts.push(`${String(d.account)} (${String(d.environment)})`);
  if (d.purpose) parts.push(d.purpose === "copy" ? "복사" : "보기");
  if (d.secretChanged) parts.push("비밀번호 변경");
  if (d.provider) parts.push(`${String(d.name)} ${String(d.environment)} · ${String(d.provider)} ${String(d.externalId)}`);
  return parts.join(" ");
}

const csvCell = (v: unknown) => {
  const s = v === null || v === undefined ? "" : String(v);
  return /[",\n]/.test(s) ? `"${s.replace(/"/g, '""')}"` : s;
};

/** 설정 화면: 감사 로그 (팀장) */
export function AuditLog({ project, me }: { project: Project; me: Member }) {
  const api = useMemo(() => client(me.userId), [me.userId]);
  const [group, setGroup] = useState("");
  const [failed, setFailed] = useState(false);
  const pages = useInfiniteQuery({
    queryKey: ["audit", project.id, me.userId, group, failed],
    queryFn: ({ pageParam }) =>
      api.audit(project.id, {
        limit: "50",
        ...(group ? { action: group } : {}),
        ...(failed ? { result: "failed" } : {}),
        ...(pageParam ? { before: pageParam } : {}),
      }),
    initialPageParam: "",
    getNextPageParam: (last) => last.next ?? undefined,
  });
  const items = pages.data?.pages.flatMap((p) => p.items) ?? [];
  const nameOf = (id: unknown) => project.members.find((m) => m.userId === id)?.name ?? String(id).slice(0, 8);

  const download = () => {
    const head = ["시각", "사람", "GitHub", "동작", "결과", "내용", "IP", "브라우저"];
    const lines = items.map((e) =>
      [new Date(e.at).toLocaleString("ko-KR"), e.actorName ?? (e.action === "github.webhook" ? "GitHub" : e.action === "gitlab.webhook" ? "GitLab" : e.action === "azure.webhook" ? "Azure DevOps" : e.action === "bitbucket.webhook" ? "Bitbucket" : ""), e.actorLogin ?? "", ACTION_LABEL[e.action] ?? e.action, resultText(e.status), describe(e, nameOf), e.ip ?? "", e.userAgent ?? ""]
        .map(csvCell)
        .join(","),
    );
    // 엑셀이 한글을 깨뜨리지 않도록 BOM을 붙인다
    const blob = new Blob(["\ufeff" + [head.join(","), ...lines].join("\r\n")], { type: "text/csv;charset=utf-8" });
    const a = document.createElement("a");
    a.href = URL.createObjectURL(blob);
    a.download = `audit-${project.key}-${new Date().toISOString().slice(0, 10)}.csv`;
    a.click();
    URL.revokeObjectURL(a.href);
  };

  return (
    <section className="card" aria-label="감사 로그">
      <h3>감사 로그</h3>
      <p className="hint">
        누가 언제 무엇을 바꾸려 했는지 남습니다 (권한이 없어 거부된 시도 포함). 고치거나 지울 수 없고, 파일 내용·토큰은 남기지 않습니다.
      </p>
      <div className="row">
        <select aria-label="감사 로그 종류" value={group} onChange={(e) => setGroup(e.target.value)}>
          {GROUPS.map(([v, l]) => (
            <option key={v} value={v}>
              {l}
            </option>
          ))}
        </select>
        <label>
          <input type="checkbox" checked={failed} onChange={(e) => setFailed(e.target.checked)} /> 실패·거부만
        </label>
        <button onClick={() => void pages.refetch()}>새로 고침</button>
        <button disabled={!items.length} onClick={download}>
          CSV로 내려받기 ({items.length}줄)
        </button>
      </div>
      {pages.error && <p className="error">{(pages.error as Error).message}</p>}
      <table className="audit">
        <thead>
          <tr>
            <th>시각</th>
            <th>사람</th>
            <th>동작</th>
            <th>내용</th>
            <th>결과</th>
            <th>IP</th>
          </tr>
        </thead>
        <tbody>
          {items.map((e) => (
            <tr key={e.id} className={e.status >= 400 ? "denied" : ""}>
              <td>{new Date(e.at).toLocaleString("ko-KR")}</td>
              <td title={e.actorLogin ? `@${e.actorLogin}` : undefined}>{e.actorName ?? (e.action === "github.webhook" ? "GitHub" : e.action === "gitlab.webhook" ? "GitLab" : e.action === "azure.webhook" ? "Azure DevOps" : e.action === "bitbucket.webhook" ? "Bitbucket" : "(알 수 없음)")}</td>
              <td>{ACTION_LABEL[e.action] ?? e.action}</td>
              <td>{describe(e, nameOf)}</td>
              <td>{resultText(e.status)}</td>
              <td title={e.userAgent ?? undefined}>{e.ip}</td>
            </tr>
          ))}
          {!items.length && !pages.isLoading && (
            <tr>
              <td colSpan={6} className="hint">
                기록이 없습니다.
              </td>
            </tr>
          )}
        </tbody>
      </table>
      {pages.hasNextPage && (
        <button disabled={pages.isFetchingNextPage} onClick={() => void pages.fetchNextPage()}>
          더 보기
        </button>
      )}
    </section>
  );
}
