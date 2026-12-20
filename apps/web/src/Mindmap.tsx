import { useMutation, useQuery, useQueryClient } from "@tanstack/react-query";
import { can } from "@cp/shared";
import { Background, Controls, type Edge, Handle, MiniMap, type Node, type NodeProps, Position, ReactFlow, ReactFlowProvider, useReactFlow } from "@xyflow/react";
import "@xyflow/react/dist/style.css";
import ELK from "elkjs/lib/elk.bundled.js";
import { memo, useEffect, useMemo, useRef, useState } from "react";
import { client, type Member, type MindmapTicket, type Project } from "./api";
import { buildMindmap, foldableIds, type MNode, type Progress, topicOptions } from "./mindmap-model";
import { STATUS_LABEL } from "./TicketPanel";

const elk = new ELK();
const ROLE_LABEL = { lead: "팀장", developer: "개발", planner: "기획" } as const;
const SUB_LABEL: Record<string, string> = { pending: "검토 대기", accepted: "반영됨", rejected: "반려", superseded: "대체됨" };
const SIZE: Record<MNode["kind"], { w: number; h: number }> = {
  root: { w: 220, h: 56 },
  topic: { w: 180, h: 48 },
  ticket: { w: 270, h: 66 },
  pr: { w: 110, h: 30 },
  sub: { w: 150, h: 30 },
};

/** 가지 색: 맨 위 토픽마다 하나 (선·토픽 표시에만 쓰고, 상태 색과 섞지 않게 채도를 낮춘다) */
const BRANCH = ["#76a8ff", "#5cc98a", "#e3b341", "#b392f0", "#f08bb7", "#4fc1c9", "#f0a184", "#a9c6f5"];
const branchColor = (i: number) => BRANCH[i % BRANCH.length]!;

type Fold = "open" | "closed" | null;
type Data = { n: MNode; dim: boolean; fade?: boolean; drop?: boolean; fold: Fold; onFold?: () => void };

function Bar({ p }: { p: Progress }) {
  const pct = p.total ? Math.round((p.done / p.total) * 100) : 0;
  return (
    <span className="mm-progress" title={`완료 ${p.done} / ${p.total}`}>
      <span className="mm-bar">
        <span style={{ width: `${pct}%` }} />
      </span>
      <span className="mm-pnum">
        {p.done}/{p.total}
      </span>
    </span>
  );
}

/** 가지 접기·펴기 단추 (노드 오른쪽 끝). 누르면 노드 클릭(상세 열기)·끌기로 번지지 않게 막는다 */
function FoldButton({ fold, hidden, onFold }: { fold: Fold; hidden: number; onFold?: () => void }) {
  if (!fold || !onFold) return null;
  return (
    <button
      className={`mm-fold nodrag nopan ${fold}`}
      aria-label={fold === "closed" ? `펼치기 (${hidden}개 숨김)` : "접기"}
      title={fold === "closed" ? `펼치기 · 숨긴 티켓 ${hidden}개` : "이 가지 접기"}
      onMouseDown={(e) => e.stopPropagation()}
      onClick={(e) => {
        e.stopPropagation();
        onFold();
      }}
    >
      {fold === "closed" ? `+${hidden}` : "−"}
    </button>
  );
}

