/**
 * 데스크톱 앱이 붙을 서버.
 * - local: 이 PC에서 API·웹 서버를 직접 켠다 (저장소에서 start-desktop 으로 띄운 개발 실행만)
 * - remote: 팀 서버에 붙는다. 주소는 사용자가 «서버 주소» 화면에서 넣고, 앱 사용자 폴더의 server.json 에 남긴다
 */
import { mkdir, readFile, writeFile } from "node:fs/promises";
import { dirname } from "node:path";

export type ServerChoice = { kind: "local" } | { kind: "remote"; api: string; web: string };

/**
 * 사용자가 넣은 주소를 출처(origin)로 맞춘다: 앞뒤 공백·끝의 / 를 지우고, http(s):// 가 없으면 붙인다.
 * 경로·질의는 버린다 (API 는 출처 바로 아래에 있다). http·https 가 아니면 null
 */
export function normalizeOrigin(input: string): string | null {
  const s = input.trim();
  if (!s) return null;
  let u: URL;
  try {
    u = new URL(/^[a-z][a-z0-9+.-]*:\/\//i.test(s) ? s : `http://${s}`);
  } catch {
    return null;
  }
  if (u.protocol !== "http:" && u.protocol !== "https:") return null;
  if (!u.hostname || u.username || u.password) return null;
  // 한글 같은 글자를 넣으면 URL 이 xn--… 로 바꿔 버려 엉뚱한 주소로 찾아간다. 주소 형식(영문·숫자·.·-·IPv6)이 아니면 받지 않는다
  if (u.hostname.startsWith("xn--") || u.hostname.includes(".xn--") || !/^([a-z0-9-]+(\.[a-z0-9-]+)*|\[[0-9a-f:.]+\])$/i.test(u.hostname)) return null;
  return u.origin;
}

/** 저장해 둔 선택. 없거나 깨졌으면 null */
export async function loadChoice(file: string): Promise<ServerChoice | null> {
  try {
    const j = JSON.parse(await readFile(file, "utf8")) as Partial<{ kind: string; api: string; web: string }>;
    if (j.kind === "local") return { kind: "local" };
    if (j.kind === "remote") {
      const api = normalizeOrigin(j.api ?? "");
      const web = normalizeOrigin(j.web ?? "");
      if (api && web) return { kind: "remote", api, web };
    }
  } catch {
    /* 처음 실행이거나 손으로 고쳐 깨진 파일: 다시 묻는다 */
  }
  return null;
}

export async function saveChoice(file: string, c: ServerChoice) {
  await mkdir(dirname(file), { recursive: true });
  await writeFile(file, `${JSON.stringify(c, null, 2)}\n`);
}

/**
 * 처음 붙을 서버.
 * 환경 변수(CP_API_URL) > 저장한 선택 > 개발 실행이면 이 PC > 패키징한 앱이면 묻기(null).
 * 패키징한 앱은 서버를 켤 수 없으므로 저장한 선택이 local 이어도 묻는다
 */
export function initialChoice(o: { packaged: boolean; env: NodeJS.ProcessEnv; saved: ServerChoice | null }): ServerChoice | null {
  const envApi = o.env.CP_API_URL ? normalizeOrigin(o.env.CP_API_URL) : null;
  if (envApi) return { kind: "remote", api: envApi, web: normalizeOrigin(o.env.CP_WEB_URL ?? "") ?? "http://localhost:5173" };
  const canLocal = !o.packaged && o.env.CP_NO_SERVERS !== "1";
  if (o.saved && (o.saved.kind === "remote" || canLocal)) return o.saved;
  if (canLocal) return { kind: "local" };
  // CP_NO_SERVERS=1 개발 실행: 따로 띄운 pnpm dev 서버
  if (!o.packaged) return { kind: "remote", api: "http://localhost:4000", web: normalizeOrigin(o.env.CP_WEB_URL ?? "") ?? "http://localhost:5173" };
  return null;
}

type Fetch = (url: string, init?: { signal?: AbortSignal }) => Promise<{ ok: boolean; status: number; json(): Promise<unknown> }>;

/**
 * 넣은 주소가 Control Plane API 인지 확인하고, 웹 화면 주소를 정한다.
 * 웹 주소를 비워 두면 서버가 알려 준 주소(/auth/config 의 webUrl)를 쓴다
 */
export async function resolveServer(
  input: { api: string; web?: string },
  fetcher: Fetch = fetch as unknown as Fetch,
  timeoutMs = 5000,
): Promise<{ ok: true; api: string; web: string } | { ok: false; message: string }> {
  const api = normalizeOrigin(input.api);
  if (!api) return { ok: false, message: "서버 주소 형식이 아닙니다. 영문·숫자 주소나 IP 로 넣으세요 (예: http://192.168.0.10:4320)" };
  const webIn = input.web?.trim() ? normalizeOrigin(input.web) : undefined;
  if (webIn === null) return { ok: false, message: "웹 화면 주소가 올바르지 않습니다" };
  let body: unknown;
  try {
    const res = await fetcher(`${api}/auth/config`, { signal: AbortSignal.timeout(timeoutMs) });
    body = res.ok ? await res.json().catch(() => undefined) : undefined;
    if (!res.ok) return { ok: false, message: `${api} 가 Control Plane 서버로 응답하지 않습니다 (HTTP ${res.status}). 웹 화면 주소가 아니라 API 주소를 넣었는지 확인하세요` };
  } catch {
    return { ok: false, message: `${api} 에 연결할 수 없습니다. 주소·포트와 서버가 켜져 있는지, 방화벽을 확인하세요` };
  }
  const cfg = body as { mode?: unknown; webUrl?: unknown } | undefined;
  // setup: 처음 설정 전인 팀 서버 (붙으면 처음 설정 화면이 나온다)
  if (!cfg || (cfg.mode !== "dev" && cfg.mode !== "github" && cfg.mode !== "setup")) {
    return { ok: false, message: `${api} 는 Control Plane API 가 아닙니다. 웹 화면 주소가 아니라 API 주소를 넣었는지 확인하세요` };
  }
  const web = webIn ?? (typeof cfg.webUrl === "string" ? normalizeOrigin(cfg.webUrl) : null);
  if (!web) return { ok: false, message: "서버가 웹 화면 주소를 알려 주지 않았습니다. 웹 화면 주소도 넣으세요" };
  return { ok: true, api, web };
}

export type VersionCheck = "same" | "warn" | "block" | "unknown";

/**
 * 팀 서버와 이 앱의 버전 비교 (docs/specs/team-server.md §4.8).
 * 주 번호가 다르면 막는다. 0.x 동안은 둘째 자리까지를 주 번호로 본다. 그 밖의 차이는 경고만. 어느 쪽이든 모르면(개발 실행) 보지 않는다.
 */
export function compareVersions(server: string | null | undefined, mine: string | null | undefined): VersionCheck {
  const parse = (v: string | null | undefined) => {
    const m = /^(\d+)\.(\d+)\.(\d+)/.exec(v ?? "");
    return m ? [Number(m[1]), Number(m[2]), Number(m[3])] : null;
  };
  const a = parse(server);
  const b = parse(mine);
  if (!a || !b) return "unknown";
  const major = (x: number[]) => (x[0]! > 0 ? `${x[0]}` : `0.${x[1]}`);
  if (major(a) !== major(b)) return "block";
  return a.join(".") === b.join(".") ? "same" : "warn";
}

export const versionMessages = {
  block: (server: string, mine: string) => `팀 서버(버전 ${server})와 이 앱(버전 ${mine})이 맞지 않습니다. 둘 중 오래된 쪽을 업데이트하세요`,
  warn: (server: string, mine: string) => `팀 서버와 버전이 다릅니다 (서버 ${server}, 내 앱 ${mine})`,
};

/** 서버 버전 (/health). 개발 실행이거나 답이 없으면 null */
export async function serverVersion(api: string, fetcher: Fetch = fetch as unknown as Fetch): Promise<string | null> {
  try {
    const r = await fetcher(`${api}/health`, { signal: AbortSignal.timeout(5000) });
    if (!r.ok) return null;
    const j = (await r.json()) as { version?: unknown };
    return typeof j.version === "string" ? j.version : null;
  } catch {
    return null;
  }
}

/** 웹 화면을 못 열었을 때의 안내: Chromium 오류 이름(ERR_…) 대신 사람이 알아들을 말로 */
export function loadFailMessage(web: string, desc: string): string {
  const why: Record<string, string> = {
    ERR_CONNECTION_REFUSED: "서버가 꺼져 있습니다",
    ERR_CONNECTION_TIMED_OUT: "서버가 응답하지 않습니다 (방화벽이나 다른 망일 수 있습니다)",
    ERR_TIMED_OUT: "서버가 응답하지 않습니다 (방화벽이나 다른 망일 수 있습니다)",
    ERR_ADDRESS_UNREACHABLE: "그 주소에 닿지 못했습니다 (같은 사내망·VPN 인지 확인하세요)",
    ERR_NAME_NOT_RESOLVED: "그 PC 이름을 찾지 못했습니다 (IP 주소로 넣어 보세요)",
    ERR_INTERNET_DISCONNECTED: "이 PC 가 네트워크에 연결되어 있지 않습니다",
    ERR_NETWORK_CHANGED: "네트워크가 바뀌었습니다",
    ERR_CONNECTION_RESET: "연결이 끊겼습니다",
  };
  const reason = why[desc.replace(/^net::/, "")] ?? "연결하지 못했습니다";
  return `${web} 에 연결하지 못했습니다: ${reason}. 서버 PC 가 켜져 있는지 확인하세요. 서버가 다시 켜지면 저절로 다시 붙습니다.`;
}
