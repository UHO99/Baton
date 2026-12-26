/**
 * MySQL 판 (실제 mysqld). 이 PC 의 MySQL 서버와 상관없이, 임시 폴더에 빈 서버를 따로 띄워 쓰고 지운다.
 * mysqld 가 없으면 건너뛴다 (CP_MYSQLD 로 경로를 줄 수 있다).
 * CI(GitHub Actions 등)에서는 CP_MYSQLD 를 준 때만 돈다: 러너에 깔린 배포판 mysqld 는 AppArmor 가
 * /var/lib/mysql 밖의 데이터 폴더를 막아 임시 폴더 서버가 뜨지 않는다.
 */
import { type ChildProcess, spawn, spawnSync } from "node:child_process";
import { existsSync, mkdtempSync, readdirSync, rmSync } from "node:fs";
import { createServer } from "node:net";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { afterAll, beforeAll, describe, expect, it } from "vitest";
import { connect, dumpToString, readSchema, restore, toDDL } from "./index.js";

function findMysqld(): string | null {
  if (process.env.CP_MYSQLD) return process.env.CP_MYSQLD;
  if (process.platform === "win32") {
    const base = "C:/Program Files/MySQL";
    if (existsSync(base)) {
      for (const d of readdirSync(base).filter((n) => n.startsWith("MySQL Server")).sort().reverse()) {
        const p = join(base, d, "bin", "mysqld.exe");
        if (existsSync(p)) return p;
      }
    }
    return null;
  }
  if (process.env.CI) return null;
  const w = spawnSync("which", ["mysqld"], { encoding: "utf8" });
  return w.status === 0 ? w.stdout.trim() : null;
}

const MYSQLD = findMysqld();
const freePort = () =>
  new Promise<number>((ok) => {
    const s = createServer().listen(0, "127.0.0.1", () => {
      const p = (s.address() as { port: number }).port;
      s.close(() => ok(p));
    });
  });

