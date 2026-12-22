import "reflect-metadata";
import { appendFileSync, mkdirSync } from "node:fs";
import { NestFactory } from "@nestjs/core";
import { FastifyAdapter, type NestFastifyApplication } from "@nestjs/platform-fastify";
import { createDb, pendingMigrations } from "./db/client.js";
import { seedIfEmpty } from "./db/demo-data.js";
import { BODY_LIMIT, buildAppModule, configureApp } from "./http/app.module.js";
import { startRelay } from "./github/relay.js";
import { GithubService } from "./domain/github.service.js";
import { GitlabService } from "./domain/gitlab.service.js";
import { AzureService } from "./domain/azure.service.js";
import { BitbucketService } from "./domain/bitbucket.service.js";
import { applyAdmin, applyStoredSetup, initSetupStore, setupCode } from "./setup/store.js";
import { dataDir, dataPath, isTeamServer } from "./infra/data-dir.js";

const team = isTeamServer();
// --lite: Docker 없이 파일 저장형 내장 DB로 실행 (Windows에서도 환경변수 문법 없이 쓰도록 인자로 받는다)
const lite = process.argv.includes("--lite");
// 팀 서버에는 데모 사용자(demo-lead 등)를 넣지 않는다
if (team) delete process.env.DEV_SEED;
else if (lite) process.env.DEV_SEED ??= "1";
const pgliteDir = process.env.CP_PGLITE_DIR ?? dataPath("pg");
const url = lite ? `pglite:${pgliteDir}` : (process.env.DATABASE_URL ?? "postgres://cp:cp@localhost:5432/cp");
const port = Number(process.env.API_PORT ?? 4000);
const { db, close: closeDb } = await createDb(url).catch((e: Error & { cause?: { code?: string; message?: string } }) => {
  // 내장 DB 마이그레이션이 꼬였을 때: 데스크톱 앱이 이 줄을 보고 "DB 고치기"를 보여 준다
  const code = e.cause?.code ?? (e as { code?: string }).code ?? "";
  const msg = e.cause?.message ?? e.message;
  if (lite && /^42/.test(code)) {
    console.error(`\n[CP_DB_MIGRATION_FAILED] code=${code} ${msg}`);
    console.error(`내장 DB(${pgliteDir})의 마이그레이션 기록이 파일과 맞지 않습니다. 데스크톱 앱의 "DB 고치기" 또는: pnpm --filter @cp/api db:repair\n`);
    process.exit(3);
  }
  throw e;
});
// 디스크 없는 클라우드에서는 파일 키가 재배포 때 사라져 저장한 비밀값을 못 연다
if (team && !url.startsWith("pglite:") && !process.env.CP_MASTER_KEY) {
  console.error("\n[팀 서버] 클라우드 팀 서버에는 CP_MASTER_KEY(base64 32바이트)가 필요합니다. Render 는 render.yaml 로 만들면 저절로 넣습니다. 안내서(docs/team-server.md)를 보세요.\n");
  process.exit(1);
}
// Postgres 는 마이그레이션을 사람이 적용한다 (CLAUDE.md). 빠졌으면 표가 없다는 오류 대신 할 일을 알려 준다
if (team && !url.startsWith("pglite:")) {
  const m = await pendingMigrations(db);
  if (m.applied < m.needed) {
    console.error(`\n[팀 서버] DB 에 마이그레이션이 다 적용되지 않았습니다 (적용 ${m.applied} / 필요 ${m.needed}).`);
    console.error("이 판의 저장소에서 DATABASE_URL 을 이 DB 의 바깥 주소로 두고 pnpm db:migrate 를 실행한 뒤 다시 배포하세요. 안내서(docs/team-server.md)의 «DB 준비»를 보세요.\n");
    await closeDb();
    process.exit(1);
  }
}
// 처음 설정(GitHub App 등)은 DB 에 둔다. 예전 setup.json 은 한 번 옮긴다
const { moved } = await initSetupStore(db);
if (moved) console.log("처음 설정 파일(setup.json)을 DB 로 옮겼습니다. 옛 파일은 setup.json.moved 로 남겼습니다.");
// 화면에서 자동으로 만든 GitHub App 설정을 .env에 없는 칸에 채운다 (.env가 우선)
const filled = applyStoredSetup();
if (filled.length) console.log(`처음 설정에서 저장한 값을 썼습니다: ${filled.join(", ")}`);
if (process.env.DEV_SEED === "1" && (await seedIfEmpty(db))) console.log("데모 데이터를 넣었습니다.");
const admin = await applyAdmin(db);
if (admin) console.log(`처음 설정한 사람을 팀장으로 등록했습니다: ${admin}`);

const app = await NestFactory.create<NestFastifyApplication>(buildAppModule(db), new FastifyAdapter({ bodyLimit: BODY_LIMIT }));
configureApp(app);
/** 개발 중 시작 결과를 파일로도 남긴다. 창이 최소화·종료돼도 원인을 확인할 수 있게. */
function devLog(line: string) {
  if (process.env.NODE_ENV === "production") return;
  try {
    mkdirSync(dataDir(), { recursive: true });
    appendFileSync(dataPath("api-start.log"), `${new Date().toISOString()} ${line}\n`);
  } catch {
    /* 로그 실패는 무시 */
  }
}

