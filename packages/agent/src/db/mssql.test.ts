/**
 * SQL Server 판 (실제 서버). 이 PC 의 Docker 에 mcr.microsoft.com/mssql/server 이미지가 있으면 빈 컨테이너를 따로 띄워 쓰고 지운다.
 * 이미지는 내려받지 않는다 (없으면 건너뜀). CP_MSSQL_URL 로 이미 떠 있는 시험용 서버(master 접속 주소)를 줄 수도 있다.
 */
import { spawnSync } from "node:child_process";
import { randomBytes } from "node:crypto";
import { createServer } from "node:net";
import { afterAll, beforeAll, describe, expect, it } from "vitest";
import { connect, dumpToString, readSchema, restore, toDDL } from "./index.js";

const IMAGE = process.env.CP_MSSQL_IMAGE ?? "mcr.microsoft.com/mssql/server:2022-latest";
const hasImage = () => spawnSync("docker", ["image", "inspect", IMAGE], { stdio: "ignore", windowsHide: true }).status === 0;
const EXTERNAL = process.env.CP_MSSQL_URL;
const RUN = !!EXTERNAL || hasImage();

const freePort = () =>
  new Promise<number>((ok) => {
    const s = createServer().listen(0, "127.0.0.1", () => {
      const p = (s.address() as { port: number }).port;
      s.close(() => ok(p));
    });
  });

