/**
 * 설정 → Bitbucket 저장소. bitbucket.org(Bitbucket Cloud) 저장소를 액세스 토큰 또는 Atlassian API 토큰(+이메일)으로 연결한다.
 * 한 프로젝트에는 저장소 하나만: GitHub·GitLab·Azure DevOps 저장소가 연결되어 있으면 여기서는 안내만 한다.
 * 연결하면 draft 브랜치·제출 커밋·PR 추적·키트 PR·배포 연결이 GitHub 과 같게 돈다.
 */
import type { Role } from "@cp/shared";
import { can } from "@cp/shared";
import { useMutation, useQuery, useQueryClient } from "@tanstack/react-query";
import { useMemo, useState } from "react";
import { type BitbucketLink, client, type Member, type Project } from "./api";

type Msg = { kind: "ok" | "error"; text: string } | undefined;

export function BitbucketRepo({ project, me }: { project: Project; me: Member }) {
  const api = useMemo(() => client(me.userId), [me.userId]);
  const qc = useQueryClient();
  const status = useQuery({ queryKey: ["bitbucket", project.id, me.userId], queryFn: () => api.bitbucket(project.id) });
  const github = useQuery({ queryKey: ["github", project.id, me.userId], queryFn: () => api.github(project.id) });
  const gitlab = useQuery({ queryKey: ["gitlab", project.id, me.userId], queryFn: () => api.gitlab(project.id) });
  const azure = useQuery({ queryKey: ["azure", project.id, me.userId], queryFn: () => api.azure(project.id) });
  const [editing, setEditing] = useState(false);
  const [msg, setMsg] = useState<Msg>();
  const lead = can(me.role as Role, "repo.manage");
  const refresh = () => {
    void qc.invalidateQueries({ queryKey: ["bitbucket", project.id] });
    void qc.invalidateQueries({ queryKey: ["kit", project.id] });
  };
  const unlink = useMutation({
    mutationFn: () => api.bitbucketUnlink(project.id),
    onSuccess: () => {
      setMsg({ kind: "ok", text: "Bitbucket 연결을 끊었습니다. 만든 웹훅도 지웠습니다 (브랜치 제한은 그대로 둡니다)" });
      refresh();
    },
    onError: (e: Error) => setMsg({ kind: "error", text: e.message }),
  });
  if (!status.data) return null;
  const link = status.data.link;
  const other = github.data?.configured === true && github.data.link ? "GitHub" : gitlab.data?.link ? "GitLab" : azure.data?.link ? "Azure DevOps" : null;

  return (
    <section className="card" aria-label="Bitbucket 저장소">
      <h3>Bitbucket 저장소</h3>
      {other && !link ? (
        <p className="hint">이 프로젝트에는 {other} 저장소가 연결되어 있습니다. 한 프로젝트에는 저장소 하나만 연결합니다.</p>
      ) : link && !editing ? (
        <>
          <p>
            연결됨:{" "}
            <a href={link.webUrl} target="_blank" rel="noreferrer">
              <strong>{link.fullName}</strong>
            </a>{" "}
            (기본 브랜치 {link.defaultBranch}) ·{" "}
            {link.protected ? <span className="badge ok">브랜치 제한 적용됨</span> : <span className="badge">보호 규칙 없음</span>}
          </p>
          <p className="hint" aria-label="Bitbucket 웹훅">
            {hookText(link)}
          </p>
          <p className="hint">작업 폴더는 각자 PC 의 Git 로그인으로 받습니다 (처음이면 Atlassian API 토큰을 비밀번호로). 연결 토큰은 PC 로 내려가지 않습니다.</p>
          {lead && (
            <div className="row">
              <button onClick={() => setEditing(true)}>토큰·저장소 바꾸기</button>
              <button className="danger" onClick={() => unlink.mutate()} disabled={unlink.isPending}>
                연결 끊기
              </button>
            </div>
          )}
          {lead && <BbProtection project={project} me={me} isProtected={link.protected} onSaved={refresh} />}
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
        <p className="hint">아직 연결된 Bitbucket 저장소가 없습니다. 팀장이 연결합니다.</p>
      )}
      {msg && (
        <p className={msg.kind === "error" ? "error" : "hint"} role={msg.kind === "error" ? "alert" : "status"}>
          {msg.text}
        </p>
      )}
    </section>
  );
}

