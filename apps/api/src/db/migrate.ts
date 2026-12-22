import { fileURLToPath } from "node:url";
import { migrate } from "drizzle-orm/node-postgres/migrator";
import { drizzle } from "drizzle-orm/node-postgres";
import pg from "pg";

const url = process.env.DATABASE_URL ?? "postgres://cp:cp@localhost:5432/cp";
const pool = new pg.Pool({ connectionString: url });
await migrate(drizzle(pool), {
  migrationsFolder: process.env.CP_MIGRATIONS_DIR || fileURLToPath(new URL("../../drizzle", import.meta.url)),
});
await pool.end();
console.log("마이그레이션 완료");
