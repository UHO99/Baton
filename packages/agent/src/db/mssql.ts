/**
 * SQL Server (MSSQL): 구조 읽기 · 마스킹 덤프 · 사본에 넣기.
 * 주소: mssql://사용자:비밀번호@호스트:1433/DB (sqlserver:// 도). 선택: ?encrypt=false · ?trustServerCertificate=true · ?instance=이름
 * - Postgres 판과 같은 스냅샷 모양을 만들어 ERD·구조 차이·마스킹 규칙을 그대로 쓴다. enum 은 없고, 자동 번호는 IDENTITY.
 * - 값은 서버에서 글로 바꿔 읽는다 (날짜는 ISO 8601, 실수는 17자리, money 는 4자리, 이진 값은 16진수) → 언어·날짜 설정과 상관없이 같은 값으로 들어간다.
 * - 사본에 넣기: SQL Server 는 CREATE·DROP 도 트랜잭션에 묶이므로 한 트랜잭션으로 넣고, 실패하면 되돌린다.
 */
import { randomBytes } from "node:crypto";
import type { DumpOptions, DumpReport } from "./dump.js";
import { Masker, pickStrategy } from "./mask.js";
import type { Column, SchemaSnapshot, Sql, Table } from "./schema.js";

export const MSSQL_DIALECT_LINE = "-- dialect: mssql";
const SEP = "\n-- @@\n";

export const isMssqlUrl = (url: string) => /^(mssql|sqlserver):\/\//i.test(url);
export const qb = (id: string) => `[${id.replace(/]/g, "]]")}]`;
const lit = (v: string | null) => (v === null ? "NULL" : `N'${v.replace(/'/g, "''")}'`);
const str = (v: unknown): string | null => (v === null || v === undefined ? null : String(v));
const LOCAL = new Set(["localhost", "127.0.0.1", "::1", "host.docker.internal"]);

export interface MssqlConn extends Sql {
  close(): Promise<void>;
  /** 드라이버 트랜잭션 (sp_executesql 안의 BEGIN/COMMIT 은 호출을 넘어 이어지지 않는다) */
  transaction<T>(fn: () => Promise<T>): Promise<T>;
}

