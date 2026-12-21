/**
 * 초대 링크 controlplane://open?project=<프로젝트 ID> 를 읽는다.
 * 프로젝트 ID 모양(UUID)이 아니거나 다른 동작이면 무시한다 (링크로 앱이 할 수 있는 일은 "이 프로젝트 열기" 하나뿐).
 */
export const PROTOCOL = "controlplane";

const UUID = /^[0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12}$/i;

export function parseDeepLink(url: string): { project: string } | null {
  let u: URL;
  try {
    u = new URL(url);
  } catch {
    return null;
  }
  if (u.protocol !== `${PROTOCOL}:`) return null;
  // controlplane://open?project=… 에서 "open" 은 host 자리에 온다
  if (u.hostname !== "open" && u.pathname.replace(/^\/+/, "") !== "open") return null;
  const project = u.searchParams.get("project") ?? "";
  return UUID.test(project) ? { project } : null;
}

/** 앱을 띄운 명령줄 인자에서 링크를 찾는다 (Windows·Linux 는 링크가 인자로 온다) */
export function deepLinkFromArgv(argv: string[]): { project: string } | null {
  for (const a of argv) {
    if (a.startsWith(`${PROTOCOL}:`)) return parseDeepLink(a);
  }
  return null;
}

/** 링크의 프로젝트를 여는 웹 화면 주소 */
export function projectUrl(webUrl: string, project: string) {
  const u = new URL(webUrl);
  u.searchParams.set("project", project);
  return u.toString();
}
