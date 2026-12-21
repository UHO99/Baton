/**
 * SQLite: 구조 읽기 · 마스킹 덤프 · 사본에 넣기. Node 에 들어 있는 node:sqlite 를 쓴다 (설치할 것 없음, Node 22.13 이상).
 * 주소: sqlite:./dev.db · sqlite:C:/data/app.db · sqlite:///home/me/app.db (원본은 읽기 전용으로 연다)
 * - Postgres 판과 같은 스냅샷 모양을 만들어 ERD·구조 차이·마스킹 규칙을 그대로 쓴다. enum·시퀀스는 없다.
 * - 덤프의 구조는 sqlite_master 에 저장된 원래 CREATE 문을 그대로 쓴다 (CHECK·계산 칸·WITHOUT ROWID 가 그대로 간다).
 * - 사본에 넣기: SQLite 는 CREATE·DROP 도 트랜잭션에 묶이므로, 한 트랜잭션으로 넣고 실패하면 되돌린다.
 */
import { randomBytes } from "node:crypto";
import { resolve } from "node:path";
import type { DumpOptions, DumpReport } from "./dump.js";
import { Masker, pickStrategy } from "./mask.js";
import type { Column, SchemaSnapshot, Sql, Table } from "./schema.js";

export const SQLITE_DIALECT_LINE = "-- dialect: sqlite";
const SEP = "\n-- @@\n";

export const isSqliteUrl = (url: string) => /^sqlite:/i.test(url);

/** sqlite: 주소 → 파일 경로 */
export function sqlitePath(url: string): string {
  let p = url.replace(/^sqlite:/i, "");
  if (p.startsWith("//")) p = p.slice(2);
  // sqlite:///C:/x.db 처럼 드라이브 앞에 / 가 붙은 것
  if (/^\/[A-Za-z]:[\\/]/.test(p)) p = p.slice(1);
  if (!p || p === ":memory:") throw new Error("SQLite 파일 경로가 필요합니다 (sqlite:./dev.db 또는 sqlite:C:/data/app.db)");
  return p;
}

/** 같은 파일인지 비교하는 키 */
export const sqliteKey = (url: string) => {
  const p = resolve(sqlitePath(url));
  return process.platform === "win32" ? p.toLowerCase() : p;
};

export async function connectSqlite(url: string, opts: { readOnly?: boolean } = {}): Promise<Sql & { close(): Promise<void> }> {
  let mod: typeof import("node:sqlite");
  try {
    mod = await import("node:sqlite");
  } catch {
    throw new Error(`SQLite 는 Node 22.13 이상이 필요합니다 (지금 ${process.version})`);
  }
  const path = sqlitePath(url);
  let db: import("node:sqlite").DatabaseSync;
  try {
    db = new mod.DatabaseSync(path, { readOnly: !!opts.readOnly, enableForeignKeyConstraints: false });
  } catch (e) {
    throw new Error(`SQLite 파일을 열지 못했습니다 (${path}): ${(e as Error).message}`);
  }
  return {
    dialect: "sqlite",
    query: async (text, params = []) => {
      const st = db.prepare(text);
      // 큰 정수를 잃지 않게 BigInt 로 읽는다
      st.setReadBigInts(true);
      return { rows: st.all(...(params as import("node:sqlite").SQLInputValue[])) as any[] };
    },
    close: async () => db.close(),
  };
}

const qs = (id: string) => `"${id.replace(/"/g, '""')}"`;
const lit = (v: string | null) => (v === null ? "NULL" : `'${v.replace(/'/g, "''")}'`);
const str = (v: unknown): string | null => (v === null || v === undefined ? null : String(v));
const num = (v: unknown) => Number(v ?? 0);
/** SQLite 의 글자 성향(affinity): 형에 CHAR·CLOB·TEXT 가 있거나 형이 없으면 글이 들어 있다 */
const textual = (type: string) => !type.trim() || /CHAR|CLOB|TEXT/i.test(type);

type MasterRow = { type: string; name: string; tbl_name: string; sql: string | null };

async function master(sql: Sql): Promise<MasterRow[]> {
  return (await sql.query("SELECT type, name, tbl_name, sql FROM sqlite_master WHERE name NOT LIKE 'sqlite\\_%' ESCAPE '\\' ORDER BY rowid")).rows.map((r) => ({
    type: String(r.type),
    name: String(r.name),
    tbl_name: String(r.tbl_name),
    sql: str(r.sql),
  }));
}