/** 끌어다 놓은 결과를 무엇으로 볼지 */
type Move = { t: MindmapTicket; parentId?: string | null; topic?: string | null; text: string };
function planMove(t: MindmapTicket, target: MNode, all: MindmapTicket[], lead: boolean, meId: string): Move | string | null {
  const hasKids = all.some((x) => x.parentId === t.id);
  if (target.kind === "topic") {
    if (!lead) return "토픽을 바꾸는 것은 팀장만 할 수 있습니다";
    if (target.path === "토픽 없음") return t.parentId ? { t, parentId: null, topic: null, text: `${t.key}를 상위 티켓에서 꺼냅니다 (토픽 없음)` } : (t.topics[0] ? { t, topic: null, text: `${t.key}의 토픽을 뺍니다` } : null);
    if (t.parentId) return { t, parentId: null, topic: target.path, text: `${t.key}를 상위 티켓에서 꺼내 "${target.path.replace(/>/g, " › ")}" 토픽으로 옮깁니다` };
    if (t.topics[0] === target.path) return null;
    return { t, topic: target.path, text: `${t.key}의 토픽을 "${target.path.replace(/>/g, " › ")}"(으)로 바꿉니다` };
  }
  if (target.kind === "ticket") {
    const p = target.t;
    if (p.id === t.id || p.id === t.parentId) return null;
    if (p.parentId) return "하위 티켓 아래에는 다시 하위 티켓을 둘 수 없습니다";
    if (hasKids) return "하위 티켓이 있는 티켓은 다른 티켓 아래로 옮길 수 없습니다";
    if (p.status === "done" || p.status === "cancelled") return "완료되거나 취소된 티켓 아래로는 옮길 수 없습니다";
    if (!lead && (p.assignee?.id !== meId || !t.parentId)) return "개발자는 자기 상위 티켓들 사이에서 하위 티켓만 옮길 수 있습니다";
    return { t, parentId: p.id, text: `${t.key}를 ${p.key} ${p.title} 아래로 옮깁니다` };
  }
  return null;
}

const MNodeView = memo(function MNodeView({ data }: NodeProps<Node<Data>>) {
  const { n, dim, fade, drop, fold, onFold } = data;
  const cls = `${dim ? " dim" : ""}${fade ? " fade" : ""}${drop ? " drop" : ""}`;
  const handles = (
    <>
      <Handle type="target" position={Position.Left} />
      <Handle type="source" position={Position.Right} />
    </>
  );
  if (n.kind === "root")
    return (
      <div className="mm-node mm-root" style={{ width: SIZE.root.w }}>
        {handles}
        <span className="mm-root-label">{n.label}</span>
        {n.progress.total > 0 && <Bar p={n.progress} />}
      </div>
    );
  if (n.kind === "topic")
    return (
      <div
        className={`mm-node mm-topic${cls}`}
        style={{ width: SIZE.topic.w, ["--branch" as string]: branchColor(n.branch) }}
        role="group"
        aria-label={`토픽 ${n.path}`}
      >
        {handles}
        <div className="mm-topic-line">
          <span className="mm-topic-label">{n.label}</span>
          <span className="mm-count">{n.count}</span>
        </div>
        <Bar p={n.progress} />
        <FoldButton fold={fold} hidden={n.hidden} onFold={onFold} />
      </div>
    );
  if (n.kind === "ticket") {
    const t = n.t;
    return (
      <div
        className={`mm-node mm-ticket st-${t.status}${cls}`}
        style={{ width: SIZE.ticket.w }}
        role="button"
        aria-label={`티켓 ${t.key} ${t.title}`}
        title={n.otherTopics.length ? `다른 토픽: ${n.otherTopics.join(", ")}` : undefined}
      >
        {handles}
        <div className="mm-line1">
          <span className="mm-key">{t.key}</span>
          <span className={`mm-status st-${t.status}`}>{STATUS_LABEL[t.status]}</span>
          {(t.priority === "high" || t.priority === "urgent") && <span className={`mm-prio p-${t.priority}`}>{t.priority === "urgent" ? "긴급" : "높음"}</span>}
          {n.kids.total > 0 && (
            <span className="mm-kids" title={`하위 티켓 완료 ${n.kids.done} / ${n.kids.total}`}>
              하위 {n.kids.done}/{n.kids.total}
            </span>
          )}
        </div>
        <div className="mm-title">{t.title}</div>
        {t.assignee ? (
          <div className={`mm-role role-${t.assignee.role}`} title={`담당: ${t.assignee.name} (@${t.assignee.login})`}>
            {ROLE_LABEL[t.assignee.role]} · {t.assignee.name}
          </div>
        ) : (
          <div className="mm-role none">미할당</div>
        )}
        <FoldButton fold={fold} hidden={n.hidden} onFold={onFold} />
      </div>
    );
  }
  if (n.kind === "pr")
    return (
      <div className={`mm-node mm-leaf mm-pr${cls}`} style={{ width: SIZE.pr.w }} role="group" aria-label={n.label}>
        {handles}
        {n.label}
      </div>
    );
  return (
    <div className={`mm-node mm-leaf mm-sub sub-${n.status}${cls}`} style={{ width: SIZE.sub.w }} role="group" aria-label={`${n.label} ${SUB_LABEL[n.status] ?? n.status}`}>
      {handles}
      {n.label} · {SUB_LABEL[n.status] ?? n.status}
    </div>
  );
});
const nodeTypes = { mm: MNodeView };

