/**
 * 제출물의 스키마 변경 미리 보기 (9단계 ERD 제출물 연동).
 * 최신 dev 구조(데이터 없음)를 빈 내장 DB(PGlite)에 만들고, 제출에 든 마이그레이션 SQL을 실행한 뒤 구조를 다시 읽는다.
 * 실제 DB에는 아무것도 하지 않는다. 내장 DB는 이 계산 동안만 메모리에 있고 버린다.
 */
import { PGlite } from "@electric-sql/pglite";
import { readSchema, type SchemaSnapshot, type Sql, toDDL } from "@cp/agent/db";

/** 마이그레이션으로 볼 파일: .sql (Prisma·Drizzle·Flyway·Rails 등 흔한 폴더 이름이 아니어도 .sql이면 본다) */
export const isMigration = (path: string) => /\.sql$/i.test(path) && !/(^|\/)(seed|seeds|fixtures?|test|tests|__tests__)(\/|$)/i.test(path);

/** diff에서 새 파일 내용(추가된 줄)을 꺼낸다. 수정된 파일은 추가된 줄만 (흔히 마이그레이션은 새 파일이다) */
export function addedSql(patch: string): string {
  const out: string[] = [];
  for (const line of patch.split("\n")) {
    if (line.startsWith("+++") || line.startsWith("---")) continue;
    if (line.startsWith("+")) out.push(line.slice(1));
  }
  return out.join("\n");
}

export interface PreviewResult {
  after: SchemaSnapshot;
  files: { path: string; action: string; partial: boolean }[];
}

export class PreviewError extends Error {
  constructor(
    message: string,
    readonly file?: string,
  ) {
    super(message);
  }
}

const MAX_SQL = 300_000;

export async function previewMigrations(base: SchemaSnapshot, files: { path: string; action: string; patch: string }[]): Promise<PreviewResult> {
  const migs = files.filter((f) => isMigration(f.path) && f.action !== "delete").sort((a, b) => a.path.localeCompare(b.path));
  if (base.dialect && base.dialect !== "postgres") {
    throw new PreviewError(`${{ mysql: "MySQL", sqlite: "SQLite", mssql: "SQL Server" }[base.dialect]} 마이그레이션은 아직 미리 보지 못합니다 (Postgres 만). 리뷰에서 SQL 을 직접 확인하세요`);
  }
  const total = migs.reduce((n, f) => n + f.patch.length, 0);
  if (total > MAX_SQL) throw new PreviewError("마이그레이션이 너무 커서 미리 볼 수 없습니다 (300KB까지)");
  const db = new PGlite();
  const sql: Sql = { query: (t, p) => db.query(t, p as unknown[]) as Promise<{ rows: any[] }> };
  try {
    await db.exec("SET statement_timeout = '5s'");
    const schema = base.schema || "public";
    if (schema !== "public") await db.exec(`CREATE SCHEMA IF NOT EXISTS "${schema.replace(/"/g, '""')}"`);
    await db.exec(`SET search_path TO "${schema.replace(/"/g, '""')}"`);
    const ddl = toDDL(base);
    for (const s of [...ddl.before, ...ddl.after]) await db.exec(s);
    for (const f of migs) {
      // Drizzle의 "--> statement-breakpoint" 같은 표시는 주석이라 그대로 실행해도 된다
      const text = addedSql(f.patch);
      if (!text.trim()) continue;
      try {
        await db.exec(text);
      } catch (e) {
        throw new PreviewError(`${f.path}: ${(e as Error).message}`, f.path);
      }
    }
    return { after: await readSchema(sql, schema), files: migs.map((f) => ({ path: f.path, action: f.action, partial: f.action === "modify" })) };
  } finally {
    await db.close().catch(() => undefined);
  }
}
