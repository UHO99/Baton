#!/usr/bin/env node
// .env 의 키 이름만 보여 준다. 값은 절대 출력하지 않는다 (주소 값은 호스트만).
//   node .claude/hooks/env-info.mjs [.env 경로]
import { existsSync, readFileSync } from "node:fs";

const file = process.argv[2] ?? ".env";
if (!existsSync(file)) {
  console.log(`${file} 가 없습니다`);
  process.exit(0);
}
for (const line of readFileSync(file, "utf8").split(/\r?\n/)) {
  const m = line.match(/^(#?)\s*([A-Z][A-Z0-9_]*)=["']?(.*?)["']?\s*$/);
  if (!m) continue;
  const [, off, key, v] = m;
  let shown = v ? "(값 있음)" : "(비어 있음)";
  if (v && /^[a-z][a-z0-9+.-]*:\/\//i.test(v)) {
    try {
      shown = `(주소: ${new URL(v).host})`;
    } catch {
      /* 주소가 아니면 그냥 값 있음 */
    }
  }
  console.log(`${off ? "# " : ""}${key} ${shown}`);
}
