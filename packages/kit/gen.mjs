// files/ 아래 키트 파일을 문자열로 묶어 src/files.generated.ts 로 만든다 (CLI 가 한 파일로 묶여도 쓸 수 있게)
import { readdirSync, readFileSync, statSync, writeFileSync } from "node:fs";
import { join, relative } from "node:path";
import { fileURLToPath } from "node:url";

const root = fileURLToPath(new URL("./files/", import.meta.url));
const out = {};
const walk = (d) => {
  for (const n of readdirSync(d).sort()) {
    const p = join(d, n);
    if (statSync(p).isDirectory()) walk(p);
    else out[relative(root, p).replace(/\\/g, "/")] = readFileSync(p, "utf8").replace(/\r\n/g, "\n");
  }
};
walk(root);
writeFileSync(
  fileURLToPath(new URL("./src/files.generated.ts", import.meta.url)),
  `// gen.mjs 가 만든 파일입니다. 고치려면 files/ 를 고치고 pnpm --filter @cp/kit build\nexport const FILES: Record<string, string> = ${JSON.stringify(out, null, 2)};\n`,
);
console.log(`키트 파일 ${Object.keys(out).length}개`);
