/**
 * 팀장 전용 설정: 티켓 템플릿(토픽, 하위 티켓 최대 수, 완료 조건 필수 여부).
 * 저장하면 서버가 version을 올린다. 다른 사람이 먼저 고쳤으면 저장이 거부되고 새로 불러오라고 안내한다.
 */
import { JiraCard } from "./Jira";
import { AuditLog } from "./Audit";
import { NotionTickets } from "./NotionTickets";
import { ClaudeKit } from "./ClaudeKit";
import { GitlabRepo } from "./Gitlab";
import { AzureRepo } from "./Azure";
import { BitbucketRepo } from "./Bitbucket";
import { ProjectSettings } from "./Projects";
import { ApprovalSettings, DeployTargets } from "./Deploy";
import type { Role, TicketTemplate } from "@cp/shared";
import { can, topicProblems } from "@cp/shared";
import { useMutation, useQuery, useQueryClient } from "@tanstack/react-query";
import { useMemo, useState } from "react";
import { API_BASE, client, type Member, type Project, type ProjectMember, type Protection, postManifest, setupGithubStart } from "./api";

const ROLE_LABEL: Record<Role, string> = { lead: "팀장", developer: "개발자", planner: "기획자" };

/** 설정 탭 묶음. cards 는 그 묶음에 든 카드의 aria-label (시작하기의 «바로 가기»가 어느 탭을 열지 고를 때 쓴다) */
export const SETTINGS_GROUPS = [
  { id: "general", label: "일반", cards: ["프로젝트", "티켓 템플릿"] },
  { id: "repo", label: "저장소", cards: ["GitHub 저장소", "GitLab 저장소", "Azure DevOps 저장소", "Bitbucket 저장소", "Claude 공통 키트"] },
  { id: "integrations", label: "연동", cards: ["Notion 연동", "Jira"] },
  { id: "deploy", label: "배포", cards: ["배포 대상", "배포 승인 연결"] },
  { id: "members", label: "멤버", cards: ["멤버"] },
  { id: "audit", label: "감사 로그", cards: ["감사 로그"] },
] as const;
export type SettingsGroup = (typeof SETTINGS_GROUPS)[number]["id"];
export const settingsGroupOf = (card: string): SettingsGroup | undefined => SETTINGS_GROUPS.find((g) => (g.cards as readonly string[]).includes(card))?.id;

/** 팀장 전용 설정 화면: 탭 묶음으로 나눠 한 번에 한 묶음만 보인다 (긴 한 줄 화면 대신, UI 3단계) */
export function Settings({ project, me, group, setGroup }: { project: Project; me: Member; group: SettingsGroup; setGroup: (g: SettingsGroup) => void }) {
  return (
    <main className="specs settings-page">
      <div className="report-tabs settings-tabs" role="tablist" aria-label="설정 묶음">
        {SETTINGS_GROUPS.map((g) => (
          <button key={g.id} role="tab" id={`set-tab-${g.id}`} aria-selected={group === g.id} aria-controls="set-panel" className={group === g.id ? "on" : ""} onClick={() => setGroup(g.id)}>
            {g.label}
          </button>
        ))}
      </div>
      <div className="settings-panel" role="tabpanel" id="set-panel" aria-labelledby={`set-tab-${group}`}>
        {group === "general" && (
          <>
            <ProjectSettings key={project.id} project={project} me={me} />
            <TemplateSettings project={project} me={me} />
          </>
        )}
        {group === "repo" && (
          <>
            <GithubRepo project={project} me={me} />
            <GitlabRepo project={project} me={me} />
            <AzureRepo project={project} me={me} />
            <BitbucketRepo project={project} me={me} />
            <ClaudeKit project={project} me={me} />
          </>
        )}
        {group === "integrations" && (
          <>
            <NotionTickets project={project} me={me} />
            <JiraCard project={project} me={me} />
          </>
        )}
        {group === "deploy" && (
          <>
            <DeployTargets project={project} me={me} />
            <ApprovalSettings project={project} me={me} />
          </>
        )}
        {group === "members" && <Members project={project} me={me} />}
        {group === "audit" && <AuditLog project={project} me={me} />}
      </div>
    </main>
  );
}

/**
 * GitHub 저장소 연결: App 설치 → 저장소 선택 → 기본 브랜치 보호 규칙.
 * 설치는 GitHub 화면을 다녀오므로, 돌아오면 주소의 github / github_error 값으로 결과를 보여 준다.
 */
