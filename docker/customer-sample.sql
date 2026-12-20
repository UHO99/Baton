-- 고객 개발 DB 샘플 스키마 (가짜 데이터). 마스킹·ERD 기능 개발용.
CREATE TABLE members (
  id SERIAL PRIMARY KEY,
  name TEXT NOT NULL,
  email TEXT NOT NULL UNIQUE,
  phone TEXT,
  created_at TIMESTAMPTZ NOT NULL DEFAULT now()
);

CREATE TABLE orders (
  id SERIAL PRIMARY KEY,
  member_id INT NOT NULL REFERENCES members(id),
  amount INT NOT NULL,
  status TEXT NOT NULL DEFAULT 'paid',
  created_at TIMESTAMPTZ NOT NULL DEFAULT now()
);

CREATE TABLE refunds (
  id SERIAL PRIMARY KEY,
  order_id INT NOT NULL REFERENCES orders(id),
  reason TEXT,
  amount INT NOT NULL
);

INSERT INTO members (name, email, phone) VALUES
  ('홍길동', 'hong@example.com', '010-0000-0001'),
  ('김철수', 'kim@example.com', '010-0000-0002');
INSERT INTO orders (member_id, amount) VALUES (1, 12000), (2, 34000);
INSERT INTO refunds (order_id, reason, amount) VALUES (1, '단순 변심', 12000);
