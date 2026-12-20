import { can } from "@cp/shared";
import { useMutation, useQuery, useQueryClient } from "@tanstack/react-query";
import { useMemo, useState } from "react";
import { client, type Member, type Project } from "./api";
import { confirmDialog } from "./ui";

const when = (iso: string) => new Date(iso).toLocaleString("ko-KR", { month: "numeric", day: "numeric", hour: "2-digit", minute: "2-digit" });

/**
 * 설정 → Notion 티켓 기록. 티켓 하나가 Notion 데이터베이스의 페이지 하나가 된다.
 * 새로 만들기 = 상위 페이지 아래에 우리 형식의 데이터베이스를 만든다 / 기존 데이터베이스 = 속성 이름·종류로 맞춘다.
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
      setMsg(
        r.failed
          ? { kind: "error", text: `${r.failed}개를 기록하지 못했습니다. ${r.errors.join(" · ")}` }
          : { kind: "ok", text: `새로 ${r.created}개 · 고침 ${r.updated}개 · 그대로 ${r.unchanged}개` },
      );
    },
    onError: err,
  });
  const toggle = useMutation({ mutationFn: (v: boolean) => api.updateNotionTickets(project.id, v), onSuccess: refresh, onError: err });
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
    <section className="card" aria-label="Notion 티켓 기록">
      <h3>Notion 티켓 기록</h3>
      <p className="hint">
        티켓마다 Notion 데이터베이스에 페이지를 하나씩 만듭니다. 속성은 제목·키·상태·우선순위·담당자·토픽·상위 티켓·PR·브랜치·만든 날이고, 본문에는 설명·완료 조건(체크 목록)·하위
        티켓·PR·제출·기록이 들어갑니다. 바뀐 티켓만 다시 보냅니다.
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
              {s.failed ? <span className="bad-text"> · 실패 {s.failed}</span> : null}
              {s.lastSyncedAt ? ` · 마지막 ${when(s.lastSyncedAt)}` : ""}
            </span>
          </div>
          {s.unmapped.length > 0 && <p className="hint">이 데이터베이스에 없는 칸은 페이지 본문에만 적습니다: {s.unmapped.join(", ")}</p>}
          {manage && (
            <div className="nt-actions">
              <label className="nt-auto">
                <input type="checkbox" checked={s.autoSync} onChange={(e) => toggle.mutate(e.target.checked)} /> 바뀌면 1분 안에 자동 기록
              </label>
              <span className="erd-bar-push" />
              <button onClick={() => setEditing(true)}>다른 데이터베이스로</button>
              <button
                className="danger"
                onClick={async () => {
                  if (await confirmDialog({ title: "Notion 연결 끊기", body: "저장한 토큰을 지우고 자동 기록을 멈춥니다. Notion 에 만든 페이지는 지우지 않습니다.", ok: "끊기", danger: true })) off.mutate();
                }}
              >
                연결 끊기
              </button>
              <button className="primary" onClick={() => sync.mutate()} disabled={sync.isPending}>
                {sync.isPending ? "기록하는 중…" : "지금 모두 기록"}
              </button>
            </div>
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
            setMsg({ kind: "ok", text: "연결했습니다. «지금 모두 기록»으로 티켓을 보내세요" });
          }}
          onError={err}
        />
      ) : (
        <p className="hint">팀장이 연결하면 티켓 상세에서 «Notion에 기록»을 쓸 수 있습니다.</p>
      )}
    </section>
  );
}

function ConnectForm({ project, me, onCancel, onDone, onError }: { project: Project; me: Member; onCancel?: () => void; onDone: () => void; onError: (e: Error) => void }) {
  const api = useMemo(() => client(me.userId), [me.userId]);
  const [mode, setMode] = useState<"new" | "existing">("new");
  const [token, setToken] = useState("");
  const [target, setTarget] = useState("");
  const [autoSync, setAuto] = useState(true);
  const go = useMutation({
    mutationFn: () => api.connectNotionTickets(project.id, { token, autoSync, ...(mode === "new" ? { parentPage: target } : { database: target }) }),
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
        <input type="checkbox" checked={autoSync} onChange={(e) => setAuto(e.target.checked)} /> 바뀌면 1분 안에 자동 기록
      </label>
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
        {p.syncedAt && <span className="hint">{when(p.syncedAt)} 기록</span>}
        <span className="erd-bar-push" />
        {can(me.role, "ticket.export") && (
          <button onClick={() => push.mutate()} disabled={push.isPending}>
            {push.isPending ? "기록하는 중…" : "Notion에 기록"}
          </button>
        )}
      </div>
      {(error ?? p.error) && <p className="error">{error ?? p.error}</p>}
    </>
  );
}
