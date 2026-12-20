/**
 * 데스크톱 GitHub 로그인 (RFC 8252 루프백 방식). Electron에 의존하지 않아 따로 테스트할 수 있다.
 * 1) 이 PC의 127.0.0.1 임의 포트에 일회용 수신 서버를 연다.
 * 2) 시스템 브라우저로 API의 로그인 시작 주소를 연다. (앱 안에 GitHub 로그인 창을 띄우지 않는다)
 * 3) 로그인이 끝나면 API가 브라우저를 127.0.0.1:<포트>/callback?code=... 로 보낸다.
 * 4) 받은 일회용 코드를 API에서 세션 토큰으로 바꾼다.
 */
import { createServer } from "node:http";

export interface DesktopLoginResult {
  token: string;
  expiresAt: string;
  /** 데스크톱(세션 쿠키)일 때만 */
  cookieName?: string;
}

const page = (msg: string) =>
  `<!doctype html><meta charset="utf-8"><title>Control Plane 로그인</title>` +
  `<body style="font-family:system-ui;padding:40px"><p>${msg.replace(/[<>&"]/g, (c) => `&#${c.charCodeAt(0)};`)}</p></body>`;

export async function desktopLogin(opts: {
  apiUrl: string;
  /** 시스템 브라우저로 주소를 연다. (QA에서는 브라우저 대신 따라가는 함수를 넣는다) */
  open: (url: string) => Promise<void>;
  timeoutMs?: number;
  /** desktop = 세션 쿠키용 토큰, cli = 개인 API 토큰(cpat_, 90일) */
  kind?: "desktop" | "cli";
  /** API 토큰 이름 (예: "cplane on MY-PC") */
  tokenName?: string;
}): Promise<DesktopLoginResult> {
  let settle!: { resolve: (code: string) => void; reject: (e: Error) => void };
  const codeP = new Promise<string>((resolve, reject) => (settle = { resolve, reject }));
  const server = createServer((req, res) => {
    const u = new URL(req.url ?? "/", "http://127.0.0.1");
    if (u.pathname !== "/callback") {
      res.writeHead(404).end();
      return;
    }
    const code = u.searchParams.get("code");
    const err = u.searchParams.get("login_error");
    res.writeHead(200, { "content-type": "text/html; charset=utf-8" });
    res.end(page(code ? "로그인했습니다. 이 창을 닫고 Control Plane 앱으로 돌아가세요." : `로그인하지 못했습니다: ${err ?? "알 수 없는 오류"}`));
    if (code) settle.resolve(code);
    else settle.reject(new Error(err ?? "로그인이 취소되었습니다"));
  });
  await new Promise<void>((r) => server.listen(0, "127.0.0.1", r));
  const port = (server.address() as { port: number }).port;
  const timer = setTimeout(
    () => settle.reject(new Error("로그인 시간이 지났습니다 (5분). 다시 시도하세요")),
    opts.timeoutMs ?? 5 * 60_000,
  );
  try {
    const redirect = `http://127.0.0.1:${port}/callback`;
    await opts.open(`${opts.apiUrl}/auth/github/start?desktop=1&redirect=${encodeURIComponent(redirect)}`);
    const code = await codeP;
    const res = await fetch(`${opts.apiUrl}/auth/${opts.kind === "cli" ? "cli" : "desktop"}/exchange`, {
      method: "POST",
      headers: { "content-type": "application/json", "x-cp-csrf": "1" },
      body: JSON.stringify(opts.kind === "cli" ? { code, name: opts.tokenName ?? "cplane" } : { code }),
    });
    const json = (await res.json()) as Partial<DesktopLoginResult> & { message?: string };
    if (!res.ok || !json.token) throw new Error(json.message ?? `세션을 받지 못했습니다 (${res.status})`);
    return json as DesktopLoginResult;
  } finally {
    clearTimeout(timer);
    server.close();
  }
}
