import { useQuery } from "@tanstack/react-query";
import { Background, Controls, type Edge, Handle, MarkerType, MiniMap, type Node, type NodeProps, Position, ReactFlow, ReactFlowProvider, useReactFlow } from "@xyflow/react";
import "@xyflow/react/dist/style.css";
import ELK from "elkjs/lib/elk.bundled.js";
import { memo, useEffect, useMemo, useState } from "react";
import { client, type Member, type Project, type SnapshotMeta } from "./api";
import { buildErd, colDef, type ErdTable, type Mark, tablesInTicket } from "./erd-model";

const elk = new ELK();

/** 다른 화면(제출 검토)에서 ERD를 제출 미리 보기로 열 때 */
export interface ErdPreset {
  submissionId: string;
  at: number;
}
export const openErd = (p: { submissionId: string }) => window.dispatchEvent(new CustomEvent<ErdPreset>("cp:open-erd", { detail: { ...p, at: Date.now() } }));
const SUB = "sub:";
const ROW = 22;
const HEAD = 34;
const WIDTH = 250;
/** 그림에서는 긴 타입 이름을 줄여 쓴다 (상세 칸에는 원래 이름) */
const shortType = (t: string) =>
  t
    .replace("timestamp with time zone", "timestamptz")
    .replace("timestamp without time zone", "timestamp")
    .replace("character varying", "varchar")
    .replace("double precision", "float8");
const MARK_LABEL: Record<Mark, string> = { same: "", added: "추가", removed: "삭제", changed: "변경" };

type TableData = { t: ErdTable; hl: boolean; dim: boolean; selected: boolean };

const TableNode = memo(function TableNode({ data }: NodeProps<Node<TableData>>) {
  const { t, hl, dim, selected } = data;
  return (
    <div
      className={`erd-table mark-${t.mark}${hl ? " hl" : ""}${dim ? " dim" : ""}${selected ? " sel" : ""}`}
      style={{ width: WIDTH }}
      role="group"
      aria-label={`테이블 ${t.name}${t.mark !== "same" ? ` (${MARK_LABEL[t.mark]})` : ""}`}
    >
      {/* FK는 자식(오른쪽) → 부모(왼쪽): 자식의 왼쪽에서 나가 부모의 오른쪽으로 들어간다 */}
      <Handle type="source" position={Position.Left} style={{ top: HEAD / 2 }} />
      <Handle type="target" position={Position.Right} style={{ top: HEAD / 2 }} />
      <div className="erd-head">
        <span>{t.name}</span>
        {t.mark !== "same" && <span className={`erd-badge mark-${t.mark}`}>{MARK_LABEL[t.mark]}</span>}
      </div>
      {t.columns.map((c) => (
        <div key={c.name} className={`erd-col mark-${c.mark}`} title={c.before ? `이전: ${c.before}` : colDef(c)}>
          <span className="erd-key">{c.pk ? "PK" : c.fk ? "FK" : c.unique ? "UQ" : ""}</span>
          <span className="erd-name">{c.name}</span>
          <span className="erd-type">
            {shortType(c.type)}
            {c.nullable ? "" : " *"}
          </span>
        </div>
      ))}
    </div>
  );
});
const nodeTypes = { table: TableNode };

/** ERD 탭 (9단계): dev DB 구조 스냅샷으로 그린다. 다른 버전과 겹쳐 추가·삭제·변경을 색으로, 티켓 글에 나온 테이블을 강조 */
export function Erd({ project, me, preset }: { project: Project; me: Member; preset?: ErdPreset }) {
  return (
    <ReactFlowProvider>
      <ErdInner project={project} me={me} preset={preset} />
    </ReactFlowProvider>
  );
}

function label(m: SnapshotMeta, i: number, list: SnapshotMeta[]) {
  const when = new Date(m.createdAt).toLocaleString();
  if (m.source === "copy") return `사본 · @${m.user ?? "?"} · ${m.label} · ${when}`;
  return `${i === list.findIndex((x) => x.source === "dev") ? "최신 dev" : "dev"} · ${m.label || "dev"} · 테이블 ${m.tables} · ${when}`;
}

