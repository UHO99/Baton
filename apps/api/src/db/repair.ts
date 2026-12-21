/**
 * 개발용 내장 DB(PGlite) 마이그레이션 고치기.
 * 마이그레이션 파일을 다시 만들었거나 순서가 바뀌어 "이미 있습니다(already exists)" 로 서버가 못 뜰 때 쓴다.
 * - 먼저 DB 폴더를 통째로 옆에 복사해 둔다 (되돌릴 수 있게).
 * - 아직 적용 기록이 없는 마이그레이션을 문장 하나씩 실행하고, 이미 있는 표·칸·색인 같은 것만 건너뛴다.
 * - 다른 오류가 하나라도 나면 전부 되돌리고(트랜잭션) 무엇이 막혔는지 알려 준다. 표·데이터는 지우지 않는다.
 * 운영 Postgres 에는 쓰지 않는다 (그쪽은 사람이 SQL 을 검토한 뒤 직접 적용).
 */
import { cpSync, existsSync, readFileSync } from "node:fs";
import { readMigrationFiles } from "drizzle-orm/migrator";
import { MIGRATIONS_DIR } from "./client.js";

/** "이미 있음" 종류의 Postgres 오류 코드: 표, 칸, 개체(제약·형), 스키마, 함수, 색인 이름 */
const ALREADY = new Set(["42P07", "42701", "42710", "42P06", "42723", "42P16"]);

export interface RepairResult {
  backup: string | null;
  applied: { tag: string; skipped: string[] }[];
}

export class RepairFailed extends Error {}

const firstLine = (stmt: string) => stmt.trim().split("\n")[0]!.slice(0, 120);

export async function repairPglite(dir: string, opts: { backup?: boolean; now?: Date } = {}): Promise<RepairResult> {
  if (!existsSync(dir)) throw new RepairFailed(`DB 폴더가 없습니다: ${dir}`);
  let backup: string | null = null;
  if (opts.backup !== false) {
    const stamp = (opts.now ?? new Date()).toISOString().replace(/[-:]/g, "").replace(/\..*$/, "").replace("T", "-");
    backup = `${dir}-backup-${stamp}`;
    cpSync(dir, backup, { recursive: true });
  }
  const { PGlite } = await import("@electric-sql/pglite");
  const db = new PGlite(dir);
  try {
    await db.exec(`CREATE SCHEMA IF NOT EXISTS drizzle; CREATE TABLE IF NOT EXISTS drizzle.__drizzle_migrations (id SERIAL PRIMARY KEY, hash text NOT NULL, created_at bigint)`);
    const done = await db.query<{ hash: string; created_at: string }>("select hash, created_at from drizzle.__drizzle_migrations");
    const doneAt = new Set(done.rows.map((r) => Number(r.created_at)));
    const doneHash = new Set(done.rows.map((r) => r.hash));
    const last = Math.max(0, ...doneAt);
    const files = readMigrationFiles({ migrationsFolder: MIGRATIONS_DIR });
    const tags = journalTags();
    // drizzle 은 마지막 기록보다 늦은 것만 실행한다. 그 앞에서 기록이 빠진 것도 (같은 내용이 아니면) 맞춘다
    const pending = files.filter((m) => m.folderMillis > last || (!doneAt.has(m.folderMillis) && !doneHash.has(m.hash)));
    const applied: RepairResult["applied"] = [];
    await db.transaction(async (tx) => {
      for (const m of pending) {
        const skipped: string[] = [];
        for (const stmt of m.sql) {
          if (!stmt.trim()) continue;
          await tx.exec("SAVEPOINT repair_stmt");
          try {
            await tx.exec(stmt);
            await tx.exec("RELEASE SAVEPOINT repair_stmt");
          } catch (e) {
            await tx.exec("ROLLBACK TO SAVEPOINT repair_stmt");
            const code = (e as { code?: string }).code ?? "";
            if (!ALREADY.has(code)) {
              throw new RepairFailed(`${tags.get(m.folderMillis) ?? m.folderMillis} 를 고치지 못했습니다: ${(e as Error).message} (${firstLine(stmt)})`);
            }
            skipped.push(firstLine(stmt));
          }
        }
        // 마지막 기록보다 앞선 빠진 마이그레이션은 drizzle 이 다시 보지 않으므로 기록만 맞춘다
        await tx.query("insert into drizzle.__drizzle_migrations (hash, created_at) values ($1, $2)", [m.hash, m.folderMillis]);
        applied.push({ tag: tags.get(m.folderMillis) ?? String(m.folderMillis), skipped });
      }
    });
    return { backup, applied };
  } finally {
    await db.close();
  }
}

function journalTags(): Map<number, string> {
  try {
    const j = JSON.parse(readFileSync(`${MIGRATIONS_DIR}/meta/_journal.json`, "utf8")) as { entries: { when: number; tag: string }[] };
    return new Map(j.entries.map((e) => [e.when, e.tag]));
  } catch {
    return new Map();
  }
}