export async function connectMssql(url: string): Promise<MssqlConn> {
  const u = new URL(url);
  const flag = (k: string) => {
    const v = u.searchParams.get(k);
    return v === null ? undefined : /^(1|true|yes)$/i.test(v);
  };
  const host = u.hostname.replace(/^\[|\]$/g, "");
  const database = decodeURIComponent(u.pathname.replace(/^\//, ""));
  if (!database) throw new Error("SQL Server 주소에 DB 이름이 필요합니다 (mssql://사용자:비밀번호@호스트:1433/DB)");
  const mssql = (await import("mssql")).default;
  const pool = new mssql.ConnectionPool({
    server: host,
    port: u.port ? Number(u.port) : undefined,
    user: decodeURIComponent(u.username),
    password: decodeURIComponent(u.password),
    database,
    // 한 연결만 써서 트랜잭션·IDENTITY_INSERT 같은 세션 설정이 이어지게
    pool: { max: 1, min: 0, idleTimeoutMillis: 30_000 },
    requestTimeout: 300_000,
    options: {
      encrypt: flag("encrypt") ?? true,
      // 이 PC 의 SQL Server(개발용)는 보통 자체 서명 인증서라 기본으로 믿는다. 다른 곳은 주소에 ?trustServerCertificate=true 를 줘야 한다
      trustServerCertificate: flag("trustServerCertificate") ?? LOCAL.has(host),
      ...(u.searchParams.get("instance") ? { instanceName: u.searchParams.get("instance")! } : {}),
      appName: "control-plane-agent",
    },
  });
  await pool.connect();
  let tx: InstanceType<typeof mssql.Transaction> | null = null;
  return {
    dialect: "mssql",
    query: async (text, params = []) => {
      const r = tx ? new mssql.Request(tx) : pool.request();
      params.forEach((v, i) => r.input(`p${i}`, v));
      const res = await r.query(text);
      return { rows: (res.recordset as any[] | undefined) ?? [] };
    },
    close: () => pool.close().then(() => undefined),
    transaction: async (fn) => {
      if (tx) throw new Error("이미 트랜잭션 안입니다");
      const t = new mssql.Transaction(pool);
      await t.begin();
      tx = t;
      try {
        const out = await fn();
        await t.commit();
        return out;
      } catch (e) {
        await t.rollback().catch(() => undefined);
        throw e;
      } finally {
        tx = null;
      }
    },
  };
}

/** sys.columns 의 형 → DDL 에 쓰는 형 */
function typeName(t: string, len: number, prec: number, scale: number): string {
  const n = t.toLowerCase();
  if (["varchar", "char", "varbinary", "binary"].includes(n)) return `${n}(${len === -1 ? "max" : len})`;
  if (["nvarchar", "nchar"].includes(n)) return `${n}(${len === -1 ? "max" : len / 2})`;
  if (["decimal", "numeric"].includes(n)) return `${n}(${prec},${scale})`;
  if (["datetime2", "time", "datetimeoffset"].includes(n)) return `${n}(${scale})`;
  if (n === "float") return prec === 53 ? "float" : `float(${prec})`;
  return n;
}

const BINARY = /^(binary|varbinary|image|geography|geometry|hierarchyid)\b/i;
/** 넣을 수 없는 칸 (계산 칸은 따로 본다) */
const NOT_INSERTABLE = /^(timestamp|rowversion)\b/i;

export async function readSchemaMssql(sql: Sql, schema = "dbo"): Promise<SchemaSnapshot> {
  const tables = (
    await sql.query(
      "SELECT t.object_id AS id, t.name FROM sys.tables t JOIN sys.schemas s ON s.schema_id = t.schema_id WHERE s.name = @p0 AND t.is_ms_shipped = 0 ORDER BY t.name",
      [schema],
    )
  ).rows;
  const inSchema = "JOIN sys.tables t ON t.object_id = {o} JOIN sys.schemas s ON s.schema_id = t.schema_id";
  const cols = (
    await sql.query(
      `SELECT c.object_id AS tid, c.name, TYPE_NAME(c.user_type_id) AS type, c.max_length AS len, c.precision AS prec, c.scale,
              c.is_nullable AS nullable, c.is_identity AS ident, c.is_computed AS computed, cc.definition AS cdef, cc.is_persisted AS persisted,
              dc.definition AS def, CAST(ic.seed_value AS nvarchar(40)) AS seed, CAST(ic.increment_value AS nvarchar(40)) AS inc
         FROM sys.columns c ${inSchema.replace("{o}", "c.object_id")}
         LEFT JOIN sys.computed_columns cc ON cc.object_id = c.object_id AND cc.column_id = c.column_id
         LEFT JOIN sys.default_constraints dc ON dc.parent_object_id = c.object_id AND dc.parent_column_id = c.column_id
         LEFT JOIN sys.identity_columns ic ON ic.object_id = c.object_id AND ic.column_id = c.column_id
        WHERE s.name = @p0 ORDER BY c.object_id, c.column_id`,
      [schema],
    )
  ).rows;
  const keys = (
    await sql.query(
      `SELECT kc.parent_object_id AS tid, kc.name, kc.type, col.name AS col
         FROM sys.key_constraints kc ${inSchema.replace("{o}", "kc.parent_object_id")}
         JOIN sys.index_columns ic ON ic.object_id = kc.parent_object_id AND ic.index_id = kc.unique_index_id
         JOIN sys.columns col ON col.object_id = ic.object_id AND col.column_id = ic.column_id
        WHERE s.name = @p0 ORDER BY kc.parent_object_id, kc.name, ic.key_ordinal`,
      [schema],
    )
  ).rows;
  const fks = (
    await sql.query(
      `SELECT fk.parent_object_id AS tid, fk.name, pc.name AS col, rt.name AS rt, rc.name AS rc, fk.delete_referential_action_desc AS del
         FROM sys.foreign_keys fk ${inSchema.replace("{o}", "fk.parent_object_id")}
         JOIN sys.foreign_key_columns fkc ON fkc.constraint_object_id = fk.object_id
         JOIN sys.columns pc ON pc.object_id = fkc.parent_object_id AND pc.column_id = fkc.parent_column_id
         JOIN sys.tables rt ON rt.object_id = fkc.referenced_object_id
         JOIN sys.columns rc ON rc.object_id = fkc.referenced_object_id AND rc.column_id = fkc.referenced_column_id
        WHERE s.name = @p0 ORDER BY fk.parent_object_id, fk.name, fkc.constraint_column_id`,
      [schema],
    )
  ).rows;
  const idx = (
    await sql.query(
      `SELECT i.object_id AS tid, i.name, i.is_unique AS uq, i.type_desc AS kind, i.filter_definition AS filt, col.name AS col,
              ic.is_descending_key AS descending, ic.is_included_column AS incl
         FROM sys.indexes i ${inSchema.replace("{o}", "i.object_id")}
         JOIN sys.index_columns ic ON ic.object_id = i.object_id AND ic.index_id = i.index_id
         JOIN sys.columns col ON col.object_id = ic.object_id AND col.column_id = ic.column_id
        WHERE s.name = @p0 AND i.is_primary_key = 0 AND i.is_unique_constraint = 0 AND i.type IN (1, 2) AND i.is_hypothetical = 0
        ORDER BY i.object_id, i.name, ic.is_included_column, ic.key_ordinal, ic.index_column_id`,
      [schema],
    )
  ).rows;

  const out: Table[] = tables.map((t) => {
    const name = String(t.name);
    const mine = <T extends { tid: unknown }>(rows: T[]) => rows.filter((r) => String(r.tid) === String(t.id));
    const columns: Column[] = mine(cols).map((c) => ({
      name: String(c.name),
      type: typeName(String(c.type), Number(c.len), Number(c.prec), Number(c.scale)),
      nullable: !!c.nullable,
      default: c.computed
        ? `computed as ${str(c.cdef)}${c.persisted ? " persisted" : ""}`
        : c.ident
          ? `identity(${str(c.seed) ?? 1},${str(c.inc) ?? 1})`
          : str(c.def),
    }));
    const group = (rows: any[]) => {
      const m = new Map<string, any[]>();
      for (const r of rows) m.set(String(r.name), [...(m.get(String(r.name)) ?? []), r]);
      return [...m.entries()];
    };
    const k = mine(keys);
    const ix = group(mine(idx)).map(([n, rs]) => {
      const keyCols = rs.filter((r) => !r.incl).map((r) => `${qb(String(r.col))}${r.descending ? " DESC" : ""}`);
      const incl = rs.filter((r) => r.incl).map((r) => qb(String(r.col)));
      const r0 = rs[0];
      return {
        name: n,
        def: `CREATE ${r0.uq ? "UNIQUE " : ""}${r0.kind === "CLUSTERED" ? "CLUSTERED" : "NONCLUSTERED"} INDEX ${qb(n)} ON ${qb(name)} (${keyCols.join(", ")})${incl.length ? ` INCLUDE (${incl.join(", ")})` : ""}${r0.filt ? ` WHERE ${r0.filt}` : ""}`,
      };
    });
    return {
      name,
      columns,
      primaryKey: k.filter((r) => String(r.type).trim() === "PK").map((r) => String(r.col)),
      uniques: group(k.filter((r) => String(r.type).trim() === "UQ")).map(([n, rs]) => ({ name: n, columns: rs.map((r) => String(r.col)) })),
      foreignKeys: group(mine(fks)).map(([n, rs]) => ({
        name: n,
        columns: rs.map((r) => String(r.col)),
        refTable: String(rs[0].rt),
        refColumns: rs.map((r) => String(r.rc)),
        onDelete: String(rs[0].del ?? "NO_ACTION").replace(/_/g, " "),
      })),
      indexes: ix,
    };
  });
  return { version: 1, dialect: "mssql", schema, enums: [], sequences: [], tables: out };
}

/** 스냅샷 → 빈 SQL Server DB 에 같은 구조를 만드는 SQL. 유니크·인덱스·외래 키는 데이터를 넣은 뒤 */
export function toDDLMssql(s: SchemaSnapshot): { before: string[]; after: string[] } {
  const before: string[] = [];
  const after: string[] = [];
  for (const t of s.tables) {
    const lines = t.columns.map((c) => {
      const d = c.default;
      const comp = d?.match(/^computed as (.*?)( persisted)?$/s);
      if (comp) return `  ${qb(c.name)} AS ${comp[1]}${comp[2] ? " PERSISTED" : ""}`;
      const ident = d?.match(/^identity\((-?\d+),(-?\d+)\)$/);
      return `  ${qb(c.name)} ${c.type}${ident ? ` IDENTITY(${ident[1]},${ident[2]})` : ""}${c.nullable ? " NULL" : " NOT NULL"}${d && !ident ? ` DEFAULT ${d}` : ""}`;
    });
    // 다른 클러스터 인덱스가 있으면 기본 키는 비클러스터
    const clustered = t.indexes.some((i) => /^CREATE (UNIQUE )?CLUSTERED /.test(i.def));
    if (t.primaryKey.length) lines.push(`  PRIMARY KEY ${clustered ? "NONCLUSTERED " : ""}(${t.primaryKey.map(qb).join(", ")})`);
    before.push(`CREATE TABLE ${qb(t.name)} (\n${lines.join(",\n")}\n)`);
  }
  for (const t of s.tables) {
    for (const u of t.uniques) after.push(`ALTER TABLE ${qb(t.name)} ADD CONSTRAINT ${qb(u.name)} UNIQUE (${u.columns.map(qb).join(", ")})`);
    for (const i of t.indexes) after.push(i.def);
  }
  for (const t of s.tables) {
    for (const f of t.foreignKeys) {
      after.push(
        `ALTER TABLE ${qb(t.name)} ADD CONSTRAINT ${qb(f.name)} FOREIGN KEY (${f.columns.map(qb).join(", ")}) REFERENCES ${qb(f.refTable)} (${f.refColumns.map(qb).join(", ")}) ON DELETE ${f.onDelete}`,
      );
    }
  }
  return { before, after };
}

/** 칸 하나를 글로 읽는 식 (언어·날짜 설정과 상관없이 다시 넣을 수 있는 모양) */
function readExpr(c: Column): string {
  const col = qb(c.name);
  const t = c.type.toLowerCase();
  if (BINARY.test(t)) return `CONVERT(varchar(max), CAST(${col} AS varbinary(max)), 2)`;
  if (/^(datetime|smalldatetime|datetime2|date|time)\b/.test(t)) return `CONVERT(nvarchar(50), ${col}, 126)`;
  if (/^(float|real)\b/.test(t)) return `CONVERT(nvarchar(50), ${col}, 3)`;
  if (/^(money|smallmoney)\b/.test(t)) return `CONVERT(nvarchar(50), ${col}, 2)`;
  return `CAST(${col} AS nvarchar(max))`;
}

export async function* dumpMssql(sql: Sql, opts: DumpOptions = {}): AsyncGenerator<string, DumpReport> {
  const rules = opts.rules ?? {};
  const masker = new Masker(opts.salt ?? randomBytes(16).toString("hex"));
  const batch = opts.batch ?? 500;
  const snap = await readSchemaMssql(sql, opts.schema);
  const ddl = toDDLMssql(snap);
  const report: DumpReport = { tables: [], snapshot: snap };

  yield `-- Control Plane 마스킹 덤프 (${new Date().toISOString()})\n${MSSQL_DIALECT_LINE}\n-- 개인정보로 보이는 칸은 가렸습니다. 운영 데이터를 넣지 마세요.`;
  for (const s of ddl.before) yield SEP + s;

  for (const t of snap.tables) {
    const data = t.columns.filter((c) => !c.default?.startsWith("computed as ") && !NOT_INSERTABLE.test(c.type));
    const strategies = data.map((c) => ({ c, s: pickStrategy(rules, t.name, c.name, c.type), bin: BINARY.test(c.type) }));
    const entry = { name: t.name, rows: 0, masked: strategies.filter((x) => x.s !== "keep").map((x) => ({ column: x.c.name, strategy: x.s })) };
    report.tables.push(entry);
    if (opts.skipData?.includes(t.name) || !data.length) continue;
    const identity = data.some((c) => c.default?.startsWith("identity("));
    const select = data.map((c, i) => `${readExpr(c)} AS c${i}`).join(", ");
    const order = t.primaryKey.length ? t.primaryKey.map(qb).join(", ") : "(SELECT NULL)";
    const colList = data.map((c) => qb(c.name)).join(", ");
    for (let offset = 0; ; offset += batch) {
      const limit = opts.maxRows ? Math.min(batch, opts.maxRows - offset) : batch;
      if (limit <= 0) break;
      const r = await sql.query(`SELECT ${select} FROM ${qb(snap.schema)}.${qb(t.name)} ORDER BY ${order} OFFSET ${offset} ROWS FETCH NEXT ${limit} ROWS ONLY`);
      if (!r.rows.length) break;
      const values = r.rows.map(
        (row) =>
          `(${strategies
            .map(({ c, s, bin }, i) => {
              const v = str(row[`c${i}`]);
              if (bin && s === "keep") return v === null ? "NULL" : `0x${v}`;
              const m = masker.mask(s, v, c.nullable);
              // 가린 이진 값: 가짜 글의 해시를 칸의 형으로 (binary(n) 은 잘리거나 채워짐). 공간·계층 형은 비운다
              if (bin) return m === null || !/^(binary|varbinary|image)\b/i.test(c.type) ? "NULL" : `CAST(HASHBYTES('SHA2_256', ${lit(m)}) AS ${/^image/i.test(c.type) ? "varbinary(max)" : c.type})`;
              return lit(m);
            })
            .join(", ")})`,
      );
      const insert = `INSERT INTO ${qb(t.name)} (${colList}) VALUES\n${values.join(",\n")}`;
      // 자동 번호 칸도 원래 값으로 넣는다 (한 묶음 안에서 켜고 끈다)
      yield SEP + (identity ? `SET IDENTITY_INSERT ${qb(t.name)} ON;\n${insert};\nSET IDENTITY_INSERT ${qb(t.name)} OFF;` : insert);
      entry.rows += r.rows.length;
      opts.onProgress?.(t.name, entry.rows);
      if (r.rows.length < limit) break;
    }
  }
  for (const s of ddl.after) yield SEP + s;
  yield "\n";
  return report;
}

/** 덤프를 SQL Server 사본 DB 에 넣는다. 한 트랜잭션으로: 중간에 실패하면 아무것도 바뀌지 않는다 */
export async function restoreMssql(sql: Sql, text: string, opts: { clean?: boolean } = {}) {
  const statements = text
    .split(SEP)
    .map((s) => s.trim())
    .filter((s) => s && !/^(--[^\n]*\n?)+$/.test(s));
  const schema = str((await sql.query("SELECT SCHEMA_NAME() AS s")).rows[0]?.s) ?? "dbo";
  const existing = (
    await sql.query("SELECT t.name FROM sys.tables t JOIN sys.schemas s ON s.schema_id = t.schema_id WHERE s.name = @p0 AND t.is_ms_shipped = 0", [schema])
  ).rows.map((r) => String(r.name));
  if (existing.length && !opts.clean) throw new Error(`사본 DB 에 표가 ${existing.length}개 있습니다. 비우고 넣으려면 --clean 을 주세요`);
  const conn = sql as Partial<MssqlConn>;
  if (!conn.transaction) throw new Error("SQL Server 연결이 아닙니다");
  await conn.transaction(async () => {
    if (opts.clean && existing.length) {
      const fks = (
        await sql.query(
          "SELECT OBJECT_NAME(fk.parent_object_id) AS t, fk.name FROM sys.foreign_keys fk JOIN sys.schemas s ON s.schema_id = fk.schema_id WHERE s.name = @p0",
          [schema],
        )
      ).rows;
      for (const f of fks) await sql.query(`ALTER TABLE ${qb(schema)}.${qb(String(f.t))} DROP CONSTRAINT ${qb(String(f.name))}`);
      await sql.query(`DROP TABLE ${existing.map((t) => `${qb(schema)}.${qb(t)}`).join(", ")}`);
    }
    for (const s of statements) await sql.query(s);
  });
  return { statements: statements.length };
}
