/**
 * GitHub 같은 바깥 서비스가 이 주소로 직접 보낼 수 없는지 (그러면 웹훅은 중계 채널로 받는다).
 * localhost·루프백, 사설 대역(10/8, 172.16/12, 192.168/16), Tailscale(100.64/10), 링크 로컬, *.local, 점 없는 PC 이름.
 */
export function unreachableFromInternet(url: string): boolean {
  let host: string;
  try {
    host = new URL(url).hostname.toLowerCase();
  } catch {
    return true;
  }
  host = host.replace(/^\[|\]$/g, "");
  if (host === "localhost" || host.endsWith(".localhost") || host.endsWith(".local") || host.endsWith(".internal")) return true;
  if (host === "::1" || host.startsWith("fe80:") || /^f[cd][0-9a-f]{2}:/.test(host)) return true;
  const m = /^(\d{1,3})\.(\d{1,3})\.(\d{1,3})\.(\d{1,3})$/.exec(host);
  if (m) {
    const [a, b] = [Number(m[1]), Number(m[2])];
    return a === 127 || a === 10 || (a === 172 && b >= 16 && b <= 31) || (a === 192 && b === 168) || (a === 100 && b >= 64 && b <= 127) || (a === 169 && b === 254) || a === 0;
  }
  // IPv6 공인 주소는 바깥에서 닿을 수 있다고 본다. 점 없는 이름(PC 이름)은 사내망에서만 풀린다
  if (host.includes(":")) return false;
  return !host.includes(".");
}