function GithubRepo({ project, me }: { project: Project; me: Member }) {
  const api = useMemo(() => client(me.userId), [me.userId]);
  const qc = useQueryClient();
  const status = useQuery({ queryKey: ["github", project.id, me.userId], queryFn: () => api.github(project.id) });
  const hasInstall = status.data?.configured === true && status.data.installations.length > 0;
  const repos = useQuery({
    queryKey: ["github-repos", project.id, me.userId],
    queryFn: () => api.githubRepos(project.id),
    enabled: hasInstall,
  });
  const [picked, setPicked] = useState("");
  const [message, setMessage] = useState<{ kind: "error" | "ok"; text: string } | undefined>(() => {
    const q = new URLSearchParams(location.search);
    if (q.get("github_error")) return { kind: "error", text: `GitHub App 설치 실패: ${q.get("github_error")}` };
    if (q.get("github_pick")) return { kind: "ok", text: "이 계정이 접근할 수 있는 설치가 여럿입니다. 가져올 것을 고르세요" };
    if (q.get("github") === "installed") return { kind: "ok", text: "GitHub App을 설치했습니다. 연결할 저장소를 고르세요" };
    return undefined;
  });
  const onError = (e: Error) => setMessage({ kind: "error", text: e.message });
  const refresh = () => void qc.invalidateQueries({ queryKey: ["github", project.id] });
  const backUrl = () => {
    const back = new URL(location.href);
    for (const k of ["github", "github_error", "github_pick"]) back.searchParams.delete(k);
    return back.toString();
  };
  const install = useMutation({
    mutationFn: () => api.githubInstall(project.id, backUrl()),
    onSuccess: ({ url }) => {
      location.href = url;
    },
    onError,
  });
  // 이미 GitHub에 설치된 App 가져오기. 고를 설치가 여럿이면 github_pick 값으로 돌아온다.
  const connect = useMutation({
    mutationFn: () => api.githubConnect(project.id, backUrl()),
    onSuccess: ({ url }) => {
      location.href = url;
    },
    onError,
  });
  const [pickToken, setPickToken] = useState(() => new URLSearchParams(location.search).get("github_pick") ?? "");
  const candidates = useQuery({
    queryKey: ["github-pick", project.id, pickToken],
    queryFn: () => api.githubPickCandidates(project.id, pickToken),
    enabled: !!pickToken,
    retry: false,
  });
  const [chosen, setChosen] = useState<number[]>([]);
  const pick = useMutation({
    mutationFn: () => api.githubPick(project.id, pickToken, chosen),
    onSuccess: () => {
      setPickToken("");
      setChosen([]);
      history.replaceState(null, "", backUrl());
      setMessage({ kind: "ok", text: "GitHub App 설치를 가져왔습니다. 연결할 저장소를 고르세요" });
      refresh();
      void qc.invalidateQueries({ queryKey: ["github-repos", project.id] });
    },
    onError,
  });
  const link = useMutation({
    mutationFn: () => {
      const r = repos.data!.find((x) => String(x.id) === picked)!;
      return api.githubLink(project.id, r.installationId, r.id);
    },
    onSuccess: () => {
      setMessage({ kind: "ok", text: "저장소를 연결했습니다. 아래 '한 번에 설정'에서 추천값을 확인하고 적용하세요" });
      refresh();
    },
    onError,
  });
  if (!status.data) return null;
  if (!status.data.configured) {
    return (
      <section className="card" aria-label="GitHub 저장소">
        <h3>GitHub 저장소</h3>
        <GithubAppSetup />
      </section>
    );
  }
  const { installations, link: linked } = status.data;
  return (
    <section className="card" aria-label="GitHub 저장소">
      <h3>GitHub 저장소</h3>
      {linked ? (
        <p>
          연결됨: <strong>{linked.fullName}</strong> (기본 브랜치 {linked.defaultBranch}) ·{" "}
          {linked.protected ? <span className="badge ok">보호 규칙 적용됨</span> : <span className="badge">보호 규칙 없음</span>}
        </p>
      ) : (
        <p className="hint">아직 연결된 저장소가 없습니다.</p>
      )}
      {installations.length > 0 && (
        <p className="hint">설치된 계정: {installations.map((i) => i.account).join(", ")}</p>
      )}
      {installations.length > 0 && (
        <p className="hint" aria-label="웹훅 수신">
          웹훅: {webhookLabel(installations)}
        </p>
      )}
      <div className="row">
        <button onClick={() => install.mutate()} disabled={install.isPending}>
          {installations.length ? "다른 계정에 App 설치" : "GitHub App 설치"}
        </button>
        <button onClick={() => connect.mutate()} disabled={connect.isPending} title="GitHub에 이미 설치한 App을 다시 설치하지 않고 이 조직에 연결합니다">
          이미 설치한 App 가져오기
        </button>
        {hasInstall && (
          <>
            <select aria-label="연결할 저장소" value={picked} onChange={(e) => setPicked(e.target.value)}>
              <option value="">저장소 선택</option>
              {repos.data?.map((r) => (
                <option key={r.id} value={r.id}>
                  {r.fullName}
                  {r.private ? " (비공개)" : ""}
                </option>
              ))}
            </select>
            <button disabled={!picked || link.isPending} onClick={() => link.mutate()}>
              {linked ? "이 저장소로 바꾸기" : "연결"}
            </button>
          </>
        )}
      </div>
      {pickToken && (
        <div className="card" role="group" aria-label="가져올 설치 고르기">
          {candidates.isError ? (
            <p className="error" role="alert">{(candidates.error as Error).message}</p>
          ) : (
            <>
              <p>가져올 설치를 고르세요. (이 GitHub 계정이 접근할 수 있는 것만 보입니다)</p>
              {candidates.data?.map((c) => {
                const already = installations.some((i) => i.id === c.id);
                return (
                  <label key={c.id} className="row">
                    <input
                      type="checkbox"
                      disabled={already}
                      checked={already || chosen.includes(c.id)}
                      onChange={(e) => setChosen(e.target.checked ? [...chosen, c.id] : chosen.filter((x) => x !== c.id))}
                    />
                    {c.account}
                    {already ? " (이미 연결됨)" : ""}
                  </label>
                );
              })}
              <button disabled={!chosen.length || pick.isPending} onClick={() => pick.mutate()}>
                가져오기
              </button>
            </>
          )}
        </div>
      )}
      <p className="hint">
        GitHub에 이미 App을 설치했다면 "GitHub App 설치" 대신 "이미 설치한 App 가져오기"를 누르세요. (설치 화면이 GitHub 설정으로 끝나 돌아오지 않는 경우)
      </p>
      {message && (
        <p className={message.kind === "error" ? "error" : "hint"} role={message.kind === "error" ? "alert" : "status"}>
          {message.text}
        </p>
      )}
      {linked && can(me.role as Role, "repo.manage") && <SetupWizard key={linked.fullName} project={project} me={me} onDone={refresh} />}
      {linked && <BranchProtection project={project} me={me} isProtected={linked.protected} onSaved={refresh} />}
    </section>
  );
}

