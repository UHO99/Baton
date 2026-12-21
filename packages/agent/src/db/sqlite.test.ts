/** SQLite 판 (Node 의 node:sqlite 로 임시 파일을 만들어 실제로 돌린다) */
import { existsSync, mkdtempSync, rmSync, statSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { afterAll, beforeAll, describe, expect, it } from "vitest";
import { diffSchemas } from "./drift.js";
import { connect, dumpToString, isLocalUrl, readSchema, restore, sqliteKey, toDDL } from "./index.js";
import { sqlitePath } from "./sqlite.js";

describe("SQLite: 구조 읽기 · 마스킹 덤프 · 사본에 넣기 (실제 파일)", () => {
  let dir: string;
  const url = (name: string) => `sqlite:${join(dir, name).replace(/\\/g, "/")}`;

  beforeAll(async () => {
    dir = mkdtempSync(join(tmpdir(), "cp-sqlite-"));
    const db = await connect(url("shop.db"));
    for (const s of [
      `CREATE TABLE users (
         id INTEGER PRIMARY KEY AUTOINCREMENT,
         email TEXT NOT NULL UNIQUE,
         name VARCHAR(50) NOT NULL,
         phone TEXT,
         password_hash BLOB,
         status TEXT NOT NULL DEFAULT 'active' CHECK (status IN ('active', 'blocked')),
         shout TEXT GENERATED ALWAYS AS (name || '!') VIRTUAL,
         big INTEGER,
         score REAL,
         created_at TEXT NOT NULL DEFAULT CURRENT_TIMESTAMP
       )`,
      `CREATE TABLE orders (
         id INTEGER PRIMARY KEY,
         user_id INTEGER NOT NULL REFERENCES users ON DELETE CASCADE,
         note,
         amount NUMERIC NOT NULL DEFAULT 0
       )`,
      "CREATE TABLE tags (user_id INTEGER, tag TEXT, PRIMARY KEY (user_id, tag)) WITHOUT ROWID",
      "CREATE INDEX orders_note ON orders (note) WHERE note IS NOT NULL",
      "CREATE INDEX users_lower_email ON users (lower(email))",
      "CREATE VIEW big_orders AS SELECT * FROM orders WHERE amount > 10",
      "CREATE TABLE audit (msg TEXT)",
      "CREATE TRIGGER orders_ai AFTER INSERT ON orders BEGIN INSERT INTO audit VALUES ('order ' || new.id); END",
      "CREATE VIRTUAL TABLE notes_fts USING fts5(body)",
      `INSERT INTO users (email, name, phone, password_hash, status, big, score) VALUES
         ('kim@real.co.kr', '김진짜', '010-1234-5678', X'DEADBEEF', 'active', 9007199254740993, 1.5),
         ('lee@real.co.kr', 'O''Brien', NULL, NULL, 'blocked', NULL, NULL)`,
      "INSERT INTO orders (user_id, note, amount) VALUES (1, '첫 주문', 12.5), (1, NULL, 3), (2, '반품 문의 010-9999-8888', 7.25)",
      "INSERT INTO tags VALUES (1, 'vip'), (2, 'new')",
      "INSERT INTO notes_fts (body) VALUES ('검색할 글')",
    ])
      await db.query(s);
    await db.close();
  });

  afterAll(() => rmSync(dir, { recursive: true, force: true }));

  it("주소: sqlite:경로 (sqlite:///C:/… 도), 이 PC 의 파일로 본다", () => {
    expect(sqlitePath("sqlite:./dev.db")).toBe("./dev.db");
    expect(sqlitePath("sqlite:///home/me/app.db")).toBe("/home/me/app.db");
    expect(sqlitePath("sqlite:///C:/data/app.db")).toBe("C:/data/app.db");
    expect(sqlitePath("sqlite://C:/data/app.db")).toBe("C:/data/app.db");
    expect(() => sqlitePath("sqlite:")).toThrow("파일 경로");
    expect(() => sqlitePath("sqlite::memory:")).toThrow("파일 경로");
    expect(isLocalUrl("sqlite:./dev.db")).toBe(true);
    expect(sqliteKey("sqlite:./a.db")).toBe(sqliteKey("sqlite:a.db"));
  });

  it("구조를 Postgres 판과 같은 모양으로 읽는다 (PK·유니크·외래 키·인덱스·계산 칸·자동 번호)", async () => {
    const db = await connect(url("shop.db"), { readOnly: true });
    try {
      const s = await readSchema(db);
      expect(s).toMatchObject({ dialect: "sqlite", schema: "main", enums: [], sequences: [] });
      // 가상 표가 만든 표(notes_fts_data 등)는 빼고, 가상 표와 sqlite_sequence 는 내부 표로 보지 않는다
      expect(s.tables.map((t) => t.name)).toEqual(["audit", "notes_fts", "orders", "tags", "users"]);
      const users = s.tables.find((t) => t.name === "users")!;
      const orders = s.tables.find((t) => t.name === "orders")!;
      expect(users.primaryKey).toEqual(["id"]);
      expect(users.uniques).toEqual([{ name: "users_email_key", columns: ["email"] }]);
      expect(users.columns.find((c) => c.name === "id")!.default).toBe("autoincrement");
      expect(users.columns.find((c) => c.name === "status")).toMatchObject({ type: "TEXT", default: "'active'", nullable: false });
      expect(users.columns.find((c) => c.name === "shout")!.default).toBe("generated always virtual");
      expect(users.indexes).toEqual([{ name: "users_lower_email", def: "CREATE INDEX users_lower_email ON users (lower(email))" }]);
      // REFERENCES users (칸을 적지 않음) 은 users 의 기본 키
      expect(orders.foreignKeys).toEqual([{ name: "orders_user_id_fkey", columns: ["user_id"], refTable: "users", refColumns: ["id"], onDelete: "CASCADE" }]);
      expect(orders.columns.find((c) => c.name === "note")).toMatchObject({ type: "", nullable: true });
      expect(s.tables.find((t) => t.name === "tags")!.primaryKey).toEqual(["user_id", "tag"]);
      expect(toDDL(s).before.find((x) => x.startsWith('CREATE TABLE "users"'))).toContain('"id" INTEGER PRIMARY KEY AUTOINCREMENT');
    } finally {
      await db.close();
    }
  });

  it("가린 덤프를 빈 사본에 넣으면 같은 구조·행 수가 되고, 외래 키·자동 번호·큰 정수·CHECK·뷰·트리거가 살아 있다", async () => {
    const src = await connect(url("shop.db"), { readOnly: true });
    const { text, report } = await dumpToString(src);
    const before = await readSchema(src);
    await src.close();
    expect(text).toContain("-- dialect: sqlite");
    expect(text).not.toContain("kim@real.co.kr");
    expect(text).not.toContain("010-9999-8888");
    expect(text).not.toContain("김진짜");
    expect(report.tables.find((t) => t.name === "users")!.masked.map((m) => m.column)).toEqual(expect.arrayContaining(["email", "name", "phone", "password_hash"]));
    // 형이 없는 칸(note)은 글로 보고 글 속 전화번호를 가린다
    expect(report.tables.find((t) => t.name === "orders")!.masked).toEqual([{ column: "note", strategy: "redact" }]);

    const dst = await connect(url("copy.db"));
    try {
      await restore(dst, text);
      const after = await readSchema(dst);
      expect(after).toEqual(before);
      expect(diffSchemas(before, after)).toEqual([]);
      const one = async (q: string) => (await dst.query(q)).rows[0];
      expect(Number((await one("SELECT COUNT(*) AS n FROM users")).n)).toBe(2);
      expect(Number((await one("SELECT COUNT(*) AS n FROM orders")).n)).toBe(3);
      expect(Number((await one("SELECT COUNT(*) AS n FROM tags")).n)).toBe(2);
      // 원본의 audit 3행만 (트리거는 데이터를 넣은 뒤 걸려서, 넣는 동안 orders 3행에 다시 돌지 않았다)
      expect(Number((await one("SELECT COUNT(*) AS n FROM audit")).n)).toBe(3);
      // 큰 정수는 잃지 않는다 (2^53 + 1)
      expect(String((await one("SELECT big FROM users WHERE id = 1")).big)).toBe("9007199254740993");
      expect((await one("SELECT typeof(score) AS t, score FROM users WHERE id = 1"))).toMatchObject({ t: "real", score: 1.5 });
      // 외래 키 (사본을 쓸 때 켜는 PRAGMA foreign_keys 로)
      await dst.query("PRAGMA foreign_keys = ON");
      await expect(dst.query("INSERT INTO orders (user_id) VALUES (999)")).rejects.toThrow(/FOREIGN KEY/i);
      await expect(dst.query("UPDATE users SET status = 'x' WHERE id = 1")).rejects.toThrow(/CHECK/i);
      // 자동 번호는 넣은 데이터 다음부터, 계산 칸은 다시 계산
      await dst.query("INSERT INTO users (email, name) VALUES ('new@x.test', '새사람')");
      expect(Number((await one("SELECT MAX(id) AS m FROM users")).m)).toBe(3);
      const r = await one("SELECT name, shout FROM users WHERE id = 2");
      expect(r.shout).toBe(`${r.name}!`);
      expect(Number((await one("SELECT COUNT(*) AS n FROM big_orders")).n)).toBe(1);
      await dst.query("INSERT INTO orders (user_id, amount) VALUES (1, 1)");
      expect(Number((await one("SELECT COUNT(*) AS n FROM audit")).n)).toBe(4);
      // 가상 표는 구조만
      expect(Number((await one("SELECT COUNT(*) AS n FROM notes_fts")).n)).toBe(0);
    } finally {
      await dst.close();
    }
  });

  it("이진 값은 keep 규칙이면 바이트 그대로, 사본에 표가 있으면 --clean 을 요구한다", async () => {
    const src = await connect(url("shop.db"), { readOnly: true });
    const { text } = await dumpToString(src, { rules: { "users.password_hash": "keep", "users.name": "keep" } });
    await src.close();
    const dst = await connect(url("copy.db"));
    try {
      await expect(restore(dst, text)).rejects.toThrow("--clean");
      await restore(dst, text, { clean: true });
      const r = (await dst.query("SELECT hex(password_hash) AS h, name FROM users ORDER BY id")).rows;
      expect(r.map((x) => [x.h, x.name])).toEqual([["DEADBEEF", "김진짜"], ["", "O'Brien"]]);
      expect(Number((await dst.query("SELECT COUNT(*) AS n FROM users")).rows[0].n)).toBe(2);
    } finally {
      await dst.close();
    }
  });

  it("넣다가 실패하면 사본은 그대로. 다른 DB 덤프는 받지 않는다. 원본은 읽기 전용이라 없는 파일을 만들지 않는다", async () => {
    const src = await connect(url("shop.db"), { readOnly: true });
    const { text } = await dumpToString(src);
    await expect(src.query("DELETE FROM users")).rejects.toThrow(/readonly/i);
    await src.close();
    const dst = await connect(url("copy.db"));
    try {
      const n = Number((await dst.query("SELECT COUNT(*) AS n FROM users")).rows[0].n);
      const tables = (await dst.query("SELECT COUNT(*) AS n FROM sqlite_master")).rows[0].n;
      await expect(restore(dst, `${text}\n-- @@\nINSERT INTO nowhere VALUES (1)`, { clean: true })).rejects.toThrow(/nowhere/);
      expect(Number((await dst.query("SELECT COUNT(*) AS n FROM users")).rows[0].n)).toBe(n);
      expect((await dst.query("SELECT COUNT(*) AS n FROM sqlite_master")).rows[0].n).toBe(tables);
      await expect(restore(dst, "-- Control Plane 마스킹 덤프\nSET client_encoding = 'UTF8'\n-- @@\nCREATE TABLE x (id int)")).rejects.toThrow("Postgres 덤프는");
      await expect(restore(dst, "-- dialect: mysql\n-- @@\nCREATE TABLE x (id int)")).rejects.toThrow("MySQL 덤프는");
    } finally {
      await dst.close();
    }
    await expect(connect(url("missing.db"), { readOnly: true })).rejects.toThrow("SQLite 파일을 열지 못했습니다");
    expect(existsSync(join(dir, "missing.db"))).toBe(false);
    expect(statSync(join(dir, "shop.db")).size).toBeGreaterThan(0);
  });
});
