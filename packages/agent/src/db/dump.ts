/**
 * 마스킹 덤프: 고객 dev DB → (가린) SQL 파일. 실데이터는 이 PC(또는 고객의 GitHub Actions) 밖으로 나가지 않는다.
 * 파일 구조: 구조(제약 없이) → 데이터(INSERT) → 제약·인덱스 → 시퀀스 맞추기. 제약을 마지막에 걸어 FK 순서를 신경 쓰지 않는다.
 * 문장 사이에는 "-- @@" 줄을 넣어 restore가 SQL을 해석하지 않고 나눌 수 있게 한다.
 */
import { randomBytes } from "node:crypto";
import { Masker, type MaskRules, pickStrategy, type Strategy } from "./mask.js";
import { quoteIdent as q, readSchema, type SchemaSnapshot, type Sql, toDDL } from "./schema.js";
import { dumpMssql, MSSQL_DIALECT_LINE, restoreMssql } from "./mssql.js";
import { dumpMysql, MYSQL_DIALECT_LINE, restoreMysql } from "./mysql.js";
import { dumpSqlite, restoreSqlite, SQLITE_DIALECT_LINE } from "./sqlite.js";

export const STATEMENT_SEP = "\n-- @@\n";

export interface DumpOptions {
  rules?: MaskRules;
  schema?: string;
  /** 같은 값 → 같은 가짜 값을 정하는 소금. 주지 않으면 덤프마다 새로 (덤프끼리는 이어지지 않음) */
  salt?: string;
  /** 한 번에 읽을 행 수 */
  batch?: number;
  /** 테이블별 최대 행 수 (큰 표는 일부만) */
  maxRows?: number;
  /** 이 테이블은 구조만, 데이터는 넣지 않는다 */
  skipData?: string[];
  onProgress?: (table: string, rows: number) => void;
}

export interface DumpReport {
  tables: { name: string; rows: number; masked: { column: string; strategy: Strategy }[] }[];
  snapshot: SchemaSnapshot;
}

const lit = (v: string | null) => (v === null ? "NULL" : `'${v.replace(/'/g, "''")}'`);

/** 덤프 SQL 조각을 차례로 내보낸다 (파일에 이어 쓰면 된다) */
export async function* dump(sql: Sql, opts: DumpOptions = {}): AsyncGenerator<string, DumpReport> {
  if (sql.dialect === "mysql") return yield* dumpMysql(sql, opts);
  if (sql.dialect === "sqlite") return yield* dumpSqlite(sql, opts);
  if (sql.dialect === "mssql") return yield* dumpMssql(sql, opts);
  const schema = opts.schema ?? "public";
  const rules = opts.rules ?? {};
  const masker = new Masker(opts.salt ?? randomBytes(16).toString("hex"));
  const batch = opts.batch ?? 500;
  const snap = await readSchema(sql, schema);
  const ddl = toDDL(snap);
  const report: DumpReport = { tables: [], snapshot: snap };

  yield `-- Control Plane 마스킹 덤프 (${new Date().toISOString()})\n-- 개인정보로 보이는 칸은 가렸습니다. 운영 데이터를 넣지 마세요.\nSET client_encoding = 'UTF8'`;
  for (const s of ddl.before) yield STATEMENT_SEP + s;

  for (const t of snap.tables) {
    const masked = t.columns
      .map((c) => ({ column: c.name, strategy: pickStrategy(rules, t.name, c.name, c.type), nullable: c.nullable }))
      .filter((m) => m.strategy !== "keep");
    const entry = { name: t.name, rows: 0, masked: masked.map(({ column, strategy }) => ({ column, strategy })) };
    report.tables.push(entry);
    if (opts.skipData?.includes(t.name)) continue;
    const strategies = t.columns.map((c) => ({ c, s: pickStrategy(rules, t.name, c.name, c.type) }));
    const order = t.primaryKey.length ? t.primaryKey.map(q).join(", ") : "ctid";
    const select = t.columns.map((c) => `${q(c.name)}::text`).join(", ");
    const colList = t.columns.map((c) => q(c.name)).join(", ");
    for (let offset = 0; ; offset += batch) {
      const limit = opts.maxRows ? Math.min(batch, opts.maxRows - offset) : batch;
      if (limit <= 0) break;
      const r = await sql.query(`SELECT ${select} FROM ${q(schema)}.${q(t.name)} ORDER BY ${order} LIMIT ${limit} OFFSET ${offset}`);
      if (!r.rows.length) break;
      const values = r.rows.map((row) => {
        const vals = Object.values(row) as (string | null)[];
        return `(${strategies.map(({ c, s }, i) => lit(masker.mask(s, vals[i] ?? null, c.nullable))).join(", ")})`;
      });
      yield `${STATEMENT_SEP}INSERT INTO ${q(t.name)} (${colList}) OVERRIDING SYSTEM VALUE VALUES\n${values.join(",\n")}`;
      entry.rows += r.rows.length;
      opts.onProgress?.(t.name, entry.rows);
      if (r.rows.length < limit) break;
    }
  }

  for (const s of ddl.after) yield STATEMENT_SEP + s;
  // 시퀀스를 넣은 데이터 다음 번호로
  for (const sq of snap.sequences) {
    if (!sq.ownedBy) continue;
    const [tbl, col] = sq.ownedBy.split(".");
    yield `${STATEMENT_SEP}SELECT setval(${lit(q(sq.name))}, COALESCE((SELECT max(${q(col!)}) FROM ${q(tbl!)}), 0) + 1, false)`;
  }
  yield "\n";
  return report;
}

