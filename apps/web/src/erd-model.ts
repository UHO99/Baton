/** ERD 그리기용 모델: 두 스키마를 겹쳐 테이블·칸마다 추가/삭제/변경 표시, 티켓 글에서 테이블 이름 찾기 */
import type { SchemaColumn, SchemaSnapshot, SchemaTable, Ticket } from "./api";

export type Mark = "same" | "added" | "removed" | "changed";
export interface ErdColumn extends SchemaColumn {
  mark: Mark;
  pk: boolean;
  fk: boolean;
  unique: boolean;
  /** 바뀐 칸의 이전 정의 */
  before?: string;
}
export interface ErdTable {
  name: string;
  mark: Mark;
  columns: ErdColumn[];
  table: SchemaTable;
}
export interface ErdEdge {
  id: string;
  from: string;
  to: string;
  label: string;
  mark: Mark;
}

export const colDef = (c: SchemaColumn) => `${c.type}${c.nullable ? "" : " NOT NULL"}${c.default ? ` DEFAULT ${c.default}` : ""}`;
const norm = (s: string) => s.replace(/nextval\('[^']+'::regclass\)/g, "nextval(…)");

function decorate(t: SchemaTable, mark: Mark, base?: SchemaTable): ErdTable {
  const fkCols = new Set(t.foreignKeys.flatMap((f) => f.columns));
  const uq = new Set(t.uniques.filter((u) => u.columns.length === 1).map((u) => u.columns[0]!));
  const baseCols = new Map(base?.columns.map((c) => [c.name, c]) ?? []);
  const cols: ErdColumn[] = t.columns.map((c) => {
    const b = baseCols.get(c.name);
    const m: Mark = mark !== "same" ? mark : !base ? "same" : !b ? "added" : norm(colDef(b)) !== norm(colDef(c)) ? "changed" : "same";
    return { ...c, mark: m, pk: t.primaryKey.includes(c.name), fk: fkCols.has(c.name), unique: uq.has(c.name), before: m === "changed" ? colDef(b!) : undefined };
  });
  if (base && mark === "same") {
    const names = new Set(t.columns.map((c) => c.name));
    for (const b of base.columns) if (!names.has(b.name)) cols.push({ ...b, mark: "removed", pk: false, fk: false, unique: false });
  }
  const anyChange = cols.some((c) => c.mark !== "same");
  return { name: t.name, mark: mark !== "same" ? mark : anyChange ? "changed" : "same", columns: cols, table: t };
}

/** target을 그리되 base와 비교해 표시. base가 없으면 모두 same */
export function buildErd(target: SchemaSnapshot, base?: SchemaSnapshot): { tables: ErdTable[]; edges: ErdEdge[] } {
  const bt = new Map(base?.tables.map((t) => [t.name, t]) ?? []);
  const tables: ErdTable[] = target.tables.map((t) => {
    if (!base) return decorate(t, "same");
    const b = bt.get(t.name);
    return b ? decorate(t, "same", b) : decorate(t, "added");
  });
  if (base) {
    const names = new Set(target.tables.map((t) => t.name));
    for (const b of base.tables) if (!names.has(b.name)) tables.push(decorate(b, "removed"));
  }
  const fkKey = (t: string, f: SchemaTable["foreignKeys"][number]) => `${t}:${f.columns.join(",")}->${f.refTable}`;
  const baseFks = new Set(base?.tables.flatMap((t) => t.foreignKeys.map((f) => fkKey(t.name, f))) ?? []);
  const targetFks = new Set(target.tables.flatMap((t) => t.foreignKeys.map((f) => fkKey(t.name, f))));
  const edges: ErdEdge[] = [];
  const present = new Set(tables.map((t) => t.name));
  for (const t of tables) {
    for (const f of t.table.foreignKeys) {
      if (!present.has(f.refTable)) continue;
      const k = fkKey(t.name, f);
      const mark: Mark = t.mark === "removed" ? "removed" : base && !baseFks.has(k) ? "added" : "same";
      edges.push({ id: k, from: t.name, to: f.refTable, label: f.columns.join(", "), mark });
    }
  }
  // base에만 있던 FK (테이블은 남았지만 관계가 끊김)
  if (base)
    for (const b of base.tables)
      for (const f of b.foreignKeys) {
        const k = fkKey(b.name, f);
        if (!targetFks.has(k) && present.has(b.name) && present.has(f.refTable) && !edges.some((e) => e.id === k))
          edges.push({ id: k, from: b.name, to: f.refTable, label: f.columns.join(", "), mark: "removed" });
      }
  return { tables, edges };
}

/** 이름 변형: members ↔ member, categories ↔ category, order_items ↔ order items */
function variants(name: string): string[] {
  const n = name.toLowerCase();
  const out = new Set([n, n.replace(/_/g, " ")]);
  if (n.endsWith("ies")) out.add(n.slice(0, -3) + "y");
  else if (n.endsWith("ses")) out.add(n.slice(0, -2));
  else if (n.endsWith("s")) out.add(n.slice(0, -1));
  return [...out].filter((v) => v.length >= 3);
}

/** 티켓 제목·설명에 이름이 나오는 테이블 */
export function tablesInTicket(t: Pick<Ticket, "title" | "description">, tableNames: string[]): string[] {
  const text = `${t.title}\n${t.description}`.toLowerCase();
  return tableNames.filter((name) =>
    variants(name).some((v) => new RegExp(`(^|[^a-z0-9_])${v.replace(/[.*+?^${}()|[\]\\]/g, "\\$&")}([^a-z0-9_]|$)`).test(text)),
  );
}
