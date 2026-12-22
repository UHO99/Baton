import { useMutation, useQuery, useQueryClient } from "@tanstack/react-query";
import { useMemo, useState } from "react";
import { can } from "@cp/shared";
import { confirmDialog } from "./ui";
import { type Approval, client, type DeployDiscover, type VercelInfo, type Deployment, type DeployProvider, type DeployTarget, type Member, type NewDeployTarget, type Project } from "./api";

const STATUS: Record<Deployment["status"], string> = {
  queued: "대기",
  building: "빌드 중",
  ready: "성공",
  error: "실패",
  canceled: "취소",
};
const PROVIDER: Record<DeployProvider, string> = { vercel: "Vercel", render: "Render", netlify: "Netlify", github: "GitHub Actions", fake: "가짜 서버" };
/** 토큰 없이 쓰는 플랫폼 (GitHub Actions 는 연결한 저장소의 GitHub App 으로 읽는다) */
const TOKENLESS: DeployProvider[] = ["github", "fake"];
/** 고르는 것의 이름 */
const ITEM: Record<DeployProvider, string> = { vercel: "프로젝트", render: "서비스", netlify: "사이트", github: "워크플로", fake: "서비스" };
const TOKEN_HINT: Partial<Record<DeployProvider, string>> = {
  vercel: "Account Settings → Tokens",
  render: "Account Settings → API Keys",
  netlify: "User settings → Applications → Personal access tokens",
};
const ID_HINT: Record<DeployProvider, string> = {
  vercel: "Vercel 프로젝트 ID (prj_…): 프로젝트 Settings → General",
  render: "Render 서비스 ID (srv-…): 서비스 주소의 마지막 부분",
  netlify: "Netlify 사이트 ID: Site configuration → Site details → Site ID",
  github: "워크플로 파일 이름 (예: deploy.yml): .github/workflows 아래",
  fake: "가짜 배포 서버의 대상 이름 (예: web-dev)",
};

const when = (iso: string | null) => (iso ? new Date(iso).toLocaleString("ko-KR") : "-");

/** 배포 탭: 최근 배포와 각 배포로 처음 나간 티켓 (Release Group) */
export function Deploys({ project, me, onOpenTicket }: { project: Project; me: Member; onOpenTicket: (id: string) => void }) {
  const api = useMemo(() => client(me.userId), [me.userId]);
  const list = useQuery({ queryKey: ["deployments", project.id, me.userId], queryFn: () => api.deployments(project.id) });
  const targets = useQuery({ queryKey: ["deploy-targets", project.id, me.userId], queryFn: () => api.deployTargets(project.id) });
  const [env, setEnv] = useState("");
  const rows = (list.data ?? []).filter((d) => !env || d.target.environment === env);
  return (
    <main className="specs">
      <Approvals project={project} me={me} onOpenTicket={onOpenTicket} />
      <section className="card" aria-label="배포">
        {targets.data?.length === 0 && (
          <p className="hint">배포 대상이 없습니다. {me.role === "lead" ? "설정 → 배포 대상에서 Vercel·Render·Netlify 프로젝트나 GitHub Actions 배포 워크플로를 연결하세요." : "팀장에게 배포 대상 연결을 요청하세요."}</p>
        )}
        <p className="hint">1분마다 플랫폼을 확인합니다. PR 머지 커밋이 들어간 첫 성공 배포에 티켓이 묶입니다.</p>
        <div className="filter-bar">
          <label>
            환경
            <select aria-label="환경" value={env} onChange={(e) => setEnv(e.target.value)}>
              <option value="">모든 환경</option>
              <option value="dev">dev</option>
              <option value="prod">prod</option>
            </select>
          </label>
          <span className="hint">{rows.length}건</span>
          <button className="push" onClick={() => void list.refetch()} disabled={list.isFetching}>
            {list.isFetching ? "불러오는 중…" : "새로 고침"}
          </button>
        </div>
        {list.error && <p className="error">{(list.error as Error).message}</p>}
        <table className="audit" aria-label="배포 목록">
          <thead>
            <tr>
              <th>시각</th>
              <th>대상</th>
              <th>상태</th>
              <th>커밋</th>
              <th>이 배포로 나간 티켓</th>
            </tr>
          </thead>
          <tbody>
            {rows.map((d) => (
              <tr key={d.id} className={d.status === "error" ? "row-error" : ""}>
                <td className="num">{when(d.startedAt)}</td>
                <td>
                  {d.target.name} <span className={`env env-${d.target.environment}`}>{d.target.environment}</span>
                </td>
                <td>
                  <span className={`dstatus dstatus-${d.status}`}>{STATUS[d.status]}</span>
                  {d.url && (
                    <a className="ext" href={d.url} target="_blank" rel="noreferrer" title={d.url}>
                      열기 ↗
                    </a>
                  )}
                </td>
                <td>
                  <span className="sha">{d.commitSha?.slice(0, 7) ?? "-"}</span>
                  {d.branch && <span className="ref">{d.branch}</span>}
                </td>
                <td>
                  {d.tickets.length ? (
                    <div className="ticket-links">
                      {d.tickets.map((t) => (
                        <button key={t.id} className="link" onClick={() => onOpenTicket(t.id)}>
                          {t.key} {t.title}
                        </button>
                      ))}
                    </div>
                  ) : d.status === "ready" ? (
                    <span className="hint">새로 나간 티켓 없음</span>
                  ) : (
                    <span className="hint">-</span>
                  )}
                </td>
              </tr>
            ))}
            {!rows.length && !list.isLoading && (
              <tr>
                <td colSpan={5} className="empty">
                  아직 읽어 온 배포가 없습니다.
                </td>
              </tr>
            )}
          </tbody>
        </table>
      </section>
    </main>
  );
}

