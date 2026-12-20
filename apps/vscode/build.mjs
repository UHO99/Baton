// 확장은 VS Code가 불러오는 파일 하나로 묶는다. (공통 패키지 @cp/agent 포함, vscode 모듈은 제외)
import { build } from "esbuild";
await build({
  entryPoints: ["src/extension.ts"],
  bundle: true,
  platform: "node",
  target: "node20",
  format: "cjs",
  external: ["vscode"],
  outfile: "dist/extension.js",
  sourcemap: true,
  logLevel: "warning",
});