/** 보호 설정 한 줄 요약: "승인 1명 · 예외: GitHub Actions" */
function protectionSummary(p: Protection) {
  const ex = [p.bypass.admins && "관리자", p.bypass.actions && "GitHub Actions", p.bypass.deployKeys && "배포 키", ...p.bypass.users].filter(Boolean);
  return `승인 ${p.approvals}명${ex.length ? ` · 예외: ${ex.join(", ")}` : ""}`;
}

/**
 * 저장소를 연결한 뒤 한 번에 설정: 보호 규칙 · 공통 키트 PR · 웹훅 확인.
 * 서버가 저장소를 보고 추천한 값을 보여 주고, 고른 것만 한 번에 적용한다. 다시 눌러도 안전하다.
 */
function SetupWizard({ project, me, onDone }: { project: Project; me: Member; onDone: () => void }) {
  const api = useMemo(() => client(me.userId), [me.userId]);
  const qc = useQueryClient();
  const s = useQuery({ queryKey: ["github-setup", project.id, me.userId], queryFn: () => api.setupSuggest(project.id), retry: false });
  const [prot, setProt] = useState<boolean>();
  const [kit, setKit] = useState<boolean>();
  const apply = useMutation({
    mutationFn: () => {
      const d = s.data!;
      return api.setupApply(project.id, {
        protection: doProt ? d.protection.suggested : null,
        kit: doKit && d.kit.ok ? { modules: d.kit.options.modules } : null,
      });
    },
    onSuccess: () => {
      onDone();
      for (const k of ["github-setup", "github-protect", "kit"]) void qc.invalidateQueries({ queryKey: [k, project.id] });
    },
  });
  if (s.isPending) return <p className="hint">저장소를 살펴보는 중…</p>;
  if (s.error) return <p className="error" role="alert">한 번에 설정을 준비하지 못했습니다: {(s.error as Error).message}</p>;
  const d = s.data;
  const kitTodo = d.kit.ok && d.kit.changes > 0;
  // 처음 값: 아직 안 한 것만 고른다
  const doProt = prot ?? !d.protection.current;
  const doKit = kit ?? (kitTodo && d.kit.ok && !d.kit.pull);
  const results = apply.data?.results;
  return (
    <div className="card setup-wizard" role="group" aria-label="한 번에 설정">
      <h4>한 번에 설정</h4>
      <p className="hint">저장소를 보고 추천한 값입니다. 고른 것만 적용하고, 다시 눌러도 안전합니다.</p>
      <label className="check">
        <input type="checkbox" checked={doProt} onChange={(e) => setProt(e.target.checked)} />
        <span>
          기본 브랜치({d.defaultBranch}) 보호: {protectionSummary(d.protection.suggested)}
          {d.protection.current && <span className="badge ok">적용됨</span>}
        </span>
      </label>
      {/* 방금 적용했으면 추천 이유(«이미 보호 규칙이 있어…»)는 아래 «적용 결과»와 엇갈려 보이므로 숨긴다 */}
      {!results?.some((r) => r.step === "protection") && (
        <ul className="hint setup-reasons">
          {d.protection.reasons.map((r) => (
            <li key={r}>{r}</li>
          ))}
        </ul>
      )}
      {d.kit.ok ? (
        <label className="check">
          <input type="checkbox" checked={doKit} disabled={!kitTodo} onChange={(e) => setKit(e.target.checked)} />
          <span>
            Claude 공통 키트 PR: {kitTodo ? `파일 ${d.kit.changes}개` : `${d.defaultBranch} 에 이미 v${d.kit.installed}`}
            {d.kit.pull && (
              <>
                {" "}
                ·{" "}
                <a href={d.kit.pull.url} target="_blank" rel="noreferrer">
                  PR #{d.kit.pull.number} 열려 있음
                </a>
              </>
            )}
            {kitTodo && <span className="hint"> (검사 명령: {d.kit.options.checkCommand || "없음"} · 시험: {d.kit.options.testCommand || "없음"})</span>}
          </span>
        </label>
      ) : null}
      {d.kit.ok && !!d.kit.skipped?.length && (
        <div className="setup-manual" role="group" aria-label="키트가 건너뛴 파일">
          <p className="hint">키트가 건드리지 않는 파일 {d.kit.skipped.length}개. 머지한 뒤 직접 할 일입니다 (PR 본문에도 적힙니다):</p>
          <ul className="hint setup-reasons">
            {d.kit.skipped.map((f) => (
              <li key={f.path}>
                <code>{f.path}</code>: {f.note}
              </li>
            ))}
          </ul>
        </div>
      )}
      {d.kit.ok ? null : (
        <p className="hint">Claude 공통 키트: {d.kit.message}</p>
      )}
      <p className="hint">웹훅: {webhookLabel([d.webhook])}</p>
      <div className="row">
        <button className="primary" disabled={apply.isPending || (!doProt && !doKit)} onClick={() => apply.mutate()}>
          {apply.isPending ? "적용하는 중…" : "한 번에 적용"}
        </button>
      </div>
      {apply.error && <p className="error" role="alert">{(apply.error as Error).message}</p>}
      {results && (
        <ul className="setup-results" aria-label="적용 결과">
          {results.map((r) => (
            <li key={r.step} className={r.ok ? "ok" : "error"} role={r.ok ? undefined : "alert"}>
              {r.ok ? "완료" : "실패"} · {r.step === "protection" ? "보호 규칙" : "공통 키트"}: {r.message}
              {r.url && (
                <>
                  {" "}
                  <a href={r.url} target="_blank" rel="noreferrer">
                    열기
                  </a>
                </>
              )}
            </li>
          ))}
        </ul>
      )}
    </div>
  );
}

