import "reflect-metadata";
import { appendFileSync, mkdirSync } from "node:fs";
import { NestFactory } from "@nestjs/core";
import { FastifyAdapter, type NestFastifyApplication } from "@nestjs/platform-fastify";
import { createDb } from "./db/client.js";
import { seedIfEmpty } from "./db/demo-data.js";
import { BODY_LIMIT, buildAppModule, configureApp } from "./http/app.module.js";
import { startRelay } from "./github/relay.js";
import { applyAdmin, applyStoredSetup, setupCode } from "./setup/store.js";

// 화면에서 자동으로 만든 GitHub App 설정을 .env에 없는 칸에 채운다 (.env가 우선)
const filled = applyStoredSetup();
if (filled.length) console.log(`처음 설정에서 저장한 값을 썼습니다: ${filled.join(", ")}`);

// --lite: Docker 없이 파일 저장형 내장 DB로 실행 (Windows에서도 환경변수 문법 없이 쓰도록 인자로 받는다)
const lite = process.argv.includes("--lite");
if (lite) process.env.DEV_SEED ??= "1";
const url = lite ? "pglite:./.data/pg" : (process.env.DATABASE_URL ?? "postgres://cp:cp@localhost:5432/cp");
const port = Number(process.env.API_PORT ?? 4000);
const { db } = await createDb(url);
if (process.env.DEV_SEED === "1" && (await seedIfEmpty(db))) console.log("데모 데이터를 넣었습니다.");
const admin = await applyAdmin(db);
if (admin) console.log(`처음 설정한 사람을 팀장으로 등록했습니다: ${admin}`);

const app = await NestFactory.create<NestFastifyApplication>(buildAppModule(db), new FastifyAdapter({ bodyLimit: BODY_LIMIT }));
configureApp(app);
/** 개발 중 시작 결과를 파일로도 남긴다. 창이 최소화·종료돼도 원인을 확인할 수 있게. */
function devLog(line: string) {
  if (process.env.NODE_ENV === "production") return;
  try {
    mkdirSync(".data", { recursive: true });
    appendFileSync(".data/api-start.log", `${new Date().toISOString()} ${line}\n`);
  } catch {
    /* 로그 실패는 무시 */
  }
}

try {
  await app.listen(port, "0.0.0.0");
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
console.log(`API: http://localhost:${port} (DB: ${url.startsWith("pglite:") ? url : "postgres"})`);
if (!process.env.GITHUB_APP_ID) {
  console.log(`\nGitHub 연결 전입니다. 웹 화면의 설정 → "GitHub App 자동 만들기"에서 이 처음 설정 코드를 넣으세요: ${setupCode()}\n`);
}
if (process.env.CP_RELAY_URL) startRelay(process.env.CP_RELAY_URL, `http://localhost:${port}/github/webhook`);
