/**
 * 웹훅 중계 (API 안에서): 처음 설정에서 자동으로 만든 smee 채널(CP_RELAY_URL)의 이벤트를 이 API의 /github/webhook 으로 넘긴다.
 * 서명은 GitHub이 보낸 그대로라 API가 검증한다. (.env의 WEBHOOK_PROXY_URL은 예전처럼 별도 중계 창이 맡는다)
 */
async function* sse(stream: ReadableStream<Uint8Array>) {
  const dec = new TextDecoder();
  let buf = "";
  for await (const chunk of stream as unknown as AsyncIterable<Uint8Array>) {
    buf += dec.decode(chunk, { stream: true }).replace(/\r\n/g, "\n");
    let i;
    while ((i = buf.indexOf("\n\n")) >= 0) {
      const block = buf.slice(0, i);
      buf = buf.slice(i + 2);
      let event = "message";
      const data: string[] = [];
      for (const line of block.split("\n")) {
        if (line.startsWith("event:")) event = line.slice(6).trim();
        else if (line.startsWith("data:")) data.push(line.slice(5).replace(/^ /, ""));
      }
      if (data.length) yield { event, data: data.join("\n") };
    }
  }
}

export function startRelay(url: string, target: string, log: (s: string) => void = console.log) {
  let stopped = false;
  const ctrl = new AbortController();
  void (async () => {
    let wait = 1000;
    while (!stopped) {
      try {
        const res = await fetch(url, { headers: { accept: "text/event-stream" }, signal: ctrl.signal });
        if (!res.ok || !res.body) throw new Error(`중계 채널 응답 ${res.status}`);
        log(`[웹훅 중계] 연결됨: ${url}`);
        wait = 1000;
        for await (const ev of sse(res.body)) {
          if (ev.event !== "message") continue;
          let d: Record<string, unknown>;
          try {
            d = JSON.parse(ev.data);
          } catch {
            continue;
          }
          const { body, rawBody, query: _q, timestamp: _t, host: _h, ...rest } = d;
          const payload = typeof rawBody === "string" ? rawBody : JSON.stringify(body ?? {});
          const headers: Record<string, string> = { "content-type": "application/json" };
          for (const [k, v] of Object.entries(rest)) {
            const key = k.toLowerCase();
            if (["content-length", "connection", "accept-encoding", "content-type"].includes(key)) continue;
            if (typeof v === "string") headers[key] = v;
          }
          try {
            const r = await fetch(target, { method: "POST", headers, body: payload });
            log(`[웹훅 중계] ${headers["x-github-event"] ?? "?"} → ${r.status}`);
          } catch (e) {
            log(`[웹훅 중계] 넘기지 못함: ${(e as Error).message}`);
          }
        }
        throw new Error("중계 연결이 끊겼습니다");
      } catch (e) {
        if (stopped) return;
        log(`[웹훅 중계] ${(e as Error).message}. ${Math.round(wait / 1000)}초 뒤 다시 연결`);
        await new Promise((r) => setTimeout(r, wait));
        wait = Math.min(wait * 2, 30_000);
      }
    }
  })();
  return () => {
    stopped = true;
    ctrl.abort();
  };
}
