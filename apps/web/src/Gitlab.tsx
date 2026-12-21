/**
 * 설정 → GitLab 저장소. gitlab.com 또는 사내 GitLab 의 프로젝트를 액세스 토큰으로 연결한다.
 * 한 프로젝트에는 저장소 하나만: GitHub 저장소가 연결되어 있으면 여기서는 안내만 한다.
 * 연결하면 draft 브랜치·제출 커밋·MR 추적·키트 MR·배포 연결이 GitHub 과 같게 돈다.
 */
import type { Role } from "@cp/shared";
import { can } from "@cp/shared";
import { useMutation, useQuery, useQueryClient } from "@tanstack/react-query";
import { useMemo, useState } from "react";
import { client, type GitlabLink, type Member, type Project, type Protection } from "./api";

type Msg = { kind: "ok" | "error"; text: string } | undefined;

export function GitlabRepo({ project, me }: { project: Project; me: Member }) {
  const api = useMemo(() => client(me.userId), [me.userId]);
  const qc = useQueryClient();
  const status = useQuery({ queryKey: ["gitlab", project.id, me.userId], queryFn: () => api.gitlab(project.id) });
  const github = useQuery({ queryKey: ["github", project.id, me.userId], queryFn: () => api.github(project.id) });
  const azure = useQuery({ queryKey: ["azure", project.id, me.userId], queryFn: () => api.azure(project.id) });
  const bitbucket = useQuery({ queryKey: ["bitbucket", project.id, me.userId], queryFn: () => api.bitbucket(project.id) });
  const [editing, setEditing] = useState(false);
  const [msg, setMsg] = useState<Msg>();
  const lead = can(me.role as Role, "repo.manage");
  const refresh = () => {
    void qc.invalidateQueries({ queryKey: ["gitlab", project.id] });
    void qc.invalidateQueries({ queryKey: ["kit", project.id] });
  };
  const unlink = useMutation({
    mutationFn: () => api.gitlabUnlink(project.id),
    onSuccess: () => {
      setMsg({ kind: "ok", text: "GitLab 연결을 끊었습니다. GitLab 에 만든 웹훅도 지웠습니다" });
      refresh();
    },
    onError: (e: Error) => setMsg({ kind: "error", text: e.message }),
  });
  if (!status.data) return null;
  const link = status.data.link;
  const other = github.data?.configured === true && github.data.link ? "GitHub" : azure.data?.link ? "Azure DevOps" : bitbucket.data?.link ? "Bitbucket" : null;

  return (
    <section className="card" aria-label="GitLab 저장소">
      <h3>GitLab 저장소</h3>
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
            {link.protected ? <span className="badge ok">보호 브랜치 적용됨</span> : <span className="badge">보호 규칙 없음</span>}
          </p>
          <p className="hint" aria-label="GitLab 웹훅">
            {webhookText(link)}
          </p>
          {lead && (
            <div className="row">
              <button onClick={() => setEditing(true)}>토큰·저장소 바꾸기</button>
              <button className="danger" onClick={() => unlink.mutate()} disabled={unlink.isPending}>
                연결 끊기
              </button>
            </div>
          )}
          {lead && <GitlabProtection project={project} me={me} isProtected={link.protected} onSaved={refresh} />}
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
        <p className="hint">아직 연결된 GitLab 저장소가 없습니다. 팀장이 연결합니다.</p>
      )}
      {msg && (
        <p className={msg.kind === "error" ? "error" : "hint"} role={msg.kind === "error" ? "alert" : "status"}>
          {msg.text}
        </p>
      )}
    </section>
  );
}

