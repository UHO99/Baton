import { can } from "@cp/shared";
import { useMutation, useQuery, useQueryClient } from "@tanstack/react-query";
import { useMemo, useState } from "react";
import { client, type Member, type NotionTicketStatus, type Project } from "./api";
import { confirmDialog } from "./ui";

const when = (iso: string) => new Date(iso).toLocaleString("ko-KR", { month: "numeric", day: "numeric", hour: "2-digit", minute: "2-digit" });

/**
 * 설정 → Notion 연동.
 *  - 티켓 → Notion: 티켓 하나가 Notion 데이터베이스의 페이지 하나가 된다 (새로 만들기 / 기존 데이터베이스에 맞추기).
 *  - Notion → 티켓: Notion 에서 바꾼 상태를 받고, Notion 에서 만든 행을 티켓으로 가져온다.
 *  - Notion 기획서 데이터베이스 → 기획서: «제출» 상태가 된 페이지를 기획서로 가져온다.
 */
export function NotionTickets({ project, me }: { project: Project; me: Member }) {
  const api = useMemo(() => client(me.userId), [me.userId]);
  const qc = useQueryClient();
  const manage = can(me.role, "report.manage");
  const st = useQuery({ queryKey: ["notion-tickets", project.id, me.userId], queryFn: () => api.notionTickets(project.id) });
  const refresh = () => void qc.invalidateQueries({ queryKey: ["notion-tickets", project.id] });
  const [msg, setMsg] = useState<{ kind: "ok" | "error"; text: string }>();
  const err = (e: Error) => setMsg({ kind: "error", text: e.message });
  const [editing, setEditing] = useState(false);

  const sync = useMutation({
    mutationFn: () => api.syncNotionTickets(project.id),
    onSuccess: (r) => {
      refresh();
      void qc.invalidateQueries({ queryKey: ["tickets", project.id] });
      void qc.invalidateQueries({ queryKey: ["specs", project.id] });
      const p = r.pulled;
      const got = [
        p.imported ? `새 티켓 ${p.imported}개` : "",
        p.statusApplied ? `상태 ${p.statusApplied}건` : "",
        p.specsImported ? `기획서 ${p.specsImported}개` : "",
        p.specsUpdated ? `기획서 고침 ${p.specsUpdated}개` : "",
      ].filter(Boolean);
      const errors = [...r.errors, ...p.errors];
      setMsg(
        r.failed || errors.length
          ? { kind: "error", text: `${r.failed ? `${r.failed}개를 기록하지 못했습니다. ` : ""}${errors.join(" · ")}` }
          : {
              kind: "ok",
              text: `보냄: 새로 ${r.created}개 · 고침 ${r.updated}개 · 그대로 ${r.unchanged}개 / 받음: ${got.length ? got.join(" · ") : "바뀐 것 없음"}${p.statusRejected ? ` · 받지 않은 상태 ${p.statusRejected}건` : ""}`,
            },
      );
    },
    onError: err,
  });
  const update = useMutation({ mutationFn: (v: { autoSync?: boolean; importTickets?: boolean }) => api.updateNotionTickets(project.id, v), onSuccess: refresh, onError: err });
  const off = useMutation({
    mutationFn: () => api.disconnectNotionTickets(project.id),
    onSuccess: () => {
      refresh();
      setMsg({ kind: "ok", text: "연결을 끊었습니다. Notion 에 이미 만든 페이지는 그대로 남습니다" });
    },
    onError: err,
  });
  const s = st.data;

  return (
    <section className="card" aria-label="Notion 연동">
      <h3>Notion 연동</h3>
      <p className="hint">
        티켓마다 Notion 데이터베이스에 페이지를 하나씩 만들고, Notion 에서 바꾼 상태(백로그·할당·진행·리뷰·완료)와 새로 만든 행을 다시 가져옵니다. 기획서 데이터베이스를 이으면
        «제출»한 기획서도 가져옵니다.
      </p>
      {msg && (
        <p className={msg.kind === "error" ? "error dismiss" : "notice"} role={msg.kind === "error" ? "alert" : "status"} onClick={() => setMsg(undefined)} title="눌러서 닫기">
          {msg.text}
        </p>
      )}
      {st.error && <p className="error">{(st.error as Error).message}</p>}
      {s?.connected && !editing ? (
        <div className="nt-status">
          <div className="nt-row">
            <span className="prov prov-notion">Notion</span>
            {s.databaseUrl ? (
              <a href={s.databaseUrl} target="_blank" rel="noreferrer" className="nt-db">
                {s.databaseTitle}
              </a>
            ) : (
              <span className="nt-db">{s.databaseTitle}</span>
            )}
            <span className="hint">
              기록 {s.synced}/{s.total}
              {s.imported ? ` · Notion 에서 가져옴 ${s.imported}` : ""}
              {s.failed ? <span className="bad-text"> · 실패 {s.failed}</span> : null}
              {s.lastSyncedAt ? ` · 마지막 ${when(s.lastSyncedAt)}` : ""}
            </span>
          </div>
          {s.unmapped.length > 0 && <p className="hint">이 데이터베이스에 없는 칸은 페이지 본문에만 적습니다: {s.unmapped.join(", ")}</p>}
          {s.notes > 0 && <p className="hint warn-text">Notion 에서 바꾼 상태 중 {s.notes}건은 규칙에 맞지 않아 받지 않았습니다. 이유는 그 티켓 상세의 Notion 칸과 Notion 댓글에 있습니다.</p>}
          {s.pullError && <p className="error">Notion 에서 읽지 못했습니다: {s.pullError}</p>}
          {manage && (
            <>
              <div className="nt-opts">
                <label className="nt-auto">
                  <input type="checkbox" checked={s.autoSync} onChange={(e) => update.mutate({ autoSync: e.target.checked })} /> 1분마다 자동 동기화 (Notion 에서 먼저 읽고, 바뀐 티켓을 보냅니다)
                </label>
                <label className="nt-auto" title={s.canImport ? undefined : "데이터베이스에 «키» 속성(텍스트)이 있어야 합니다"}>
                  <input type="checkbox" checked={s.importTickets && s.canImport} disabled={!s.canImport} onChange={(e) => update.mutate({ importTickets: e.target.checked })} /> Notion 에서 만든 행을 티켓으로
                  가져오기
                </label>
                {!s.canImport && <p className="hint">«키» 속성(텍스트)이 있어야 새 행을 가져올 수 있습니다. 가져온 행에 티켓 키를 적어 두 번 가져오지 않습니다.</p>}
              </div>
              <div className="nt-actions">
                <span className="erd-bar-push" />
                <button onClick={() => setEditing(true)}>다른 데이터베이스로</button>
                <button
                  className="danger"
                  onClick={async () => {
                    if (await confirmDialog({ title: "Notion 연결 끊기", body: `저장한 토큰을 지우고 자동 동기화를 멈춥니다.${s.specs ? " 기획서 데이터베이스 연결도 함께 끊겨, 다시 이으면 기획서 데이터베이스도 다시 넣어야 합니다." : ""} Notion 에 만든 페이지는 지우지 않고, 같은 데이터베이스에 다시 이으면 키가 같은 페이지에 다시 이어집니다.`, ok: "끊기", danger: true })) off.mutate();
                  }}
                >
                  연결 끊기
                </button>
                <button className="primary" onClick={() => sync.mutate()} disabled={sync.isPending}>
                  {sync.isPending ? "동기화하는 중…" : "지금 동기화"}
                </button>
              </div>
              <SpecSource project={project} me={me} status={s} onMsg={setMsg} onChanged={refresh} />
            </>
          )}
        </div>
      ) : manage ? (
        <ConnectForm
          project={project}
          me={me}
          onCancel={s?.connected ? () => setEditing(false) : undefined}
          onDone={() => {
            setEditing(false);
            refresh();
            setMsg({ kind: "ok", text: "연결했습니다. «지금 동기화»로 티켓을 보내세요" });
          }}
          onError={err}
        />
      ) : (
        <p className="hint">팀장이 연결하면 티켓 상세에서 «Notion에 기록»을 쓸 수 있습니다.</p>
      )}
    </section>
  );
}

