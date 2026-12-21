/**
 * MySQL·MariaDB: 구조 읽기 · 마스킹 덤프 · 사본에 넣기.
 * Postgres 판(schema.ts·dump.ts)과 같은 스냅샷 모양을 만들어 ERD·구조 차이·마스킹 규칙을 그대로 쓴다.
 * - enum 은 MySQL 에서 칸의 형(enum('a','b'))이라 enums 는 비워 둔다. 시퀀스 대신 AUTO_INCREMENT.
 * - 사본에 넣기: DDL 이 트랜잭션에 묶이지 않으므로, 옆 DB(<이름>__cp_restore)에 먼저 넣고 다 되면 표를 한 번에 옮긴다.
 *   중간에 실패하면 옆 DB 만 지우고 사본은 그대로 둔다.
 */
import { randomBytes } from "node:crypto";
import { Masker, pickStrategy } from "./mask.js";
import type { Column, SchemaSnapshot, Sql, Table } from "./schema.js";
import type { DumpOptions, DumpReport } from "./dump.js";

export const MYSQL_DIALECT_LINE = "-- dialect: mysql";
const SEP = "\n-- @@\n";

export const qm = (id: string) => `\`${id.replace(/`/g, "``")}\``;
/** MySQL 글자 값 (기본 sql_mode 에서 \ 는 이스케이프 문자) */
const lit = (v: string | null) => (v === null ? "NULL" : `'${v.replace(/\\/g, "\\\\").replace(/'/g, "''").replace(/\0/g, "\\0")}'`);
const BINARY = /^(tinyblob|blob|mediumblob|longblob|binary|varbinary|bit|geometry|point|linestring|polygon|multipoint|multilinestring|multipolygon|geometrycollection)\b/i;
const NUMERIC = /^(tinyint|smallint|mediumint|int|integer|bigint|decimal|numeric|float|double|real|bit|bool|boolean|year)\b/i;

