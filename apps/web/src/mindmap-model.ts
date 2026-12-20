/** 마인드맵 트리: 프로젝트 → 토픽(계층 "결제>환불") → 상위 티켓 → 하위 티켓 → PR·제출 */
import type { MindmapTicket } from "./api";

/** 진행: 완료(취소는 빼고 셈) / 전체 */
export interface Progress {
  done: number;
  total: number;
}

export type MNode =
  | { id: string; kind: "root"; label: string; progress: Progress; hidden: number }
  | { id: string; kind: "topic"; label: string; path: string; count: number; progress: Progress; branch: number; hidden: number }
  | { id: string; kind: "ticket"; t: MindmapTicket; otherTopics: string[]; kids: Progress; branch: number; hidden: number }
  | { id: string; kind: "pr"; label: string; url: string | null; ticketId: string; branch: number }
  | { id: string; kind: "sub"; label: string; status: string; ticketId: string; branch: number };
export interface MEdge {
  id: string;
  from: string;
  to: string;
  /** 맨 위 토픽 차례 (가지 색) */
  branch: number;
}

export const NO_TOPIC = "토픽 없음";

export interface MindmapFilter {
  topic?: string;
  mineOnly?: string;
  hideClosed?: boolean;
  /** 접어 둔 노드 id (토픽·티켓). 그 아래 가지는 숨기고 숨긴 티켓 수만 보여 준다 */
  collapsed?: ReadonlySet<string>;
}

