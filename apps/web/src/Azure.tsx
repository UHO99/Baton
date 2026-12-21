/**
 * 설정 → Azure DevOps 저장소. dev.azure.com 또는 사내 Azure DevOps Server 의 Git 저장소를 개인 액세스 토큰(PAT)으로 연결한다.
 * 한 프로젝트에는 저장소 하나만: GitHub·GitLab·Bitbucket 저장소가 연결되어 있으면 여기서는 안내만 한다.
 * 연결하면 draft 브랜치·제출 커밋·PR 추적·키트 PR·배포 연결이 GitHub 과 같게 돈다.
 */
import type { Role } from "@cp/shared";
import { can } from "@cp/shared";
import { useMutation, useQuery, useQueryClient } from "@tanstack/react-query";
import { useMemo, useState } from "react";
import { type AzureLink, client, type Member, type Project } from "./api";

type Msg = { kind: "ok" | "error"; text: string } | undefined;

export function AzureRepo({ project, me }: { project: Project; me: Member }) {
  const api = useMemo(() => client(me.userId), [me.userId]);
  const qc = useQueryClient();
  const status = useQuery({ queryKey: ["azure", project.id, me.userId], queryFn: () => api.azure(project.id) });
  const github = useQuery({ queryKey: ["github", project.id, me.userId], queryFn: () => api.github(project.id) });
  const gitlab = useQuery({ queryKey: ["gitlab", project.id, me.userId], queryFn: () => api.gitlab(project.id) });
  const bitbucket = useQuery({ queryKey: ["bitbucket", project.id, me.userId], queryFn: () => api.bitbucket(project.id) });
  const [editing, setEditing] = useState(false);
  const [msg, setMsg] = useState<Msg>();
  const lead = can(me.role as Role, "repo.manage");
  const refresh = () => {
    void qc.invalidateQueries({ queryKey: ["azure", project.id] });
    void qc.invalidateQueries({ queryKey: ["kit", project.id] });
  };
  const unlink = useMutation({
    mutationFn: () => api.azureUnlink(project.id),
    onSuccess: () => {
      setMsg({ kind: "ok", text: "Azure DevOps 연결을 끊었습니다. 만든 서비스 훅도 지웠습니다 (브랜치 정책은 그대로 둡니다)" });
      refresh();
    },
    onError: (e: Error) => setMsg({ kind: "error", text: e.message }),
  });
  if (!status.data) return null;
  const link = status.data.link;
  const other = github.data?.configured === true && github.data.link ? "GitHub" : gitlab.data?.link ? "GitLab" : bitbucket.data?.link ? "Bitbucket" : null;

  return (
    <section className="card" aria-label="Azure DevOps 저장소">
      <h3>Azure DevOps 저장소</h3>
      {other && !link ? (
        <p className="hint">이 프로젝트에는 {other} 저장소가 연결되어 있습니다. 한 프로젝트에는 저장소 하나만 연결합니다.</p>
      ) : link && !editing ? (
        <>
          <p>
            연결됨:{" "}
            <a href={link.webUrl} target="_blank" rel="noreferrer">
              <strong>
                {link.project}/{link.repo}
              </strong>
            </a>{" "}
            (기본 브랜치 {link.defaultBranch}) ·{" "}
            {link.protected ? <span className="badge ok">브랜치 정책 적용됨</span> : <span className="badge">보호 규칙 없음</span>}
          </p>
          <p className="hint" aria-label="Azure DevOps 서비스 훅">
            {hookText(link)}
          </p>
          <p className="hint">작업 폴더는 각자 PC 의 Git 로그인(Git Credential Manager)으로 받습니다. 연결 토큰은 PC 로 내려가지 않습니다.</p>
          {lead && (
            <div className="row">
              <button onClick={() => setEditing(true)}>토큰·저장소 바꾸기</button>
              <button className="danger" onClick={() => unlink.mutate()} disabled={unlink.isPending}>
                연결 끊기
              </button>
            </div>
          )}
          {lead && <AzureProtection project={project} me={me} isProtected={link.protected} onSaved={refresh} />}
        </>
      ) : lead ? (
        <LinkForm
          project={project}
          me={me}
          initial={link}
          onCancel={link ? () => setEditing(false) : undefined}
          onDone={(m) => {
            setMsg(m);
            setEditing(false);
            refresh();
          }}
        />
      ) : (
        <p className="hint">아직 연결된 Azure DevOps 저장소가 없습니다. 팀장이 연결합니다.</p>
      )}
      {msg && (
        <p className={msg.kind === "error" ? "error" : "hint"} role={msg.kind === "error" ? "alert" : "status"}>
          {msg.text}
        </p>
      )}
    </section>
  );
}

