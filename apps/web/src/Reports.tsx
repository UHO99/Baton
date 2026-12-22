import { can } from "@cp/shared";
import { useMutation, useQuery, useQueryClient } from "@tanstack/react-query";
import { type ReactNode, useEffect, useMemo, useState } from "react";
import { client, type Member, type NewReportChannel, type Project, type Report, type ReportChannel, type ReportKind } from "./api";
import { confirmDialog } from "./ui";

const KIND = { daily: "일일", weekly: "주간" } as const;
const PROVIDER = { slack: "Slack", notion: "Notion" } as const;
const STAT: { key: string; label: string; tone?: "green" | "yellow" | "red" }[] = [
  { key: "done", label: "완료", tone: "green" },
  { key: "created", label: "새 티켓" },
  { key: "inProgress", label: "진행 중" },
  { key: "review", label: "리뷰 대기", tone: "yellow" },
  { key: "deploys", label: "배포" },
  { key: "blocked", label: "막힘", tone: "red" },
];

/** 오늘 날짜 (이 PC 시간대) */
const today = () => {
  const d = new Date();
  return `${d.getFullYear()}-${String(d.getMonth() + 1).padStart(2, "0")}-${String(d.getDate()).padStart(2, "0")}`;
};
const when = (iso: string) => new Date(iso).toLocaleString("ko-KR", { month: "numeric", day: "numeric", hour: "2-digit", minute: "2-digit" });

/** **굵게**, `코드` 만 살린다 */
function inline(s: string): ReactNode[] {
  const out: ReactNode[] = [];
  const re = /(\*\*(.+?)\*\*|`([^`]+)`)/g;
  let last = 0;
  let i = 0;
  for (let m = re.exec(s); m; m = re.exec(s)) {
    if (m.index > last) out.push(s.slice(last, m.index));
    out.push(m[2] !== undefined ? <strong key={i++}>{m[2]}</strong> : <code key={i++}>{m[3]}</code>);
    last = m.index + m[0].length;
  }
  if (last < s.length) out.push(s.slice(last));
  return out;
}

/** «| a | b |» 한 줄 → 칸들 */
const cells = (row: string) =>
  row
    .trim()
    .replace(/^\|/, "")
    .replace(/\|$/, "")
    .split("|")
    .map((c) => c.trim());

/**
 * 보고서·기획서 마크다운을 보여 준다: #, ##, - 목록, 1. 번호 목록, 표(| a | b |), 코드 블록(```), 문단.
 * 기획서는 업종마다 모양이 달라(정원 표, 규칙 코드 …) 표와 코드도 그대로 살린다.
 */
