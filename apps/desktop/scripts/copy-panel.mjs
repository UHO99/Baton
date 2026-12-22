#!/usr/bin/env node
/**
 * 도우미 패널의 로컬 화면(assistant/)과 xterm 을 앱 폴더에 복사한다.
 *   node scripts/copy-panel.mjs [대상 폴더]   (기본: dist/assistant, 설치 프로그램은 pack/assistant)
 */
import { cpSync, mkdirSync, rmSync } from "node:fs";
import { createRequire } from "node:module";
import { dirname, join, resolve } from "node:path";
import { fileURLToPath } from "node:url";

const desktop = join(dirname(fileURLToPath(import.meta.url)), "..");
const require = createRequire(join(desktop, "package.json"));
const out = resolve(process.argv[2] ?? join(desktop, "dist", "assistant"));
rmSync(out, { recursive: true, force: true });
mkdirSync(join(out, "vendor"), { recursive: true });
cpSync(join(desktop, "assistant"), out, { recursive: true });
const xterm = dirname(require.resolve("@xterm/xterm/package.json"));
const fit = dirname(require.resolve("@xterm/addon-fit/package.json"));
const links = dirname(require.resolve("@xterm/addon-web-links/package.json"));
cpSync(join(xterm, "lib", "xterm.js"), join(out, "vendor", "xterm.js"));
cpSync(join(xterm, "css", "xterm.css"), join(out, "vendor", "xterm.css"));
cpSync(join(fit, "lib", "addon-fit.js"), join(out, "vendor", "addon-fit.js"));
cpSync(join(links, "lib", "addon-web-links.js"), join(out, "vendor", "addon-web-links.js"));
