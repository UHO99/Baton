/**
 * 개발용 내장 DB 고치기 (데스크톱 앱의 "DB 고치기" 버튼이 부른다).
 * 실행: tsx src/db/repair-cli.ts [DB 폴더, 기본 .data/pg]   (API 서버를 끈 뒤, apps/api 폴더에서)
 * 결과는 마지막 줄에 JSON 한 줄로 쓴다.
 */
import { RepairFailed, repairPglite } from "./repair.js";

const dir = process.argv[2] ?? process.env.CP_PGLITE_DIR ?? ".data/pg";
try {
  const r = await repairPglite(dir);
  for (const a of r.applied) console.log(`${a.tag}: 적용${a.skipped.length ? ` (이미 있어 건너뜀 ${a.skipped.length}개)` : ""}`);
  if (!r.applied.length) console.log("고칠 것이 없습니다.");
  if (r.backup) console.log(`백업: ${r.backup}`);
  console.log(JSON.stringify({ ok: true, ...r }));
} catch (e) {
  console.error((e as Error).message);
  console.log(JSON.stringify({ ok: false, message: (e as Error).message, known: e instanceof RepairFailed }));
  process.exit(1);
}
