import { resolve } from "node:path";

/**
 * 서버가 파일로 남기는 것(처음 설정 코드, 마스터 키, 내장 DB, 시작 기록)을 모으는 폴더.
 * CP_DATA_DIR 이 없으면 지금처럼 실행 폴더의 .data. 개별 변수(CP_MASTER_KEY_FILE, CP_PGLITE_DIR 등)가 있으면 그쪽이 이긴다.
 */
export function dataDir(env: NodeJS.ProcessEnv = process.env): string {
  return resolve(env.CP_DATA_DIR || ".data");
}

export const dataPath = (name: string, env: NodeJS.ProcessEnv = process.env) => resolve(dataDir(env), name);

/** 팀 서버 모드: 여러 사람이 붙는 서버. GitHub 로그인만, 모든 네트워크에 연다. */
export const isTeamServer = (env: NodeJS.ProcessEnv = process.env) => env.CP_TEAM_SERVER === "1";
