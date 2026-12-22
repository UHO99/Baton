import { mkdirSync, readFileSync } from "node:fs";
import { join } from "node:path";
import { dirname, resolve } from "node:path";
import { fileURLToPath } from "node:url";
import { sql } from "drizzle-orm";
import type { PgDatabase, PgQueryResultHKT } from "drizzle-orm/pg-core";
import { drizzle } from "drizzle-orm/node-postgres";
import pg from "pg";
import * as schema from "./schema.js";

/** node-postgres(운영)와 PGlite(내장)를 모두 받을 수 있는 공통 타입 */
export type Db = PgDatabase<PgQueryResultHKT, typeof schema>;

/** 마이그레이션 폴더. 서버 묶음(bundle)은 CP_MIGRATIONS_DIR 로 묶음 안의 폴더를 알려 준다 */
export const MIGRATIONS_DIR = process.env.CP_MIGRATIONS_DIR || fileURLToPath(new URL("../../drizzle", import.meta.url));

/**
 * DATABASE_URL 형식
 * - postgres://...      : 일반 PostgreSQL (docker compose 등). 마이그레이션은 pnpm db:migrate로 별도 실행
 * - pglite:memory       : 메모리 내장 DB. Docker 없이 E2E·데모용. 시작할 때 자동 마이그레이션
 * - pglite:./.data/pg   : 파일에 저장되는 내장 DB. Docker 없이 개발할 때
 */
export async function createDb(url: string): Promise<{ db: Db; close: () => Promise<void> }> {
  if (url.startsWith("pglite:")) {
    const { PGlite } = await import("@electric-sql/pglite");
    const { drizzle: drizzlePglite } = await import("drizzle-orm/pglite");
    const { migrate } = await import("drizzle-orm/pglite/migrator");
    const target = url.slice("pglite:".length);
    // PGlite는 상위 폴더가 없으면 시작하지 못하므로 먼저 만든다. (첫 실행 시 .data가 없음)
    if (target !== "memory") mkdirSync(dirname(resolve(target)), { recursive: true });
    const client = target === "memory" ? new PGlite() : new PGlite(target);
    const d = drizzlePglite(client, { schema });
    await migrate(d, { migrationsFolder: MIGRATIONS_DIR });
    return { db: d as unknown as Db, close: () => client.close() };
  }
  const pool = new pg.Pool({ connectionString: url });
  const db = drizzle(pool, { schema }) as unknown as Db;
  return { db, close: () => pool.end() };
}

/**
 * 적용 안 된 마이그레이션 수 (Postgres 는 자동 적용하지 않으므로, 팀 서버가 시작할 때 알려 주려고).
 * 필요 = 마이그레이션 폴더의 기록(meta/_journal.json), 적용 = drizzle.__drizzle_migrations 의 줄 수 (표가 없으면 0)
 */
export async function pendingMigrations(db: Db, dir = MIGRATIONS_DIR): Promise<{ applied: number; needed: number }> {
  const needed = (JSON.parse(readFileSync(join(dir, "meta", "_journal.json"), "utf8")) as { entries: unknown[] }).entries.length;
  const applied = await db
    .execute(sql`select count(*)::int as n from drizzle.__drizzle_migrations`)
    .then((r) => Number((r as unknown as { rows: { n: number }[] }).rows[0]?.n ?? 0))
    .catch(() => 0);
  return { applied, needed };
}