try {
  // 팀 서버만 모든 네트워크에 연다. 개발 실행은 이 PC 에서만 (개발용 로그인이 사내망에 열리지 않게).
  // "localhost" 는 Fastify 가 127.0.0.1 과 ::1 모두에 연다.
  // (CP_LISTEN_HOST 를 적으면 그것: 시험에서 팀 서버를 이 PC 에서만 열 때)
  await app.listen(port, process.env.CP_LISTEN_HOST || (team ? "0.0.0.0" : "localhost"));
  devLog(`OK port=${port} db=${url.startsWith("pglite:") ? url : "postgres"} pid=${process.pid}`);
} catch (e) {
  const code = (e as NodeJS.ErrnoException).code;
  devLog(`FAIL port=${port} code=${code} ${(e as Error).message}`);
  if (code === "EADDRINUSE") {
    console.error(`\n[API] ${port}번 포트를 이미 다른 프로그램이 쓰고 있습니다.`);
    console.error("      이전에 띄운 서버 창이 남아 있는지 확인하거나, API_PORT 를 다른 포트로 바꾸세요.\n");
    process.exit(1);
  }
  if (code === "EACCES") {
    console.error(`\n[API] Windows가 ${port}번 포트를 예약해 두어 열 수 없습니다. (Hyper-V·WSL·Docker가 켜질 때 생김)`);
    console.error("      확인: netsh interface ipv4 show excludedportrange protocol=tcp");
    console.error("      API_PORT 를 예약 범위 밖의 포트로 바꾸세요.\n");
    process.exit(1);
  }
  throw e;
}
console.log(`API: ${team ? (process.env.API_PUBLIC_URL ?? `http://0.0.0.0:${port}`) : `http://localhost:${port}`} (DB: ${url.startsWith("pglite:") ? url : "postgres"})`);
if (!process.env.GITHUB_APP_ID) {
  console.log(
    team
      ? `\n처음 설정 코드: ${setupCode()}\n팀 서버 주소를 브라우저로 열고 «팀 서버 처음 설정»에서 이 코드를 넣으세요.\n`
      : `\nGitHub 연결 전입니다. 웹 화면의 설정 → "GitHub App 자동 만들기"에서 이 처음 설정 코드를 넣으세요: ${setupCode()}\n`,
  );
}
if (process.env.CP_RELAY_URL) startRelay(process.env.CP_RELAY_URL, `http://localhost:${port}/github/webhook`);

// 웹훅이 한 번도 오지 않은 GitHub 설치는 1분마다 GitHub 을 직접 확인해 티켓 상태를 맞춘다 (CP_POLL_SECONDS=0 이면 끔)
const pollSeconds = Number(process.env.CP_POLL_SECONDS ?? 60);
if (pollSeconds > 0) {
  const github = app.get(GithubService);
  const gitlab = app.get(GitlabService);
  const azure = app.get(AzureService);
  const bitbucket = app.get(BitbucketService);
  let busy = false;
  setInterval(() => {
    if (busy) return;
    busy = true;
    const run = (name: string, p: () => Promise<{ moved: unknown[] }>) =>
      p()
        .then((r) => r.moved.length && console.log(`[${name} 확인] 웹훅 없이 티켓 ${r.moved.length}개를 맞췄습니다`))
        .catch((e: Error) => console.error(`[${name} 확인] 실패: ${e.message}`));
    void run("GitHub", () => github.pollWithoutWebhooks())
      .then(() => run("GitLab", () => gitlab.pollWithoutWebhooks()))
      .then(() => run("Azure DevOps", () => azure.pollWithoutWebhooks()))
      .then(() => run("Bitbucket", () => bitbucket.pollWithoutWebhooks()))
      .finally(() => (busy = false));
  }, pollSeconds * 1000).unref();
}

/**
 * 정상 종료: 요청을 그만 받고 내장 DB 를 닫은 뒤 끝낸다 (강제로 끄면 내장 DB 파일이 상할 수 있다).
 * 데스크톱 앱(팀 서버)은 IPC 로 { type: "cp:stop" } 를 보내고, Docker·Render 는 SIGTERM 을 보낸다.
 */
let closing = false;
async function shutdown(why: string) {
  if (closing) return;
  closing = true;
  console.log(`서버를 끕니다 (${why})`);
  const force = setTimeout(() => process.exit(1), 10_000);
  force.unref();
  try {
    await app.close();
    await closeDb();
  } catch (e) {
    console.error(`끄는 중 오류: ${(e as Error).message}`);
  }
  process.exit(0);
}
process.on("SIGTERM", () => void shutdown("SIGTERM"));
process.on("SIGINT", () => void shutdown("SIGINT"));
process.on("message", (m) => {
  if ((m as { type?: string } | null)?.type === "cp:stop") void shutdown("앱이 끄라고 함");
});
