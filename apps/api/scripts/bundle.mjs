#!/usr/bin/env node
/**
 * 서버 묶음(bundle): API 를 파일 하나(main.mjs)로 묶고, 실행에 필요한 파일을 옆에 둔다.
 * 데스크톱 설치본의 «이 PC를 팀 서버로»와 Docker(클라우드)가 같은 묶음을 쓴다 (docs/specs/team-server.md §4.5).
 *   pnpm --filter @cp/api bundle            → apps/api/bundle/
 *   node bundle/main.mjs                    → Node 22+ 또는 ELECTRON_RUN_AS_NODE=1 의 Electron 으로 실행
 * 묶음 폴더: main.mjs · pglite.wasm · pglite.data · drizzle/ · web/ · docs/ · cplane.cjs
 */
import { execFileSync } from "node:child_process";
import { cpSync, existsSync, mkdirSync, readFileSync, realpathSync, rmSync } from "node:fs";
import { createRequire } from "node:module";
import { dirname, join } from "node:path";
import { fileURLToPath } from "node:url";
import { build } from "esbuild";

const api = join(dirname(fileURLToPath(import.meta.url)), "..");
const root = join(api, "..", "..");
const out = process.env.CP_BUNDLE_OUT ?? join(api, "bundle");
const require = createRequire(join(api, "package.json"));
// 앱과 서버는 같은 버전 번호를 쓴다 (데스크톱 package.json)
const version = JSON.parse(readFileSync(join(root, "apps", "desktop", "package.json"), "utf8")).version;

rmSync(out, { recursive: true, force: true });
mkdirSync(out, { recursive: true });

// 1) API 묶기. Nest 가 있으면 쓰는 선택 모듈(마이크로서비스·웹소켓·검증기 등)은 설치하지 않으므로 밖으로 둔다
await build({
  entryPoints: [join(api, "src", "bundle-entry.ts")],
  outfile: join(out, "main.mjs"),
  bundle: true,
  platform: "node",
  format: "esm",
  target: "node22",
  // 묶인 CommonJS 모듈이 require·__dirname 을 쓸 수 있게
  banner: {
    js: [
      'import { createRequire as __cpCreateRequire } from "node:module";',
      'import { fileURLToPath as __cpFileURLToPath } from "node:url";',
      'import { dirname as __cpDirname } from "node:path";',
      "const require = __cpCreateRequire(import.meta.url);",
      "const __filename = __cpFileURLToPath(import.meta.url);",
      "const __dirname = __cpDirname(__filename);",
    ].join("\n"),
  },
  define: { __CP_VERSION__: JSON.stringify(version) },
  external: [
    "pg-native",
    "@nestjs/platform-express",
    "@nestjs/microservices",
    "@nestjs/microservices/*",
    "@nestjs/websockets",
    "@nestjs/websockets/*",
    "@fastify/static",
    "@fastify/view",
    "class-transformer",
    "class-validator",
  ],
  sourcemap: false,
  minify: false,
  legalComments: "none",
  logLevel: "warning",
});

// 2) 내장 DB(PGlite)의 실행 파일: 묶은 main.mjs 옆에서 찾는다 (new URL("./pglite.wasm", import.meta.url))
const pglite = join(dirname(realpathSync(require.resolve("@electric-sql/pglite"))));
for (const f of ["pglite.wasm", "pglite.data"]) cpSync(join(pglite, f), join(out, f));

// 3) 마이그레이션, 워크플로 예시
cpSync(join(api, "drizzle"), join(out, "drizzle"), { recursive: true });
mkdirSync(join(out, "docs"));
for (const f of ["db-pipeline-workflow.yml", "db-pipeline-gitlab.yml", "db-pipeline-azure.yml", "db-pipeline-bitbucket.yml"]) {
  cpSync(join(root, "docs", f), join(out, "docs", f));
}

// 4) CI 에서 내려받는 cplane 한 파일
// 늘 새로 빌드한다: 예전 dist 가 남아 있으면 오래된 CLI 가 묶음에 들어간다 (CLI 를 고쳐도 반영되지 않던 문제)
const cplane = join(root, "apps", "cli", "dist", "cplane.cjs");
execFileSync("pnpm", ["--filter", "@cp/cli", "build"], { cwd: root, stdio: "inherit", shell: process.platform === "win32" });
if (!existsSync(cplane)) throw new Error("cplane.cjs 를 만들지 못했습니다 (apps/cli 빌드를 확인하세요)");
cpSync(cplane, join(out, "cplane.cjs"));

// 5) 웹 화면: 화면을 내보낸 서버를 부르도록 (VITE_API_URL=same-origin)
execFileSync("pnpm", ["--filter", "@cp/web", "exec", "vite", "build", "--outDir", join(out, "web"), "--emptyOutDir", "--logLevel", "warn"], {
  cwd: root,
  stdio: "inherit",
  shell: process.platform === "win32",
  env: { ...process.env, VITE_API_URL: "same-origin" },
});

console.log(`서버 묶음을 만들었습니다: ${out} (버전 ${version})`);