/** 설정: 배포 대상 (팀장) */
export function DeployTargets({ project, me }: { project: Project; me: Member }) {
  const api = useMemo(() => client(me.userId), [me.userId]);
  const qc = useQueryClient();
  const list = useQuery({ queryKey: ["deploy-targets", project.id, me.userId], queryFn: () => api.deployTargets(project.id) });
  const empty: NewDeployTarget = { name: "", environment: "prod", provider: "render", externalId: "", teamId: "", token: "" };
  const [form, setForm] = useState<NewDeployTarget>(empty);
  /** 고치는 중인 대상 (없으면 새로 연결) */
  const [editing, setEditing] = useState<DeployTarget | null>(null);
  const [found, setFound] = useState<DeployDiscover | null>(null);
  const [manual, setManual] = useState(false);
  const vercel = useQuery({ queryKey: ["vercel", project.id, me.userId], queryFn: () => api.vercelInfo(project.id) });
  const conns = vercel.data?.connections ?? [];
  /** Vercel: 연결을 쓸지(연결 ID) 토큰을 직접 넣을지("") */
  const useConn = form.provider === "vercel" && !!form.connectionId;
  const [msg, setMsg] = useState<{ kind: "ok" | "error"; text: string }>();
  const refresh = () => {
    void qc.invalidateQueries({ queryKey: ["deploy-targets", project.id] });
    void qc.invalidateQueries({ queryKey: ["deployments", project.id] });
    void qc.invalidateQueries({ queryKey: ["deploy-board", project.id] });
  };
  const onError = (e: Error) => setMsg({ kind: "error", text: e.message });
  const reset = () => {
    setForm(empty);
    setEditing(null);
    setFound(null);
    setManual(false);
  };
  const discover = useMutation({
    mutationFn: (teamId?: string) =>
      api.discoverDeploy(project.id, {
        provider: form.provider,
        token: form.token || undefined,
        teamId: useConn ? undefined : (teamId ?? form.teamId) || undefined,
        targetId: editing && !form.token && !useConn ? editing.id : undefined,
        connectionId: useConn ? form.connectionId : undefined,
      }),
    onSuccess: (r) => {
      setFound(r);
      setMsg(undefined);
      setForm((f) => ({ ...f, teamId: r.team ?? f.teamId }));
      if (!r.items.length) setMsg({ kind: "error", text: "이 키로 볼 수 있는 서비스·프로젝트가 없습니다. 팀(Team) 프로젝트라면 그 팀 범위로 만든 토큰인지 확인하세요." });
    },
    onError,
  });
  const pick = (id: string) => {
    const it = found?.items.find((i) => i.id === id);
    setForm((f) => ({ ...f, externalId: id, name: editing || f.name ? f.name : (it?.suggestedName ?? f.name) }));
  };
  const save = useMutation({
    mutationFn: () => {
      const body = {
        name: form.name,
        environment: form.environment,
        externalId: form.externalId,
        // Vercel 은 팀, Netlify·GitHub Actions 는 배포 브랜치 거르기
        teamId: (form.provider === "vercel" && !useConn) || form.provider === "github" || form.provider === "netlify" ? form.teamId || "" : undefined,
        token: TOKENLESS.includes(form.provider) || useConn || !form.token ? undefined : form.token,
        connectionId: useConn ? form.connectionId : undefined,
      };
      return editing ? api.updateDeployTarget(project.id, editing.id, body) : api.addDeployTarget(project.id, { ...body, provider: form.provider, teamId: body.teamId || undefined });
    },
    onSuccess: (t) => {
      const verb = editing ? "고쳤습니다" : "연결됨";
      reset();
      setMsg(t.lastError ? { kind: "error", text: `저장했지만 배포를 읽지 못했습니다: ${t.lastError}` } : { kind: "ok", text: `${t.name} (${t.environment}) ${verb}` });
      refresh();
    },
    onError,
  });
  const startEdit = (t: DeployTarget) => {
    setEditing(t);
    setFound(null);
    setManual(true);
    setForm({ name: t.name, environment: t.environment, provider: t.provider, externalId: t.externalId, teamId: t.teamId ?? "", token: "", connectionId: t.connectionId ?? undefined });
    setMsg(undefined);
  };
  const sync = useMutation({
    mutationFn: (id: string) => api.syncDeployTarget(project.id, id),
    onSuccess: (r) => {
      setMsg(r.error ? { kind: "error", text: r.error } : { kind: "ok", text: `배포 ${r.fetched}개를 읽었고, 티켓 ${r.linked}개를 새로 묶었습니다` });
      refresh();
    },
    onError,
  });
  const remove = useMutation({
    mutationFn: (id: string) => api.removeDeployTarget(project.id, id),
    onSuccess: () => {
      setMsg({ kind: "ok", text: "배포 대상을 지웠습니다" });
      refresh();
    },
    onError,
  });
  const set = (k: keyof NewDeployTarget, v: string) => {
    setForm({ ...form, [k]: v });
    if (k === "provider" || k === "token" || k === "connectionId") setFound(null);
    if (k === "provider" && v === "vercel" && conns[0]) setForm((f) => ({ ...f, provider: "vercel", connectionId: conns[0]!.id }));
  };
  const canList = TOKENLESS.includes(form.provider) || useConn || !!form.token || (!!editing && editing.hasToken && editing.provider === form.provider);

  return (
    <section className="card" aria-label="배포 대상">
      <h3>배포 대상</h3>
      <p className="hint">
        Deployable(web·api 등)과 환경(dev·prod)마다 배포 플랫폼의 프로젝트를 이어 둡니다. 성공한 배포에 PR 머지 커밋이 들어 있으면 그 티켓에 "배포됨"이
        남고 담당자에게 알림이 갑니다. 토큰은 암호화해 저장하며 다시 보여 주지 않습니다.
      </p>
      {msg && (
        <p className={msg.kind === "error" ? "error" : "hint"} role={msg.kind === "error" ? "alert" : "status"}>
          {msg.text}
        </p>
      )}
      {!!list.data?.length && (
        <table className="audit">
          <tbody>
            {list.data.map((t) => (
              <tr key={t.id} className={t.lastError ? "denied" : ""}>
              <td>
                <strong>{t.name}</strong> <span className={`env env-${t.environment}`}>{t.environment}</span>
              </td>
              <td>
                {PROVIDER[t.provider]} · <code>{t.externalId}</code>
                {(t.provider === "github" || t.provider === "netlify") && t.teamId ? ` · 브랜치 ${t.teamId}` : ""}
                {t.hasToken ? " · 토큰 저장됨" : ""}
              </td>
              <td>{t.lastError ? <span className="error">{t.lastError}</span> : `마지막 확인 ${when(t.lastSyncAt)}`}</td>
              <td className="row-actions">
                <div>
                  <button disabled={sync.isPending} onClick={() => sync.mutate(t.id)}>
                    지금 확인
                  </button>
                  <button onClick={() => startEdit(t)}>고치기</button>
                  <button
                    className="danger"
                    onClick={() =>
                      void confirmDialog({
                        title: "배포 대상 삭제",
                        body: `${t.name} (${t.environment}) 배포 대상을 삭제합니다. 이 대상의 배포 기록도 함께 삭제됩니다.`,
                        ok: "삭제",
                        danger: true,
                      }).then((ok) => ok && remove.mutate(t.id))
                    }
                  >
                    지우기
                  </button>
                </div>
              </td>
            </tr>
          ))}
          </tbody>
        </table>
      )}
      <VercelConnect project={project} me={me} info={vercel.data} onChanged={() => void qc.invalidateQueries({ queryKey: ["vercel", project.id] })} />
      <form
        className="deploy-form"
        aria-label={editing ? "배포 대상 고치기" : "배포 대상 추가"}
        onSubmit={(e) => {
          e.preventDefault();
          save.mutate();
        }}
      >
        <h4>{editing ? `고치기: ${editing.name} (${editing.environment})` : "새로 연결"}</h4>
        <div className="row">
          <label>
            1. 플랫폼{" "}
            <select aria-label="배포 플랫폼" value={form.provider} disabled={!!editing} onChange={(e) => set("provider", e.target.value)}>
              <option value="render">Render</option>
              <option value="vercel">Vercel</option>
              <option value="netlify">Netlify</option>
              <option value="github">GitHub Actions (Fly.io·AWS·GCP 등 워크플로 배포)</option>
              <option value="fake">가짜 서버 (시험용)</option>
            </select>
          </label>
          {form.provider === "vercel" && conns.length > 0 && (
            <label>
              2. 인증{" "}
              <select aria-label="Vercel 인증" value={form.connectionId ?? ""} onChange={(e) => set("connectionId", e.target.value)}>
                {conns.map((c) => (
                  <option key={c.id} value={c.id}>
                    Vercel 연결: {c.label}
                  </option>
                ))}
                <option value="">토큰 직접 넣기</option>
              </select>
            </label>
          )}
          {!TOKENLESS.includes(form.provider) && !useConn && (
            <label>
              2. {form.provider === "render" ? "API 키" : "토큰"}{" "}
              <input
                aria-label="플랫폼 API 토큰"
                type="password"
                autoComplete="off"
                placeholder={
                  editing?.hasToken ? "비워 두면 저장된 토큰 그대로" : (TOKEN_HINT[form.provider] ?? "")
                }
                value={form.token ?? ""}
                onChange={(e) => set("token", e.target.value)}
                size={26}
              />
            </label>
          )}
          <button type="button" disabled={!canList || discover.isPending} onClick={() => discover.mutate(undefined)}>
            {discover.isPending ? "불러오는 중…" : `${ITEM[form.provider]} 불러오기`}
          </button>
        </div>
        {form.provider === "github" && (
          <p className="hint">
            Fly.io·AWS·GCP·쿠버네티스처럼 GitHub Actions 워크플로로 배포한다면 이것을 고르세요. 토큰 없이 연결한 저장소에서 배포 워크플로의 실행을 읽고, 성공한 실행의 커밋으로 티켓을 묶습니다.
          </p>
        )}
        {found && (
          <div className="row">
            {!!found.teams?.length && !useConn && (
              <label>
                팀{" "}
                <select
                  aria-label="Vercel 팀"
                  value={form.teamId ?? ""}
                  onChange={(e) => {
                    set("teamId", e.target.value);
                    discover.mutate(e.target.value);
                  }}
                >
                  <option value="">개인 계정</option>
                  {found.teams.map((t) => (
                    <option key={t.id} value={t.id}>
                      {t.name}
                    </option>
                  ))}
                </select>
              </label>
            )}
            <label>
              3. {ITEM[form.provider]}{" "}
              <select aria-label="플랫폼 프로젝트 선택" value={found.items.some((i) => i.id === form.externalId) ? form.externalId : ""} onChange={(e) => pick(e.target.value)}>
                <option value="">고르세요 ({found.items.length}개)</option>
                {found.items.map((i) => (
                  <option key={i.id} value={i.id}>
                    {i.name}
                    {i.detail ? ` · ${i.detail}` : ""}
                    {i.linked ? " · 이미 연결됨" : ""}
                  </option>
                ))}
              </select>
            </label>
          </div>
        )}
        {(manual || editing) && (
          <div className="row">
            <label>
              ID{" "}
              <input aria-label="플랫폼 프로젝트 ID" placeholder={ID_HINT[form.provider]} title={ID_HINT[form.provider]} value={form.externalId} onChange={(e) => set("externalId", e.target.value)} size={28} />
            </label>
            {form.provider === "vercel" && (
              <label>
                팀{" "}
                <input aria-label="Vercel 팀 ID" placeholder="team_… 또는 팀 주소 이름" value={form.teamId ?? ""} onChange={(e) => set("teamId", e.target.value)} size={16} />
              </label>
            )}
          </div>
        )}
        <div className="row">
          <label>
            4. 이름{" "}
            <input aria-label="Deployable 이름" placeholder="web" value={form.name} onChange={(e) => set("name", e.target.value)} size={10} />
          </label>
          <select aria-label="배포 환경" value={form.environment} onChange={(e) => set("environment", e.target.value)}>
            <option value="dev">dev</option>
            <option value="prod">prod</option>
          </select>
          {(form.provider === "github" || form.provider === "netlify") && (
            <label>
              브랜치{" "}
              <input aria-label="배포 브랜치" placeholder="선택, 예: main" value={form.teamId ?? ""} onChange={(e) => set("teamId", e.target.value)} size={14} />
            </label>
          )}
          <button disabled={save.isPending || !form.externalId || !form.name}>{editing ? "저장" : "연결"}</button>
          {editing ? (
            <button type="button" onClick={reset}>
              취소
            </button>
          ) : (
            !manual && (
              <button type="button" className="link" onClick={() => setManual(true)}>
                ID 직접 입력
              </button>
            )
          )}
        </div>
      </form>
    </section>
  );
}

