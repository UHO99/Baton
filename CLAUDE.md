# Control Plane 프로젝트 규칙

## 구조
- pnpm 10 + turbo 모노레포. 도구 PATH: `%LOCALAPPDATA%\control-plane-tools` (bash: `export PATH="$LOCALAPPDATA/control-plane-tools:$PATH"`)
- `apps/api` NestJS(Fastify) + drizzle(pg/pglite) + zod · `apps/web` React 19 + Vite + react-query · `apps/desktop` Electron · `apps/cli` cplane
- `packages/shared` 역할·권한 (고치면 `pnpm --filter @cp/shared build`) · `packages/agent` 로컬 에이전트 · `packages/kit` 공통 Claude 키트 (files/ 를 고치고 `pnpm --filter @cp/kit build`)

## 명령
- 타입: `pnpm run typecheck` · 시험: `pnpm run test` · e2e: `cd e2e && npx playwright test` (+ `-c playwright.auth.config.ts`)
- 마이그레이션: `cd apps/api && npx drizzle-kit generate --name X` (pglite 는 자동 적용, Postgres 는 `pnpm db:migrate` 를 사용자가)

## 관례
- API: 컨트롤러는 `resolveActor` → 서비스에서 `require(actor, 권한)`. 서비스는 `http/app.module.ts` buildAppModule 에 등록, 쓰기 경로는 `http/audit.ts` RULES 에 추가.
- 비밀은 `deploy/secrets.ts` seal/open 으로 저장하고 응답·감사 로그에 내보내지 않는다.
- 외부 서비스(GitHub·Notion·Slack)는 시험에서 가짜 서버로만 부른다.
- 화면 글은 한국어, em dash(—) 대신 하이픈(-).

<!-- Control Plane 공통 규칙 -->
@.claude/KIT.md