const str = (v: unknown): string | null => (v === null || v === undefined ? null : Buffer.isBuffer(v) ? v.toString("utf8") : String(v));
/** information_schema 의 식(계산 칸·식 기본값·식 인덱스)은 따옴표가 \' 로 이스케이프되어 나온다 */
const expr = (v: unknown) => str(v)?.replace(/\\'/g, "'") ?? null;

/** information_schema 의 기본값 → DDL 에 쓰는 식 */
function defaultSql(type: string, d: string | null, extra: string): string | null {
  const parts: string[] = [];
  if (d !== null) {
    if (/DEFAULT_GENERATED/i.test(extra)) parts.push(/^[A-Za-z_]+(\(\d*\))?$/.test(d) ? d : `(${d})`);
    else if (NUMERIC.test(type) && /^-?\d+(\.\d+)?$/.test(d)) parts.push(d);
    else parts.push(lit(d));
  }
  const onUpdate = /on update ([A-Za-z_]+(\(\d*\))?)/i.exec(extra);
  if (onUpdate) parts.push(`ON UPDATE ${onUpdate[1]}`);
  return parts.length ? parts.join(" ") : null;
}

export async function readSchemaMysql(sql: Sql, database?: string): Promise<SchemaSnapshot> {
  const db = database ?? str((await sql.query("SELECT DATABASE() AS db")).rows[0]?.db);
  if (!db) throw new Error("MySQL 주소에 DB 이름이 필요합니다 (mysql://사용자:비밀번호@호스트:3306/DB)");
  const tables = (await sql.query("SELECT TABLE_NAME AS name FROM information_schema.TABLES WHERE TABLE_SCHEMA = ? AND TABLE_TYPE = 'BASE TABLE' ORDER BY TABLE_NAME", [db])).rows.map((r) => str(r.name)!);
  const cols = (
    await sql.query(
      `SELECT TABLE_NAME AS t, COLUMN_NAME AS name, COLUMN_TYPE AS type, IS_NULLABLE AS n, COLUMN_DEFAULT AS d, EXTRA AS extra, GENERATION_EXPRESSION AS gen
         FROM information_schema.COLUMNS WHERE TABLE_SCHEMA = ? ORDER BY TABLE_NAME, ORDINAL_POSITION`,
      [db],
    )
  ).rows;
  const cons = (
    await sql.query(
      `SELECT tc.TABLE_NAME AS t, tc.CONSTRAINT_NAME AS name, tc.CONSTRAINT_TYPE AS type, k.COLUMN_NAME AS col,
              k.REFERENCED_TABLE_NAME AS rt, k.REFERENCED_COLUMN_NAME AS rc, rcn.DELETE_RULE AS del
         FROM information_schema.TABLE_CONSTRAINTS tc
         JOIN information_schema.KEY_COLUMN_USAGE k
           ON k.CONSTRAINT_SCHEMA = tc.CONSTRAINT_SCHEMA AND k.TABLE_NAME = tc.TABLE_NAME AND k.CONSTRAINT_NAME = tc.CONSTRAINT_NAME
         LEFT JOIN information_schema.REFERENTIAL_CONSTRAINTS rcn
           ON rcn.CONSTRAINT_SCHEMA = tc.CONSTRAINT_SCHEMA AND rcn.CONSTRAINT_NAME = tc.CONSTRAINT_NAME AND rcn.TABLE_NAME = tc.TABLE_NAME
        WHERE tc.TABLE_SCHEMA = ? AND tc.CONSTRAINT_TYPE IN ('PRIMARY KEY', 'UNIQUE', 'FOREIGN KEY')
        ORDER BY tc.TABLE_NAME, tc.CONSTRAINT_NAME, k.ORDINAL_POSITION`,
      [db],
    )
  ).rows;
  const stats = (
    await sql.query(
      `SELECT TABLE_NAME AS t, INDEX_NAME AS name, NON_UNIQUE AS nu, COLUMN_NAME AS col, SUB_PART AS sub, EXPRESSION AS expr, INDEX_TYPE AS it
         FROM information_schema.STATISTICS WHERE TABLE_SCHEMA = ? ORDER BY TABLE_NAME, INDEX_NAME, SEQ_IN_INDEX`,
      [db],
    )
  ).rows;

  const out: Table[] = tables.map((name) => {
    const columns: Column[] = cols
      .filter((c) => str(c.t) === name)
      .map((c) => {
        const type = str(c.type)!;
        const extra = str(c.extra) ?? "";
        const gen = expr(c.gen);
        const generated = /GENERATED/i.test(extra) && !/DEFAULT_GENERATED/i.test(extra) && gen;
        return {
          name: str(c.name)!,
          type,
          nullable: str(c.n) === "YES",
          default: generated
            ? `generated always as (${gen}) ${/STORED/i.test(extra) ? "stored" : "virtual"}`
            : /auto_increment/i.test(extra)
              ? "auto_increment"
              : defaultSql(type, /DEFAULT_GENERATED/i.test(extra) ? expr(c.d) : str(c.d), extra),
        };
      });
    const mine = cons.filter((c) => str(c.t) === name);
    const group = (type: string) => {
      const m = new Map<string, typeof mine>();
      for (const c of mine.filter((x) => str(x.type) === type)) m.set(str(c.name)!, [...(m.get(str(c.name)!) ?? []), c]);
      return [...m.entries()];
    };
    const constraintNames = new Set(mine.map((c) => str(c.name)));
    const idx = new Map<string, { unique: boolean; kind: string; parts: string[] }>();
    for (const s of stats.filter((x) => str(x.t) === name)) {
      const iname = str(s.name)!;
      if (iname === "PRIMARY" || constraintNames.has(iname)) continue;
      const e = idx.get(iname) ?? { unique: String(s.nu) === "0", kind: str(s.it) ?? "BTREE", parts: [] };
      const ex = expr(s.expr);
      e.parts.push(ex ? `(${ex})` : `${qm(str(s.col)!)}${s.sub ? `(${s.sub})` : ""}`);
      idx.set(iname, e);
    }
    return {
      name,
      columns,
      primaryKey: group("PRIMARY KEY")[0]?.[1].map((c) => str(c.col)!) ?? [],
      uniques: group("UNIQUE").map(([n, cs]) => ({ name: n, columns: cs.map((c) => str(c.col)!) })),
      foreignKeys: group("FOREIGN KEY").map(([n, cs]) => ({
        name: n,
        columns: cs.map((c) => str(c.col)!),
        refTable: str(cs[0]!.rt)!,
        refColumns: cs.map((c) => str(c.rc)!),
        onDelete: str(cs[0]!.del) ?? "NO ACTION",
      })),
      indexes: [...idx.entries()].map(([n, e]) => ({
        name: n,
        def: `CREATE ${e.kind === "FULLTEXT" ? "FULLTEXT " : e.kind === "SPATIAL" ? "SPATIAL " : e.unique ? "UNIQUE " : ""}INDEX ${qm(n)} ON ${qm(name)} (${e.parts.join(", ")})`,
      })),
    };
  });
  return { version: 1, dialect: "mysql", schema: db, enums: [], sequences: [], tables: out };
}

/** 스냅샷 → 빈 MySQL DB 에 같은 구조를 만드는 SQL. 외래 키·인덱스는 데이터를 넣은 뒤 */
export function toDDLMysql(s: SchemaSnapshot): { before: string[]; after: string[] } {
  const before: string[] = [];
  const after: string[] = [];
  for (const t of s.tables) {
    const lines = t.columns.map((c) => {
      const d = c.default;
      const gen = d?.startsWith("generated always as ") ? ` ${d.replace(/^generated always as /, "GENERATED ALWAYS AS ").replace(/ (stored|virtual)$/, (m) => m.toUpperCase())}` : "";
      const auto = d === "auto_increment" ? " AUTO_INCREMENT" : "";
      const def = d && !gen && !auto ? ` DEFAULT ${d}` : "";
      return `  ${qm(c.name)} ${c.type}${gen}${c.nullable ? " NULL" : " NOT NULL"}${def}${auto}`;
    });
    if (t.primaryKey.length) lines.push(`  PRIMARY KEY (${t.primaryKey.map(qm).join(", ")})`);
    // 유니크는 표와 함께 (AUTO_INCREMENT 칸은 키가 있어야 표를 만들 수 있다)
    for (const u of t.uniques) lines.push(`  CONSTRAINT ${qm(u.name)} UNIQUE (${u.columns.map(qm).join(", ")})`);
    before.push(`CREATE TABLE ${qm(t.name)} (\n${lines.join(",\n")}\n)`);
  }
  for (const t of s.tables) {
    for (const i of t.indexes) after.push(i.def);
    for (const f of t.foreignKeys) {
      after.push(
        `ALTER TABLE ${qm(t.name)} ADD CONSTRAINT ${qm(f.name)} FOREIGN KEY (${f.columns.map(qm).join(", ")}) REFERENCES ${qm(f.refTable)} (${f.refColumns.map(qm).join(", ")}) ON DELETE ${f.onDelete}`,
      );
    }
  }
  return { before, after };
}

export async function* dumpMysql(sql: Sql, opts: DumpOptions = {}): AsyncGenerator<string, DumpReport> {
  const rules = opts.rules ?? {};
  const masker = new Masker(opts.salt ?? randomBytes(16).toString("hex"));
  const batch = opts.batch ?? 500;
  const snap = await readSchemaMysql(sql, opts.schema);
  const ddl = toDDLMysql(snap);
  const report: DumpReport = { tables: [], snapshot: snap };

  yield `-- Control Plane 마스킹 덤프 (${new Date().toISOString()})\n${MYSQL_DIALECT_LINE}\n-- 개인정보로 보이는 칸은 가렸습니다. 운영 데이터를 넣지 마세요.\nSET NAMES utf8mb4`;
  for (const s of ddl.before) yield SEP + s;

  for (const t of snap.tables) {
    // 계산되는 칸(generated)은 넣을 수 없어 뺀다
    const data = t.columns.filter((c) => !c.default?.startsWith("generated always as "));
    const strategies = data.map((c) => ({ c, s: pickStrategy(rules, t.name, c.name, c.type), bin: BINARY.test(c.type) }));
    const entry = {
      name: t.name,
      rows: 0,
      masked: strategies.filter((x) => x.s !== "keep").map((x) => ({ column: x.c.name, strategy: x.s })),
    };
    report.tables.push(entry);
    if (opts.skipData?.includes(t.name) || !data.length) continue;
    const select = strategies.map(({ c, bin }) => (bin ? `HEX(${qm(c.name)})` : `CAST(${qm(c.name)} AS CHAR)`)).join(", ");
    const order = t.primaryKey.length ? ` ORDER BY ${t.primaryKey.map(qm).join(", ")}` : "";
    const colList = data.map((c) => qm(c.name)).join(", ");
    for (let offset = 0; ; offset += batch) {
      const limit = opts.maxRows ? Math.min(batch, opts.maxRows - offset) : batch;
      if (limit <= 0) break;
      const r = await sql.query(`SELECT ${select} FROM ${qm(snap.schema)}.${qm(t.name)}${order} LIMIT ${limit} OFFSET ${offset}`);
      if (!r.rows.length) break;
      const values = r.rows.map((row) => {
        const vals = (Array.isArray(row) ? row : Object.values(row)).map(str);
        return `(${strategies
          .map(({ c, s, bin }, i) => {
            const v = vals[i] ?? null;
            if (bin && s === "keep") return v === null ? "NULL" : `UNHEX('${v}')`;
            return lit(masker.mask(s, v, c.nullable));
          })
          .join(", ")})`;
      });
      yield `${SEP}INSERT INTO ${qm(t.name)} (${colList}) VALUES\n${values.join(",\n")}`;
      entry.rows += r.rows.length;
      opts.onProgress?.(t.name, entry.rows);
      if (r.rows.length < limit) break;
    }
  }
  for (const s of ddl.after) yield SEP + s;
  yield "\n";
  return report;
}

/**
 * 덤프를 MySQL 사본 DB 에 넣는다. 옆 DB 에 먼저 넣고, 다 되면 표를 한 번에(RENAME TABLE) 옮긴다.
 * clean 이 아니면 사본 DB 가 비어 있어야 한다.
 */
export async function restoreMysql(sql: Sql, text: string, opts: { clean?: boolean } = {}) {
  const statements = text
    .split(SEP)
    .map((s) => s.trim())
    .filter((s) => s && !/^(--[^\n]*\n?)+$/.test(s));
  const db = str((await sql.query("SELECT DATABASE() AS db")).rows[0]?.db);
  if (!db) throw new Error("사본 MySQL 주소에 DB 이름이 필요합니다 (mysql://…/DB)");
  const existing = (await sql.query("SELECT TABLE_NAME AS name FROM information_schema.TABLES WHERE TABLE_SCHEMA = ?", [db])).rows.map((r) => str(r.name)!);
  if (existing.length && !opts.clean) throw new Error(`사본 DB(${db})에 표가 ${existing.length}개 있습니다. 비우고 넣으려면 --clean 을 주세요`);
  const stage = `${db}__cp_restore`;
  await sql.query(`DROP DATABASE IF EXISTS ${qm(stage)}`);
  await sql.query(`CREATE DATABASE ${qm(stage)} CHARACTER SET utf8mb4`);
  try {
    await sql.query(`USE ${qm(stage)}`);
    for (const s of statements) await sql.query(s);
    const made = (await sql.query("SELECT TABLE_NAME AS name FROM information_schema.TABLES WHERE TABLE_SCHEMA = ?", [stage])).rows.map((r) => str(r.name)!);
    await sql.query(`USE ${qm(db)}`);
    await sql.query("SET FOREIGN_KEY_CHECKS = 0");
    try {
      if (existing.length) await sql.query(`DROP TABLE ${existing.map(qm).join(", ")}`);
      if (made.length) await sql.query(`RENAME TABLE ${made.map((t) => `${qm(stage)}.${qm(t)} TO ${qm(db)}.${qm(t)}`).join(", ")}`);
    } finally {
      await sql.query("SET FOREIGN_KEY_CHECKS = 1");
    }
  } catch (e) {
    await sql.query(`USE ${qm(db)}`).catch(() => undefined);
    throw e;
  } finally {
    await sql.query(`DROP DATABASE IF EXISTS ${qm(stage)}`).catch(() => undefined);
  }
  return { statements: statements.length };
}
