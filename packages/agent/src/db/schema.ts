import { readSchemaMssql, toDDLMssql } from "./mssql.js";
import { readSchemaMysql, toDDLMysql } from "./mysql.js";
import { readSchemaSqlite, toDDLSqlite } from "./sqlite.js";

/**
 * DB 구조(스키마)만 읽는다. 데이터 행은 읽지 않는다.
 * pg 클라이언트와 PGlite 모두 query(text, params) → { rows }를 가지므로 둘 다 받는다.
 */
export interface Sql {
  query(text: string, params?: unknown[]): Promise<{ rows: any[] }>;
  /** 없으면 Postgres (PGlite 포함) */
  dialect?: "postgres" | "mysql" | "sqlite" | "mssql";
}

export interface Column {
  name: string;
  type: string;
  nullable: boolean;
  default: string | null;
}
export interface ForeignKey {
  name: string;
  columns: string[];
  refTable: string;
  refColumns: string[];
  onDelete: string;
}
export interface Table {
  name: string;
  columns: Column[];
  primaryKey: string[];
  uniques: { name: string; columns: string[] }[];
  foreignKeys: ForeignKey[];
  /** 제약이 아닌 인덱스의 CREATE INDEX 문 */
  indexes: { name: string; def: string }[];
}
export interface SchemaSnapshot {
  version: 1;
  /** 없으면 Postgres */
  dialect?: "postgres" | "mysql" | "sqlite" | "mssql";
  schema: string;
  enums: { name: string; values: string[] }[];
  sequences: { name: string; ownedBy: string | null }[];
  tables: Table[];
}



export type Change =
  | { kind: "table_added" | "table_removed"; table: string }
  | { kind: "column_added" | "column_removed"; table: string; column: string; type: string }
  | { kind: "column_changed"; table: string; column: string; from: string; to: string }
  | { kind: "index_added" | "index_removed" | "constraint_added" | "constraint_removed"; table: string; name: string }
  | { kind: "enum_changed"; name: string; from: string[]; to: string[] };

const ACTION: Record<string, string> = { a: "NO ACTION", r: "RESTRICT", c: "CASCADE", n: "SET NULL", d: "SET DEFAULT" };

export async function readSchema(sql: Sql, schema?: string): Promise<SchemaSnapshot> {
  if (sql.dialect === "mysql") return readSchemaMysql(sql, schema);
  if (sql.dialect === "sqlite") return readSchemaSqlite(sql);
  if (sql.dialect === "mssql") return readSchemaMssql(sql, schema);
  return readSchemaPg(sql, schema ?? "public");
}

async function readSchemaPg(sql: Sql, schema: string): Promise<SchemaSnapshot> {
  const enums = await sql.query(
    `select t.typname as name, array_agg(e.enumlabel order by e.enumsortorder)::text[] as values
       from pg_type t join pg_enum e on e.enumtypid = t.oid join pg_namespace n on n.oid = t.typnamespace
      where n.nspname = $1 group by t.typname order by t.typname`,
    [schema],
  );
  const seqs = await sql.query(
    `select c.relname as name,
            (select t.relname || '.' || a.attname from pg_depend d
               join pg_class t on t.oid = d.refobjid
               join pg_attribute a on a.attrelid = d.refobjid and a.attnum = d.refobjsubid
              where d.objid = c.oid and d.deptype in ('a','i') limit 1) as owned_by
       from pg_class c join pg_namespace n on n.oid = c.relnamespace
      where c.relkind = 'S' and n.nspname = $1 order by c.relname`,
    [schema],
  );
  const tables = await sql.query(
    `select c.oid, c.relname as name from pg_class c join pg_namespace n on n.oid = c.relnamespace
      where c.relkind in ('r','p') and n.nspname = $1 order by c.relname`,
    [schema],
  );
  const out: Table[] = [];
  for (const t of tables.rows) {
    const cols = await sql.query(
      `select a.attname as name, format_type(a.atttypid, a.atttypmod) as type, not a.attnotnull as nullable,
              pg_get_expr(d.adbin, d.adrelid) as def, a.attidentity as identity
         from pg_attribute a left join pg_attrdef d on d.adrelid = a.attrelid and d.adnum = a.attnum
        where a.attrelid = $1 and a.attnum > 0 and not a.attisdropped order by a.attnum`,
      [t.oid],
    );
    const cons = await sql.query(
      `select c.conname as name, c.contype as type, c.confdeltype as on_delete,
              (select array_agg(a.attname order by k.ord)::text[] from unnest(c.conkey) with ordinality k(n, ord)
                 join pg_attribute a on a.attrelid = c.conrelid and a.attnum = k.n) as columns,
              (select r.relname from pg_class r where r.oid = c.confrelid) as ref_table,
              (select array_agg(a.attname order by k.ord)::text[] from unnest(c.confkey) with ordinality k(n, ord)
                 join pg_attribute a on a.attrelid = c.confrelid and a.attnum = k.n) as ref_columns
         from pg_constraint c where c.conrelid = $1 and c.contype in ('p','u','f') order by c.conname`,
      [t.oid],
    );
    const idx = await sql.query(
      `select i.relname as name, pg_get_indexdef(i.oid) as def
         from pg_index x join pg_class i on i.oid = x.indexrelid
        where x.indrelid = $1 and not exists (select 1 from pg_constraint c where c.conindid = i.oid)
        order by i.relname`,
      [t.oid],
    );
    const arr = (v: unknown): string[] => (Array.isArray(v) ? v : typeof v === "string" ? v.replace(/^\{|\}$/g, "").split(",").filter(Boolean) : []);
    out.push({
      name: t.name,
      columns: cols.rows.map((c) => ({
        name: c.name,
        type: c.type,
        nullable: c.nullable,
        default: c.identity ? `generated ${c.identity === "a" ? "always" : "by default"} as identity` : (c.def ?? null),
      })),
      primaryKey: arr(cons.rows.find((c) => c.type === "p")?.columns),
      uniques: cons.rows.filter((c) => c.type === "u").map((c) => ({ name: c.name, columns: arr(c.columns) })),
      foreignKeys: cons.rows
        .filter((c) => c.type === "f")
        .map((c) => ({ name: c.name, columns: arr(c.columns), refTable: c.ref_table, refColumns: arr(c.ref_columns), onDelete: ACTION[c.on_delete] ?? "NO ACTION" })),
      indexes: idx.rows.map((i) => ({ name: i.name, def: String(i.def).replace(` ${schema}.`, " ") })),
    });
  }
  return {
    version: 1,
    schema,
    enums: enums.rows.map((e) => ({ name: e.name, values: Array.isArray(e.values) ? e.values : String(e.values).replace(/^\{|\}$/g, "").split(",") })),
    sequences: seqs.rows.map((s) => ({ name: s.name, ownedBy: s.owned_by ?? null })),
    tables: out,
  };
}