describe.skipIf(!MYSQLD)("MySQL: 구조 읽기 · 마스킹 덤프 · 사본에 넣기 (실제 mysqld)", { timeout: 120_000 }, () => {
  let dir: string;
  let server: ChildProcess;
  let root: string;
  const url = (db: string) => `${root}/${db}`;

  beforeAll(async () => {
    dir = mkdtempSync(join(tmpdir(), "cp-mysql-"));
    const data = join(dir, "data");
    const init = spawnSync(MYSQLD!, ["--no-defaults", "--initialize-insecure", `--datadir=${data}`], { encoding: "utf8" });
    if (init.status !== 0) throw new Error(`mysqld 초기화 실패: ${init.stderr}`);
    const port = await freePort();
    server = spawn(MYSQLD!, ["--no-defaults", `--datadir=${data}`, `--port=${port}`, "--bind-address=127.0.0.1", "--mysqlx=OFF", "--skip-log-bin", "--console"], { stdio: ["ignore", "ignore", "pipe"], windowsHide: true });
    // 서버가 바로 죽으면 30초를 기다리지 않고 그 까닭(마지막 로그)을 보여 준다
    let log = "";
    server.stderr!.on("data", (b: Buffer) => (log = (log + b.toString()).slice(-2000)));
    let exited: number | null = null;
    server.on("exit", (code) => (exited = code ?? -1));
    root = `mysql://root@127.0.0.1:${port}`;
    for (let i = 0; ; i++) {
      try {
        const c = await connect(`${root}/mysql`);
        await c.query("CREATE DATABASE shop");
        await c.query("CREATE DATABASE copy");
        await c.close();
        break;
      } catch (e) {
        if (exited !== null) throw new Error(`mysqld 가 시작하자마자 끝났습니다 (코드 ${exited}):\n${log}`);
        if (i > 120) throw e;
        await new Promise((r) => setTimeout(r, 250));
      }
    }
    const db = await connect(url("shop"));
    for (const s of [
      `CREATE TABLE users (
         id INT AUTO_INCREMENT PRIMARY KEY,
         email VARCHAR(200) NOT NULL,
         name VARCHAR(50) NOT NULL,
         phone VARCHAR(20) NULL,
         password_hash VARBINARY(32) NULL,
         status ENUM('active','blocked') NOT NULL DEFAULT 'active',
         shout VARCHAR(60) GENERATED ALWAYS AS (CONCAT(name, '!')) VIRTUAL,
         profile JSON NULL,
         created_at DATETIME NOT NULL DEFAULT CURRENT_TIMESTAMP,
         CONSTRAINT users_email_key UNIQUE (email)
       )`,
      `CREATE TABLE orders (
         id BIGINT AUTO_INCREMENT PRIMARY KEY,
         user_id INT NOT NULL,
         note TEXT,
         amount DECIMAL(10,2) NOT NULL DEFAULT 0.00,
         CONSTRAINT orders_user_fk FOREIGN KEY (user_id) REFERENCES users (id) ON DELETE CASCADE
       )`,
      "CREATE INDEX orders_note_amount ON orders (note(20), amount)",
      `INSERT INTO users (email, name, phone, password_hash, status, profile) VALUES
         ('kim@real.co.kr', '김진짜', '010-1234-5678', UNHEX('DEADBEEF'), 'active', '{"memo": "연락처 kim@real.co.kr"}'),
         ('lee@real.co.kr', 'O''Brien\\\\', NULL, NULL, 'blocked', NULL)`,
      "INSERT INTO orders (user_id, note, amount) VALUES (1, '첫 주문', 12.50), (1, NULL, 3.00), (2, '반품 문의 010-9999-8888', 7.25)",
    ])
      await db.query(s);
    await db.close();
  }, 120_000);

  afterAll(async () => {
    // 서버가 파일을 놓을 때까지 기다린 뒤 지운다
    const exited = new Promise((r) => server?.once("exit", r));
    await connect(`${root}/mysql`)
      .then(async (c) => {
        await c.query("SHUTDOWN").catch(() => undefined);
        await c.close().catch(() => undefined);
      })
      .catch(() => server?.kill());
    await Promise.race([exited, new Promise((r) => setTimeout(r, 15_000))]);
    for (let i = 0; i < 20; i++) {
      try {
        rmSync(dir, { recursive: true, force: true });
        break;
      } catch {
        await new Promise((r) => setTimeout(r, 500));
      }
    }
  }, 30_000);

  it("구조를 Postgres 판과 같은 모양으로 읽는다 (PK·유니크·외래 키·인덱스·계산 칸)", async () => {
    const db = await connect(url("shop"));
    try {
      const s = await readSchema(db);
      expect(s).toMatchObject({ dialect: "mysql", schema: "shop", enums: [], sequences: [] });
      const users = s.tables.find((t) => t.name === "users")!;
      const orders = s.tables.find((t) => t.name === "orders")!;
      expect(users.primaryKey).toEqual(["id"]);
      expect(users.uniques).toEqual([{ name: "users_email_key", columns: ["email"] }]);
      expect(users.columns.find((c) => c.name === "id")!.default).toBe("auto_increment");
      expect(users.columns.find((c) => c.name === "status")).toMatchObject({ type: "enum('active','blocked')", default: "'active'", nullable: false });
      expect(users.columns.find((c) => c.name === "shout")!.default).toMatch(/^generated always as \(.*concat.*\) virtual$/i);
      expect(users.columns.find((c) => c.name === "created_at")!.default).toBe("CURRENT_TIMESTAMP");
      expect(orders.foreignKeys).toEqual([{ name: "orders_user_fk", columns: ["user_id"], refTable: "users", refColumns: ["id"], onDelete: "CASCADE" }]);
      expect(orders.indexes.map((i) => i.def)).toEqual(["CREATE INDEX `orders_note_amount` ON `orders` (`note`(20), `amount`)"]);
      expect(toDDL(s).before.find((x) => x.startsWith("CREATE TABLE `users`"))).toContain("`id` int NOT NULL AUTO_INCREMENT");
    } finally {
      await db.close();
    }
  });

  it("가린 덤프를 빈 사본에 넣으면 같은 구조·행 수가 되고, 외래 키·자동 번호·이진 값·계산 칸이 살아 있다", async () => {
    const src = await connect(url("shop"));
    const { text, report } = await dumpToString(src);
    const before = await readSchema(src);
    await src.close();
    expect(text).toContain("-- dialect: mysql");
    expect(text).not.toContain("kim@real.co.kr");
    expect(text).not.toContain("010-9999-8888");
    expect(report.tables.find((t) => t.name === "users")!.masked.map((m) => m.column)).toEqual(expect.arrayContaining(["email", "name", "phone", "password_hash"]));

    const dst = await connect(url("copy"));
    try {
      await restore(dst, text);
      const after = await readSchema(dst);
      expect(after.tables.map((t) => ({ ...t, name: t.name }))).toEqual(before.tables);
      const count = async (t: string) => Number((await dst.query(`SELECT COUNT(*) AS n FROM ${t}`)).rows[0].n);
      expect(await count("users")).toBe(2);
      expect(await count("orders")).toBe(3);
      // 외래 키
      await expect(dst.query("INSERT INTO orders (user_id) VALUES (999)")).rejects.toThrow(/foreign key/i);
      // 자동 번호는 넣은 데이터 다음부터
      await dst.query("INSERT INTO users (email, name) VALUES ('new@x.test', '새사람')");
      expect(Number((await dst.query("SELECT MAX(id) AS m FROM users")).rows[0].m)).toBe(3);
      // 계산 칸은 다시 계산되고, 따옴표·역슬래시가 든 이름도 그대로 넘어온다 (가린 값)
      const rows = (await dst.query("SELECT name, shout, status FROM users ORDER BY id")).rows;
      expect(rows[0].shout).toBe(`${rows[0].name}!`);
      expect(rows[1].status).toBe("blocked");
      // 가리지 않는 이진 칸은 그대로 (규칙으로 keep)
    } finally {
      await dst.close();
    }
  });

  it("이진 값은 keep 규칙이면 바이트 그대로, 사본이 비어 있지 않으면 --clean 을 요구한다", async () => {
    const src = await connect(url("shop"));
    const { text } = await dumpToString(src, { rules: { "users.password_hash": "keep" } });
    await src.close();
    const dst = await connect(url("copy"));
    try {
      await expect(restore(dst, text)).rejects.toThrow("--clean");
      await restore(dst, text, { clean: true });
      expect((await dst.query("SELECT HEX(password_hash) AS h FROM users WHERE id = 1")).rows[0].h).toBe("DEADBEEF");
    } finally {
      await dst.close();
    }
  });

  it("넣다가 실패하면 사본은 그대로 두고 옆 DB 를 지운다. Postgres 덤프는 받지 않는다", async () => {
    const src = await connect(url("shop"));
    const { text } = await dumpToString(src);
    await src.close();
    const dst = await connect(url("copy"));
    try {
      const n = Number((await dst.query("SELECT COUNT(*) AS n FROM users")).rows[0].n);
      await expect(restore(dst, `${text}\n-- @@\nINSERT INTO nowhere VALUES (1)`, { clean: true })).rejects.toThrow(/nowhere/);
      expect(Number((await dst.query("SELECT COUNT(*) AS n FROM users")).rows[0].n)).toBe(n);
      expect((await dst.query("SHOW DATABASES LIKE 'copy__cp_restore'")).rows).toHaveLength(0);
      await expect(restore(dst, "-- Baton 마스킹 덤프\nSET client_encoding = 'UTF8'\n-- @@\nCREATE TABLE x (id int)")).rejects.toThrow("Postgres 덤프는");
    } finally {
      await dst.close();
    }
  });
});