function webhookText(l: GitlabLink) {
  if (!l.webhook) return "웹훅: 없음 - 1분마다 GitLab 을 직접 확인해 티켓 상태를 맞춥니다";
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
  initial: GitlabLink | null;
  onCancel?: () => void;
  onDone: (m: Msg) => void;
}) {
  const api = useMemo(() => client(me.userId), [me.userId]);
  const [baseUrl, setBaseUrl] = useState(initial?.baseUrl ?? "https://gitlab.com");
  const [path, setPath] = useState(initial?.fullName ?? "");
  const [token, setToken] = useState("");
  const [err, setErr] = useState<string>();
  const save = useMutation({
    mutationFn: () => api.gitlabLink(project.id, { baseUrl, project: path, token }),
    onSuccess: (r) => {
      setToken("");
      onDone({ kind: "ok", text: `${r.link.fullName} 을(를) 연결했습니다.${r.note ? ` ${r.note}` : ""}` });
    },
    onError: (e: Error) => setErr(e.message),
  });
  return (
    <form
      className="gitlab-form"
      aria-label="GitLab 연결"
      onSubmit={(e) => {
        e.preventDefault();
        setErr(undefined);
        save.mutate();
      }}
    >
      <label>
        GitLab 주소
        <input aria-label="GitLab 주소" value={baseUrl} onChange={(e) => setBaseUrl(e.target.value)} placeholder="https://gitlab.com 또는 사내 GitLab 주소" />
      </label>
      <label>
        프로젝트
        <input aria-label="GitLab 프로젝트" value={path} onChange={(e) => setPath(e.target.value)} placeholder="group/repo (프로젝트 주소를 붙여 넣어도 됩니다)" />
      </label>
      <label>
        액세스 토큰
        <input
          aria-label="GitLab 액세스 토큰"
          type="password"
          autoComplete="off"
          value={token}
          onChange={(e) => setToken(e.target.value)}
          placeholder={initial ? "바꾸려면 새 토큰을 넣으세요" : "glpat-..."}
        />
      </label>
      <p className="hint">
        GitLab 프로젝트(또는 그룹) → 설정 → 액세스 토큰에서 역할 <strong>Maintainer</strong>, 범위 <strong>api</strong> 로 만드세요. 토큰은 서버에 암호화해 두고
        화면·기록에는 다시 보이지 않습니다. Maintainer 가 아니면 웹훅·보호 브랜치·읽기 토큰을 만들지 못합니다.
      </p>
      <div className="row">
        <button className="primary" disabled={!baseUrl.trim() || !path.trim() || !token.trim() || save.isPending}>
          {save.isPending ? "연결하는 중…" : "GitLab 연결"}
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

const NONE: Protection = { approvals: 1, bypass: { admins: false, actions: false, deployKeys: false, users: [] } };

function GitlabProtection({ project, me, isProtected, onSaved }: { project: Project; me: Member; isProtected: boolean; onSaved: () => void }) {
  const api = useMemo(() => client(me.userId), [me.userId]);
  const current = useQuery({
    queryKey: ["gitlab-protect", project.id, me.userId],
    queryFn: () => api.gitlabProtection(project.id),
    enabled: isProtected,
  });
  const [msg, setMsg] = useState<Msg>();
  if (isProtected && current.isPending) return null;
  const initial = current.data?.settings ?? NONE;
  return <GitlabProtectionForm key={JSON.stringify(initial)} project={project} me={me} initial={initial} exists={!!current.data?.settings} msg={msg} setMsg={setMsg} onSaved={onSaved} />;
}

function GitlabProtectionForm({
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
  initial: Protection;
  exists: boolean;
  msg: Msg;
  setMsg: (m: Msg) => void;
  onSaved: () => void;
}) {
  const api = useMemo(() => client(me.userId), [me.userId]);
  const qc = useQueryClient();
  const [approvals, setApprovals] = useState(initial.approvals);
  const [admins, setAdmins] = useState(initial.bypass.admins);
  const settings: Protection = { approvals, bypass: { admins, actions: false, deployKeys: false, users: [] } };
  const dirty = !exists || JSON.stringify(settings) !== JSON.stringify(initial);
  const save = useMutation({
    mutationFn: () => api.gitlabProtect(project.id, settings),
    onSuccess: (r) => {
      setMsg({ kind: "ok", text: `${r.created ? "기본 브랜치를 보호했습니다" : "보호 설정을 고쳤습니다"}${r.note ? `. ${r.note}` : ""}` });
      onSaved();
      void qc.invalidateQueries({ queryKey: ["gitlab-protect", project.id] });
    },
    onError: (e: Error) => setMsg({ kind: "error", text: e.message }),
  });
  return (
    <form
      className="protect-form"
      aria-label="GitLab 기본 브랜치 보호"
      onSubmit={(e) => {
        e.preventDefault();
        save.mutate();
      }}
    >
      <h4>기본 브랜치 보호</h4>
      <p className="hint">기본 브랜치에 직접 push 와 강제 push 를 막고, MR 머지는 Maintainer 만 하게 합니다. CI·배포 키 예외는 GitLab 의 보호 브랜치 설정에서 직접 넣으세요.</p>
      <label className="protect-approvals">
        MR 승인 수
        <select aria-label="MR 승인 수" value={approvals} onChange={(e) => setApprovals(Number(e.target.value))}>
          <option value={0}>0명</option>
          <option value={1}>1명 (GitLab Premium 이상)</option>
          <option value={2}>2명 (GitLab Premium 이상)</option>
        </select>
      </label>
      <label>
        <input type="checkbox" checked={admins} onChange={(e) => setAdmins(e.target.checked)} /> Maintainer 는 기본 브랜치에 직접 push 할 수 있게
      </label>
      <div className="row">
        <button className="primary" disabled={!dirty || save.isPending}>
          {exists ? "보호 설정 저장" : "보호 브랜치 적용"}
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
