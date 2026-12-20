import { PGlite } from "@electric-sql/pglite";
import { beforeAll, describe, expect, it } from "vitest";
import { describeChange, diffSchemas, dumpToString, Masker, readSchema, restore, type Sql } from "./index.js";

/** 고객 dev DB 역할 (docker/customer-sample.sql과 같은 모양 + 까다로운 것들) */
const SAMPLE = `
CREATE TYPE order_status AS ENUM ('paid', 'refunded');
CREATE TABLE members (
  id SERIAL PRIMARY KEY,
  name TEXT NOT NULL,
  email TEXT NOT NULL UNIQUE,
  phone TEXT,
  password_hash TEXT NOT NULL,
  birth DATE,
  memo TEXT,
  created_at TIMESTAMPTZ NOT NULL DEFAULT now()
);
CREATE TABLE orders (
  id SERIAL PRIMARY KEY,
  member_id INT NOT NULL REFERENCES members(id) ON DELETE CASCADE,
  amount INT NOT NULL,
  status order_status NOT NULL DEFAULT 'paid',
  meta JSONB,
  created_at TIMESTAMPTZ NOT NULL DEFAULT now()
);
CREATE INDEX orders_member_idx ON orders (member_id, created_at);
CREATE TABLE "Odd Name" (k TEXT PRIMARY KEY, "v'q" TEXT);
INSERT INTO members (name, email, phone, password_hash, birth, memo) VALUES
  ('홍길동', 'hong@example.com', '010-1234-5678', '$2b$10$real', '1990-01-02', '연락처 010-9999-8888, 메일 hong@example.com, 카드 1234-5678-9012-3456'),
  ('김철수', 'kim@example.com', NULL, '$2b$10$real2', NULL, NULL);
INSERT INTO orders (member_id, amount, status, meta) VALUES (1, 12000, 'paid', '{"coupon":"A"}'), (2, 34000, 'refunded', NULL), (1, 500, 'paid', NULL);
INSERT INTO "Odd Name" VALUES ('it''s', 'line1
line2');
`;

let src: PGlite;
let dst: PGlite;
const sql = (p: PGlite): Sql => ({ query: (t, params) => p.query(t, params as any[]) as any });

beforeAll(async () => {
  src = new PGlite();
  await src.exec(SAMPLE);
  dst = new PGlite();
});

describe("마스킹", () => {
  it("같은 값은 같은 가짜 값, 다른 값은 다른 값. 글 속 개인정보만 가린다", () => {
    const m = new Masker("salt");
    expect(m.mask("email", "a@x.com", false)).toBe(m.mask("email", "a@x.com", false));
    expect(m.mask("email", "a@x.com", false)).not.toBe(m.mask("email", "b@x.com", false));
    expect(m.mask("email", "a@x.com", false)).toMatch(/^user_[0-9a-f]{8}@example\.test$/);
    expect(m.mask("phone", "010-1234-5678", true)).toMatch(/^010-\d{4}-\d{4}$/);
    expect(m.mask("null", "x", true)).toBeNull();
    expect(m.mask("null", "x", false)).toMatch(/^[0-9a-f]{16}$/);
    expect(m.mask("fixed:$2b$10$known", "x", false)).toBe("$2b$10$known");
    const r = m.mask("redact", "전화 010-9999-8888 메일 a@b.co 카드 1234 5678 9012 3456 토큰 ghp_abcdefghijk 그대로", true)!;
    expect(r).not.toMatch(/9999-8888|a@b\.co|1234 5678|ghp_abcdefghijk/);
    expect(r).toContain("그대로");
  });
});