const isVirtual = (t: MasterRow) => /^\s*CREATE\s+VIRTUAL\s+TABLE/i.test(t.sql ?? "");
/** FTS 같은 가상 표가 스스로 만드는 표 (가상 표를 만들면 함께 생긴다) */
const shadowOf = (rows: MasterRow[]) => {
  const virt = rows.filter((r) => r.type === "table" && isVirtual(r)).map((r) => `${r.name}_`);
  return (t: MasterRow) => !isVirtual(t) && virt.some((p) => t.name.startsWith(p));
};

type XCol = { name: string; type: string; notnull: boolean; dflt: string | null; pk: number; hidden: number };
async function columnsOf(sql: Sql, table: string): Promise<XCol[]> {
  return (await sql.query('SELECT name, type, "notnull" AS nn, dflt_value AS d, pk, hidden FROM pragma_table_xinfo(?) ORDER BY cid', [table])).rows.map((r) => ({
    name: String(r.name),
    type: String(r.type ?? ""),
    notnull: num(r.nn) === 1,
    dflt: str(r.d),
    pk: num(r.pk),
    hidden: num(r.hidden),
  }));
}

export async function readSchemaSqlite(sql: Sql): Promise<SchemaSnapshot> {
  const rows = await master(sql);
  const shadow = shadowOf(rows);
  const tables = rows.filter((r) => r.type === "table" && !shadow(r)).sort((a, b) => (a.name < b.name ? -1 : 1));
  const pkOf = new Map<string, string[]>();
  const out: Table[] = [];
  for (const t of tables) {
    const cols = (await columnsOf(sql, t.name)).filter((c) => c.hidden !== 1);
    const pk = cols.filter((c) => c.pk > 0).sort((a, b) => a.pk - b.pk).map((c) => c.name);
    pkOf.set(t.name, pk);
    const auto = /\bAUTOINCREMENT\b/i.test(t.sql ?? "");
    const columns: Column[] = cols.map((c) => ({
      name: c.name,
      type: c.type,
      nullable: !c.notnull,
      default:
        c.hidden === 2 || c.hidden === 3
          ? `generated always ${c.hidden === 3 ? "stored" : "virtual"}`
          : auto && pk.length === 1 && pk[0] === c.name
            ? "autoincrement"
            : c.dflt,
    }));
    const fks = (await sql.query('SELECT id, seq, "table" AS rt, "from" AS col, "to" AS rc, on_delete AS del FROM pragma_foreign_key_list(?) ORDER BY id, seq', [t.name])).rows;
    const byId = new Map<number, typeof fks>();
    for (const f of fks) byId.set(num(f.id), [...(byId.get(num(f.id)) ?? []), f]);
    const uniques: Table["uniques"] = [];
    const indexes: Table["indexes"] = [];
    const list = (await sql.query('SELECT name, "unique" AS u, origin FROM pragma_index_list(?)', [t.name])).rows;
    for (const ix of list.sort((a, b) => (String(a.name) < String(b.name) ? -1 : 1))) {
      const origin = String(ix.origin);
      if (origin === "pk") continue;
      if (origin === "u") {
        const cs = (await sql.query("SELECT name FROM pragma_index_info(?) ORDER BY seqno", [String(ix.name)])).rows.map((r) => String(r.name));
        // 자동 인덱스 이름(sqlite_autoindex_…)은 표를 다시 만들면 바뀔 수 있어 칸 이름으로 정한다
        uniques.push({ name: `${t.name}_${cs.join("_")}_key`, columns: cs });
      } else {
        const def = rows.find((r) => r.type === "index" && r.name === String(ix.name))?.sql;
        if (def) indexes.push({ name: String(ix.name), def });
      }
    }
    out.push({
      name: t.name,
      columns,
      primaryKey: pk,
      uniques,
      foreignKeys: [...byId.values()].map((cs) => ({
        name: `${t.name}_${cs.map((c) => String(c.col)).join("_")}_fkey`,
        columns: cs.map((c) => String(c.col)),
        refTable: String(cs[0]!.rt),
        refColumns: cs.map((c) => str(c.rc) ?? ""),
        onDelete: str(cs[0]!.del) ?? "NO ACTION",
      })),
      indexes,
    });
  }
  // 참조 칸을 적지 않은 외래 키(REFERENCES t)는 그 표의 기본 키를 가리킨다
  for (const t of out) for (const f of t.foreignKeys) if (f.refColumns.some((c) => !c)) f.refColumns = pkOf.get(f.refTable)?.length ? pkOf.get(f.refTable)! : f.refColumns.filter(Boolean);
  return { version: 1, dialect: "sqlite", schema: "main", enums: [], sequences: [], tables: out };
}