export function ReportView({ md, className = "report-doc" }: { md: string; className?: string }) {
  const blocks: ReactNode[] = [];
  let list: string[] = [];
  let ordered = false;
  let table: string[][] = [];
  let code: string[] | null = null;
  const flush = () => {
    if (list.length) {
      const items = list.map((l, i) => <li key={i}>{inline(l)}</li>);
      blocks.push(ordered ? <ol key={`o${blocks.length}`}>{items}</ol> : <ul key={`u${blocks.length}`}>{items}</ul>);
    }
    list = [];
    if (table.length) {
      const [head, ...rows] = table;
      blocks.push(
        <div className="md-table" key={`t${blocks.length}`}>
          <table>
            <thead>
              <tr>{head!.map((c, i) => <th key={i}>{inline(c)}</th>)}</tr>
            </thead>
            <tbody>
              {rows.map((r, i) => (
                <tr key={i}>{head!.map((_, j) => <td key={j}>{inline(r[j] ?? "")}</td>)}</tr>
              ))}
            </tbody>
          </table>
        </div>,
      );
    }
    table = [];
  };
  for (const raw of md.split("\n")) {
    const l = raw.trimEnd();
    if (code) {
      if (/^\s*```/.test(l)) {
        blocks.push(
          <pre key={`c${blocks.length}`}>
            <code>{code.join("\n")}</code>
          </pre>,
        );
        code = null;
      } else code.push(raw);
      continue;
    }
    if (/^\s*```/.test(l)) {
      flush();
      code = [];
      continue;
    }
    if (/^\s*\|.*\|\s*$/.test(l)) {
      if (list.length) flush();
      // 머리줄 아래 «|---|:---:|» 줄은 칸 구분이라 건너뛴다
      const cs = cells(l);
      if (!cs.every((c) => /^:?-{2,}:?$/.test(c))) table.push(cs);
      continue;
    }
    const b = l.match(/^\s*(?:([-*])|\d+[.)]) (.*)$/);
    if (b) {
      if (table.length) flush();
      const isOrdered = !b[1];
      if (list.length && isOrdered !== ordered) flush();
      ordered = isOrdered;
      list.push(b[2]!);
      continue;
    }
    flush();
    if (l.startsWith("# ")) blocks.push(<h2 key={blocks.length}>{inline(l.slice(2))}</h2>);
    else if (l.startsWith("## ")) blocks.push(<h3 key={blocks.length}>{inline(l.slice(3))}</h3>);
    else if (/^#{3,6} /.test(l)) blocks.push(<h4 key={blocks.length}>{inline(l.replace(/^#+ /, ""))}</h4>);
    else if (l.trim()) blocks.push(<p key={blocks.length}>{inline(l)}</p>);
  }
  if (code) blocks.push(<pre key={`c${blocks.length}`}><code>{(code as string[]).join("\n")}</code></pre>);
  flush();
  return <div className={className}>{blocks}</div>;
}

/** 보고서 탭: 일일·주간 보고서를 만들어 고치고 저장한 뒤 Slack·Notion 으로 보낸다 */
export function Reports({ project, me }: { project: Project; me: Member }) {
  const api = useMemo(() => client(me.userId), [me.userId]);
  const qc = useQueryClient();
  const canCreate = can(me.role, "report.create");
  const canManage = can(me.role, "report.manage");
  const list = useQuery({ queryKey: ["reports", project.id, me.userId], queryFn: () => api.reports(project.id) });
  const chans = useQuery({ queryKey: ["report-channels", project.id, me.userId], queryFn: () => api.reportChannels(project.id) });
  const [selected, setSelected] = useState<string>();
  const [msg, setMsg] = useState<{ kind: "ok" | "error"; text: string }>();
  const refresh = () => void qc.invalidateQueries({ queryKey: ["reports", project.id] });
  const current = list.data?.find((r) => r.id === selected) ?? (!canCreate ? list.data?.[0] : undefined);

  return (
    <main className="reports" aria-label="보고서">
      <div className="reports-main">
        {msg && (
          <p className={msg.kind === "error" ? "error dismiss" : "notice"} role={msg.kind === "error" ? "alert" : "status"} onClick={() => setMsg(undefined)} title="눌러서 닫기">
            {msg.text}
          </p>
        )}
        {current ? (
          <SavedReport
            key={current.id}
            report={current}
            channels={chans.data ?? []}
            project={project}
            me={me}
            canManage={canManage}
            onBack={canCreate ? () => setSelected(undefined) : undefined}
            onMsg={setMsg}
            onChanged={refresh}
          />
        ) : canCreate ? (
          <Compose
            project={project}
            me={me}
            onSaved={(r) => {
              refresh();
              setSelected(r.id);
              setMsg({ kind: "ok", text: `${r.title} 보고서를 저장했습니다${canManage ? ". 아래에서 Slack·Notion 으로 보낼 수 있습니다" : ""}` });
            }}
            onError={(t) => setMsg({ kind: "error", text: t })}
          />
        ) : (
          <section className="card report-empty">
            <h3>보고서</h3>
            <p className="hint">{list.isLoading ? "불러오는 중…" : "아직 만든 보고서가 없습니다. 팀장·개발자가 만들면 여기에 보입니다."}</p>
          </section>
        )}
      </div>
      <div className="reports-side">
        <section className="card" aria-label="지난 보고서">
          <div className="rp-head">
            <h3>지난 보고서</h3>
            {canCreate && current && (
              <button onClick={() => setSelected(undefined)}>
                새 보고서
              </button>
            )}
          </div>
          {list.error && <p className="error">{(list.error as Error).message}</p>}
          {list.data?.length === 0 && <p className="hint">저장한 보고서가 없습니다.</p>}
          <ul className="report-list">
            {list.data?.map((r) => {
              const ok = r.deliveries.filter((d) => d.ok).length;
              const bad = r.deliveries.length - ok;
              return (
                <li key={r.id}>
                  <button className={`report-item${current?.id === r.id ? " sel" : ""}`} aria-current={current?.id === r.id || undefined} onClick={() => setSelected(r.id)}>
                    <span className="report-item-top">
                      <span className={`tag kind-${r.kind}`}>{KIND[r.kind]}</span>
                      {r.createdBy === null && <span className="tag">자동</span>}
                      <span className="report-when">{when(r.createdAt)}</span>
                    </span>
                    <span className="report-item-title">{r.title}</span>
                    {r.deliveries.length > 0 && (
                      <span className="report-sent">
                        {ok > 0 && <span className="ok">보냄 {ok}</span>}
                        {bad > 0 && <span className="bad">실패 {bad}</span>}
                      </span>
                    )}
                  </button>
                </li>
              );
            })}
          </ul>
        </section>
        <Channels project={project} me={me} channels={chans} canManage={canManage} onMsg={setMsg} />
      </div>
    </main>
  );
}

function Compose({ project, me, onSaved, onError }: { project: Project; me: Member; onSaved: (r: Report) => void; onError: (t: string) => void }) {
  const api = useMemo(() => client(me.userId), [me.userId]);
  const [kind, setKind] = useState<ReportKind>("daily");
  const [date, setDate] = useState(today);
  const [edit, setEdit] = useState(false);
  const [body, setBody] = useState<string>();
  const pv = useQuery({ queryKey: ["report-preview", project.id, me.userId, kind, date], queryFn: () => api.previewReport(project.id, kind, date || undefined) });
  // 기간을 바꾸면 고친 내용을 버리고 새로 만든 본문을 쓴다
  useEffect(() => setBody(undefined), [kind, date]);
  const text = body ?? pv.data?.body ?? "";
  const dirty = body !== undefined && body !== pv.data?.body;
  const save = useMutation({
    mutationFn: () => api.saveReport(project.id, { kind, date: date || undefined, ...(dirty ? { body } : {}) }),
    onSuccess: onSaved,
    onError: (e: Error) => onError(e.message),
  });
  const stats = pv.data?.stats ?? {};

  return (
    <section className="card report-compose" aria-label="보고서 만들기">
      <div className="report-bar">
        <div className="seg" role="radiogroup" aria-label="보고서 종류">
          {(["daily", "weekly"] as const).map((k) => (
            <button key={k} role="radio" aria-checked={kind === k} className={kind === k ? "on" : ""} onClick={() => setKind(k)}>
              {KIND[k]}
            </button>
          ))}
        </div>
        <label className="report-date">
          {kind === "daily" ? "날짜" : "그 주의 아무 날"}
          <input type="date" aria-label="보고 날짜" value={date} max={today()} onChange={(e) => setDate(e.target.value)} />
        </label>
        <span className="erd-bar-push" />
        <button
          onClick={async () => {
            if (dirty && !(await confirmDialog({ title: "다시 만들기", body: "고친 내용을 버리고 지금 기록으로 다시 만듭니다.", ok: "다시 만들기" }))) return;
            setBody(undefined);
            void pv.refetch();
          }}
          disabled={pv.isFetching}
        >
          {pv.isFetching ? "만드는 중…" : "다시 만들기"}
        </button>
        <button className="primary" onClick={() => save.mutate()} disabled={!text.trim() || save.isPending || pv.isLoading}>
          {save.isPending ? "저장하는 중…" : "저장"}
        </button>
      </div>
      {pv.error && <p className="error">{(pv.error as Error).message}</p>}
      <div className="stat-row" aria-label="보고서 숫자">
        {STAT.map((s) => (
          <div key={s.key} className={`stat${s.tone && stats[s.key] ? ` tone-${s.tone}` : ""}`}>
            <span className="stat-num">{pv.isLoading ? "–" : (stats[s.key] ?? 0)}</span>
            <span className="stat-label">{s.label}</span>
          </div>
        ))}
      </div>
      <div className="report-tabs" role="tablist" aria-label="보기 방식">
        <button role="tab" aria-selected={!edit} className={!edit ? "on" : ""} onClick={() => setEdit(false)}>
          미리보기
        </button>
        <button role="tab" aria-selected={edit} className={edit ? "on" : ""} onClick={() => setEdit(true)}>
          고치기{dirty ? " ·" : ""}
        </button>
        <span className="hint">티켓 이력·PR·배포·AI 상태에서 자동으로 모읍니다. 고친 뒤 저장하면 고친 내용이 남습니다.</span>
      </div>
      {edit ? (
        <textarea className="report-editor" aria-label="보고서 본문" value={text} onChange={(e) => setBody(e.target.value)} spellCheck={false} />
      ) : pv.isLoading ? (
        <p className="loading" role="status">
          보고서를 만드는 중…
        </p>
      ) : (
        <ReportView md={text} />
      )}
    </section>
  );
}

function SavedReport(props: {
  report: Report;
  channels: ReportChannel[];
  project: Project;
  me: Member;
  canManage: boolean;
  onBack?: () => void;
  onMsg: (m: { kind: "ok" | "error"; text: string }) => void;
  onChanged: () => void;
}) {
  const { report: r, channels, project, me, canManage, onMsg, onChanged } = props;
  const api = useMemo(() => client(me.userId), [me.userId]);
  const [pick, setPick] = useState<Set<string>>(() => new Set(channels.map((c) => c.id)));
  useEffect(() => setPick((p) => (p.size ? p : new Set(channels.map((c) => c.id)))), [channels.length]);
  const send = useMutation({
    mutationFn: () => api.publishReport(project.id, r.id, [...pick]),
    onSuccess: (out) => {
      const bad = out.results.filter((x) => !x.ok);
      onMsg(bad.length ? { kind: "error", text: `${bad.map((b) => `${b.label}: ${b.error}`).join(" · ")}` } : { kind: "ok", text: `${out.results.map((x) => x.label).join(", ")} 에 보냈습니다` });
      onChanged();
    },
    onError: (e: Error) => onMsg({ kind: "error", text: e.message }),
  });
  const remove = useMutation({
    mutationFn: () => api.removeReport(project.id, r.id),
    onSuccess: () => {
      onMsg({ kind: "ok", text: "보고서를 지웠습니다" });
      onChanged();
      props.onBack?.();
    },
    onError: (e: Error) => onMsg({ kind: "error", text: e.message }),
  });
  const chosen = channels.filter((c) => pick.has(c.id));

  return (
    <section className="card report-saved" aria-label="저장한 보고서">
      <div className="report-bar">
        {props.onBack && (
          <button onClick={props.onBack} aria-label="새 보고서 만들기로">
            ← 새 보고서
          </button>
        )}
        <span className={`tag kind-${r.kind}`}>{KIND[r.kind]}</span>
        <span className="hint">
          {r.createdBy === null ? "자동으로 만듦" : "저장함"} · {when(r.createdAt)}
        </span>
        <span className="erd-bar-push" />
        <button onClick={() => void navigator.clipboard.writeText(r.body).then(() => onMsg({ kind: "ok", text: "마크다운을 복사했습니다" }))}>마크다운 복사</button>
        {canManage && (
          <button
            className="danger"
            onClick={async () => {
              if (await confirmDialog({ title: "보고서 삭제", body: `${r.title} 보고서를 지웁니다. 이미 Slack·Notion 에 보낸 글은 그대로 남습니다.`, ok: "삭제", danger: true })) remove.mutate();
            }}
          >
            지우기
          </button>
        )}
      </div>
      <ReportView md={r.body} />
      {canManage && (
        <div className="publish" aria-label="보내기">
          <h4>보내기</h4>
          {channels.length === 0 ? (
            <p className="hint">보낼 곳이 없습니다. 오른쪽 «보낼 곳»에서 Slack 이나 Notion 을 연결하세요.</p>
          ) : (
            <div className="publish-row">
              {channels.map((c) => (
                <label key={c.id} className="check-chip">
                  <input
                    type="checkbox"
                    checked={pick.has(c.id)}
                    onChange={(e) => {
                      const n = new Set(pick);
                      if (e.target.checked) n.add(c.id);
                      else n.delete(c.id);
                      setPick(n);
                    }}
                  />
                  <span className={`prov prov-${c.provider}`}>{PROVIDER[c.provider]}</span> {c.label}
                </label>
              ))}
              <span className="erd-bar-push" />
              <button
                className="primary"
                disabled={!chosen.length || send.isPending}
                onClick={async () => {
                  if (await confirmDialog({ title: "보고서 보내기", body: `${chosen.map((c) => `${PROVIDER[c.provider]} «${c.label}»`).join(", ")} 에 이 보고서를 올립니다. 올린 글은 여기서 지워도 남습니다.`, ok: "보내기" }))
                    send.mutate();
                }}
              >
                {send.isPending ? "보내는 중…" : `${chosen.length}곳에 보내기`}
              </button>
            </div>
          )}
        </div>
      )}
      {r.deliveries.length > 0 && (
        <table className="audit deliveries" aria-label="보낸 기록">
          <thead>
            <tr>
              <th>보낸 곳</th>
              <th>결과</th>
              <th>때</th>
            </tr>
          </thead>
          <tbody>
            {[...r.deliveries].reverse().map((d, i) => (
              <tr key={i}>
                <td>
                  <span className={`prov prov-${d.provider}`}>{PROVIDER[d.provider]}</span> {d.label}
                </td>
                <td>
                  {d.ok ? (
                    d.url ? (
                      <a href={d.url} target="_blank" rel="noreferrer">
                        보냄 · 페이지 열기
                      </a>
                    ) : (
                      <span className="ok-text">보냄</span>
                    )
                  ) : (
                    <span className="bad-text">{d.error}</span>
                  )}
                </td>
                <td>{when(d.at)}</td>
              </tr>
            ))}
          </tbody>
        </table>
      )}
    </section>
  );
}

function Channels({
  project,
  me,
  channels,
  canManage,
  onMsg,
}: {
  project: Project;
  me: Member;
  channels: { data?: ReportChannel[]; error: unknown; isLoading: boolean };
  canManage: boolean;
  onMsg: (m: { kind: "ok" | "error"; text: string }) => void;
}) {
  const api = useMemo(() => client(me.userId), [me.userId]);
  const qc = useQueryClient();
  const refresh = () => void qc.invalidateQueries({ queryKey: ["report-channels", project.id] });
  const [adding, setAdding] = useState(false);
  const err = (e: Error) => onMsg({ kind: "error", text: e.message });
  const update = useMutation({ mutationFn: (v: { id: string; body: Partial<ReportChannel> }) => api.updateReportChannel(project.id, v.id, v.body), onSuccess: refresh, onError: err });
  const remove = useMutation({ mutationFn: (id: string) => api.removeReportChannel(project.id, id), onSuccess: refresh, onError: err });
  const test = useMutation({
    mutationFn: (c: ReportChannel) => api.testReportChannel(project.id, c.id).then((r) => ({ ...r, c })),
    onSuccess: (r) => onMsg(r.ok ? { kind: "ok", text: `${r.c.label} 에 확인 글을 보냈습니다` } : { kind: "error", text: `${r.c.label}: ${r.error}` }),
    onError: err,
  });

  return (
    <section className="card" aria-label="보낼 곳">
      <div className="rp-head">
        <h3>보낼 곳</h3>
        {canManage && !adding && <button onClick={() => setAdding(true)}>연결 추가</button>}
      </div>
      {!canManage && <p className="hint">Slack·Notion 연결과 보내기는 팀장이 합니다.</p>}
      {channels.error ? <p className="error">{(channels.error as Error).message}</p> : null}
      {channels.data?.length === 0 && !adding && <p className="hint">연결한 곳이 없습니다.</p>}
      <ul className="chan-list">
        {channels.data?.map((c) => (
          <li key={c.id} className="chan">
            <div className="chan-top">
              <span className={`prov prov-${c.provider}`}>{PROVIDER[c.provider]}</span>
              <span className="chan-label">{c.label}</span>
            </div>
            {canManage ? (
              <div className="chan-auto">
                <label>
                  <input type="checkbox" checked={c.autoDaily} onChange={(e) => update.mutate({ id: c.id, body: { autoDaily: e.target.checked } })} /> 매일 18시 자동
                </label>
                <label>
                  <input type="checkbox" checked={c.autoWeekly} onChange={(e) => update.mutate({ id: c.id, body: { autoWeekly: e.target.checked } })} /> 매주 금요일 자동
                </label>
              </div>
            ) : (
              (c.autoDaily || c.autoWeekly) && <p className="hint">{[c.autoDaily && "매일 18시", c.autoWeekly && "매주 금요일"].filter(Boolean).join(" · ")} 자동</p>
            )}
            {canManage && (
              <div className="chan-actions">
                <button onClick={() => test.mutate(c)} disabled={test.isPending && test.variables?.id === c.id}>
                  {test.isPending && test.variables?.id === c.id ? "보내는 중…" : "시험 보내기"}
                </button>
                <button
                  className="danger"
                  onClick={async () => {
                    if (await confirmDialog({ title: "연결 삭제", body: `${PROVIDER[c.provider]} «${c.label}» 연결을 지웁니다. 저장한 웹훅·토큰도 함께 지웁니다.`, ok: "삭제", danger: true })) remove.mutate(c.id);
                  }}
                >
                  지우기
                </button>
              </div>
            )}
          </li>
        ))}
      </ul>
      {adding && (
        <AddChannel
          project={project}
          me={me}
          onCancel={() => setAdding(false)}
          onDone={(c) => {
            setAdding(false);
            refresh();
            onMsg({ kind: "ok", text: `${PROVIDER[c.provider]} «${c.label}» 를 연결했습니다. «시험 보내기»로 확인하세요` });
          }}
          onError={err}
        />
      )}
    </section>
  );
}

function AddChannel({ project, me, onCancel, onDone, onError }: { project: Project; me: Member; onCancel: () => void; onDone: (c: ReportChannel) => void; onError: (e: Error) => void }) {
  const api = useMemo(() => client(me.userId), [me.userId]);
  const [provider, setProvider] = useState<"slack" | "notion">("slack");
  const [label, setLabel] = useState("");
  const [webhookUrl, setWebhook] = useState("");
  const [token, setToken] = useState("");
  const [parentPage, setParent] = useState("");
  const [autoDaily, setDaily] = useState(false);
  const [autoWeekly, setWeekly] = useState(false);
  const body: NewReportChannel = provider === "slack" ? { provider, label, webhookUrl, autoDaily, autoWeekly } : { provider, label, token, parentPage, autoDaily, autoWeekly };
  const ready = label.trim() && (provider === "slack" ? webhookUrl.trim() : token.trim() && parentPage.trim());
  const add = useMutation({ mutationFn: () => api.addReportChannel(project.id, body), onSuccess: onDone, onError });
  return (
    <form
      className="chan-form"
      aria-label="보낼 곳 추가"
      onSubmit={(e) => {
        e.preventDefault();
        if (ready) add.mutate();
      }}
    >
      <div className="seg" role="radiogroup" aria-label="서비스">
        {(["slack", "notion"] as const).map((p) => (
          <button type="button" key={p} role="radio" aria-checked={provider === p} className={provider === p ? "on" : ""} onClick={() => setProvider(p)}>
            {PROVIDER[p]}
          </button>
        ))}
      </div>
      <label>
        이름
        <input aria-label="보낼 곳 이름" placeholder={provider === "slack" ? "예: #dev-daily" : "예: 팀 주간 보고"} value={label} onChange={(e) => setLabel(e.target.value)} data-autofocus />
      </label>
      {provider === "slack" ? (
        <>
          <label>
            Incoming Webhook 주소
            <input aria-label="웹훅 주소" type="password" autoComplete="off" placeholder="https://hooks.slack.com/services/…" value={webhookUrl} onChange={(e) => setWebhook(e.target.value)} />
          </label>
          <p className="hint">Slack 앱 설정 → Incoming Webhooks 에서 채널을 골라 만든 주소입니다. 그 채널에만 글을 올릴 수 있습니다.</p>
        </>
      ) : (
        <>
          <label>
            내부 통합 토큰
            <input aria-label="Notion 토큰" type="password" autoComplete="off" placeholder="ntn_…" value={token} onChange={(e) => setToken(e.target.value)} />
          </label>
          <label>
            상위 페이지 주소 또는 ID
            <input aria-label="Notion 상위 페이지" placeholder="https://www.notion.so/…" value={parentPage} onChange={(e) => setParent(e.target.value)} />
          </label>
          <p className="hint">notion.so/profile/integrations 에서 내부 통합을 만들고, 상위 페이지의 «···» → 연결에 그 통합을 추가하세요. 보고서마다 그 아래에 새 페이지를 만듭니다.</p>
        </>
      )}
      <div className="chan-auto">
        <label>
          <input type="checkbox" checked={autoDaily} onChange={(e) => setDaily(e.target.checked)} /> 매일 18시 자동
        </label>
        <label>
          <input type="checkbox" checked={autoWeekly} onChange={(e) => setWeekly(e.target.checked)} /> 매주 금요일 자동
        </label>
      </div>
      <p className="hint">웹훅·토큰은 암호화해 두고 다시 보여 주지 않습니다.</p>
      <div className="chan-form-foot">
        <button type="button" onClick={onCancel}>
          취소
        </button>
        <button className="primary" type="submit" disabled={!ready || add.isPending}>
          {add.isPending ? "연결하는 중…" : "연결"}
        </button>
      </div>
    </form>
  );
}