describe("마스킹 덤프 → 사본 복원", () => {
  let text = "";
  it("구조·데이터·제약을 담고, 개인정보로 보이는 칸은 가린다", async () => {
    const r = await dumpToString(sql(src), { salt: "s1", rules: { "members.password_hash": "fixed:$2b$10$copy", "orders.meta": "keep" } });
    text = r.text;
    for (const real of ["hong@example.com", "kim@example.com", "010-1234-5678", "홍길동", "$2b$10$real", "1990-01-02", "010-9999-8888", "1234-5678-9012-3456"]) {
      expect(text).not.toContain(real);
    }
    expect(text).toContain("$2b$10$copy");
    expect(text).toContain('"coupon": "A"');
    const members = r.report.tables.find((t) => t.name === "members")!;
    expect(members.rows).toBe(2);
    expect(Object.fromEntries(members.masked.map((m) => [m.column, m.strategy]))).toMatchObject({
      name: "name",
      email: "email",
      phone: "phone",
      password_hash: "fixed:$2b$10$copy",
      birth: "null",
      memo: "redact",
    });
  });

  it("빈 DB에 넣으면 같은 구조가 되고, 행 수·관계·시퀀스가 맞는다", async () => {
    await restore(sql(dst), text);
    expect(diffSchemas(await readSchema(sql(src)), await readSchema(sql(dst)))).toEqual([]);
    expect((await dst.query<{ n: number }>("select count(*)::int n from orders")).rows[0]!.n).toBe(3);
    // FK가 살아 있고, 가린 이메일로도 조인된다
    const j = await dst.query<{ email: string; n: number }>("select m.email, count(o.id)::int n from members m join orders o on o.member_id = m.id group by m.email order by n desc");
    expect(j.rows[0]!.n).toBe(2);
    expect(j.rows[0]!.email).toMatch(/@example\.test$/);
    // 시퀀스가 다음 번호로 맞춰져 새 행을 넣을 수 있다
    await dst.query("insert into members (name, email, password_hash) values ('새 사용자', 'new@example.test', 'x')");
    expect((await dst.query<{ id: number }>("select max(id)::int id from members")).rows[0]!.id).toBe(3);
    expect((await dst.query<{ v: string }>(`select "v'q" v from "Odd Name"`)).rows[0]!.v).toBe("line1\nline2");
    await expect(dst.query("insert into orders (member_id, amount) values (999, 1)")).rejects.toThrow();
  });

  it("중간에 실패하면 사본은 그대로 (한 트랜잭션)", async () => {
    const fresh = new PGlite();
    await expect(restore(sql(fresh), `${text}\n-- @@\nSELECT 깨진 문장`)).rejects.toThrow();
    expect((await fresh.query("select count(*)::int n from pg_tables where schemaname = 'public'")).rows[0]).toEqual({ n: 0 });
  });

  it("clean으로 다시 넣을 수 있다", async () => {
    await restore(sql(dst), text, { clean: true });
    expect((await dst.query<{ n: number }>("select count(*)::int n from members")).rows[0]!.n).toBe(2);
  });
});

describe("드리프트", () => {
  it("dev에서 바뀐 구조를 사본과 비교해 알려 준다", async () => {
    const before = await readSchema(sql(src));
    await src.exec(`
      ALTER TABLE members ADD COLUMN grade TEXT NOT NULL DEFAULT 'basic';
      ALTER TABLE orders ALTER COLUMN amount TYPE BIGINT;
      CREATE TABLE coupons (code TEXT PRIMARY KEY);
      CREATE INDEX members_grade_idx ON members (grade);
      DROP TABLE "Odd Name";
      ALTER TYPE order_status ADD VALUE 'canceled';
    `);
    const after = await readSchema(sql(src));
    const changes = diffSchemas(before, after).map(describeChange);
    expect(changes).toEqual(
      expect.arrayContaining([
        "테이블 추가: coupons",
        "테이블 없음: Odd Name",
        "칸 추가: members.grade (text)",
        "칸 바뀜: orders.amount integer NOT NULL → bigint NOT NULL",
        "인덱스 추가: members members_grade_idx",
        "열거형 바뀜: order_status [paid, refunded] → [paid, refunded, canceled]",
      ]),
    );
    // 사본(dst)은 아직 옛 구조 → dev와 비교하면 같은 차이
    expect(diffSchemas(await readSchema(sql(dst)), after).length).toBe(changes.length);
    expect(diffSchemas(after, after)).toEqual([]);
  });
});
