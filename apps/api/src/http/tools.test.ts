/** 내려받기: CI용 baton 한 파일, DB 파이프라인 워크플로 예시 (로그인 없이, 비밀 없음) */
import "reflect-metadata";
import { mkdtempSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { fileURLToPath } from "node:url";
import { PGlite } from "@electric-sql/pglite";
import { NestFactory } from "@nestjs/core";
import { FastifyAdapter, type NestFastifyApplication } from "@nestjs/platform-fastify";
import { drizzle } from "drizzle-orm/pglite";
import { migrate } from "drizzle-orm/pglite/migrator";
import { afterAll, beforeAll, expect, it } from "vitest";
import { readAuthConfig } from "../auth/config.js";
import type { Db } from "../db/client.js";
import * as schema from "../db/schema.js";
import { BODY_LIMIT, buildAppModule, configureApp } from "./app.module.js";

let app: NestFastifyApplication;
const get = (url: string) => app.getHttpAdapter().getInstance().inject({ method: "GET", url });

beforeAll(async () => {
  const dir = mkdtempSync(join(tmpdir(), "cp-tools-"));
  writeFileSync(join(dir, "baton.cjs"), "// bundle");
  process.env.BATON_BUNDLE_PATH = join(dir, "baton.cjs");
  const d = drizzle(new PGlite(), { schema });
  await migrate(d, { migrationsFolder: fileURLToPath(new URL("../../drizzle", import.meta.url)) });
  app = await NestFactory.create<NestFastifyApplication>(buildAppModule(d as unknown as Db, readAuthConfig({ CORS_ORIGINS: "http://web.test" }), null), new FastifyAdapter({ bodyLimit: BODY_LIMIT }), {
    logger: false,
  });
  configureApp(app);
  await app.init();
  await app.getHttpAdapter().getInstance().ready();
});
afterAll(async () => {
  await app?.close();
  delete process.env.BATON_BUNDLE_PATH;
});

it("baton 한 파일과 프로젝트 키를 채운 워크플로를 로그인 없이 내려준다", async () => {
  const c = await get("/tools/baton.cjs");
  expect(c.statusCode).toBe(200);
  expect(c.body).toBe("// bundle");
  // 이름을 바꾸기 전에 넣은 CI 가 받는 예전 주소도 같은 파일
  const legacy = await get("/tools/cplane.cjs");
  expect(legacy.statusCode).toBe(200);
  expect(legacy.body).toBe("// bundle");
  const w = await get("/tools/db-workflow.yml?project=SHOP");
  expect(w.statusCode).toBe(200);
  expect(w.body).toContain("프로젝트 키 (예: SHOP)");
  expect(w.body).toContain("node baton.cjs db snapshot");
  expect(w.body).toContain("${{ secrets.BATON_TOKEN }}");
  expect(w.body).not.toContain("__PROJECT__");
  expect((await get("/tools/db-workflow.yml?project=../etc")).statusCode).toBe(400);
});
