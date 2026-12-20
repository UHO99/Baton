// cplane을 파일 하나(dist/cplane.cjs)로 묶는다. CI(고객 저장소의 GitHub Actions)에서 설치 없이 `node cplane.cjs …`로 쓴다.
// Control Plane API가 /tools/cplane.cjs 로 내려준다.
import { build } from "esbuild";
await build({
  entryPoints: ["bin/cplane.js"],
  bundle: true,
  platform: "node",
  target: "node20",
  format: "cjs",
  outfile: "dist/cplane.cjs",
  external: ["pg-native"],
  legalComments: "none",
  logLevel: "warning",
});
console.log("dist/cplane.cjs");
