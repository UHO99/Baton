import { useMutation, useQuery, useQueryClient } from "@tanstack/react-query";
import { useEffect, useMemo, useState } from "react";
import { client, type LogLine, type Member, type Project } from "./api";

/** 다른 화면(티켓 상세)에서 로그 탭을 특정 대상·시각으로 열 때 */
export interface LogsPreset {
  targetId: string;
  since: string;
  at: number;
}
export const openLogs = (targetId: string, since: string) =>
  window.dispatchEvent(new CustomEvent<LogsPreset>("cp:open-logs", { detail: { targetId, since, at: Date.now() } }));

const RANGES = [
  ["15m", "최근 15분", 15],
  ["1h", "최근 1시간", 60],
  ["6h", "최근 6시간", 360],
  ["24h", "최근 24시간", 1440],
  ["custom", "직접 지정", 0],
] as const;
const LEVEL_LABEL = { debug: "디버그", info: "정보", warn: "경고", error: "오류" } as const;

const toLocalInput = (iso: string) => {
  const d = new Date(iso);
  return new Date(d.getTime() - d.getTimezoneOffset() * 60000).toISOString().slice(0, 16);
};

/** 로그 탭 (9단계): 배포 플랫폼 로그를 저장 없이 중계해 본다. 개인정보·비밀값은 서버에서 가려서 온다 */
export function Logs({ project, me, preset }: { project: Project; me: Member; preset?: LogsPreset }) {
  const api = useMemo(() => client(me.userId), [me.userId]);
  const targets = useQuery({ queryKey: ["log-targets", project.id, me.userId], queryFn: () => api.logTargets(project.id) });
  const [targetId, setTargetId] = useState(preset?.targetId ?? "");
  const [range, setRange] = useState<(typeof RANGES)[number][0]>(preset ? "custom" : "1h");
  const [since, setSince] = useState(preset ? toLocalInput(preset.since) : "");
  const [level, setLevel] = useState("");
  const [q, setQ] = useState("");
  const [follow, setFollow] = useState(false);
  const [picked, setPicked] = useState<Set<number>>(new Set());
  const [msg, setMsg] = useState<{ kind: "ok" | "error"; text: string }>();
  useEffect(() => {
    if (preset) {
      setTargetId(preset.targetId);
      setRange("custom");
      setSince(toLocalInput(preset.since));
    }
  }, [preset?.at]);
  const target = targets.data?.find((t) => t.id === targetId) ?? targets.data?.[0];

  const params = () => {
    const p: Record<string, string> = { limit: "500" };
    const r = RANGES.find((x) => x[0] === range)!;
    if (range === "custom") {
      if (since) p.since = new Date(since).toISOString();
    } else p.since = new Date(Date.now() - r[2] * 60000).toISOString();
    if (level) p.level = level;
    if (q.trim()) p.q = q.trim();
    return p;
  };
  const qc = useQueryClient();
  const logsKey = ["logs", project.id, target?.id, range, since, level, q, me.userId];
  const logs = useQuery({
    queryKey: logsKey,
    queryFn: () => api.logs(project.id, target!.id, params()),
    enabled: !!target,
    retry: false,
  });
  // 따라가기: 5초마다 다시 (감사 로그에는 처음 한 번만 남는다)
  useEffect(() => {
    if (!follow || !target) return;
    const id = setInterval(() => {
      void api.logs(project.id, target.id, { ...params(), follow: "1" }).then((r) => qc.setQueryData(logsKey, r), () => undefined);
    }, 5000);
    return () => clearInterval(id);
  }, [follow, target?.id, range, since, level, q]);
  useEffect(() => setPicked(new Set()), [logs.data]);

  const tickets = useQuery({ queryKey: ["tickets", project.id, me.userId, "logs"], queryFn: () => api.tickets(project.id), enabled: target?.environment === "dev" });
  const [ticketId, setTicketId] = useState("");
  const [note, setNote] = useState("");
  const lines = logs.data?.lines ?? [];
  const attach = useMutation({
    mutationFn: () =>
      api.attachLogs(project.id, ticketId, {
        targetId: target!.id,
        note,
        lines: [...picked].sort((a, b) => a - b).map((i) => ({ at: lines[i]!.at, level: lines[i]!.level, message: lines[i]!.message })),
      }),
    onSuccess: (r) => {
      setMsg({ kind: "ok", text: `티켓에 ${r.lines}줄을 붙였습니다 (티켓 상세 타임라인에 남습니다)` });
      setPicked(new Set());
      setNote("");
    },
    onError: (e: Error) => setMsg({ kind: "error", text: e.message }),
  });

  if (targets.isLoading) return <main className="specs"><p className="hint">불러오는 중…</p></main>;
  if (!targets.data?.length)
    return (
      <main className="specs">
        <section className="card" aria-label="로그">
          <h3>로그</h3>
          <p className="hint">볼 수 있는 배포 대상이 없습니다. 팀장이 설정 → 배포 대상에서 Vercel·Render 대상을 연결하면 여기서 로그를 볼 수 있습니다 (Netlify·GitHub Actions 는 배포 기록만). (운영 로그는 팀장만 봅니다)</p>
        </section>
      </main>
    );

  return (
    <main className="erd-page" aria-label="로그">
      <div className="filter-bar">
        <label>
          대상
          <select aria-label="로그 대상" value={target?.id} onChange={(e) => setTargetId(e.target.value)}>
            {targets.data.map((t) => (
              <option key={t.id} value={t.id}>
                {t.name} ({t.environment}) · {t.provider}
              </option>
            ))}
          </select>
        </label>
        <label>
          기간
          <select aria-label="로그 기간" value={range} onChange={(e) => setRange(e.target.value as typeof range)}>
            {RANGES.map(([v, l]) => (
              <option key={v} value={v}>
                {l}
              </option>
            ))}
          </select>
        </label>
        {range === "custom" && <input type="datetime-local" aria-label="로그 시작 시각" value={since} onChange={(e) => setSince(e.target.value)} />}
        <label>
          레벨
          <select aria-label="로그 레벨" value={level} onChange={(e) => setLevel(e.target.value)}>
            <option value="">전부</option>
            <option value="info">정보 이상</option>
            <option value="warn">경고 이상</option>
            <option value="error">오류만</option>
          </select>
        </label>
        <span className="sep" aria-hidden="true" />
        <input className="grow" aria-label="로그 찾기" placeholder="찾기 (가린 뒤의 글에서)" value={q} onChange={(e) => setQ(e.target.value)} />
        <label title="5초마다 새 줄을 더 읽어 옵니다">
          <input type="checkbox" checked={follow} onChange={(e) => setFollow(e.target.checked)} /> 따라가기
        </label>
        <button onClick={() => void logs.refetch()} disabled={logs.isFetching}>
          {logs.isFetching ? "불러오는 중…" : "새로 고침"}
        </button>
      </div>
      <p className="hint">
        {target?.environment === "prod" ? <strong className="env env-prod">운영 로그 · 팀장만 </strong> : null}
        플랫폼에서 그때그때 읽어 오며 Control Plane에 저장하지 않습니다. 이메일·전화번호·카드번호·토큰·비밀번호 같은 값은 가려서 보여 줍니다. 본 기록은 감사 로그에 남습니다.
      </p>
      {logs.error && <p className="error" role="alert">{(logs.error as Error).message}</p>}
      {msg && <p className={msg.kind === "error" ? "error" : "hint"} role={msg.kind === "error" ? "alert" : "status"}>{msg.text}</p>}
      <div className="log-box" aria-label="로그 줄">
        {lines.length === 0 && !logs.isFetching && <p className="hint">이 기간에 로그가 없습니다.</p>}
        {lines.map((l: LogLine, i) => (
          <label key={i} className={`log-line lv-${l.level}`}>
            {target?.environment !== "dev" ? (
              <span />
            ) : (
              <input
                type="checkbox"
                aria-label={`${i + 1}번째 줄 고르기`}
                checked={picked.has(i)}
                onChange={(e) => setPicked((s) => { const n = new Set(s); if (e.target.checked) n.add(i); else n.delete(i); return n; })}
              />
            )}
            <span className="log-at">{new Date(l.at).toLocaleTimeString("ko-KR")}</span>
            <span className={`log-lv lv-${l.level}`}>{LEVEL_LABEL[l.level]}</span>
            <span className="log-src">{l.source === "build" ? "빌드" : "실행"}</span>
            <span className="log-msg">{l.message}</span>
          </label>
        ))}
      </div>
      {target?.environment === "dev" && picked.size > 0 && (
        <form
          className="log-attach"
          aria-label="티켓에 붙이기"
          onSubmit={(e) => {
            e.preventDefault();
            if (!ticketId) return setMsg({ kind: "error", text: "붙일 티켓을 고르세요" });
            attach.mutate();
          }}
        >
          고른 {picked.size}줄을
          <select aria-label="붙일 티켓" value={ticketId} onChange={(e) => setTicketId(e.target.value)}>
            <option value="">티켓 고르기</option>
            {(tickets.data ?? []).map((t) => (
              <option key={t.id} value={t.id}>
                {t.key} {t.title}
              </option>
            ))}
          </select>
          <input aria-label="메모" placeholder="메모 (선택)" value={note} onChange={(e) => setNote(e.target.value)} />
          <button className="primary" disabled={attach.isPending}>
            티켓에 붙이기
          </button>
        </form>
      )}
    </main>
  );
}