function hookText(l: AzureLink) {
  if (!l.webhook) return "서비스 훅: 없음 - 1분마다 Azure DevOps 를 직접 확인해 티켓 상태를 맞춥니다";
  if (!l.lastWebhookAt) return "서비스 훅: 만들었지만 아직 받은 적이 없습니다 (받을 때까지 1분마다 직접 확인)";
  return `서비스 훅: 받는 중 (마지막 ${new Date(l.lastWebhookAt).toLocaleString("ko-KR")})`;
}

function LinkForm({
  project,
  me,
  initial,
  onCancel,
  onDone,
}: {
  project: Project;
  me: Member;
  initial: AzureLink | null;
  onCancel?: () => void;
  onDone: (m: Msg) => void;
}) {
  const api = useMemo(() => client(me.userId), [me.userId]);
  const [baseUrl, setBaseUrl] = useState(initial?.baseUrl ?? "https://dev.azure.com/");
  const [repo, setRepo] = useState(initial ? `${initial.project}/${initial.repo}` : "");
  const [token, setToken] = useState("");
  const [err, setErr] = useState<string>();
  const save = useMutation({
    mutationFn: () => api.azureLink(project.id, { baseUrl, repo, token }),
    onSuccess: (r) => {
      setToken("");
      onDone({ kind: "ok", text: `${r.link.project}/${r.link.repo} 을(를) 연결했습니다.${r.note ? ` ${r.note}` : ""}` });
    },
    onError: (e: Error) => setErr(e.message),
  });
  return (
    <form
      className="gitlab-form"
      aria-label="Azure DevOps 연결"
      onSubmit={(e) => {
        e.preventDefault();
        setErr(undefined);
        save.mutate();
      }}
    >
      <label>
        조직 주소
        <input aria-label="Azure DevOps 조직 주소" value={baseUrl} onChange={(e) => setBaseUrl(e.target.value)} placeholder="https://dev.azure.com/내조직 또는 사내 컬렉션 주소" />
      </label>
      <label>
        저장소
        <input aria-label="Azure DevOps 저장소" value={repo} onChange={(e) => setRepo(e.target.value)} placeholder="프로젝트/저장소 (저장소 주소를 붙여 넣어도 됩니다)" />
      </label>
      <label>
        개인 액세스 토큰
        <input
          aria-label="Azure DevOps 개인 액세스 토큰"
          type="password"
          autoComplete="off"
          value={token}
          onChange={(e) => setToken(e.target.value)}
          placeholder={initial ? "바꾸려면 새 토큰을 넣으세요" : "PAT"}
        />
      </label>
      <p className="hint">
        Azure DevOps → 사용자 설정 → Personal access tokens 에서 범위 <strong>Code (Read &amp; write)</strong> 와 <strong>Build (Read &amp; execute)</strong> 로 만드세요 (Build 는 PR 검사·DB 파이프라인 등록에 씁니다). 서비스 훅·브랜치 정책·PR 검사 등록은 토큰 주인이{" "}
        <strong>프로젝트 관리자</strong>여야 합니다 (아니면 1분마다 직접 확인합니다). 토큰은 서버에 암호화해 두고 화면·기록에는 다시 보이지 않습니다.
      </p>
      <div className="row">
        <button className="primary" disabled={!baseUrl.trim() || !repo.trim() || !token.trim() || save.isPending}>
          {save.isPending ? "연결하는 중…" : "Azure DevOps 연결"}
        </button>
        {onCancel && (
          <button type="button" onClick={onCancel}>
            취소
          </button>
        )}
        {err && (
          <span className="error" role="alert">
            {err}
          </span>
        )}
      </div>
    </form>
  );
}

