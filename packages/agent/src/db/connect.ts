/** postgres:// 또는 mysql:// 주소로 연결. 사본(복원 대상)은 이 PC의 DB만 허용해 실수로 남의 DB를 지우지 않게 한다 */
import pg from "pg";
import type { Sql } from "./schema.js";

export function isLocalUrl(url: string): boolean {
  try {
    const h = new URL(url).hostname;
    return h === "localhost" || h === "127.0.0.1" || h === "::1" || h === "[::1]" || h === "host.docker.internal";
  } catch {
    return false;
  }
}

export async function connect(url: string): Promise<Sql & { close(): Promise<void> }> {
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
  if (!/^postgres(ql)?:\/\//.test(url)) throw new Error("postgres:// 또는 mysql://사용자:비밀번호@호스트:포트/DB 형식의 주소가 필요합니다");
  const c = new pg.Client({ connectionString: url, application_name: "control-plane-agent" });
  await c.connect();
  return { query: (t, p) => c.query(t, p as unknown[]), close: () => c.end() };
}
