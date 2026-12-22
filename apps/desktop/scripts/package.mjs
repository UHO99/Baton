#!/usr/bin/env node
/**
 * 설치 프로그램 만들기 (Windows NSIS).
 *   pnpm --filter @cp/desktop package          → release/Control-Plane-Setup-<버전>.exe
 *   pnpm --filter @cp/desktop package --dir    → 설치 없이 release/win-unpacked 만 (점검용)
 *
 * pnpm 작업 공간은 링크로 엮여 있어 그대로 묶기 어렵다. 그래서
 * 1) esbuild 로 main·preload 를 파일 하나씩으로 묶고(@cp/agent·@cp/shared·DB 드라이버 포함)
 * 2) 네이티브 모듈 node-pty 만 Windows 용 미리 빌드 파일과 함께 pack/node_modules 에 복사한 뒤
 * 3) pack/ 을 앱 폴더로 electron-builder 에 넘긴다 (electron-builder.yml)
 */
import { execFileSync } from "node:child_process";
import { cpSync, existsSync, mkdirSync, readFileSync, rmSync, writeFileSync } from "node:fs";
import { createRequire } from "node:module";
import { dirname, join } from "node:path";
import { fileURLToPath } from "node:url";
import { build } from "esbuild";

const here = dirname(fileURLToPath(import.meta.url));
const desktop = join(here, "..");
const pack = join(desktop, "pack");
const require = createRequire(join(desktop, "package.json"));
const pkg = JSON.parse(readFileSync(join(desktop, "package.json"), "utf8"));

// 0) «이 PC를 팀 서버로»에 넣을 서버 묶음 (apps/api/bundle → resources/team-server)
execFileSync(process.execPath, [join(desktop, "..", "api", "scripts", "bundle.mjs")], { stdio: "inherit" });

rmSync(pack, { recursive: true, force: true });
mkdirSync(pack, { recursive: true });

// 1) 묶기. electron 은 실행 환경이 주고, node-pty 는 네이티브라 따로 복사한다.
//    pg-native 는 pg 가 있으면 쓰는 선택 모듈(설치 안 함)이라 밖으로 둔다.
await build({
  entryPoints: {
    main: join(desktop, "src", "main.ts"),
    preload: join(desktop, "src", "preload.ts"),
    "assistant-preload": join(desktop, "src", "assistant-preload.ts"),
  },
  outdir: pack,
  bundle: true,
  platform: "node",
  format: "cjs",
  target: "node22",
  external: ["electron", "node-pty", "pg-native"],
  sourcemap: false,
  minify: false,
  logLevel: "warning",
});

// 2) 앱 폴더의 package.json (배포되는 것은 이것뿐)
writeFileSync(
  join(pack, "package.json"),
  JSON.stringify({ name: "control-plane-desktop", productName: "Control Plane", version: pkg.version, description: "Control Plane 데스크톱 앱", author: "Control Plane", main: "main.js" }, null, 2),
);
cpSync(join(desktop, "assets"), join(pack, "assets"), { recursive: true });
// 도우미 패널의 로컬 화면 (main.js 옆 assistant/)
execFileSync(process.execPath, [join(here, "copy-panel.mjs"), join(pack, "assistant")], { stdio: "inherit" });

// node-pty: lib 과 Windows x64 미리 빌드 파일만 (디버그 기호 .pdb 는 뺀다)
const ptyDir = dirname(require.resolve("node-pty/package.json"));
const ptyOut = join(pack, "node_modules", "node-pty");
mkdirSync(ptyOut, { recursive: true });
cpSync(join(ptyDir, "package.json"), join(ptyOut, "package.json"));
cpSync(join(ptyDir, "lib"), join(ptyOut, "lib"), { recursive: true, filter: (s) => !/\.test\.js$|\.map$/.test(s) });
const prebuilt = join(ptyDir, "prebuilds", "win32-x64");
if (!existsSync(prebuilt)) throw new Error("node-pty 의 Windows 미리 빌드 파일이 없습니다");
cpSync(prebuilt, join(ptyOut, "prebuilds", "win32-x64"), { recursive: true, filter: (s) => !s.endsWith(".pdb") });

// 3) 설치 프로그램
const cli = join(dirname(require.resolve("electron-builder/package.json")), "cli.js");
const args = [cli, "--win", "--x64", "--config", "electron-builder.yml", "--config.electronVersion", require("electron/package.json").version];
if (process.argv.includes("--dir")) args.push("--dir");
execFileSync(process.execPath, args, { cwd: desktop, stdio: "inherit" });
