/** 팀 서버(Postgres)가 시작할 때 쓰는 «적용 안 된 마이그레이션 수» (docs/specs/team-server.md §4.7) */
import { PGlite } from "@electric-sql/pglite";
import { drizzle } from "drizzle-orm/pglite";
import { expect, it } from "vitest";
import { createDb, type Db, pendingMigrations } from "./client.js";
import * as schema from "./schema.js";

it("마이그레이션을 다 적용한 DB 는 0, 빈 DB 는 전부 빠졌다고 센다", async () => {
  const full = await createDb("pglite:memory");
  const a = await pendingMigrations(full.db);
  expect(a.needed).toBeGreaterThan(20);
  expect(a.applied).toBe(a.needed);
  await full.close();

  const raw = new PGlite();
  const empty = drizzle(raw, { schema }) as unknown as Db;
  expect(await pendingMigrations(empty)).toEqual({ applied: 0, needed: a.needed });
  await raw.close();
});