export function buildMindmap(projectLabel: string, all: MindmapTicket[], f: MindmapFilter = {}): { nodes: MNode[]; edges: MEdge[] } {
  const byId = new Map(all.map((t) => [t.id, t]));
  const kids = new Map<string, MindmapTicket[]>();
  for (const t of all) if (t.parentId && byId.has(t.parentId)) kids.set(t.parentId, [...(kids.get(t.parentId) ?? []), t]);
  const closed = (t: MindmapTicket) => t.status === "done" || t.status === "cancelled";
  // 보일 티켓: 조건에 맞는 티켓과 그 조상 (트리가 끊기지 않게)
  const match = (t: MindmapTicket) => (!f.hideClosed || !closed(t)) && (!f.mineOnly || t.assignee?.id === f.mineOnly);
  const visible = new Set<string>();
  for (const t of all) {
    if (!match(t)) continue;
    let cur: MindmapTicket | undefined = t;
    while (cur && !visible.has(cur.id)) {
      visible.add(cur.id);
      cur = cur.parentId ? byId.get(cur.parentId) : undefined;
    }
  }
  const roots = all.filter((t) => visible.has(t.id) && (!t.parentId || !byId.has(t.parentId)));
  const topicOf = (t: MindmapTicket) => t.topics[0] ?? NO_TOPIC;
  const inTopic = (path: string) => (t: MindmapTicket) => {
    const tp = topicOf(t);
    return tp === path || tp.startsWith(`${path}>`);
  };
  const shownRoots = f.topic ? roots.filter(inTopic(f.topic)) : roots;

  // 1) 접기와 상관없이 전체 트리를 만든다 (수·진행은 전체 기준)
  const nodes: MNode[] = [{ id: "root", kind: "root", label: projectLabel, progress: { done: 0, total: 0 }, hidden: 0 }];
  const edges: MEdge[] = [];
  const topicIds = new Map<string, string>();
  const branches: string[] = [];
  const branchOf = (path: string) => {
    const top = path.split(">")[0]!;
    let i = branches.indexOf(top);
    if (i < 0) i = branches.push(top) - 1;
    return i;
  };
  const ensureTopic = (path: string): string => {
    const hit = topicIds.get(path);
    if (hit) return hit;
    const parts = path.split(">");
    const parent = parts.length > 1 ? ensureTopic(parts.slice(0, -1).join(">")) : "root";
    const id = `topic:${path}`;
    const branch = branchOf(path);
    topicIds.set(path, id);
    nodes.push({ id, kind: "topic", label: parts[parts.length - 1]!, path, count: 0, progress: { done: 0, total: 0 }, branch, hidden: 0 });
    edges.push({ id: `${parent}->${id}`, from: parent, to: id, branch });
    return id;
  };
  const addTicket = (t: MindmapTicket, parent: string, branch: number) => {
    const id = `t:${t.id}`;
    const ks = (kids.get(t.id) ?? []).filter((k) => k.status !== "cancelled");
    nodes.push({ id, kind: "ticket", t, otherTopics: t.topics.slice(1), kids: { done: ks.filter((k) => k.status === "done").length, total: ks.length }, branch, hidden: 0 });
    edges.push({ id: `${parent}->${id}`, from: parent, to: id, branch });
    if (t.prNumber) {
      nodes.push({ id: `pr:${t.id}`, kind: "pr", label: `PR #${t.prNumber}`, url: t.prUrl, ticketId: t.id, branch });
      edges.push({ id: `${id}->pr`, from: id, to: `pr:${t.id}`, branch });
    }
    // 제출은 마지막 것과 대기 중인 것만 (나머지는 티켓 상세에서)
    const subs = t.submissions.filter((s, i, a) => s.status === "pending" || i === a.length - 1);
    for (const s of subs) {
      nodes.push({ id: `sub:${t.id}:${s.number}`, kind: "sub", label: `제출 #${s.number}`, status: s.status, ticketId: t.id, branch });
      edges.push({ id: `${id}->sub${s.number}`, from: id, to: `sub:${t.id}:${s.number}`, branch });
    }
    for (const k of kids.get(t.id) ?? []) if (visible.has(k.id)) addTicket(k, id, branch);
  };
  for (const t of shownRoots) {
    const path = topicOf(t);
    addTicket(t, ensureTopic(path), branchOf(path));
  }

  // 2) 가지 아래 티켓 수·진행 (하위 토픽·하위 티켓 포함)
  const out = new Map<string, string[]>();
  for (const e of edges) out.set(e.from, [...(out.get(e.from) ?? []), e.to]);
  const byNode = new Map(nodes.map((n) => [n.id, n]));
  const ticketsUnder = (id: string): MindmapTicket[] =>
    (out.get(id) ?? []).flatMap((c) => {
      const n = byNode.get(c)!;
      return [...(n.kind === "ticket" ? [n.t] : []), ...ticketsUnder(c)];
    });
  for (const n of nodes) {
    if (n.kind !== "topic" && n.kind !== "root") continue;
    const ts = ticketsUnder(n.id);
    const live = ts.filter((t) => t.status !== "cancelled");
    n.progress = { done: live.filter((t) => t.status === "done").length, total: live.length };
    if (n.kind === "topic") n.count = ts.length;
  }

  // 3) 접은 노드 아래는 빼고, 숨긴 티켓 수를 적는다
  const collapsed = f.collapsed;
  if (!collapsed?.size) return { nodes, edges };
  const hiddenIds = new Set<string>();
  const hide = (id: string) => {
    for (const c of out.get(id) ?? []) {
      hiddenIds.add(c);
      hide(c);
    }
  };
  for (const n of nodes) {
    if (!collapsed.has(n.id) || hiddenIds.has(n.id) || !(out.get(n.id)?.length)) continue;
    if (n.kind === "topic" || n.kind === "ticket" || n.kind === "root") n.hidden = ticketsUnder(n.id).length || (out.get(n.id)?.length ?? 0);
    hide(n.id);
  }
  return { nodes: nodes.filter((n) => !hiddenIds.has(n.id)), edges: edges.filter((e) => !hiddenIds.has(e.to)) };
}

/** 접을 수 있는 노드(아래 가지가 있는 토픽·티켓)의 id. 「모두 접기」에 쓴다 */
export function foldableIds(model: { nodes: MNode[]; edges: MEdge[] }): string[] {
  const parents = new Set(model.edges.map((e) => e.from));
  return model.nodes.filter((n) => (n.kind === "topic" || n.kind === "ticket") && parents.has(n.id)).map((n) => n.id);
}

/** 토픽 선택지: 모든 티켓 토픽과 그 상위 경로 */
export function topicOptions(all: MindmapTicket[]): string[] {
  const s = new Set<string>();
  for (const t of all)
    for (const tp of t.topics.length ? t.topics : [NO_TOPIC]) {
      const parts = tp.split(">");
      for (let i = 1; i <= parts.length; i++) s.add(parts.slice(0, i).join(">"));
    }
  return [...s].sort((a, b) => a.localeCompare(b, "ko"));
}