const APPROVAL_STATUS: Record<Approval["status"], string> = { pending: "승인 대기", approved: "승인함", rejected: "거절함", failed: "GitHub에 못 알림" };

/** 배포 승인: GitHub이 보호된 환경(production)으로 가는 배포를 멈추고 물어 온 것 */
function Approvals({ project, me, onOpenTicket }: { project: Project; me: Member; onOpenTicket: (id: string) => void }) {
  const api = useMemo(() => client(me.userId), [me.userId]);
  const qc = useQueryClient();
  const q = useQuery({ queryKey: ["approvals", project.id, me.userId], queryFn: () => api.approvals(project.id) });
  const [comment, setComment] = useState<Record<string, string>>({});
  const [msg, setMsg] = useState<{ kind: "ok" | "error"; text: string }>();
  const decide = useMutation({
    mutationFn: ({ id, d }: { id: string; d: "approved" | "rejected" }) => api.decideApproval(project.id, id, d, comment[id] ?? ""),
    onSuccess: (a) => {
      setMsg({ kind: "ok", text: a.status === "approved" ? `${a.environment} 배포를 승인했습니다. GitHub에서 배포가 이어집니다` : `${a.environment} 배포를 거절했습니다` });
      void qc.invalidateQueries({ queryKey: ["approvals", project.id] });
    },
    onError: (e: Error) => {
      setMsg({ kind: "error", text: e.message });
      void qc.invalidateQueries({ queryKey: ["approvals", project.id] });
    },
  });
  if (!q.data?.environment && !q.data?.items.length) return null;
  const mayDecide = can(me.role, "deploy.approve");
  const nameOf = (id: string | null) => project.members.find((m) => m.userId === id)?.name ?? "";
  return (
    <section className="card" aria-label="배포 승인">
      <h3>배포 승인 {q.data?.environment && <span className="env env-prod">{q.data.environment}</span>}</h3>
      <p className="hint">
        GitHub의 {q.data?.environment ?? "보호된"} 환경으로 가는 배포는 여기서 팀장이 승인해야 진행됩니다. {mayDecide ? "" : "(승인은 팀장만)"}
      </p>
      {msg && (
        <p className={msg.kind === "error" ? "error" : "hint"} role={msg.kind === "error" ? "alert" : "status"}>
          {msg.text}
        </p>
      )}
      <table className="audit" aria-label="배포 승인 목록">
        <thead>
          <tr>
            <th>요청</th>
            <th>배포</th>
            <th>나갈 티켓</th>
            <th>결정</th>
          </tr>
        </thead>
        <tbody>
          {q.data?.items.map((a) => (
            <tr key={a.id} className={a.status === "pending" ? "pending" : a.status === "failed" ? "denied" : ""}>
              <td className="num">
                {new Date(a.createdAt).toLocaleString("ko-KR")}
                {a.requestedBy && <div className="hint">@{a.requestedBy}</div>}
              </td>
              <td>
                <span className="env env-prod">{a.environment}</span> <span className="sha">{a.sha?.slice(0, 7)}</span>
                {a.ref && <span className="ref">{a.ref}</span>}
              </td>
              <td>
                {a.tickets.length ? (
                  <div className="ticket-links">
                    {a.tickets.map((t) => (
                      <button key={t.id} className="link" onClick={() => onOpenTicket(t.id)}>
                        {t.key} {t.title}
                      </button>
                    ))}
                  </div>
                ) : (
                  <span className="hint">새로 나갈 티켓 없음</span>
                )}
              </td>
              <td>
                {a.status === "pending" && mayDecide ? (
                  <div className="row">
                    <input
                      aria-label="승인 메모"
                      placeholder="메모 (거절은 필수)"
                      value={comment[a.id] ?? ""}
                      onChange={(e) => setComment({ ...comment, [a.id]: e.target.value })}
                      size={14}
                    />
                    <button disabled={decide.isPending} onClick={() => decide.mutate({ id: a.id, d: "approved" })}>
                      승인
                    </button>
                    <button disabled={decide.isPending || !comment[a.id]} onClick={() => decide.mutate({ id: a.id, d: "rejected" })}>
                      거절
                    </button>
                  </div>
                ) : (
                  <>
                    <span className={`pill ${a.status === "approved" ? "pill-ok" : a.status === "pending" ? "pill-warn" : "pill-err"}`}>{APPROVAL_STATUS[a.status]}</span>
                    {(a.decidedBy || a.comment) && (
                      <div className="hint">
                        {a.decidedBy && nameOf(a.decidedBy)}
                        {a.decidedBy && a.comment && " · "}
                        {a.comment}
                      </div>
                    )}
                    {a.error && <div className="error">{a.error}</div>}
                  </>
                )}
              </td>
            </tr>
          ))}
        </tbody>
      </table>
    </section>
  );
}