const NO_PROTECTION: Protection = { approvals: 1, bypass: { admins: false, actions: false, deployKeys: false, users: [] } };

/**
 * 기본 브랜치 보호 규칙. 이미 쓰던 저장소에 걸 때 막히는 일이 없도록 승인 수와 예외를 고른다.
 * (main 에 직접 push 하는 배포·릴리스 봇, 혼자 쓰는 저장소)
 */
function BranchProtection({ project, me, isProtected, onSaved }: { project: Project; me: Member; isProtected: boolean; onSaved: () => void }) {
  const api = useMemo(() => client(me.userId), [me.userId]);
  const current = useQuery({
    queryKey: ["github-protect", project.id, me.userId],
    // 보호를 아직 안 걸었어도 읽는다: 저장소에 원래 있던 보호(others)를 미리 알린다
    queryFn: () => api.githubProtection(project.id),
  });
  // 저장 뒤 다시 읽으면 폼이 새로 그려지므로 결과 문구는 여기에 둔다
  const [msg, setMsg] = useState<{ kind: "ok" | "error"; text: string }>();
  if (isProtected && current.isPending) return null;
  if (current.error) return <p className="error">{(current.error as Error).message}</p>;
  const initial = current.data?.settings ?? NO_PROTECTION;
  const others = current.data?.others ?? [];
  return (
    <>
      {others.length > 0 && (
        <p className="hint warning" role="note" aria-label="이미 있는 보호">
          이 저장소에는 이미 다른 보호가 걸려 있습니다: {others.join(", ")}. Baton 규칙과 함께 걸려 더 엄격한 쪽이 적용됩니다. 겹치지 않게 하려면 GitHub 저장소 설정 → Rules·Branches 에서 정리하세요.
        </p>
      )}
    <BranchProtectionForm
      key={JSON.stringify(initial)}
      project={project}
      me={me}
      initial={initial}
      exists={!!current.data?.settings}
      msg={msg}
      setMsg={setMsg}
      onSaved={onSaved}
    />
    </>
  );
}