/** 덤프를 문자열 하나로 (작은 DB·테스트용) */
export async function dumpToString(sql: Sql, opts: DumpOptions = {}): Promise<{ text: string; report: DumpReport }> {
  const it = dump(sql, opts);
  let text = "";
  for (;;) {
    const n = await it.next();
    if (n.done) return { text, report: n.value };
    text += n.value;
  }
}

/** 덤프 파일을 빈 DB(사본)에 넣는다. 한 트랜잭션으로: 중간에 실패하면 아무것도 바뀌지 않는다 */
export async function restore(sql: Sql, text: string, opts: { clean?: boolean; schema?: string } = {}) {
  const head = text.slice(0, 500);
  const kind = head.includes(MYSQL_DIALECT_LINE) ? "mysql" : head.includes(SQLITE_DIALECT_LINE) ? "sqlite" : head.includes(MSSQL_DIALECT_LINE) ? "mssql" : "postgres";
  if (kind !== (sql.dialect ?? "postgres")) {
    const name = { mysql: "MySQL", sqlite: "SQLite", mssql: "SQL Server", postgres: "Postgres" }[kind];
    throw new Error(`${name} 덤프는 ${name} 사본에만 넣을 수 있습니다`);
  }
  if (kind === "mysql") return restoreMysql(sql, text, opts);
  if (kind === "sqlite") return restoreSqlite(sql, text, opts);
  if (kind === "mssql") return restoreMssql(sql, text, opts);
  const schema = opts.schema ?? "public";
  const statements = text
    .split(STATEMENT_SEP)
    .map((s) => s.trim())
    .filter((s) => s && !/^(--[^\n]*\n?)+$/.test(s));
  await sql.query("BEGIN");
  try {
    if (opts.clean) {
      await sql.query(`DROP SCHEMA IF EXISTS ${q(schema)} CASCADE`);
      await sql.query(`CREATE SCHEMA ${q(schema)}`);
    }
    await sql.query(`SET LOCAL search_path TO ${q(schema)}`);
    for (const s of statements) await sql.query(s);
    await sql.query("COMMIT");
  } catch (e) {
    await sql.query("ROLLBACK");
    throw e;
  }
  return { statements: statements.length };
}