/** 설정: 배포 승인 연결 (팀장) */
export function ApprovalSettings({ project, me }: { project: Project; me: Member }) {
  const api = useMemo(() => client(me.userId), [me.userId]);
  const qc = useQueryClient();
  const q = useQuery({ queryKey: ["approvals", project.id, me.userId], queryFn: () => api.approvals(project.id) });
  const [env, setEnv] = useState("production");
  const [msg, setMsg] = useState<{ kind: "ok" | "error"; text: string }>();
  const enable = useMutation({
    mutationFn: () => api.enableApprovals(project.id, env),
    onSuccess: (r) => {
      setMsg({ kind: "ok", text: `${r.environment} 환경에 승인 규칙을 걸었습니다` });
      void qc.invalidateQueries({ queryKey: ["approvals", project.id] });
    },
    onError: (e: Error) => setMsg({ kind: "error", text: e.message }),
  });
  if (!q.data?.linked) return null;
  return (
    <section className="card" aria-label="배포 승인 연결">
      <h3>배포 승인 연결</h3>
      <p className="hint">
        GitHub 환경(예: production)에 이 App을 배포 보호 규칙으로 겁니다. 그 환경을 쓰는 GitHub Actions 배포는 멈추고, 배포 탭에서 팀장이 승인해야 진행됩니다. 공개
        저장소는 무료, 비공개는 GitHub Enterprise가 필요합니다. App 권한에 Deployments(Read & write)와 이벤트 "Deployment protection rule"이 있어야 합니다.
      </p>
      {q.data.environment && (
        <p>
          지금: <span className="env env-prod">{q.data.environment}</span> 환경 배포는 Control Plane 승인이 필요합니다.
        </p>
      )}
      {msg && (
        <p className={msg.kind === "error" ? "error" : "hint"} role={msg.kind === "error" ? "alert" : "status"}>
          {msg.text}
        </p>
      )}
      <div className="row">
        <input aria-label="승인할 GitHub 환경" value={env} onChange={(e) => setEnv(e.target.value)} size={16} />
        <button disabled={enable.isPending || !env} onClick={() => enable.mutate()}>
          {q.data.environment ? "다시 걸기" : "승인 규칙 걸기"}
        </button>
      </div>
    </section>
  );
}