const q = (id: string) => `"${id.replace(/"/g, '""')}"`;
export const quoteIdent = q;

/** 스냅샷 → 빈 DB에 같은 구조를 만드는 SQL. 제약·인덱스는 데이터를 넣은 뒤 걸도록 따로 돌려준다 */
export function toDDL(s: SchemaSnapshot): { before: string[]; after: string[] } {
  if (s.dialect === "mysql") return toDDLMysql(s);
  if (s.dialect === "sqlite") return toDDLSqlite(s);
  if (s.dialect === "mssql") return toDDLMssql(s);
  const before: string[] = [];
  const after: string[] = [];
  for (const e of s.enums) before.push(`CREATE TYPE ${q(e.name)} AS ENUM (${e.values.map((v) => `'${v.replace(/'/g, "''")}'`).join(", ")})`);
  for (const sq of s.sequences) before.push(`CREATE SEQUENCE ${q(sq.name)}`);
  for (const t of s.tables) {
    const cols = t.columns.map((c) => {
      const ident = c.default?.startsWith("generated ") ? ` ${c.default.toUpperCase()}` : "";
      const def = c.default && !ident ? ` DEFAULT ${c.default.replace(`'${s.schema}.`, "'")}` : "";
      return `  ${q(c.name)} ${c.type}${ident}${def}${c.nullable ? "" : " NOT NULL"}`;
    });
    if (t.primaryKey.length) cols.push(`  PRIMARY KEY (${t.primaryKey.map(q).join(", ")})`);
    before.push(`CREATE TABLE ${q(t.name)} (\n${cols.join(",\n")}\n)`);
  }
  for (const sq of s.sequences) {
    if (sq.ownedBy) {
      const [tbl, col] = sq.ownedBy.split(".");
      before.push(`ALTER SEQUENCE ${q(sq.name)} OWNED BY ${q(tbl!)}.${q(col!)}`);
    }
  }
  for (const t of s.tables) {
    for (const u of t.uniques) after.push(`ALTER TABLE ${q(t.name)} ADD CONSTRAINT ${q(u.name)} UNIQUE (${u.columns.map(q).join(", ")})`);
  }
  for (const t of s.tables) {
    for (const f of t.foreignKeys) {
      after.push(
        `ALTER TABLE ${q(t.name)} ADD CONSTRAINT ${q(f.name)} FOREIGN KEY (${f.columns.map(q).join(", ")}) REFERENCES ${q(f.refTable)} (${f.refColumns.map(q).join(", ")}) ON DELETE ${f.onDelete}`,
      );
    }
    for (const i of t.indexes) after.push(i.def);
  }
  return { before, after };
}