/** 기획서 데이터베이스: 이으면 «제출» 상태가 된 페이지를 기획서로 가져온다 */
function SpecSource({
  project,
  me,
  status: s,
  onMsg,
  onChanged,
}: {
  project: Project;
  me: Member;
  status: Extract<NotionTicketStatus, { connected: true }>;
  onMsg: (m: { kind: "ok" | "error"; text: string }) => void;
  onChanged: () => void;
}) {
  const api = useMemo(() => client(me.userId), [me.userId]);
  const [db, setDb] = useState("");
  const [existing, setExisting] = useState(false);
  const err = (e: Error) => onMsg({ kind: "error", text: e.message });
  const connect = useMutation({
    mutationFn: (v: { database: string; submitStatus?: string | null; importExisting?: boolean }) => api.connectNotionSpecs(project.id, v),
    onSuccess: (r) => {
      onChanged();
      setDb("");
      const sp = r.connected ? r.specs : null;
      onMsg({
        kind: "ok",
        text: sp?.needsSubmitStatus ? "기획서 데이터베이스를 이었습니다. 어떤 상태가 되면 가져올지 고르세요" : `기획서 데이터베이스를 이었습니다${sp?.submitStatus ? `. «${sp.submitStatus}» 상태가 된 페이지를 가져옵니다` : ". 새로 만든 페이지를 가져옵니다"}`,
      });
    },
    onError: err,
  });
  const off = useMutation({ mutationFn: () => api.disconnectNotionSpecs(project.id), onSuccess: onChanged, onError: err });
  const sp = s.specs;
  return (
    <div className="nt-specs" aria-label="Notion 기획서 가져오기" role="group">
      <h4>기획서 가져오기</h4>
      {sp ? (
        <>
          <div className="nt-row">
            <span className="prov prov-notion">Notion</span>
            {sp.databaseUrl ? (
              <a href={sp.databaseUrl} target="_blank" rel="noreferrer" className="nt-db">
                {sp.databaseTitle}
              </a>
            ) : (
              <span className="nt-db">{sp.databaseTitle}</span>
            )}
            <span className="hint">가져온 기획서 {sp.imported}개</span>
          </div>
          <div className="nt-spec-opts">
            {sp.statusProperty ? (
              <label>
                «{sp.statusProperty}»이(가)
                <select
                  aria-label="가져올 상태"
                  value={sp.submitStatus ?? ""}
                  onChange={(e) => e.target.value && connect.mutate({ database: sp.databaseId, submitStatus: e.target.value })}
                  disabled={connect.isPending}
                >
                  {!sp.submitStatus && <option value="">고르세요</option>}
                  {sp.statusOptions.map((o) => (
                    <option key={o} value={o}>
                      {o}
                    </option>
                  ))}
                </select>
                이(가) 되면 가져옵니다
              </label>
            ) : (
              <span className="hint">상태 속성이 없어 새로 만든 페이지를 모두 가져옵니다.</span>
            )}
            <span className="erd-bar-push" />
            <button className="danger" onClick={() => off.mutate()} disabled={off.isPending}>
              끊기
            </button>
          </div>
          {sp.needsSubmitStatus && <p className="hint warn-text">가져올 상태를 고르기 전에는 아무것도 가져오지 않습니다.</p>}
          <p className="hint">
            작성자{sp.authorProperty ? `(«${sp.authorProperty}»)` : ""}는 멤버 이름으로 찾고, 못 찾으면 연결한 팀장이 작성자가 됩니다. 승인 전에 Notion 에서 고치면 따라 고치고, 승인되면 만든 티켓을
            그 페이지에 댓글로 알립니다.
          </p>
        </>
      ) : (
        <form
          className="nt-spec-form"
          aria-label="기획서 데이터베이스 연결"
          onSubmit={(e) => {
            e.preventDefault();
            if (db.trim()) connect.mutate({ database: db.trim(), importExisting: existing });
          }}
        >
          <input aria-label="기획서 데이터베이스" placeholder="기획서 데이터베이스 주소 (https://www.notion.so/…)" value={db} onChange={(e) => setDb(e.target.value)} />
          <label className="nt-auto">
            <input type="checkbox" checked={existing} onChange={(e) => setExisting(e.target.checked)} /> 이미 제출된 페이지도
          </label>
          <button type="submit" disabled={!db.trim() || connect.isPending}>
            {connect.isPending ? "잇는 중…" : "잇기"}
          </button>
        </form>
      )}
    </div>
  );
}

