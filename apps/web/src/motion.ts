/**
 * 움직임 설정: "system"(Windows 설정을 따름) · "full"(항상 켜기) · "reduce"(줄이기).
 * Windows 「애니메이션 효과」가 꺼져 있으면 Chromium 이 prefers-reduced-motion 을 알리는데,
 * 성능 때문에 꺼 둔 사람도 많아서 앱 안에서 따로 켤 수 있게 한다. 결과는 <html data-motion> 에 적는다.
 */
export type MotionPref = "system" | "full" | "reduce";
const KEY = "cp.motion";
const media = typeof window !== "undefined" ? window.matchMedia("(prefers-reduced-motion: reduce)") : null;

/** 고르지 않았을 때: 데스크톱 앱은 «항상 켜기»(Windows 애니메이션 효과를 꺼 둔 PC 가 많아서), 브라우저는 «시스템 설정 따름» */
export function defaultMotionPref(): MotionPref {
  return typeof window !== "undefined" && window.cp?.isDesktop ? "full" : "system";
}

export function getMotionPref(): MotionPref {
  const v = localStorage.getItem(KEY);
  return v === "full" || v === "reduce" || v === "system" ? v : defaultMotionPref();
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
  // 기본값과 같으면 지운다 (기본값이 바뀌면 따라가게). 데스크톱에서 «시스템 설정 따름»을 고른 것은 남긴다
  if (p === defaultMotionPref()) localStorage.removeItem(KEY);
  else localStorage.setItem(KEY, p);
  apply();
}

export function initMotion() {
  apply();
  media?.addEventListener("change", apply);
}
