/** postgres:// · mysql:// · mssql:// · sqlite: 주소로 연결. 사본(복원 대상)은 이 PC의 DB만 허용해 실수로 남의 DB를 지우지 않게 한다 */
import pg from "pg";
import type { Sql } from "./schema.js";
import { connectMssql, isMssqlUrl } from "./mssql.js";
import { connectSqlite, isSqliteUrl } from "./sqlite.js";

export function isLocalUrl(url: string): boolean {
  // SQLite 는 이 PC 의 파일
  if (isSqliteUrl(url)) return true;
  try {
    const h = new URL(url).hostname;
    return h === "localhost" || h === "127.0.0.1" || h === "::1" || h === "[::1]" || h === "host.docker.internal";
  } catch {
    return false;
  }
}

/** readOnly: 원본을 읽을 때 (SQLite 는 파일을 읽기 전용으로 열고, 없는 파일을 새로 만들지 않는다) */
export async function connect(url: string, opts: { readOnly?: boolean } = {}): Promise<Sql & { close(): Promise<void> }> {
  if (isSqliteUrl(url)) return connectSqlite(url, opts);
  if (isMssqlUrl(url)) return connectMssql(url);
  if (/^(mysql|mariadb):\/\//.test(url)) {
    const mysql = await import("mysql2/promise");
    const c = await mysql.createConnection({ uri: url.replace(/^mariadb:/, "mysql:"), dateStrings: true, supportBigNumbers: true, bigNumberStrings: true });
    return {
      dialect: "mysql",
      query: async (t, p) => {
        const [rows] = await c.query(t, p as unknown[]);
        return { rows: Array.isArray(rows) ? (rows as any[]) : [] };
      },
      close: () => c.end(),
    };
  }
  if (!/^postgres(ql)?:\/\//.test(url)) throw new Error("postgres:// · mysql:// · mssql://사용자:비밀번호@호스트:포트/DB, 또는 sqlite:파일경로 형식의 주소가 필요합니다");
  const c = new pg.Client({ connectionString: url, application_name: "control-plane-agent" });
  await c.connect();
  return { query: (t, p) => c.query(t, p as unknown[]), close: () => c.end() };
}