type AzProtection = { approvals: number; checks: boolean };

function AzureProtection({ project, me, isProtected, onSaved }: { project: Project; me: Member; isProtected: boolean; onSaved: () => void }) {
  const api = useMemo(() => client(me.userId), [me.userId]);
  const current = useQuery({
    queryKey: ["azure-protect", project.id, me.userId],
    queryFn: () => api.azureProtection(project.id),
    enabled: isProtected,
  });
  const [msg, setMsg] = useState<Msg>();
  if (isProtected && current.isPending) return null;
  const s = current.data?.settings;
  const initial: AzProtection = s ? { approvals: s.approvals, checks: s.checks } : { approvals: 1, checks: false };
  return <ProtectionForm key={JSON.stringify(initial)} project={project} me={me} initial={initial} exists={!!s} msg={msg} setMsg={setMsg} onSaved={onSaved} />;
}

function ProtectionForm({
  project,
  me,
  initial,
  exists,
  msg,
  setMsg,
  onSaved,
}: {
  project: Project;
  me: Member;
  initial: AzProtection;
  exists: boolean;
  msg: Msg;
  setMsg: (m: Msg) => void;
  onSaved: () => void;
}) {
  const api = useMemo(() => client(me.userId), [me.userId]);
  const qc = useQueryClient();
  const [approvals, setApprovals] = useState(initial.approvals);
  const save = useMutation({
    mutationFn: () => api.azureProtect(project.id, { approvals, bypass: { admins: false, actions: false, deployKeys: false, users: [] } }),
    onSuccess: (r) => {
      setMsg({ kind: "ok", text: `${r.created ? "기본 브랜치에 정책을 걸었습니다" : "브랜치 정책을 다시 걸었습니다"}${r.note ? `. ${r.note}` : ""}` });
      onSaved();
      void qc.invalidateQueries({ queryKey: ["azure-protect", project.id] });
    },
    onError: (e: Error) => setMsg({ kind: "error", text: e.message }),
  });
  return (
    <form
      className="protect-form"
      aria-label="Azure DevOps 기본 브랜치 보호"
      onSubmit={(e) => {
        e.preventDefault();
        save.mutate();
      }}
    >
      <h4>기본 브랜치 보호</h4>
      <p className="hint">
        기본 브랜치에 필수 브랜치 정책을 걸어 PR 로만 바뀌게 합니다. 키트의 <code>azure-pipelines.yml</code> 이 기본 브랜치에 있으면 PR 마다 돌도록(빌드 유효성 검사) 함께 등록합니다.
        예외는 저장소 보안의 'Bypass policies when pushing' 권한으로 직접 주세요.
      </p>
      {exists && <p className="hint">PR 검사: {initial.checks ? "등록됨" : "없음 (키트 PR 을 머지한 뒤 다시 적용하면 등록)"}</p>}
      <label className="protect-approvals">
        PR 승인 수
        <select aria-label="PR 승인 수" value={approvals} onChange={(e) => setApprovals(Number(e.target.value))}>
          <option value={0}>0명 (PR 만 거치게)</option>
          <option value={1}>1명</option>
          <option value={2}>2명</option>
        </select>
      </label>
      <div className="row">
        <button className="primary" disabled={save.isPending}>
          {exists ? "정책 다시 적용" : "브랜치 정책 적용"}
        </button>
        {msg && (
          <span className={msg.kind === "error" ? "error" : "hint"} role={msg.kind === "error" ? "alert" : "status"}>
            {msg.text}
          </span>
        )}
      </div>
    </form>
  );
}