function ConnectForm({ project, me, onCancel, onDone, onError }: { project: Project; me: Member; onCancel?: () => void; onDone: () => void; onError: (e: Error) => void }) {
  const api = useMemo(() => client(me.userId), [me.userId]);
  const [mode, setMode] = useState<"new" | "existing">("new");
  const [token, setToken] = useState("");
  const [target, setTarget] = useState("");
  const [autoSync, setAuto] = useState(true);
  const [importTickets, setImport] = useState(true);
  const [importExisting, setExisting] = useState(false);
  const go = useMutation({
    mutationFn: () =>
      api.connectNotionTickets(project.id, { token, autoSync, importTickets, importExisting: mode === "existing" && importExisting, ...(mode === "new" ? { parentPage: target } : { database: target }) }),
    onSuccess: onDone,
    onError,
  });
  return (
    <form
      className="chan-form nt-form"
      aria-label="Notion 연결"
      onSubmit={(e) => {
        e.preventDefault();
        if (token.trim() && target.trim()) go.mutate();
      }}
    >
      <div className="seg" role="radiogroup" aria-label="데이터베이스">
        <button type="button" role="radio" aria-checked={mode === "new"} className={mode === "new" ? "on" : ""} onClick={() => setMode("new")}>
          새로 만들기
        </button>
        <button type="button" role="radio" aria-checked={mode === "existing"} className={mode === "existing" ? "on" : ""} onClick={() => setMode("existing")}>
          기존 데이터베이스
        </button>
      </div>
      <label>
        내부 통합 토큰
        <input aria-label="Notion 통합 토큰" type="password" autoComplete="off" placeholder="ntn_…" value={token} onChange={(e) => setToken(e.target.value)} />
      </label>
      <label>
        {mode === "new" ? "데이터베이스를 만들 상위 페이지 (주소 또는 ID)" : "데이터베이스 주소 또는 ID"}
        <input aria-label={mode === "new" ? "상위 페이지" : "데이터베이스"} placeholder="https://www.notion.so/…" value={target} onChange={(e) => setTarget(e.target.value)} />
      </label>
      <p className="hint">
        {mode === "new"
          ? "그 페이지 아래에 «티켓» 데이터베이스를 우리 형식으로 만듭니다."
          : "속성 이름(제목·키·상태·우선순위·담당자·토픽·상위 티켓·PR·브랜치·만든 날, 영어 이름도 됩니다)과 종류로 맞춥니다."}{" "}
        notion.so/profile/integrations 에서 내부 통합을 만들고, 그 페이지의 «···» → 연결에 통합을 추가하세요. 토큰은 암호화해 두고 다시 보여 주지 않습니다.
      </p>
      <label className="nt-auto">
        <input type="checkbox" checked={autoSync} onChange={(e) => setAuto(e.target.checked)} /> 1분마다 자동 동기화
      </label>
      <label className="nt-auto">
        <input type="checkbox" checked={importTickets} onChange={(e) => setImport(e.target.checked)} /> Notion 에서 만든 행을 티켓으로 가져오기
      </label>
      {mode === "existing" && importTickets && (
        <label className="nt-auto">
          <input type="checkbox" checked={importExisting} onChange={(e) => setExisting(e.target.checked)} /> 이미 있는 행도 가져오기 (키가 적힌 행은 그 티켓에 잇습니다)
        </label>
      )}
      <div className="chan-form-foot">
        {onCancel ? (
          <button type="button" onClick={onCancel}>
            취소
          </button>
        ) : (
          <span />
        )}
        <button className="primary" type="submit" disabled={!token.trim() || !target.trim() || go.isPending}>
          {go.isPending ? "연결하는 중…" : "연결"}
        </button>
      </div>
    </form>
  );
}