/** 머리말: 팀장에게 승인 대기 수 */
export function ApprovalBadge({ project, me, onClick }: { project: Project; me: Member; onClick: () => void }) {
  const api = useMemo(() => client(me.userId), [me.userId]);
  const q = useQuery({ queryKey: ["approvals", project.id, me.userId], queryFn: () => api.approvals(project.id), enabled: can(me.role, "deploy.approve") });
  const n = q.data?.items.filter((a) => a.status === "pending").length ?? 0;
  if (!n) return null;
  return (
    <button className="approval-badge" onClick={onClick}>
      배포 승인 대기 {n}
    </button>
  );
}

/** Vercel Integration: 토큰을 손으로 만들지 않고 "Vercel 연결"로 (팀 범위 토큰을 서버가 받아 봉인) */
function VercelConnect({ project, me, info, onChanged }: { project: Project; me: Member; info: VercelInfo | undefined; onChanged: () => void }) {
  const api = useMemo(() => client(me.userId), [me.userId]);
  const params = new URLSearchParams(location.search);
  const [msg, setMsg] = useState<{ kind: "ok" | "error"; text: string } | undefined>(() =>
    params.get("vercel_error")
      ? { kind: "error", text: `Vercel 연결 실패: ${params.get("vercel_error")}` }
      : params.get("vercel")
        ? { kind: "ok", text: `Vercel ${params.get("label") ?? ""} 연결됨` }
        : undefined,
  );
  const [open, setOpen] = useState(false);
  const [f, setF] = useState({ slug: "", clientId: "", clientSecret: "" });
  const save = useMutation({
    mutationFn: () => api.saveVercelIntegration(project.id, f),
    onSuccess: () => {
      setF({ slug: "", clientId: "", clientSecret: "" });
      setOpen(false);
      setMsg({ kind: "ok", text: "Integration 정보를 저장했습니다. 이제 'Vercel 연결'을 누르세요" });
      onChanged();
    },
    onError: (e: Error) => setMsg({ kind: "error", text: e.message }),
  });
  const connect = useMutation({
    mutationFn: () => api.vercelConnect(project.id),
    onSuccess: (r) => {
      window.open(r.url, "_blank", "noopener");
      setMsg({ kind: "ok", text: "Vercel 화면에서 팀과 프로젝트를 고르고 설치를 마친 뒤 이 화면으로 돌아오세요 (자동으로 새로 고침됩니다)" });
    },
    onError: (e: Error) => setMsg({ kind: "error", text: e.message }),
  });
  const disconnect = useMutation({
    mutationFn: (id: string) => api.vercelDisconnect(project.id, id),
    onSuccess: onChanged,
    onError: (e: Error) => setMsg({ kind: "error", text: e.message }),
  });
  if (!info) return null;
  return (
    <div className="deploy-form" aria-label="Vercel 연결">
      <h4>Vercel 연결 (토큰 없이)</h4>
      {msg && <p className={msg.kind === "error" ? "error" : "hint"}>{msg.text}</p>}
      {info.connections.length > 0 && (
        <ul className="checks" aria-label="Vercel 연결 목록">
          {info.connections.map((c) => (
            <li key={c.id} className="ok">
              {c.label} {c.teamId ? <code>{c.teamId}</code> : null}{" "}
              <button className="link" onClick={() => disconnect.mutate(c.id)}>
                연결 끊기
              </button>
            </li>
          ))}
        </ul>
      )}
      {info.configured ? (
        <div className="row">
          <button type="button" disabled={connect.isPending} onClick={() => connect.mutate()}>
            {info.connections.length ? "다른 팀 연결 / 다시 연결" : "Vercel 연결"}
          </button>
          {info.source === "setup" && (
            <button type="button" className="link" onClick={() => setOpen(!open)}>
              Integration 정보 바꾸기
            </button>
          )}
        </div>
      ) : (
        <p className="hint">
          한 번만: Vercel{" "}
          <a href={info.consoleUrl} target="_blank" rel="noreferrer">
            Integration Console
          </a>
          에서 Integration을 만들고 Redirect URL에 <code>{info.redirectUrl}</code> 을 넣은 뒤(권한: Projects·Deployments 읽기), slug·Client ID·Client Secret을
          아래에 넣으세요.{" "}
          {!open && (
            <button type="button" className="link" onClick={() => setOpen(true)}>
              넣기
            </button>
          )}
        </p>
      )}
      {open && (
        <form
          className="row fields"
          aria-label="Vercel Integration 정보"
          onSubmit={(e) => {
            e.preventDefault();
            save.mutate();
          }}
        >
          <label className="field">
            <span>Integration slug</span>
            <input aria-label="Integration slug" placeholder="vercel.com/integrations/<이것>" value={f.slug} onChange={(e) => setF({ ...f, slug: e.target.value })} size={22} />
          </label>
          <label className="field">
            <span>Client ID</span>
            <input aria-label="Client ID" placeholder="oac_…" value={f.clientId} onChange={(e) => setF({ ...f, clientId: e.target.value })} size={20} />
          </label>
          <label className="field">
            <span>Client Secret</span>
            <input aria-label="Client Secret" type="password" autoComplete="off" value={f.clientSecret} onChange={(e) => setF({ ...f, clientSecret: e.target.value })} size={20} />
          </label>
          <button disabled={save.isPending || !f.slug || !f.clientId || !f.clientSecret}>저장</button>
        </form>
      )}
    </div>
  );
}
