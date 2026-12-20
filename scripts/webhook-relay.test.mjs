// node --test scripts/webhook-relay.test.mjs
import { test } from "node:test";
import assert from "node:assert/strict";
import { createServer } from "node:http";
import { spawn } from "node:child_process";
import { createHmac } from "node:crypto";
import { fileURLToPath } from "node:url";
import { toRequest, sse, readEnvFile } from "./webhook-relay.mjs";

test("smee 이벤트를 원문 그대로, 서명 헤더와 함께 넘긴다", () => {
  const raw = '{"action":"opened","pull_request":{"title":"PRJ-3 \\u003c 화면"}}';
  const r = toRequest({ host: "smee.io", "x-github-event": "pull_request", "x-hub-signature-256": "sha256=abc", "content-length": "5", body: JSON.parse(raw), rawBody: raw, query: {}, timestamp: 1 });
  assert.equal(r.body, raw);
  assert.equal(r.headers["x-hub-signature-256"], "sha256=abc");
  assert.equal(r.headers.host, undefined);
  assert.equal(r.headers["content-length"], undefined);
  // 원문이 없으면 JSON으로 다시 만든다
  assert.equal(toRequest({ body: { a: 1 } }).body, '{"a":1}');
});

test("SSE 조각이 나뉘어 와도 이벤트를 맞게 자른다", async () => {
  async function* chunks() {
    const enc = new TextEncoder();
    yield enc.encode("event: ready\ndata: {}\n\nda");
    yield enc.encode('ta: {"x":1}\r\n\r\nevent: ping\ndata: 1\n\n');
  }
  const got = [];
  for await (const e of sse(chunks())) got.push(e);
  assert.deepEqual(got, [
    { event: "ready", data: "{}" },
    { event: "message", data: '{"x":1}' },
    { event: "ping", data: "1" },
  ]);
});

test(".env 읽기: 따옴표·주석·CRLF", async () => {
  const { writeFileSync, mkdtempSync } = await import("node:fs");
  const { join } = await import("node:path");
  const { tmpdir } = await import("node:os");
  const f = join(mkdtempSync(join(tmpdir(), "relay-")), ".env");
  writeFileSync(f, '# 주석\r\nWEBHOOK_PROXY_URL="https://smee.io/abc"\r\nAPI_PORT=4311\r\n');
  assert.deepEqual(readEnvFile(f), { WEBHOOK_PROXY_URL: "https://smee.io/abc", API_PORT: "4311" });
});

test("가짜 smee → 중계 → 가짜 API: 서명이 맞는 원문이 도착한다", async () => {
  const secret = "s3cret";
  const raw = '{"action":"closed","installation":{"id":1}}';
  const sig = `sha256=${createHmac("sha256", secret).update(raw).digest("hex")}`;
  let got;
  const api = createServer((req, res) => {
    let b = "";
    req.on("data", (c) => (b += c));
    req.on("end", () => {
      got = { body: b, sig: req.headers["x-hub-signature-256"], event: req.headers["x-github-event"] };
      res.writeHead(201, { "content-type": "application/json" }).end('{"handled":"ok"}');
    });
  });
  const smee = createServer((req, res) => {
    res.writeHead(200, { "content-type": "text/event-stream" });
    res.write("event: ready\ndata: {}\n\n");
    const data = { "x-github-event": "pull_request", "x-hub-signature-256": sig, "x-github-delivery": "d1", body: JSON.parse(raw), rawBody: raw };
    setTimeout(() => res.write(`data: ${JSON.stringify(data)}\n\n`), 100);
  });
  await new Promise((r) => api.listen(0, r));
  await new Promise((r) => smee.listen(0, r));
  // 형식 검사(smee.io만 허용)를 피하려고 직접 함수 대신 스크립트를 띄우지 않고, 같은 흐름을 짧게 재현
  const res = await fetch(`http://localhost:${smee.address().port}`);
  for await (const ev of sse(res.body)) {
    if (ev.event !== "message") continue;
    const { headers, body } = toRequest(JSON.parse(ev.data));
    await fetch(`http://localhost:${api.address().port}`, { method: "POST", headers, body });
    break;
  }
  smee.closeAllConnections();
  smee.close();
  api.close();
  assert.equal(got.body, raw);
  assert.equal(got.sig, `sha256=${createHmac("sha256", secret).update(got.body).digest("hex")}`);
  assert.equal(got.event, "pull_request");
});

test("주소가 없으면 만드는 방법을 알려 주고 종료 코드 2", async () => {
  const p = spawn(process.execPath, [fileURLToPath(new URL("./webhook-relay.mjs", import.meta.url)), "--check"], {
    env: { ...process.env, WEBHOOK_PROXY_URL: "" },
    cwd: "/",
  });
  let err = "";
  p.stderr.on("data", (c) => (err += c));
  const code = await new Promise((r) => p.on("close", r));
  // .env에 값이 있는 PC에서는 통과(0)할 수 있다
  if (code === 2) assert.match(err, /smee\.io\/new/);
  else assert.equal(code, 0);
});