type Msg = { kind: "ok" | "error"; text: string } | undefined;

function BranchProtectionForm({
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
  const [bypass, setBypass] = useState(initial.bypass);
  const [users, setUsers] = useState(initial.bypass.users.join(", "));
  const settings: Protection = { approvals, bypass: { ...bypass, users: users.split(/[,\s]+/).filter(Boolean) } };
  const dirty = !exists || JSON.stringify(settings) !== JSON.stringify(initial);
  const save = useMutation({
    mutationFn: () => api.githubProtect(project.id, settings),
    onSuccess: (r) => {
      setMsg({ kind: "ok", text: r.created ? "기본 브랜치 보호 규칙을 적용했습니다" : "보호 규칙을 고쳤습니다" });
      onSaved();
      void qc.invalidateQueries({ queryKey: ["github-protect", project.id] });
    },
    onError: (e: Error) => setMsg({ kind: "error", text: e.message }),
  });
  const flag = (k: keyof Omit<Protection["bypass"], "users">, label: string) => (
    <label>
      <input type="checkbox" checked={bypass[k]} onChange={(e) => setBypass({ ...bypass, [k]: e.target.checked })} /> {label}
    </label>
  );
  return (
    <form
      className="protect-form"
      aria-label="기본 브랜치 보호"
      onSubmit={(e) => {
        e.preventDefault();
        save.mutate();
      }}
    >
      <h4>기본 브랜치 보호</h4>
      <p className="hint">기본 브랜치는 PR 을 거쳐야 바뀌고 강제 푸시·삭제가 막힙니다. 이미 쓰던 저장소라면 아래 예외를 먼저 확인하세요.</p>
      <label className="protect-approvals">
        PR 승인 수
        <select aria-label="PR 승인 수" value={approvals} onChange={(e) => setApprovals(Number(e.target.value))}>
          <option value={0}>0명 - PR 은 거치지만 자기 PR 도 바로 머지 (혼자 쓰는 저장소)</option>
          <option value={1}>1명</option>
          <option value={2}>2명</option>
        </select>
      </label>
      <fieldset className="protect-bypass">
        <legend>규칙을 건너뛸 수 있는 쪽 (main 에 직접 push 해야 하는 경우)</legend>
        {flag("admins", "저장소 관리자(admin)")}
        {flag("actions", "GitHub Actions 워크플로 (GITHUB_TOKEN 으로 버전 올리기·릴리스 커밋을 push)")}
        {flag("deployKeys", "배포 키 (서버·외부 CI 가 배포 키로 push)")}
        <label className="protect-users">
          그 밖의 계정 (GitHub 아이디, 쉼표로)
          <input aria-label="예외 계정" value={users} onChange={(e) => setUsers(e.target.value)} placeholder="예: release-bot, renovate[bot]" />
        </label>
      </fieldset>
      <div className="row">
        <button className="primary" disabled={!dirty || save.isPending}>
          {exists ? "보호 설정 저장" : "보호 규칙 적용"}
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

/**
 * 멤버 관리. GitHub 아이디로 초대하고, 역할을 바꾸거나 내보낸다.
 * 마지막 팀장 보호, 담당 티켓이 남은 멤버 보호는 서버가 판단하고 이유를 돌려준다.
 */
function Members({ project, me }: { project: Project; me: Member }) {
  const api = useMemo(() => client(me.userId), [me.userId]);
  const qc = useQueryClient();
  const list = useQuery({ queryKey: ["members", project.id, me.userId], queryFn: () => api.members(project.id) });
  const [login, setLogin] = useState("");
  const [role, setRole] = useState<Role>("planner");
  const [confirming, setConfirming] = useState<string>();
  const [message, setMessage] = useState<{ kind: "error" | "ok"; text: string }>();
  // 방금 초대한 사람에게 보낼 참여 안내 (링크 하나로 이 프로젝트가 열린다)
  const [invited, setInvited] = useState<{ login: string; role: Role }>();
  const [copied, setCopied] = useState(false);
  const guide = invited ? inviteGuide(project, invited) : "";
  const done = (text: string) => {
    setMessage({ kind: "ok", text });
    setConfirming(undefined);
    // 보드의 담당자 이름·사용자 전환 목록도 바뀌므로 함께 새로 받는다.
    void qc.invalidateQueries({ queryKey: ["members", project.id] });
    void qc.invalidateQueries({ queryKey: ["me"] });
    void qc.invalidateQueries({ queryKey: ["dev-projects"] });
  };
  const onError = (e: Error) => setMessage({ kind: "error", text: e.message });
  const add = useMutation({
    mutationFn: () => api.addMember(project.id, { login, role }),
    onSuccess: (m) => {
      setLogin("");
      setInvited({ login: m.login, role: m.role });
      setCopied(false);
      done(`${m.login}을(를) ${ROLE_LABEL[m.role]}(으)로 초대했습니다${m.joined ? "" : ". 처음 로그인하면 바로 참여합니다"}`);
    },
    onError,
  });
  const change = useMutation({
    mutationFn: (v: { m: ProjectMember; role: Role }) => api.changeRole(project.id, v.m.userId, v.role),
    onSuccess: (_, v) => done(`${v.m.login}의 역할을 ${ROLE_LABEL[v.role]}(으)로 바꿨습니다`),
    onError,
  });
  const remove = useMutation({
    mutationFn: (m: ProjectMember) => api.removeMember(project.id, m.userId),
    onSuccess: (_, m) => done(`${m.login}을(를) 프로젝트에서 내보냈습니다`),
    onError,
  });

  return (
    <>
      <section className="card" aria-label="멤버">
        <h3>멤버</h3>
        <table className="members">
          <tbody>
            {list.data?.map((m) => (
              <tr key={m.userId}>
                <td>
                  {m.name} <span className="hint">@{m.login}</span>
                  {!m.joined && <span className="badge">아직 로그인 안 함</span>}
                </td>
                <td>
                  <select
                    aria-label={`${m.login} 역할`}
                    value={m.role}
                    disabled={change.isPending}
                    onChange={(e) => change.mutate({ m, role: e.target.value as Role })}
                  >
                    {(["lead", "developer", "planner"] as const).map((r) => (
                      <option key={r} value={r}>
                        {ROLE_LABEL[r]}
                      </option>
                    ))}
                  </select>
                </td>
                <td>
                  {confirming === m.userId ? (
                    <>
                      <button aria-label={`${m.login} 정말 내보내기`} onClick={() => remove.mutate(m)}>
                        정말 내보내기
                      </button>{" "}
                      <button onClick={() => setConfirming(undefined)}>취소</button>
                    </>
                  ) : (
                    <button aria-label={`${m.login} 내보내기`} onClick={() => setConfirming(m.userId)}>
                      내보내기
                    </button>
                  )}
                </td>
              </tr>
            ))}
          </tbody>
        </table>
        <form
          className="row"
          onSubmit={(e) => {
            e.preventDefault();
            if (login.trim()) add.mutate();
          }}
        >
          <input aria-label="초대할 GitHub 아이디" value={login} placeholder="GitHub 아이디" onChange={(e) => setLogin(e.target.value)} />
          <select aria-label="초대할 역할" value={role} onChange={(e) => setRole(e.target.value as Role)}>
            {(["planner", "developer", "lead"] as const).map((r) => (
              <option key={r} value={r}>
                {ROLE_LABEL[r]}
              </option>
            ))}
          </select>
          <button disabled={add.isPending}>초대</button>
        </form>
        {message && (
          <p className={message.kind === "error" ? "error" : "hint"} role={message.kind === "error" ? "alert" : "status"}>
            {message.text}
          </p>
        )}
        {invited && (
          <div className="invite-guide" role="group" aria-label="참여 안내">
            <pre>{guide}</pre>
            <div className="row">
              <button
                type="button"
                onClick={() =>
                  void navigator.clipboard.writeText(guide).then(
                    () => setCopied(true),
                    () => setMessage({ kind: "error", text: "복사하지 못했습니다. 위 글을 직접 골라 복사하세요" }),
                  )
                }
              >
                참여 안내 복사
              </button>
              {copied && <span className="hint">복사했습니다. 메신저로 보내세요</span>}
            </div>
          </div>
        )}
      </section>
    </>
  );
}

/** 초대한 사람에게 보낼 안내: 링크 하나로 앱(또는 웹)에서 이 프로젝트가 열린다 */
export function inviteGuide(project: Project, who: { login: string; role: Role }) {
  const web = `${location.origin}/?project=${project.id}`;
  return [
    `Baton «${project.name}» 프로젝트에 ${ROLE_LABEL[who.role]}(으)로 초대했습니다.`,
    `1) 데스크톱 앱이 있으면 이 링크로 바로 열립니다 (서버 주소도 채워집니다): baton://open?project=${project.id}&api=${encodeURIComponent(API_BASE)}`,
    `   웹으로 열기: ${web}`,
    `   데스크톱 앱의 서버 주소: ${API_BASE}`,
    `2) GitHub 아이디 ${who.login} 으로 로그인하면 바로 참여됩니다.`,
    "3) 데스크톱 앱에서 티켓을 열고 «내 PC로 가져오기»를 누르면 작업 폴더가 준비됩니다. 작업한 뒤 «제출»로 올리면 다른 사람이 검토해 커밋합니다 (직접 commit·push 하지 않습니다).",
  ].join("\n");
}

export function TemplateSettings({ project, me }: { project: Project; me: Member }) {
  const api = useMemo(() => client(me.userId), [me.userId]);
  const q = useQuery({ queryKey: ["template", project.id, me.userId], queryFn: () => api.template(project.id) });
  if (!q.data) return q.error ? <p className="error">{q.error.message}</p> : <p>불러오는 중…</p>;
  // 저장할 때마다 version이 바뀌므로 key로 편집 상태를 새로 시작한다.
  return <TemplateForm key={q.data.template.version} initial={q.data.template} project={project} me={me} />;
}

function TemplateForm({ initial, project, me }: { initial: TicketTemplate; project: Project; me: Member }) {
  const api = useMemo(() => client(me.userId), [me.userId]);
  const qc = useQueryClient();
  const [topics, setTopics] = useState(initial.topics);
  const [maxChildren, setMaxChildren] = useState(initial.maxChildren);
  const [requireAC, setRequireAC] = useState(initial.requireAcceptanceCriteria);
  const [newTopic, setNewTopic] = useState("");
  const [message, setMessage] = useState<{ kind: "error" | "ok"; text: string }>();

  const problems = topicProblems(topics);
  const dirty =
    JSON.stringify(topics) !== JSON.stringify(initial.topics) ||
    maxChildren !== initial.maxChildren ||
    requireAC !== initial.requireAcceptanceCriteria;

  const save = useMutation({
    mutationFn: () =>
      api.updateTemplate(project.id, { version: initial.version, topics, maxChildren, requireAcceptanceCriteria: requireAC }),
    onSuccess: (t) => {
      setMessage({ kind: "ok", text: `저장했습니다 (버전 ${t.version})` });
      void qc.invalidateQueries({ queryKey: ["template", project.id] });
    },
    onError: (e: Error) => setMessage({ kind: "error", text: e.message }),
  });

  const add = () => {
    const t = newTopic.trim().replace(/\s*>\s*/g, ">");
    if (!t) return;
    // 하위 토픽을 넣으면 없는 상위 토픽도 함께 넣는다.
    const parts = t.split(">");
    const withParents = parts.map((_, i) => parts.slice(0, i + 1).join(">")).filter((x) => !topics.includes(x));
    setTopics([...topics, ...withParents]);
    setNewTopic("");
  };
  const remove = (t: string) => setTopics(topics.filter((x) => x !== t && !x.startsWith(`${t}>`)));

  return (
    <>
      <section className="card" aria-label="티켓 템플릿">
        <h3>
          티켓 템플릿 <span className="badge">버전 {initial.version}</span>
        </h3>
        <p className="hint">Claude 스킬, 수동 양식, 서버 검증이 모두 이 템플릿을 따릅니다. 하위 토픽은 "결제&gt;환불"처럼 씁니다.</p>
        <ul className="topic-list">
          {[...topics].sort().map((t) => (
            <li key={t} style={{ paddingLeft: (t.split(">").length - 1) * 16 }}>
              {t.split(">").at(-1)}
              <small className="hint"> {t.includes(">") ? t : ""}</small>
              <button aria-label={`${t} 지우기`} onClick={() => remove(t)}>
                지우기
              </button>
            </li>
          ))}
        </ul>
        <form
          className="row"
          onSubmit={(e) => {
            e.preventDefault();
            add();
          }}
        >
          <input aria-label="새 토픽" value={newTopic} placeholder="새 토픽 (예: 배송>반품)" onChange={(e) => setNewTopic(e.target.value)} />
          <button>토픽 추가</button>
        </form>
        <label className="row">
          하위 티켓 최대 수
          <input
            aria-label="하위 티켓 최대 수"
            type="number"
            min={0}
            max={20}
            value={maxChildren}
            onChange={(e) => setMaxChildren(Number(e.target.value))}
          />
        </label>
        <label className="row">
          <input type="checkbox" checked={requireAC} onChange={(e) => setRequireAC(e.target.checked)} />
          완료 조건 필수
        </label>
        {problems.length > 0 && (
          <div className="error" role="alert">
            {problems.map((p) => (
              <div key={p}>{p}</div>
            ))}
          </div>
        )}
        {message && (
          <p className={message.kind === "error" ? "error" : "hint"} style={{ whiteSpace: "pre-wrap" }}>
            {message.text}
          </p>
        )}
        <div className="actions">
          <button disabled={!dirty || problems.length > 0 || save.isPending} onClick={() => save.mutate()}>
            템플릿 저장
          </button>
          <button
            disabled={!dirty}
            onClick={() => {
              setTopics(initial.topics);
              setMaxChildren(initial.maxChildren);
              setRequireAC(initial.requireAcceptanceCriteria);
              setMessage(undefined);
            }}
          >
            되돌리기
          </button>
        </div>
      </section>
    </>
  );
}

/** 마지막 웹훅 수신 시각 → "3분 전에 받음" / 안내 */
function webhookLabel(installs: { lastWebhookAt: string | null }[]): string {
  const last = installs.map((i) => i.lastWebhookAt).filter((x): x is string => !!x).sort().pop();
  if (!last) return "아직 받은 적 없음 - 그동안은 1분마다 GitHub 을 직접 확인해 PR 열림·머지를 티켓에 반영합니다. 바로 반영하려면 GitHub App 의 Webhook 을 켜세요 (README의 '웹훅 중계')";
  const min = Math.round((Date.now() - new Date(last).getTime()) / 60_000);
  return `${min < 1 ? "방금" : min < 60 ? `${min}분 전` : min < 1440 ? `${Math.round(min / 60)}시간 전` : `${Math.round(min / 1440)}일 전`}에 마지막으로 받음`;
}

/** GitHub App이 없을 때: 화면에서 바로 만들기 (GitHub App Manifest). .env를 고칠 필요가 없다 */
export function GithubAppSetup() {
  const params = new URLSearchParams(location.search);
  const [code, setCode] = useState("");
  const [admin, setAdmin] = useState("");
  const [owner, setOwner] = useState("");
  const [projectKey, setProjectKey] = useState("");
  const [projectName, setProjectName] = useState("");
  const [err, setErr] = useState(params.get("setup_error") ?? "");
  const go = useMutation({
    mutationFn: () =>
      setupGithubStart({ code, adminLogin: admin, owner: owner || undefined, projectKey: projectKey.trim() || undefined, projectName: projectName.trim() || undefined }),
    onSuccess: (r) => postManifest(r.action, r.manifest),
    onError: (e: Error) => setErr(e.message),
  });
  return (
    <form
      className="gh-setup"
      aria-label="GitHub App 자동 만들기"
      onSubmit={(e) => {
        e.preventDefault();
        setErr("");
        go.mutate();
      }}
    >
      <p>
        <strong>GitHub App 자동 만들기</strong> - 필요한 권한·웹훅·로그인 주소를 채운 App을 GitHub에 만들고, 받은 키를 서버에 암호화해 저장합니다.
        GitHub 화면에서 <em>Create GitHub App</em>만 누르면 되고, .env를 고칠 필요가 없습니다. 끝나면 서버가 다시 시작되고 GitHub 로그인으로 바뀝니다.
      </p>
      {err && (
        <p className="error" role="alert">
          {err}
        </p>
      )}
      <div className="row fields">
        <label className="field">
          <span>처음 설정 코드</span>
          <input aria-label="처음 설정 코드" placeholder="서버 창에 표시된 코드" value={code} onChange={(e) => (setCode(e.target.value), setErr(""))} required />
        </label>
        <label className="field">
          <span>내 GitHub 아이디 <small>팀장으로 등록</small></span>
          <input aria-label="내 GitHub 아이디" placeholder="예: octocat" value={admin} onChange={(e) => (setAdmin(e.target.value), setErr(""))} required />
        </label>
        <label className="field">
          <span>조직 이름 <small>개인 계정이면 비움</small></span>
          <input aria-label="조직 이름" value={owner} onChange={(e) => (setOwner(e.target.value), setErr(""))} />
        </label>
        <label className="field">
          <span>첫 프로젝트 키 <small>비우면 PRJ</small></span>
          <input aria-label="첫 프로젝트 키" placeholder="예: SHOP → 티켓 SHOP-1" title="티켓 번호 앞에 붙습니다. 첫 티켓을 만들기 전에는 설정에서 바꿀 수 있습니다" maxLength={10} value={projectKey} onChange={(e) => (setProjectKey(e.target.value.toUpperCase()), setErr(""))} />
        </label>
        <label className="field">
          <span>첫 프로젝트 이름 <small>선택</small></span>
          <input aria-label="첫 프로젝트 이름" placeholder="예: 쇼핑몰 리뉴얼" maxLength={60} value={projectName} onChange={(e) => (setProjectName(e.target.value), setErr(""))} />
        </label>
        <button className="primary" disabled={go.isPending}>
          {go.isPending ? "준비 중…" : "GitHub에서 만들기"}
        </button>
      </div>
      <p className="hint">처음 설정 코드는 서버를 켠 창이나 서버 로그에 있습니다. 팀 서버면 그 PC 의 팀 서버 화면에 있습니다 (서버 주인만 설정하도록).</p>
    </form>
  );
}
