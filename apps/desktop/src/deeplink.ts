/**
 * 초대 링크 baton://open?project=<프로젝트 ID>[&api=<서버 주소>] 를 읽는다.
 * 프로젝트 ID 모양(UUID)이 아니거나 다른 동작이면 무시한다 (링크로 앱이 할 수 있는 일은 "이 프로젝트 열기" 하나뿐).
 * api 는 서버 주소 화면을 미리 채우는 데만 쓴다. 링크만으로 붙는 서버를 바꾸지 않는다 (사용자가 «연결»을 눌러야 한다)
 */
import { normalizeOrigin } from "./server-config";

export const PROTOCOL = "baton";
/** 이름을 바꾸기 전에 보낸 초대 링크(controlplane://)도 연다 */
export const LEGACY_PROTOCOL = "controlplane";
const isOurs = (s: string) => s.startsWith(`${PROTOCOL}:`) || s.startsWith(`${LEGACY_PROTOCOL}:`);

const UUID = /^[0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12}$/i;

export type DeepLink = { project: string; api?: string };

export function parseDeepLink(url: string): DeepLink | null {
  let u: URL;
  try {
    u = new URL(url);
  } catch {
    return null;
  }
  if (u.protocol !== `${PROTOCOL}:` && u.protocol !== `${LEGACY_PROTOCOL}:`) return null;
  // baton://open?project=… 에서 "open" 은 host 자리에 온다
  if (u.hostname !== "open" && u.pathname.replace(/^\/+/, "") !== "open") return null;
  const project = u.searchParams.get("project") ?? "";
  if (!UUID.test(project)) return null;
  const api = normalizeOrigin(u.searchParams.get("api") ?? "");
  return api ? { project, api } : { project };
}

/** 앱을 띄운 명령줄 인자에서 링크를 찾는다 (Windows·Linux 는 링크가 인자로 온다) */
export function deepLinkFromArgv(argv: string[]): DeepLink | null {
  for (const a of argv) {
    if (isOurs(a)) return parseDeepLink(a);
  }
  return null;
}

/** 링크의 프로젝트를 여는 웹 화면 주소 */
export function projectUrl(webUrl: string, project: string) {
  const u = new URL(webUrl);
  u.searchParams.set("project", project);
  return u.toString();
}

/** 앱으로 넘어온 인자 중 초대 링크 */
export const linkInArgv = (argv: string[]) => argv.find(isOurs);