/** 스냅샷 → 빈 SQLite 에 같은 구조를 만드는 SQL (덤프는 원래 CREATE 문을 쓰므로 이것은 스냅샷만 있을 때) */
export function toDDLSqlite(s: SchemaSnapshot): { before: string[]; after: string[] } {
  const before: string[] = [];
  const after: string[] = [];
  for (const t of s.tables) {
    const single = t.primaryKey.length === 1 && t.columns.find((c) => c.name === t.primaryKey[0])?.default === "autoincrement";
    const lines = t.columns.map((c) => {
      const d = c.default;
      if (d === "autoincrement") return `  ${qs(c.name)} INTEGER PRIMARY KEY AUTOINCREMENT`;
      const def = d && !d.startsWith("generated ") ? ` DEFAULT ${/^[-\d.'"(]|^(CURRENT_|NULL|TRUE|FALSE)/i.test(d) ? d : `(${d})`}` : "";
      return `  ${qs(c.name)}${c.type ? ` ${c.type}` : ""}${c.nullable ? "" : " NOT NULL"}${def}`;
    });
    if (t.primaryKey.length && !single) lines.push(`  PRIMARY KEY (${t.primaryKey.map(qs).join(", ")})`);
    for (const u of t.uniques) lines.push(`  CONSTRAINT ${qs(u.name)} UNIQUE (${u.columns.map(qs).join(", ")})`);
    for (const f of t.foreignKeys) {
      lines.push(`  CONSTRAINT ${qs(f.name)} FOREIGN KEY (${f.columns.map(qs).join(", ")}) REFERENCES ${qs(f.refTable)} (${f.refColumns.map(qs).join(", ")}) ON DELETE ${f.onDelete}`);
    }
    before.push(`CREATE TABLE ${qs(t.name)} (\n${lines.join(",\n")}\n)`);
    for (const i of t.indexes) after.push(i.def);
  }
  return { before, after };
}

/** 값 하나 → SQL 글자 (가리지 않으면 원래 형 그대로: 수는 수로, BLOB 은 X'…') */
function valueSql(v: unknown, masked: boolean, mask: (s: string | null) => string | null): string {
  if (v === null || v === undefined) return masked ? lit(mask(null)) : "NULL";
  if (v instanceof Uint8Array) {
    const hex = Buffer.from(v).toString("hex");
    return masked ? lit(mask(hex)) : `X'${hex}'`;
  }
  if (typeof v === "bigint" || typeof v === "number") {
    if (!masked) return typeof v === "number" && !Number.isFinite(v) ? (v > 0 ? "9e999" : v < 0 ? "-9e999" : "NULL") : String(v);
    return lit(mask(String(v)));
  }
  return lit(masked ? mask(String(v)) : String(v));
}