function hookText(l: BitbucketLink) {
  if (!l.webhook) return "웹훅: 없음 - 1분마다 Bitbucket 을 직접 확인해 티켓 상태를 맞춥니다";
  if (!l.lastWebhookAt) return "웹훅: 만들었지만 아직 받은 적이 없습니다 (받을 때까지 1분마다 직접 확인)";
  return `웹훅: 받는 중 (마지막 ${new Date(l.lastWebhookAt).toLocaleString("ko-KR")})`;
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
  initial: BitbucketLink | null;
  onCancel?: () => void;
  onDone: (m: Msg) => void;
}) {
  const api = useMemo(() => client(me.userId), [me.userId]);
  const [repo, setRepo] = useState(initial?.fullName ?? "");
  const [kind, setKind] = useState<"access" | "api">(initial?.tokenKind ?? "access");
  const [email, setEmail] = useState("");
  const [token, setToken] = useState("");
  const [err, setErr] = useState<string>();
  const save = useMutation({
    mutationFn: () => api.bitbucketLink(project.id, { repo, token, ...(kind === "api" ? { email } : {}) }),
    onSuccess: (r) => {
      setToken("");
      setEmail("");
      onDone({ kind: "ok", text: `${r.link.fullName} 을(를) 연결했습니다.${r.note ? ` ${r.note}` : ""}` });
    },
    onError: (e: Error) => setErr(e.message),
  });
  return (
    <form
      className="gitlab-form"
      aria-label="Bitbucket 연결"
      onSubmit={(e) => {
        e.preventDefault();
        setErr(undefined);
        save.mutate();
      }}
    >
      <label>
        저장소
        <input aria-label="Bitbucket 저장소" value={repo} onChange={(e) => setRepo(e.target.value)} placeholder="워크스페이스/저장소 (bitbucket.org 저장소 주소를 붙여 넣어도 됩니다)" />
      </label>
      <label>
        토큰 종류
        <select aria-label="Bitbucket 토큰 종류" value={kind} onChange={(e) => setKind(e.target.value as "access" | "api")}>
          <option value="access">저장소·워크스페이스 액세스 토큰</option>
          <option value="api">Atlassian API 토큰 (내 계정)</option>
        </select>
      </label>
      {kind === "api" && (
        <label>
          Atlassian 계정 이메일
          <input aria-label="Atlassian 계정 이메일" type="email" autoComplete="off" value={email} onChange={(e) => setEmail(e.target.value)} />
        </label>
      )}
      <label>
        토큰
        <input
          aria-label="Bitbucket 토큰"
          type="password"
          autoComplete="off"
          value={token}
          onChange={(e) => setToken(e.target.value)}
          placeholder={initial ? "바꾸려면 새 토큰을 넣으세요" : kind === "api" ? "Atlassian API 토큰" : "액세스 토큰"}
        />
      </label>
      <p className="hint">
        {kind === "access" ? (
          <>
            저장소 설정 → Security → Access tokens 에서 권한 <strong>Repositories 쓰기·관리(Admin)</strong>, <strong>Pull requests 쓰기</strong>, <strong>Webhooks 읽기·쓰기</strong>로 만드세요.
          </>
        ) : (
          <>
            Atlassian 계정 → 보안 → API 토큰에서 <strong>Bitbucket 범위가 있는 API 토큰</strong>(저장소 쓰기·관리, PR 쓰기, 웹훅)을 만들고, 그 계정 이메일을 함께 넣으세요. 앱 비밀번호는 Bitbucket 이 없애는 중이라 받지 않습니다.
          </>
        )}{" "}
        웹훅·브랜치 제한은 <strong>저장소 관리자</strong> 권한이 있어야 만듭니다 (없으면 1분마다 직접 확인합니다). 토큰·이메일은 서버에 암호화해 두고 화면·기록에는 다시 보이지 않습니다.
      </p>
      <div className="row">
        <button className="primary" disabled={!repo.trim() || !token.trim() || (kind === "api" && !email.trim()) || save.isPending}>
          {save.isPending ? "연결하는 중…" : "Bitbucket 연결"}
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

type BbProtectionValue = { approvals: number; checks: boolean };

function BbProtection({ project, me, isProtected, onSaved }: { project: Project; me: Member; isProtected: boolean; onSaved: () => void }) {
  const api = useMemo(() => client(me.userId), [me.userId]);
  const current = useQuery({
    queryKey: ["bitbucket-protect", project.id, me.userId],
    queryFn: () => api.bitbucketProtection(project.id),
    enabled: isProtected,
  });
  const [msg, setMsg] = useState<Msg>();
  if (isProtected && current.isPending) return null;
  const s = current.data?.settings;
  const initial: BbProtectionValue = s ? { approvals: s.approvals, checks: s.checks } : { approvals: 1, checks: false };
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
  initial: BbProtectionValue;
  exists: boolean;
  msg: Msg;
  setMsg: (m: Msg) => void;
  onSaved: () => void;
}) {
  const api = useMemo(() => client(me.userId), [me.userId]);
  const qc = useQueryClient();
  const [approvals, setApprovals] = useState(initial.approvals);
  const save = useMutation({
    mutationFn: () => api.bitbucketProtect(project.id, { approvals, bypass: { admins: false, actions: false, deployKeys: false, users: [] } }),
    onSuccess: (r) => {
      setMsg({ kind: "ok", text: `${r.created ? "기본 브랜치에 제한을 걸었습니다" : "브랜치 제한을 다시 걸었습니다"}${r.note ? `. ${r.note}` : ""}` });
      onSaved();
      void qc.invalidateQueries({ queryKey: ["bitbucket-protect", project.id] });
    },
    onError: (e: Error) => setMsg({ kind: "error", text: e.message }),
  });
  return (
    <form
      className="protect-form"
      aria-label="Bitbucket 기본 브랜치 보호"
      onSubmit={(e) => {
        e.preventDefault();
        save.mutate();
      }}
    >
      <h4>기본 브랜치 보호</h4>
      <p className="hint">
        기본 브랜치에 직접 push·강제 push·삭제를 막아 PR 로만 바뀌게 합니다. 키트의 <code>bitbucket-pipelines.yml</code> 이 기본 브랜치에 있으면 '빌드 통과' 조건도 겁니다. 승인 수·빌드
        조건을 머지 때 막는 것은 Bitbucket Premium 입니다. 예외는 저장소 설정 → 브랜치 제한에서 사용자·그룹을 직접 더하세요.
      </p>
      {exists && <p className="hint">빌드 통과 조건: {initial.checks ? "걸림" : "없음 (키트 PR 을 머지한 뒤 다시 적용하면 걸림)"}</p>}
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
          {exists ? "제한 다시 적용" : "브랜치 제한 적용"}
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
