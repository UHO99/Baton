#!/usr/bin/env node
// (kit.json dbGuard: true 일 때) AI 가 DB 에 직접 쓰는 명령을 멈춘다. 사용자가 확인하고 직접 실행한다.
// psql 쓰기·마이그레이션 적용(drizzle push/migrate, prisma migrate, supabase db push…)·pg_restore·node -e 로 DB 쓰기.
import { block, config, cwdOf, input, stripHeredocs, stripQuoted } from "./lib.mjs";

const inp = input();
if (inp.tool_name !== "Bash") process.exit(0);
const cfg = config(cwdOf(inp));
if (!cfg.dbGuard) process.exit(0);
const cmd = stripHeredocs(String(inp.tool_input?.command ?? ""));
const exec = stripQuoted(cmd);
// 시험만 돌리는 명령은 통과
if (!/[&;|]/.test(exec) && /^\s*(npx\s+)?(vitest|jest)\b|^\s*(npm|pnpm|yarn|bun)\s+(run\s+)?test\b/.test(exec)) process.exit(0);

const WRITE = /\b(INSERT|UPDATE|DELETE|DROP|ALTER|CREATE|TRUNCATE|GRANT|REVOKE|MERGE|REPLACE)\b/i;
const rules = [
  [/\b(psql|mysql|sqlite3|mongosh)\b/.test(exec) && WRITE.test(cmd), "DB 클라이언트로 쓰기 SQL"],
  [/\bpsql\b[^|;&]*\s-f\s+\S+\.sql/.test(exec), "psql 로 SQL 파일 실행"],
  [/drizzle-kit\s+(push|migrate|drop)\b/.test(exec), "drizzle-kit push/migrate"],
  [/prisma\s+(migrate\s+(dev|deploy|reset)|db\s+(push|seed|execute))\b/.test(exec), "prisma 마이그레이션 적용"],
  [/supabase\s+(db\s+(push|reset)|migration\s+(up|repair))\b/.test(exec), "supabase DB 반영"],
  [/\b(pg_restore|dropdb|createdb)\b/.test(exec), "DB 복원·삭제·생성"],
  [/\b(npm|pnpm|yarn|bun)\s+(run\s+)?db:(migrate|push|reset|seed|drop)\b/.test(exec), "DB 스크립트 실행"],
  [/\b(node|tsx|ts-node|bun|deno)\s+(-e|--eval)\b/.test(exec) && (WRITE.test(cmd) || /createClient|new\s+(Client|Pool)\b/.test(cmd)), "인라인 코드로 DB 접근"],
  ...(cfg.dbGuardExtra ?? []).map((re) => [new RegExp(re).test(exec), `kit.json 규칙 ${re}`]),
];
const hit = rules.find(([on]) => on);
if (hit)
  block(`${hit[1]}: AI 는 DB 에 직접 쓰지 않습니다.\n무엇이 바뀌는지 설명하고, 사용자가 확인한 뒤 직접 실행하게 하세요 (프롬프트에서 ! 를 붙여 실행).`);
process.exit(0);
