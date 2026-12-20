/**
 * 드리프트 감지: 두 스키마 스냅샷(예: 팀 dev DB ↔ 내 사본, 지난번 dev ↔ 이번 dev)의 구조 차이.
 */
import type { Change, SchemaSnapshot } from "./schema.js";
export type { Change } from "./schema.js";

const colDesc = (c: { type: string; nullable: boolean; default: string | null }) =>
  `${c.type}${c.nullable ? "" : " NOT NULL"}${c.default ? ` DEFAULT ${c.default}` : ""}`;

/** base → target으로 가려면 무엇이 바뀌었나 (target이 더 가졌으면 added) */
export function diffSchemas(base: SchemaSnapshot, target: SchemaSnapshot): Change[] {
  const out: Change[] = [];
  const bt = new Map(base.tables.map((t) => [t.name, t]));
  const tt = new Map(target.tables.map((t) => [t.name, t]));
  for (const name of [...new Set([...bt.keys(), ...tt.keys()])].sort()) {
    const a = bt.get(name);
    const b = tt.get(name);
    if (!a) {
      out.push({ kind: "table_added", table: name });
      continue;
    }
    if (!b) {
      out.push({ kind: "table_removed", table: name });
      continue;
    }
    const ac = new Map(a.columns.map((c) => [c.name, c]));
    const bc = new Map(b.columns.map((c) => [c.name, c]));
    for (const c of b.columns) if (!ac.has(c.name)) out.push({ kind: "column_added", table: name, column: c.name, type: c.type });
    for (const c of a.columns) if (!bc.has(c.name)) out.push({ kind: "column_removed", table: name, column: c.name, type: c.type });
    for (const c of a.columns) {
      const d = bc.get(c.name);
      // 시퀀스 이름이 다른 기본값(nextval)은 같은 것으로 본다
      const norm = (s: string) => s.replace(/nextval\('[^']+'::regclass\)/g, "nextval(…)");
      if (d && norm(colDesc(c)) !== norm(colDesc(d))) out.push({ kind: "column_changed", table: name, column: c.name, from: colDesc(c), to: colDesc(d) });
    }
    const names = (t: typeof a) => [
      ...t.uniques.map((u) => `unique:${u.columns.join(",")}`),
      ...t.foreignKeys.map((f) => `fk:${f.columns.join(",")}->${f.refTable}(${f.refColumns.join(",")})`),
      ...(t.primaryKey.length ? [`pk:${t.primaryKey.join(",")}`] : []),
    ];
    const an = new Set(names(a));
    const bn = new Set(names(b));
    for (const n of bn) if (!an.has(n)) out.push({ kind: "constraint_added", table: name, name: n });
    for (const n of an) if (!bn.has(n)) out.push({ kind: "constraint_removed", table: name, name: n });
    // 인덱스는 이름보다 정의로 비교 (이름만 다르면 같은 것)
    const idef = (t: typeof a) => new Map(t.indexes.map((i) => [i.def.replace(/INDEX \S+ ON/, "INDEX ON"), i.name]));
    const ai = idef(a);
    const bi = idef(b);
    for (const [d, n] of bi) if (!ai.has(d)) out.push({ kind: "index_added", table: name, name: n });
    for (const [d, n] of ai) if (!bi.has(d)) out.push({ kind: "index_removed", table: name, name: n });
  }
  const be = new Map(base.enums.map((e) => [e.name, e.values]));
  for (const e of target.enums) {
    const prev = be.get(e.name);
    if (!prev || prev.join("|") !== e.values.join("|")) out.push({ kind: "enum_changed", name: e.name, from: prev ?? [], to: e.values });
  }
  return out;
}

export function describeChange(c: Change): string {
  switch (c.kind) {
    case "table_added":
      return `테이블 추가: ${c.table}`;
    case "table_removed":
      return `테이블 없음: ${c.table}`;
    case "column_added":
      return `칸 추가: ${c.table}.${c.column} (${c.type})`;
    case "column_removed":
      return `칸 없음: ${c.table}.${c.column}`;
    case "column_changed":
      return `칸 바뀜: ${c.table}.${c.column} ${c.from} → ${c.to}`;
    case "index_added":
      return `인덱스 추가: ${c.table} ${c.name}`;
    case "index_removed":
      return `인덱스 없음: ${c.table} ${c.name}`;
    case "constraint_added":
      return `제약 추가: ${c.table} ${c.name}`;
    case "constraint_removed":
      return `제약 없음: ${c.table} ${c.name}`;
    case "enum_changed":
      return `열거형 바뀜: ${c.name} [${c.from.join(", ")}] → [${c.to.join(", ")}]`;
  }
}
