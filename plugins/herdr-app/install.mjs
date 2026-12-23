// mod를 Herdr 앱 설정 폴더(~/.config/herdr-app/mods/baton)에 복사하고 config.json을 이 저장소 기준으로 만든다.
import { cpSync, existsSync, mkdirSync, writeFileSync } from "node:fs";
import { homedir } from "node:os";
import { dirname, join, resolve } from "node:path";
import { fileURLToPath } from "node:url";

const here = dirname(fileURLToPath(import.meta.url));
const repo = resolve(here, "..", "..");
const target = join(process.env.HERDR_APP_HOME_DIR ?? join(homedir(), ".config", "herdr-app"), "mods", "baton");
mkdirSync(target, { recursive: true });
for (const f of ["main.js", "cp.js", "mod.json"]) cpSync(join(here, "baton", f), join(target, f));
const cfg = join(target, "config.json");
const cli = join(repo, "apps", "cli", "bin", "baton.js").replace(/\\/g, "/");
if (!existsSync(cfg) || process.argv.includes("--force-config")) {
  writeFileSync(cfg, JSON.stringify({ node: "node", baton: cli, apiUrl: process.env.BATON_API_URL ?? "http://localhost:4310" }, null, 2) + "\n");
}
console.log(`설치: ${target}`);
const legacy = join(dirname(target), "control-plane");
if (existsSync(legacy)) console.log(`이름을 바꾸기 전의 mod(${legacy})가 남아 있습니다. 메뉴에 두 번 보이면 그 폴더를 지우세요.`);
