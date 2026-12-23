/**
 * 앱 이름을 Control Plane → Baton 으로 바꾼 뒤 처음 실행할 때, 예전 데이터 폴더를 새 폴더로 복사한다.
 * (Electron 의 사용자 폴더는 앱 이름을 따라가서, 그대로 두면 팀 서버 DB·로그인·서버 주소를 못 찾는다)
 * 예전 폴더는 지우지 않는다. 새 폴더를 이미 썼거나 한 번 옮겼으면 아무것도 하지 않는다.
 */
import { cpSync, existsSync, mkdirSync, writeFileSync } from "node:fs";
import { basename, join } from "node:path";

export const LEGACY_APP_DIR = "Control Plane";
/** 다른 실행이 잡고 있던 표시 파일은 옮기지 않는다 (Chromium 의 한 번만 실행 잠금) */
const SKIP = new Set(["lockfile", "SingletonLock", "SingletonCookie", "SingletonSocket", "DevToolsActivePort"]);

/** 옮긴 뒤 남기는 표시 (다음 실행부터는 아무것도 하지 않는다) */
export const MIGRATED_MARK = "migrated-from-control-plane";
/** 앱이 이 폴더를 이미 쓴 흔적 (Chromium 은 JS 보다 먼저 빈 폴더와 잠금 파일을 만들어서, 폴더가 있는지만으로는 알 수 없다) */
const USED = ["Local Storage", "Preferences", "Network", "server.json", "team.json", "team-server"];

export function migrateUserData(appData: string, userData: string): "copied" | "none" {
  const old = join(appData, LEGACY_APP_DIR);
  if (!existsSync(old) || old === userData || existsSync(join(userData, MIGRATED_MARK))) return "none";
  if (USED.some((n) => existsSync(join(userData, n)))) return "none";
  mkdirSync(userData, { recursive: true });
  // 이미 있는 파일(Chromium 이 방금 만든 것)은 덮지 않는다
  cpSync(old, userData, { recursive: true, force: false, filter: (src) => !SKIP.has(basename(src)) });
  writeFileSync(join(userData, MIGRATED_MARK), `${old}\n`);
  return "copied";
}

/** 작업 폴더(문서\Baton). 예전 문서\Control Plane 만 있으면 그것을 계속 쓴다 (받아 둔 저장소를 다시 받지 않게) */
export function workspaceDir(documents: string): string {
  const next = join(documents, "Baton");
  const old = join(documents, LEGACY_APP_DIR);
  return !existsSync(next) && existsSync(old) ? old : next;
}