export async function* dumpSqlite(sql: Sql, opts: DumpOptions = {}): AsyncGenerator<string, DumpReport> {
  const rules = opts.rules ?? {};
  const masker = new Masker(opts.salt ?? randomBytes(16).toString("hex"));
  const batch = opts.batch ?? 500;
  const snap = await readSchemaSqlite(sql);
  const rows = await master(sql);
  const shadow = shadowOf(rows);
  const tables = rows.filter((r) => r.type === "table" && !shadow(r) && r.sql);
  const report: DumpReport = { tables: [], snapshot: snap };

  yield `-- Control Plane 마스킹 덤프 (${new Date().toISOString()})\n${SQLITE_DIALECT_LINE}\n-- 개인정보로 보이는 칸은 가렸습니다. 운영 데이터를 넣지 마세요.`;
  for (const t of tables) yield SEP + t.sql;

  for (const t of tables) {
    const snapTable = snap.tables.find((x) => x.name === t.name);
    // 계산되는 칸(hidden 2·3)은 넣을 수 없어 뺀다
    const data = (await columnsOf(sql, t.name)).filter((c) => c.hidden === 0);
    const strategies = data.map((c) => ({ c, s: pickStrategy(rules, t.name, c.name, textual(c.type) ? "text" : c.type) }));
    const entry = { name: t.name, rows: 0, masked: strategies.filter((x) => x.s !== "keep").map((x) => ({ column: x.c.name, strategy: x.s })) };
    report.tables.push(entry);
    // 가상 표(FTS 등)는 구조만 (내용은 원래 표에서 다시 만든다)
    if (opts.skipData?.includes(t.name) || isVirtual(t) || !data.length) continue;
    const pk = snapTable?.primaryKey ?? [];
    const withoutRowid = /\)\s*(?:STRICT\s*,\s*)?WITHOUT\s+ROWID/i.test(t.sql ?? "");
    const order = pk.length ? pk.map(qs).join(", ") : withoutRowid ? "1" : "rowid";
    const select = data.map((c, i) => `${qs(c.name)} AS c${i}`).join(", ");
    const colList = data.map((c) => qs(c.name)).join(", ");
    for (let offset = 0; ; offset += batch) {
      const limit = opts.maxRows ? Math.min(batch, opts.maxRows - offset) : batch;
      if (limit <= 0) break;
      const r = await sql.query(`SELECT ${select} FROM ${qs(t.name)} ORDER BY ${order} LIMIT ${limit} OFFSET ${offset}`);
      if (!r.rows.length) break;
      const values = r.rows.map(
        (row) => `(${strategies.map(({ c, s }, i) => valueSql(row[`c${i}`], s !== "keep", (v) => masker.mask(s, v, !c.notnull))).join(", ")})`,
      );
      yield `${SEP}INSERT INTO ${qs(t.name)} (${colList}) VALUES\n${values.join(",\n")}`;
      entry.rows += r.rows.length;
      opts.onProgress?.(t.name, entry.rows);
      if (r.rows.length < limit) break;
    }
  }
  // 인덱스·뷰·트리거는 데이터를 넣은 뒤 (트리거가 넣는 행마다 돌지 않게)
  const shadowNames = new Set(rows.filter((r) => r.type === "table" && shadow(r)).map((r) => r.name));
  for (const o of rows.filter((r) => r.type !== "table" && r.sql && !shadowNames.has(r.tbl_name))) yield SEP + o.sql;
  yield "\n";
  return report;
}

/** 덤프를 SQLite 사본 파일에 넣는다. 한 트랜잭션으로: 중간에 실패하면 아무것도 바뀌지 않는다 */
export async function restoreSqlite(sql: Sql, text: string, opts: { clean?: boolean } = {}) {
  const statements = text
    .split(SEP)
    .map((s) => s.trim())
    .filter((s) => s && !/^(--[^\n]*\n?)+$/.test(s));
  const existing = await master(sql);
  if (existing.some((r) => r.type === "table") && !opts.clean) {
    throw new Error(`사본 파일에 표가 ${existing.filter((r) => r.type === "table").length}개 있습니다. 비우고 넣으려면 --clean 을 주세요`);
  }
  await sql.query("PRAGMA foreign_keys = OFF");
  await sql.query("BEGIN IMMEDIATE");
  try {
    if (opts.clean) {
      for (const r of existing.filter((x) => x.type === "view" || x.type === "trigger")) await sql.query(`DROP ${r.type.toUpperCase()} IF EXISTS ${qs(r.name)}`);
      // 가상 표를 먼저 지우면 그 표가 만든 표도 함께 지워진다
      for (const r of existing.filter((x) => x.type === "table" && isVirtual(x))) await sql.query(`DROP TABLE IF EXISTS ${qs(r.name)}`);
      for (const r of await master(sql)) if (r.type === "table") await sql.query(`DROP TABLE IF EXISTS ${qs(r.name)}`);
      const seq = await sql.query("SELECT 1 FROM sqlite_master WHERE name = 'sqlite_sequence'");
      if (seq.rows.length) await sql.query("DELETE FROM sqlite_sequence");
    }
    for (const s of statements) await sql.query(s);
    await sql.query("COMMIT");
  } catch (e) {
    await sql.query("ROLLBACK").catch(() => undefined);
    throw e;
  } finally {
    await sql.query("PRAGMA foreign_keys = ON").catch(() => undefined);
  }
  return { statements: statements.length };
}
