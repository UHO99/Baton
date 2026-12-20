/**
 * 움직임 설정: "system"(Windows 설정을 따름) · "full"(항상 켜기) · "reduce"(줄이기).
 * Windows 「애니메이션 효과」가 꺼져 있으면 Chromium 이 prefers-reduced-motion 을 알리는데,
 * 성능 때문에 꺼 둔 사람도 많아서 앱 안에서 따로 켤 수 있게 한다. 결과는 <html data-motion> 에 적는다.
 */
export type MotionPref = "system" | "full" | "reduce";
const KEY = "cp.motion";
const media = typeof window !== "undefined" ? window.matchMedia("(prefers-reduced-motion: reduce)") : null;

export function getMotionPref(): MotionPref {
  const v = localStorage.getItem(KEY);
  return v === "full" || v === "reduce" ? v : "system";
}

export function systemReduces(): boolean {
  return !!media?.matches;
}

function apply() {
  const p = getMotionPref();
  const reduce = p === "reduce" || (p === "system" && systemReduces());
  document.documentElement.dataset.motion = reduce ? "reduce" : "full";
  // 서랍처럼 «키트와 같게 늘 움직이는» 것은 사람이 직접 줄이기를 골랐을 때만 줄인다
  document.documentElement.dataset.motionUser = p === "reduce" ? "reduce" : "auto";
}

export function setMotionPref(p: MotionPref) {
  if (p === "system") localStorage.removeItem(KEY);
  else localStorage.setItem(KEY, p);
  apply();
}

export function initMotion() {
  apply();
  media?.addEventListener("change", apply);
}
