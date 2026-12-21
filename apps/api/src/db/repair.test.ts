import { mkdtempSync, readdirSync, rmSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { PGlite } from "@electric-sql/pglite";
import { afterAll, describe, expect, it } from "vitest";
import { createDb } from "./client.js";
import { repairPglite } from "./repair.js";

const root = mkdtempSync(join(tmpdir(), "cp-repair-"));
afterAll(() => rmSync(root, { recursive: true, force: true }));

/** 마지막 마이그레이션의 기록을 '예전에 만든 판'처럼 바꿔 둔다: 표는 있는데 기록의 시각·해시가 다르다 */
async function breakLast(dir: string) {
  const db = new PGlite(dir);
  const [last] = (await db.query<{ id: number }>("select id from drizzle.__drizzle_migrations order by created_at desc limit 1")).rows;
  await db.query("update drizzle.__drizzle_migrations set created_at = created_at - 1, hash = 'old' where id = $1", [last!.id]);
  await db.close();
}

describe("개발용 내장 DB 고치기", () => {
  it("마이그레이션을 다시 만들어 '이미 있음'으로 못 뜨는 DB 를 백업한 뒤 맞추고, 데이터는 그대로 둔다", async () => {
    const dir = join(root, "pg");
    const first = await createDb(`pglite:${dir}`);
    await first.close();
    // 데이터 한 줄
    let db = new PGlite(dir);
    await db.exec(`INSERT INTO organizations (id, name) VALUES ('00000000-0000-4000-8000-0000000000aa', '남길 조직')`);
    await db.close();
    await breakLast(dir);

    // 고치기 전: 서버가 뜨지 못한다 (마지막 마이그레이션의 칸·표가 이미 있음)
    const err = await createDb(`pglite:${dir}`).then(
      async (x) => (await x.close(), "ok"),
      (e: Error & { cause?: { code?: string } }) => e.cause?.code ?? "?",
    );
    expect(["42701", "42P07"]).toContain(err);

    const r = await repairPglite(dir, { now: new Date("2026-12-21T01:02:03Z") });
    expect(r.backup).toBe(`${dir}-backup-20261221-010203`);
    expect(readdirSync(root)).toContain("pg-backup-20261221-010203");
    expect(r.applied).toHaveLength(1);
    expect(r.applied[0]!.skipped.length).toBeGreaterThan(0);

    // 고친 뒤: 뜨고, 칸과 데이터는 그대로 있다
    const again = await createDb(`pglite:${dir}`);
    await again.close();
    db = new PGlite(dir);
    expect((await db.query("select name from organizations where name = '남길 조직'")).rows).toHaveLength(1);
    expect((await db.query("select 1 from information_schema.columns where table_name = 'submission_files' and column_name = 'mode'")).rows).toHaveLength(1);
    await db.close();

    // 다시 눌러도 할 일이 없다
    expect((await repairPglite(dir, { backup: false })).applied).toEqual([]);
  }, 60_000);

  it("'이미 있음'이 아닌 오류면 아무것도 바꾸지 않고 멈춘다", async () => {
    const dir = join(root, "pg2");
    const first = await createDb(`pglite:${dir}`);
    await first.close();
    const db = new PGlite(dir);
    const [last] = (await db.query<{ id: number }>("select id from drizzle.__drizzle_migrations order by created_at desc limit 1")).rows;
    await db.query("update drizzle.__drizzle_migrations set created_at = created_at - 1, hash = 'old' where id = $1", [last!.id]);
    // 표가 하나도 없다 → 마지막 마이그레이션이 고치거나 가리킬 표가 없어 42P01 (어느 마이그레이션이 마지막이든)
    await db.exec(`DROP SCHEMA public CASCADE; CREATE SCHEMA public;`);
    await db.close();
    await expect(repairPglite(dir, { backup: false })).rejects.toThrow("고치지 못했습니다");
    const check = new PGlite(dir);
    expect((await check.query("select hash from drizzle.__drizzle_migrations where hash = 'old'")).rows).toHaveLength(1);
    await check.close();
  }, 60_000);
});