/** 티켓 상세의 Notion 줄: 페이지 열기 + 지금 기록 */
export function TicketNotionRow({ project, me, ticketId }: { project: Project; me: Member; ticketId: string }) {
  const api = useMemo(() => client(me.userId), [me.userId]);
  const qc = useQueryClient();
  const q = useQuery({ queryKey: ["ticket-notion", project.id, ticketId, me.userId], queryFn: () => api.ticketNotion(project.id, ticketId) });
  const [error, setError] = useState<string>();
  const push = useMutation({
    mutationFn: () => api.syncTicketNotion(project.id, ticketId),
    onSuccess: () => {
      setError(undefined);
      void qc.invalidateQueries({ queryKey: ["ticket-notion", project.id, ticketId] });
      void qc.invalidateQueries({ queryKey: ["notion-tickets", project.id] });
    },
    onError: (e: Error) => setError(e.message),
  });
  if (!q.data?.connected) return null;
  const p = q.data;
  return (
    <>
      <h4>Notion</h4>
      <div className="nt-ticket" aria-label="Notion 기록">
        {p.url ? (
          <a href={p.url} target="_blank" rel="noreferrer">
            페이지 열기
          </a>
        ) : (
          <span className="hint">아직 기록하지 않았습니다</span>
        )}
        {p.imported && <span className="pill">Notion 에서 가져옴</span>}
        {p.syncedAt && <span className="hint">{when(p.syncedAt)} 기록</span>}
        <span className="erd-bar-push" />
        {can(me.role, "ticket.export") && (
          <button onClick={() => push.mutate()} disabled={push.isPending}>
            {push.isPending ? "기록하는 중…" : "Notion에 기록"}
          </button>
        )}
      </div>
      {p.note && <p className="hint warn-text">{p.note}</p>}
      {(error ?? p.error) && <p className="error">{error ?? p.error}</p>}
    </>
  );
}