function ErdInner({ project, me, preset }: { project: Project; me: Member; preset?: ErdPreset }) {
  const api = useMemo(() => client(me.userId), [me.userId]);
  const flow = useReactFlow();
  const list = useQuery({ queryKey: ["db-snapshots", project.id, me.userId], queryFn: () => api.dbSnapshots(project.id) });
  const tickets = useQuery({ queryKey: ["tickets", project.id, me.userId, "erd"], queryFn: () => api.tickets(project.id) });
  const snaps = list.data ?? [];
  const devs = snaps.filter((s) => s.source === "dev");
  const [viewId, setViewId] = useState<string>(preset ? SUB + preset.submissionId : "");
  useEffect(() => {
    if (preset) {
      setViewId(SUB + preset.submissionId);
      setBaseId("");
    }
  }, [preset?.at]);
  const subId = viewId.startsWith(SUB) ? viewId.slice(SUB.length) : "";
  const preview = useQuery({ queryKey: ["schema-preview", project.id, subId, me.userId], queryFn: () => api.schemaPreview(project.id, subId), enabled: !!subId });
  const [baseId, setBaseId] = useState<string>("");
  const [ticketId, setTicketId] = useState<string>("");
  const [search, setSearch] = useState("");
  const [selected, setSelected] = useState<string>();
  const view = (subId ? preview.data?.base?.id : viewId) || devs[0]?.id || "";
  // 기본 비교: 보고 있는 dev 바로 이전 dev
  const defaultBase = useMemo(() => {
    const i = devs.findIndex((d) => d.id === view);
    return i >= 0 ? devs[i + 1]?.id ?? "" : "";
  }, [devs, view]);
  // 제출 미리 보기: 기준은 미리 보기에 쓴 dev 구조 자체
  const base = baseId === "none" ? "" : baseId || (subId ? view : defaultBase);

  const target = useQuery({ queryKey: ["db-snapshot", project.id, view], queryFn: () => api.dbSnapshot(project.id, view), enabled: !!view });
  const baseSnap = useQuery({ queryKey: ["db-snapshot", project.id, base], queryFn: () => api.dbSnapshot(project.id, base), enabled: !!base });
  const targetSnap = subId ? preview.data?.after : target.data?.snapshot;
  const model = useMemo(
    () => (targetSnap ? buildErd(targetSnap, base ? baseSnap.data?.snapshot : undefined) : null),
    [targetSnap, base, baseSnap.data],
  );

  const tableNames = model?.tables.map((t) => t.name) ?? [];
  const ticket = tickets.data?.find((t) => t.id === ticketId);
  const hlSet = useMemo(() => {
    const s = new Set<string>();
    if (ticket) for (const n of tablesInTicket(ticket, tableNames)) s.add(n);
    const q = search.trim().toLowerCase();
    if (q) for (const n of tableNames) if (n.toLowerCase().includes(q)) s.add(n);
    return s;
  }, [ticket, search, tableNames.join("|")]);
  const focusing = !!ticket || !!search.trim();

  // 자동 배치 (구조가 바뀔 때만)
  const [positions, setPositions] = useState<Record<string, { x: number; y: number }>>({});
  const layoutKey = model ? model.tables.map((t) => `${t.name}:${t.columns.length}`).join("|") + "#" + model.edges.map((e) => e.id).join("|") : "";
  useEffect(() => {
    if (!model) return;
    let cancelled = false;
    void elk
      .layout({
        id: "root",
        layoutOptions: {
          "elk.algorithm": "layered",
          "elk.direction": "RIGHT",
          "elk.spacing.nodeNode": "40",
          "elk.layered.spacing.nodeNodeBetweenLayers": "90",
          "elk.separateConnectedComponents": "true",
        },
        children: model.tables.map((t) => ({ id: t.name, width: WIDTH, height: HEAD + ROW * t.columns.length + 6 })),
        // FK는 자식 → 부모. 부모가 왼쪽에 오도록 화살표를 반대로 배치한다
        edges: model.edges.map((e) => ({ id: e.id, sources: [e.to], targets: [e.from] })),
      })
      .then((g) => {
        if (cancelled) return;
        setPositions(Object.fromEntries((g.children ?? []).map((c) => [c.id, { x: c.x ?? 0, y: c.y ?? 0 }])));
        requestAnimationFrame(() => void flow.fitView({ padding: 0.1, duration: 200 }));
      });
    return () => {
      cancelled = true;
    };
  }, [layoutKey]);

  // 상세 칸이 열리고 닫히면 그림 크기가 바뀌므로 다시 맞춘다
  const sideOpen = !!selected;
  useEffect(() => {
    // 상세 칸이 자리를 잡은 뒤 캔버스 크기가 바뀌므로 조금 기다렸다가 맞춘다
    const id = setTimeout(() => void flow.fitView({ padding: 0.1, duration: 150 }), 80);
    return () => clearTimeout(id);
  }, [sideOpen]);

  const nodes: Node<TableData>[] = (model?.tables ?? [])
    .filter((t) => positions[t.name])
    .map((t) => ({
      id: t.name,
      type: "table",
      position: positions[t.name]!,
      data: { t, hl: hlSet.has(t.name), dim: focusing && !hlSet.has(t.name), selected: selected === t.name },
    }));
  const edges: Edge[] = (model?.edges ?? []).map((e) => ({
    id: e.id,
    source: e.from,
    target: e.to,
    label: e.label,
    className: `erd-edge mark-${e.mark}`,
    markerEnd: { type: MarkerType.ArrowClosed },
    style: e.mark === "removed" ? { strokeDasharray: "5 4" } : undefined,
  }));

  const sel = model?.tables.find((t) => t.name === selected);
  const selTickets = sel ? (tickets.data ?? []).filter((t) => tablesInTicket(t, [sel.name]).length) : [];
  const counts = model
    ? (["added", "changed", "removed"] as const).map((m) => [m, model.tables.filter((t) => t.mark === m).length] as const)
    : [];

  if (list.isLoading) return <main className="specs"><p className="hint">불러오는 중…</p></main>;
  if (list.error) return <main className="specs"><p className="error">{(list.error as Error).message}</p></main>;
  if (!devs.length)
    return (
      <main className="specs">
        <section className="card" aria-label="ERD">
          <h3>ERD</h3>
          <p className="hint">
            아직 올라온 dev DB 구조가 없습니다. 팀장이 <code>cplane db snapshot --source dev</code> 로 구조를 올리면(데이터 없이 테이블·칸·관계만) 여기에 그려집니다.
          </p>
        </section>
      </main>
    );

  return (
    <main className="erd-page" aria-label="ERD">
      <div className="erd-bar">
        <label>
          보기
          <select aria-label="보는 구조" value={subId ? viewId : view} onChange={(e) => (setViewId(e.target.value), setBaseId(""), setSelected(undefined))}>
            {subId && preview.data && (
              <option value={viewId}>
                제출 미리 보기 · {preview.data.ticket.key} 제출 #{preview.data.number}
              </option>
            )}
            {snaps.map((s, i) => (
              <option key={s.id} value={s.id}>
                {label(s, i, snaps)}
              </option>
            ))}
          </select>
        </label>
        <label>
          비교 기준
          <select aria-label="비교 기준" value={baseId || (defaultBase ? defaultBase : "none")} onChange={(e) => setBaseId(e.target.value)}>
            <option value="none">비교 안 함</option>
            {snaps
              .filter((s) => s.id !== view)
              .map((s) => (
                <option key={s.id} value={s.id}>
                  {label(s, snaps.indexOf(s), snaps)}
                  {s.id === defaultBase ? " (바로 이전)" : ""}
                </option>
              ))}
          </select>
        </label>
        <label>
          티켓
          <select aria-label="강조할 티켓" value={ticketId} onChange={(e) => setTicketId(e.target.value)}>
            <option value="">선택 안 함</option>
            {(tickets.data ?? []).map((t) => (
              <option key={t.id} value={t.id}>
                {t.key} {t.title}
              </option>
            ))}
          </select>
        </label>
        <input aria-label="테이블 찾기" placeholder="테이블 찾기" value={search} onChange={(e) => setSearch(e.target.value)} />
        <span className="erd-legend" aria-label="비교 결과">
          {base ? (
            counts.every(([, n]) => n === 0) ? (
              <span className="hint">비교 기준과 같습니다</span>
            ) : (
              counts.filter(([, n]) => n).map(([m, n]) => (
                <span key={m} className={`erd-badge mark-${m}`}>
                  {MARK_LABEL[m]} {n}
                </span>
              ))
            )
          ) : (
            <span className="hint">비교 안 함</span>
          )}
          {ticket && <span className="hint"> · {ticket.key} 관련 테이블 {hlSet.size}개</span>}
        </span>
      </div>
      <div className="erd-body">
        <div className="erd-canvas" aria-label="ERD 그림">
          {(target.isLoading || preview.isLoading) && <p className="hint">구조를 불러오는 중…</p>}
          {subId && preview.data?.error && <p className="error">미리 보기 실패: {preview.data.error}</p>}
          <ReactFlow
            colorMode="dark"
            nodes={nodes}
            edges={edges}
            nodeTypes={nodeTypes}
            nodesConnectable={false}
            onNodeClick={(_, n) => setSelected(n.id)}
            onlyRenderVisibleElements
            onPaneClick={() => setSelected(undefined)}
            minZoom={0.1}
            proOptions={{ hideAttribution: true }}
          >
            <Background gap={16} />
            <Controls showInteractive={false} />
            <MiniMap
              pannable
              zoomable
              nodeColor={(n) => ({ added: "#2f7a45", removed: "#8a3036", changed: "#8a6d1f", same: "#3a3c42" })[(n.data as TableData).t.mark]}
            />
          </ReactFlow>
        </div>
        {sel && (
          <aside className="erd-side" aria-label={`테이블 ${sel.name} 상세`}>
            <h3>
              {sel.name} {sel.mark !== "same" && <span className={`erd-badge mark-${sel.mark}`}>{MARK_LABEL[sel.mark]}</span>}
            </h3>
            <table className="audit">
              <tbody>
                {sel.columns.map((c) => (
                  <tr key={c.name} className={`mark-${c.mark}`}>
                    <td>
                      {c.pk ? "PK " : ""}
                      {c.fk ? "FK " : ""}
                      {c.name}
                    </td>
                    <td>
                      {colDef(c)}
                      {c.before && <div className="hint">이전: {c.before}</div>}
                      {c.mark !== "same" && <div className={`erd-badge mark-${c.mark}`}>{MARK_LABEL[c.mark]}</div>}
                    </td>
                  </tr>
                ))}
              </tbody>
            </table>
            {sel.table.foreignKeys.length > 0 && (
              <>
                <h4>참조</h4>
                <ul>
                  {sel.table.foreignKeys.map((f) => (
                    <li key={f.name}>
                      {f.columns.join(", ")} → {f.refTable}({f.refColumns.join(", ")}) · 삭제 시 {f.onDelete}
                    </li>
                  ))}
                </ul>
              </>
            )}
            {(sel.table.uniques.length > 0 || sel.table.indexes.length > 0) && (
              <>
                <h4>유일·인덱스</h4>
                <ul>
                  {sel.table.uniques.map((u) => (
                    <li key={u.name}>UNIQUE ({u.columns.join(", ")})</li>
                  ))}
                  {sel.table.indexes.map((i) => (
                    <li key={i.name}>
                      <code>{i.def}</code>
                    </li>
                  ))}
                </ul>
              </>
            )}
            <h4>이 테이블을 언급한 티켓</h4>
            {selTickets.length ? (
              <ul>
                {selTickets.map((t) => (
                  <li key={t.id}>
                    {t.key} {t.title}
                  </li>
                ))}
              </ul>
            ) : (
              <p className="hint">없음 (티켓 제목·설명에 테이블 이름이 나오면 연결됩니다)</p>
            )}
          </aside>
        )}
      </div>
    </main>
  );
}