describe.skipIf(!RUN)("SQL Server: 구조 읽기 · 마스킹 덤프 · 사본에 넣기 (실제 서버)", { timeout: 180_000 }, () => {
  let container: string | null = null;
  let root: string;
  const url = (db: string) => `${root.replace(/\/[^/]*$/, "")}/${db}`;

  beforeAll(async () => {
    if (EXTERNAL) root = EXTERNAL;
    else {
      // 시험마다 새로 만드는 sa 비밀번호 (복잡도 규칙에 맞게)
      const pw = `Cp-${randomBytes(9).toString("hex")}a1!`;
      const port = await freePort();
      container = `cp-mssql-test-${randomBytes(4).toString("hex")}`;
      const run = spawnSync(
        "docker",
        ["run", "-d", "--rm", "--name", container, "-e", "ACCEPT_EULA=Y", "-e", "MSSQL_PID=Developer", "-e", `MSSQL_SA_PASSWORD=${pw}`, "-p", `127.0.0.1:${port}:1433`, IMAGE],
        { encoding: "utf8", windowsHide: true },
      );
      if (run.status !== 0) throw new Error(`SQL Server 컨테이너를 띄우지 못했습니다: ${run.stderr}`);
      root = `mssql://sa:${encodeURIComponent(pw)}@127.0.0.1:${port}/master`;
    }
    for (let i = 0; ; i++) {
      try {
        const c = await connect(root);
        await c.query("IF DB_ID('cp_shop') IS NOT NULL DROP DATABASE cp_shop; CREATE DATABASE cp_shop;");
        await c.query("IF DB_ID('cp_copy') IS NOT NULL DROP DATABASE cp_copy; CREATE DATABASE cp_copy;");
        await c.close();
        break;
      } catch (e) {
        if (i > 120) throw e;
        await new Promise((r) => setTimeout(r, 1000));
      }
    }
    const db = await connect(url("cp_shop"));
    for (const s of [
      `CREATE TABLE users (
         id INT IDENTITY(1,1) PRIMARY KEY,
         email NVARCHAR(200) NOT NULL CONSTRAINT users_email_key UNIQUE,
         name NVARCHAR(50) NOT NULL,
         phone VARCHAR(20) NULL,
         password_hash VARBINARY(32) NULL,
         status VARCHAR(10) NOT NULL DEFAULT 'active',
         shout AS (name + N'!'),
         score FLOAT NULL,
         balance MONEY NULL,
         created_at DATETIME2(3) NOT NULL DEFAULT SYSUTCDATETIME(),
         legacy_at DATETIME NULL,
         rv ROWVERSION
       )`,
      `CREATE TABLE orders (
         id BIGINT IDENTITY(100,5) NOT NULL,
         user_id INT NOT NULL,
         note NVARCHAR(MAX) NULL,
         amount DECIMAL(10,2) NOT NULL DEFAULT 0,
         CONSTRAINT orders_pk PRIMARY KEY NONCLUSTERED (id),
         CONSTRAINT orders_user_fk FOREIGN KEY (user_id) REFERENCES users (id) ON DELETE CASCADE
       )`,
      "CREATE CLUSTERED INDEX orders_user ON orders (user_id, amount DESC)",
      "CREATE INDEX orders_amount ON orders (amount) INCLUDE (note) WHERE amount > 0",
      `INSERT INTO users (email, name, phone, password_hash, status, score, balance, created_at, legacy_at) VALUES
         (N'kim@real.co.kr', N'김진짜', '010-1234-5678', 0xDEADBEEF, 'active', 0.30000000000000004, 12.3456, '2024-02-29T23:59:58.123', '2024-01-02T03:04:05.997'),
         (N'lee@real.co.kr', N'O''Brien', NULL, NULL, 'blocked', NULL, NULL, '2024-03-01T00:00:00', NULL)`,
      "INSERT INTO orders (user_id, note, amount) VALUES (1, N'첫 주문', 12.50), (1, NULL, 3.00), (2, N'반품 문의 010-9999-8888', 7.25)",
    ])
      await db.query(s);
    await db.close();
  }, 180_000);

  afterAll(() => {
    if (container) spawnSync("docker", ["rm", "-f", container], { stdio: "ignore", windowsHide: true });
  });

  it("구조를 Postgres 판과 같은 모양으로 읽는다 (PK·유니크·외래 키·인덱스·계산 칸·IDENTITY)", async () => {
    const db = await connect(url("cp_shop"));
    try {
      const s = await readSchema(db);
      expect(s).toMatchObject({ dialect: "mssql", schema: "dbo", enums: [], sequences: [] });
      const users = s.tables.find((t) => t.name === "users")!;
      const orders = s.tables.find((t) => t.name === "orders")!;
      expect(users.primaryKey).toEqual(["id"]);
      expect(users.uniques).toEqual([{ name: "users_email_key", columns: ["email"] }]);
      expect(users.columns.find((c) => c.name === "id")).toMatchObject({ type: "int", default: "identity(1,1)", nullable: false });
      expect(users.columns.find((c) => c.name === "email")!.type).toBe("nvarchar(200)");
      expect(users.columns.find((c) => c.name === "status")!.default).toBe("('active')");
      expect(users.columns.find((c) => c.name === "shout")!.default).toBe("computed as ([name]+N'!')");
      expect(users.columns.find((c) => c.name === "created_at")).toMatchObject({ type: "datetime2(3)", default: "(sysutcdatetime())" });
      expect(orders.columns.find((c) => c.name === "id")!.default).toBe("identity(100,5)");
      expect(orders.columns.find((c) => c.name === "note")!.type).toBe("nvarchar(max)");
      expect(orders.foreignKeys).toEqual([{ name: "orders_user_fk", columns: ["user_id"], refTable: "users", refColumns: ["id"], onDelete: "CASCADE" }]);
      expect(orders.indexes.map((i) => i.def)).toEqual([
        "CREATE NONCLUSTERED INDEX [orders_amount] ON [orders] ([amount]) INCLUDE ([note]) WHERE ([amount]>(0))",
        "CREATE CLUSTERED INDEX [orders_user] ON [orders] ([user_id], [amount] DESC)",
      ]);
      expect(toDDL(s).before.find((x) => x.startsWith("CREATE TABLE [orders]"))).toContain("PRIMARY KEY NONCLUSTERED ([id])");
    } finally {
      await db.close();
    }
  });

  it("가린 덤프를 빈 사본에 넣으면 같은 구조·행 수가 되고, 외래 키·IDENTITY·실수·money·날짜·계산 칸이 살아 있다", async () => {
    const src = await connect(url("cp_shop"));
    const { text, report } = await dumpToString(src);
    const before = await readSchema(src);
    await src.close();
    expect(text).toContain("-- dialect: mssql");
    expect(text).not.toContain("kim@real.co.kr");
    expect(text).not.toContain("010-9999-8888");
    expect(text).not.toContain("김진짜");
    expect(report.tables.find((t) => t.name === "users")!.masked.map((m) => m.column)).toEqual(expect.arrayContaining(["email", "name", "phone", "password_hash"]));

    const dst = await connect(url("cp_copy"));
    try {
      await restore(dst, text);
      const after = await readSchema(dst);
      expect(after.tables).toEqual(before.tables);
      const one = async (q: string) => (await dst.query(q)).rows[0];
      expect((await one("SELECT COUNT(*) AS n FROM users")).n).toBe(2);
      expect((await one("SELECT COUNT(*) AS n FROM orders")).n).toBe(3);
      // 값: 실수 17자리·money 4자리·날짜(밀리초)가 그대로
      const u = await one("SELECT CONVERT(varchar(30), score, 3) AS score, CONVERT(varchar(30), balance, 2) AS balance, CONVERT(varchar(30), created_at, 126) AS c, CONVERT(varchar(30), legacy_at, 126) AS l, shout, name FROM users WHERE id = 1");
      expect(u).toMatchObject({ score: "3.0000000000000004e-001", balance: "12.3456", c: "2024-02-29T23:59:58.123", l: "2024-01-02T03:04:05.997" });
      expect(u.shout).toBe(`${u.name}!`);
      // IDENTITY 는 넣은 데이터 다음부터 (100, 105, 110 → 115). 실패한 INSERT 도 번호를 쓰므로 외래 키 확인보다 먼저
      await dst.query("INSERT INTO orders (user_id, amount) VALUES (1, 1)");
      expect(Number((await one("SELECT MAX(id) AS m FROM orders")).m)).toBe(115);
      // 외래 키
      await expect(dst.query("INSERT INTO orders (user_id, amount) VALUES (999, 1)")).rejects.toThrow(/FOREIGN KEY/i);
      await dst.query("INSERT INTO users (email, name) VALUES (N'new@x.test', N'새사람')");
      expect((await one("SELECT MAX(id) AS m FROM users")).m).toBe(3);
    } finally {
      await dst.close();
    }
  });

  it("이진 값은 keep 규칙이면 바이트 그대로, 사본에 표가 있으면 --clean 을 요구한다", async () => {
    const src = await connect(url("cp_shop"));
    const { text } = await dumpToString(src, { rules: { "users.password_hash": "keep", "users.name": "keep" } });
    await src.close();
    const dst = await connect(url("cp_copy"));
    try {
      await expect(restore(dst, text)).rejects.toThrow("--clean");
      await restore(dst, text, { clean: true });
      const r = (await dst.query("SELECT CONVERT(varchar(20), password_hash, 2) AS h, name FROM users ORDER BY id")).rows;
      expect(r.map((x) => [x.h, x.name])).toEqual([["DEADBEEF", "김진짜"], [null, "O'Brien"]]);
    } finally {
      await dst.close();
    }
  });

  it("넣다가 실패하면 사본은 그대로. 다른 DB 덤프는 받지 않는다", async () => {
    const src = await connect(url("cp_shop"));
    const { text } = await dumpToString(src);
    await src.close();
    const dst = await connect(url("cp_copy"));
    try {
      const n = (await dst.query("SELECT COUNT(*) AS n FROM users")).rows[0].n;
      await expect(restore(dst, `${text}\n-- @@\nINSERT INTO nowhere VALUES (1)`, { clean: true })).rejects.toThrow(/nowhere/);
      expect((await dst.query("SELECT COUNT(*) AS n FROM users")).rows[0].n).toBe(n);
      expect((await dst.query("SELECT @@TRANCOUNT AS t")).rows[0].t).toBe(0);
      await expect(restore(dst, "-- Control Plane 마스킹 덤프\nSET client_encoding = 'UTF8'\n-- @@\nCREATE TABLE x (id int)")).rejects.toThrow("Postgres 덤프는");
    } finally {
      await dst.close();
    }
  });
});