/** 마인드맵 탭 (9단계): 토픽 → 상위 티켓 → 하위 티켓 → PR·제출. 티켓을 누르면 상세. 2차: 끌어 놓아 상위 티켓·토픽 바꾸기 (확인 후) */
export function Mindmap(props: { project: Project; me: Member; onOpenTicket: (id: string) => void }) {
  return (
    <ReactFlowProvider>
      <MindmapInner {...props} />
    </ReactFlowProvider>
  );
}

function MindmapInner({ project, me, onOpenTicket }: { project: Project; me: Member; onOpenTicket: (id: string) => void }) {
  const api = useMemo(() => client(me.userId), [me.userId]);
  const flow = useReactFlow();
  const q = useQuery({ queryKey: ["mindmap", project.id, me.userId], queryFn: () => api.mindmap(project.id) });
  const [topic, setTopic] = useState("");
  const [mine, setMine] = useState(false);
  const [hideClosed, setHideClosed] = useState(false);
  const [search, setSearch] = useState("");
  // 접어 둔 가지 (프로젝트마다 기억한다)
  const foldKey = `cp.mm.collapsed.${project.id}`;
  const [collapsed, setCollapsed] = useState<Set<string>>(() => {
    try {
      return new Set(JSON.parse(localStorage.getItem(foldKey) ?? "[]") as string[]);
    } catch {
      return new Set();
    }
  });
  const saveFold = (next: Set<string>) => {
    setCollapsed(next);
    localStorage.setItem(foldKey, JSON.stringify([...next]));
  };
  const all = q.data?.tickets ?? [];
  const filter = { topic: topic || undefined, mineOnly: mine ? me.userId : undefined, hideClosed };
  const model = useMemo(
    () => buildMindmap(`${project.key} · ${project.name}`, all, { ...filter, collapsed }),
    [q.data, topic, mine, hideClosed, project.key, project.name, me.userId, collapsed],
  );
  // 「모두 접기」 대상 = 접기 전 전체 트리에서 아래 가지가 있는 노드
  const fullFoldable = useMemo(() => foldableIds(buildMindmap("", all, filter)), [q.data, topic, mine, hideClosed, me.userId]);
  const needle = search.trim().toLowerCase();
  const hit = (n: MNode) => n.kind === "ticket" && (n.t.key.toLowerCase().includes(needle) || n.t.title.toLowerCase().includes(needle));
  const hits = needle ? model.nodes.filter(hit) : [];
  // 마우스를 올린 노드의 줄기(조상·자손)만 또렷하게
  const [hover, setHover] = useState<string>();
  const related = useMemo(() => {
    if (!hover) return null;
    const up = new Map(model.edges.map((e) => [e.to, e.from]));
    const down = new Map<string, string[]>();
    for (const e of model.edges) down.set(e.from, [...(down.get(e.from) ?? []), e.to]);
    const set = new Set<string>([hover]);
    for (let c = up.get(hover); c; c = up.get(c)) set.add(c);
    const walk = (id: string) => (down.get(id) ?? []).forEach((k) => (set.add(k), walk(k)));
    walk(hover);
    return set;
  }, [hover, model]);
  const fitNext = useRef(true);
  const toggle = (id: string) => {
    fitNext.current = false; // 접고 펼 때는 화면을 다시 맞추지 않는다 (보던 자리 유지)
    const next = new Set(collapsed);
    if (next.has(id)) next.delete(id);
    else next.add(id);
    saveFold(next);
  };

  const qc = useQueryClient();
  const lead = can(me.role, "mindmap.edit");
  const byId = new Map(all.map((t) => [t.id, t]));
  /** 이 사람이 끌 수 있는 티켓 */
  const draggable = (t: MindmapTicket) => lead || (me.role === "developer" && !!t.parentId && byId.get(t.parentId)?.assignee?.id === me.userId);
  const [drag, setDrag] = useState<{ id: string; x: number; y: number; over: string | null }>();
  const [pending, setPending] = useState<Move>();
  const [msg, setMsg] = useState<{ kind: "ok" | "error"; text: string }>();
  const move = useMutation({
    mutationFn: (m: Move) => api.moveTicket(project.id, m.t.id, { ...(m.parentId !== undefined ? { parentId: m.parentId } : {}), ...(m.topic !== undefined ? { topic: m.topic } : {}), version: m.t.version }),
    onSuccess: (_r, m) => {
      setMsg({ kind: "ok", text: `옮겼습니다: ${m.text.replace(/합니다$|습니다$/, "")}` });
      setPending(undefined);
      void qc.invalidateQueries({ queryKey: ["mindmap", project.id] });
      void qc.invalidateQueries({ queryKey: ["tickets", project.id] });
      void qc.invalidateQueries({ queryKey: ["ticket"] });
    },
    onError: (e: Error) => {
      setMsg({ kind: "error", text: e.message });
      setPending(undefined);
    },
  });
  const [pos, setPos] = useState<Record<string, { x: number; y: number }>>({});
  const layoutKey = model.nodes.map((n) => n.id).join("|");
  useEffect(() => {
    let cancelled = false;
    void elk
      .layout({
        id: "root",
        layoutOptions: {
          "elk.algorithm": "mrtree",
          "elk.direction": "RIGHT",
          "elk.spacing.nodeNode": "16",
          "elk.mrtree.searchOrder": "DFS",
          "elk.mrtree.weighting": "CONSTRAINT",
        },
        children: model.nodes.map((n) => ({ id: n.id, width: SIZE[n.kind].w, height: SIZE[n.kind].h })),
        edges: model.edges.map((e) => ({ id: e.id, sources: [e.from], targets: [e.to] })),
      })
      .then((g) => {
        if (cancelled) return;
        setPos(Object.fromEntries((g.children ?? []).map((c) => [c.id, { x: c.x ?? 0, y: c.y ?? 0 }])));
        if (fitNext.current) setTimeout(() => void flow.fitView({ padding: 0.1, duration: 300 }), 30);
        fitNext.current = true;
      });
    return () => {
      cancelled = true;
    };
  }, [layoutKey]);

  // 노드 목록은 우리가 쥐고 있으므로 React Flow 가 잰 크기를 돌려줘야 한다.
  // 안 돌려주면 다시 그릴 때마다 노드를 숨겼다 재서 보여 주고, 그 사이 마우스가 빠졌다 들어오며 끝없이 다시 그린다
  const [measured, setMeasured] = useState<Map<string, { width: number; height: number }>>(() => new Map());
  const parents = new Set(model.edges.map((e) => e.from));
  const foldOf = (n: MNode): Fold => (n.kind !== "topic" && n.kind !== "ticket" ? null : collapsed.has(n.id) && n.hidden ? "closed" : parents.has(n.id) ? "open" : null);
  const nodes: Node<Data>[] = model.nodes
    .filter((n) => pos[n.id])
    .map((n) => ({
      id: n.id,
      type: "mm",
      position: drag?.id === n.id ? { x: drag.x, y: drag.y } : pos[n.id]!,
      measured: measured.get(n.id),
      className: drag ? undefined : "mm-anim",
      data: {
        n,
        dim: !!needle && n.kind !== "root" && !hit(n),
        fade: !!related && !related.has(n.id),
        drop: drag?.over === n.id,
        fold: foldOf(n),
        onFold: () => toggle(n.id),
      },
      selectable: false,
      draggable: n.kind === "ticket" && draggable(n.t),
      zIndex: drag?.id === n.id ? 10 : 0,
    }));
  /** 끄는 노드 아래에 있는 놓을 곳 (토픽·티켓) */
  const overTarget = (node: Node) => {
    // 끄는 노드의 가운데가 들어간 토픽·티켓 (배치 결과 좌표로 직접 계산: 화면의 노드 목록은 우리가 쥐고 있다)
    const me0 = model.nodes.find((x) => x.id === node.id);
    if (!me0) return null;
    const cx = node.position.x + SIZE[me0.kind].w / 2;
    const cy = node.position.y + SIZE[me0.kind].h / 2;
    const hit = model.nodes.find((x) => {
      if (x.id === node.id || (x.kind !== "topic" && x.kind !== "ticket")) return false;
      const p = pos[x.id];
      return !!p && cx >= p.x && cx <= p.x + SIZE[x.kind].w && cy >= p.y && cy <= p.y + SIZE[x.kind].h;
    });
    return hit?.id ?? null;
  };
  const edges: Edge[] = model.edges.map((e) => {
    const on = !!related && related.has(e.from) && related.has(e.to);
    return {
      id: e.id,
      source: e.from,
      target: e.to,
      type: "default",
      className: `mm-edge${on ? " hl" : related ? " faded" : ""}`,
      style: { stroke: e.from === "root" || on ? branchColor(e.branch) : `color-mix(in srgb, ${branchColor(e.branch)} 45%, #3e4148)` },
    };
  });
  const jumpToHits = () => {
    if (!hits.length) return;
    void flow.fitView({ nodes: hits.map((h) => ({ id: h.id })), padding: 0.4, duration: 400, maxZoom: 1.2 });
  };
  const ticketCount = model.nodes.filter((n) => n.kind === "ticket").length;

  return (
    <main className="erd-page" aria-label="마인드맵">
      <div className="erd-bar">
        <label>
          토픽
          <select aria-label="마인드맵 토픽" value={topic} onChange={(e) => setTopic(e.target.value)}>
            <option value="">모든 토픽</option>
            {topicOptions(all).map((t) => (
              <option key={t} value={t}>
                {t.replace(/>/g, " › ")}
              </option>
            ))}
          </select>
        </label>
        <label>
          <input type="checkbox" checked={mine} onChange={(e) => setMine(e.target.checked)} /> 내 티켓만
        </label>
        <label>
          <input type="checkbox" checked={hideClosed} onChange={(e) => setHideClosed(e.target.checked)} /> 완료·취소 숨기기
        </label>
        <input
          aria-label="티켓 찾기"
          placeholder="티켓 찾기 (키·제목) · Enter로 이동"
          value={search}
          onChange={(e) => setSearch(e.target.value)}
          onKeyDown={(e) => e.key === "Enter" && jumpToHits()}
        />
        {needle && <span className="hint">{hits.length ? `${hits.length}개 찾음` : "찾은 티켓 없음"}</span>}
        <span className="erd-bar-push" />
        <button onClick={() => saveFold(new Set())} disabled={!collapsed.size}>
          모두 펼치기
        </button>
        <button onClick={() => saveFold(new Set(fullFoldable))} disabled={!fullFoldable.length}>
          모두 접기
        </button>
        <span className="hint" aria-label="마인드맵 요약">
          티켓 {ticketCount}개 · 티켓을 누르면 상세가 열립니다
          {lead ? " · 티켓을 토픽이나 다른 상위 티켓 위로 끌어 옮길 수 있습니다" : me.role === "developer" ? " · 내 상위 티켓들 사이에서 하위 티켓을 끌어 옮길 수 있습니다" : " (보기 전용)"}
        </span>
      </div>
      {q.error && <p className="error">{(q.error as Error).message}</p>}
      {pending && (
        <div className="mm-confirm" role="alertdialog" aria-label="옮기기 확인">
          {pending.text}.{" "}
          <button className="primary" disabled={move.isPending} onClick={() => move.mutate(pending)}>
            {move.isPending ? "옮기는 중…" : "옮기기"}
          </button>{" "}
          <button onClick={() => setPending(undefined)}>취소</button>
        </div>
      )}
      {msg && (
        <p className={msg.kind === "error" ? "error" : "hint"} role={msg.kind === "error" ? "alert" : "status"}>
          {msg.text}
        </p>
      )}
      <div className="erd-body">
        <div className="erd-canvas" aria-label="마인드맵 그림">
          {q.isLoading && <p className="hint">불러오는 중…</p>}
          {!q.isLoading && ticketCount === 0 && <p className="hint mm-empty">보여 줄 티켓이 없습니다.</p>}
          <div className="mm-legend" aria-label="상태 색">
            {(["backlog", "assigned", "in_progress", "review", "done", "on_hold"] as const).map((st) => (
              <span key={st} className={`mm-legend-item st-${st}`}>
                {STATUS_LABEL[st]}
              </span>
            ))}
          </div>
          <ReactFlow
            colorMode="dark"
            nodes={nodes}
            edges={edges}
            nodeTypes={nodeTypes}
            nodesDraggable={lead || me.role === "developer"}
            nodesConnectable={false}
            onNodesChange={(changes) => {
              // 화면의 노드 목록은 우리가 쥐고 있으므로, 끄는 동안의 위치만 따로 받아 둔다
              const dims = changes.filter((c) => c.type === "dimensions" && c.dimensions);
              if (dims.length)
                setMeasured((m) => {
                  const next = new Map(m);
                  let changed = false;
                  for (const c of dims) {
                    if (c.type !== "dimensions" || !c.dimensions) continue;
                    const o = next.get(c.id);
                    if (o?.width === c.dimensions.width && o?.height === c.dimensions.height) continue;
                    next.set(c.id, c.dimensions);
                    changed = true;
                  }
                  return changed ? next : m;
                });
              for (const c of changes) {
                if (c.type === "position" && c.position && c.dragging) {
                  const n = nodes.find((x) => x.id === c.id);
                  if (n) setDrag({ id: c.id, x: c.position.x, y: c.position.y, over: overTarget({ ...n, position: c.position }) });
                }
              }
            }}
            onNodeDragStop={(_, node) => {
              const over = overTarget(node);
              setDrag(undefined);
              const src = (node.data as Data).n;
              const target = model.nodes.find((x) => x.id === over);
              if (src.kind !== "ticket" || !target) return;
              const plan = planMove(src.t, target, all, lead, me.userId);
              if (typeof plan === "string") setMsg({ kind: "error", text: plan });
              else if (plan) {
                setMsg(undefined);
                setPending(plan);
              }
            }}
            onNodeMouseEnter={(_, n) => setHover(n.id)}
            onNodeMouseLeave={() => setHover(undefined)}
            onNodeDragStart={() => setHover(undefined)}
            onNodeClick={(_, n) => {
              const d = (n.data as Data).n;
              if (d.kind === "ticket") onOpenTicket(d.t.id);
              else if (d.kind === "sub" || d.kind === "pr") onOpenTicket(d.ticketId);
            }}
            minZoom={0.1}
            proOptions={{ hideAttribution: true }}
          >
            <Background gap={18} size={1} />
            <Controls showInteractive={false} position="bottom-right" />
            <MiniMap
              position="bottom-right"
              style={{ width: 168, height: 104, marginRight: 52 }}
              pannable
              zoomable
              ariaLabel="마인드맵 전체 보기"
              nodeBorderRadius={4}
              nodeColor={(nd) => {
                const d = (nd.data as Data).n;
                return d.kind === "root" ? "#d97757" : d.kind === "topic" ? branchColor(d.branch) : d.kind === "ticket" ? (d.t.status === "done" ? "#5cc98a" : d.t.status === "review" ? "#e3b341" : d.t.status === "in_progress" ? "#76a8ff" : "#4a4d55") : "#33353b";
              }}
              maskColor="rgba(13, 14, 16, .7)"
            />
          </ReactFlow>
        </div>
      </div>
    </main>
  );
}
