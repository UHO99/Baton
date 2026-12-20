#!/usr/bin/env node
// GitHub 웹훅 중계: smee.io 채널로 들어온 웹훅을 내 PC의 API(/github/webhook)로 넘긴다.
// 설치할 것 없음 (Node 22 내장 fetch로 smee 채널의 이벤트 스트림을 읽는다).
//
//   node scripts/webhook-relay.mjs                 # .env의 WEBHOOK_PROXY_URL → http://localhost:4310/github/webhook
//   node scripts/webhook-relay.mjs --url https://smee.io/xxxx --target http://localhost:4310/github/webhook
//   node scripts/webhook-relay.mjs --check         # 설정만 확인하고 끝냄
//
// 서명(X-Hub-Signature-256)은 GitHub이 보낸 그대로 넘기고, API가 GITHUB_WEBHOOK_SECRET으로 검증한다.
// 중계는 내용을 바꾸지 않으므로, 이 창을 누가 보든 서명 없이는 티켓을 바꿀 수 없다.
import { readFileSync, existsSync } from "node:fs";
import { dirname, join, resolve } from "node:path";
import { fileURLToPath } from "node:url";

const root = join(dirname(fileURLToPath(import.meta.url)), "..");

/** .env에서 KEY=값 몇 개만 읽는다 (따옴표 제거) */
export function readEnvFile(file) {
  const out = {};
  if (!existsSync(file)) return out;
  for (const line of readFileSync(file, "utf8").split(/\r?\n/)) {
    const m = /^\s*([A-Z0-9_]+)\s*=\s*(.*)\s*$/.exec(line);
    if (!m) continue;
    let v = m[2];
    if ((v.startsWith('"') && v.endsWith('"')) || (v.startsWith("'") && v.endsWith("'"))) v = v.slice(1, -1);
    out[m[1]] = v;
  }
  return out;
}

/** smee 이벤트 하나 → 넘길 헤더와 본문. 원문(rawBody)이 있으면 그대로 써서 서명이 깨지지 않게 한다 */
export function toRequest(data) {
  const { body, rawBody, query: _q, timestamp: _t, host: _h, ...rest } = data;
  const payload = typeof rawBody === "string" ? rawBody : JSON.stringify(body ?? {});
  const headers = { "content-type": "application/json" };
  for (const [k, v] of Object.entries(rest)) {
    const key = k.toLowerCase();
    if (key === "content-length" || key === "connection" || key === "accept-encoding" || key === "content-type") continue;
    if (typeof v === "string") headers[key] = v;
  }
  return { headers, body: payload };
}

/** 텍스트 스트림 → SSE 이벤트 {event, data} */
export async function* sse(stream) {
  const dec = new TextDecoder();
  let buf = "";
  for await (const chunk of stream) {
    buf += dec.decode(chunk, { stream: true }).replace(/\r\n/g, "\n");
    let i;
    while ((i = buf.indexOf("\n\n")) >= 0) {
      const block = buf.slice(0, i);
      buf = buf.slice(i + 2);
      let event = "message";
      const data = [];
      for (const line of block.split("\n")) {
        if (line.startsWith("event:")) event = line.slice(6).trim();
        else if (line.startsWith("data:")) data.push(line.slice(5).replace(/^ /, ""));
      }
      if (data.length) yield { event, data: data.join("\n") };
    }
  }
}

function args(argv) {
  const a = { check: false };
  for (let i = 0; i < argv.length; i++) {
    if (argv[i] === "--url") a.url = argv[++i];
    else if (argv[i] === "--target") a.target = argv[++i];
    else if (argv[i] === "--check") a.check = true;
  }
  return a;
}

const time = () => new Date().toLocaleTimeString("ko-KR", { hour12: false });

async function main() {
  const env = { ...readEnvFile(join(root, ".env")), ...process.env };
  const a = args(process.argv.slice(2));
  const url = a.url ?? env.WEBHOOK_PROXY_URL;
  const target = a.target ?? `http://localhost:${env.API_PORT ?? 4310}/github/webhook`;
  if (!url) {
    console.error(
      "WEBHOOK_PROXY_URL이 없습니다.\n" +
        "1) 브라우저에서 https://smee.io/new 를 열어 채널 주소(https://smee.io/...)를 복사하고\n" +
        "2) .env에 WEBHOOK_PROXY_URL=그 주소 를 넣은 뒤 다시 실행하세요. (README의 '웹훅 중계')",
    );
    process.exit(2);
  }
  if (!/^https:\/\/smee\.io\/[A-Za-z0-9_-]+$/.test(url)) {
    console.error(`WEBHOOK_PROXY_URL 형식이 이상합니다: ${url}\n예: https://smee.io/AbCdEf123`);
    process.exit(2);
  }
  console.log(`웹훅 중계: ${url}\n        → ${target}`);
  if (a.check) return;

  let wait = 1000;
  for (;;) {
    try {
      const res = await fetch(url, { headers: { accept: "text/event-stream" } });
      if (!res.ok || !res.body) throw new Error(`smee 응답 ${res.status}`);
      console.log(`[${time()}] 연결됨. GitHub 웹훅을 기다리는 중… (이 창을 닫으면 중계가 멈춥니다)`);
      wait = 1000;
      for await (const ev of sse(res.body)) {
        if (ev.event !== "message") continue; // ready, ping
        let data;
        try {
          data = JSON.parse(ev.data);
        } catch {
          continue;
        }
        const { headers, body } = toRequest(data);
        const name = headers["x-github-event"] ?? "?";
        const action = (() => {
          try {
            return JSON.parse(body).action ?? "";
          } catch {
            return "";
          }
        })();
        try {
          const r = await fetch(target, { method: "POST", headers, body });
          const text = await r.text();
          let handled = "";
          try {
            handled = JSON.parse(text).handled ?? JSON.parse(text).message ?? "";
          } catch {
            handled = text.slice(0, 80);
          }
          console.log(`[${time()}] ${name}${action ? `.${action}` : ""} → ${r.status} ${handled}`);
        } catch (e) {
          console.log(`[${time()}] ${name} → API에 보내지 못함 (${e.message}). API가 켜져 있는지 확인하세요`);
        }
      }
      throw new Error("smee 연결이 끊겼습니다");
    } catch (e) {
      console.log(`[${time()}] ${e.message}. ${Math.round(wait / 1000)}초 뒤 다시 연결합니다`);
      await new Promise((r) => setTimeout(r, wait));
      wait = Math.min(wait * 2, 30_000);
    }
  }
}

const same = (a, b) => resolve(a).toLowerCase() === resolve(b).toLowerCase();
if (process.argv[1] && same(fileURLToPath(import.meta.url), process.argv[1])) {
  void main();
}
