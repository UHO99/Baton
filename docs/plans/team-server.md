# 작업 계획: 팀 서버

기획서: `docs/specs/team-server.md` (먼저 읽을 것). 응답 모양·문구·기본값은 기획서에 고정되어 있다. 바꾸려면 기획서부터 고친다.

표시: 층(서버/화면/데스크톱/빌드/문서) · 위험(`위험` / `단순` / `무해`).
공통 규칙: 시험 먼저, 바뀐 곳 시험 + `pnpm run typecheck`, 외부 서비스는 가짜 서버만, 사용자의 4310 DB(`apps/api/.data`) 를 건드리지 않는다.

## 1단계: 공통 기반

### T1. 데이터 폴더 한곳 + 개발 모드 127.0.0.1
- 층: 서버 · 위험: `단순` · depends_on: 없음
- `CP_DATA_DIR`(기본 `.data`) 로 `setup.json`·`setup-code.txt`·`master.key`·`pg`·`api-start.log` 기본 위치를 모은다. 개별 변수가 있으면 그쪽이 이긴다 (기획서 §5).
- `listen` 주소: 팀 서버 모드면 `0.0.0.0`, 아니면 `CP_LISTEN_HOST || "localhost"` (§4.1).
- 확인: 데스크톱 개발 실행(`servers.ts`)·e2e 가 `localhost` 로만 부르는지 grep. `localhost` 가 `::1` 로 풀리는 환경 대비해 `servers.ts` 의 `/health` 확인 주소를 `127.0.0.1` 로.
- 완료 증거: 단위 시험, 기존 e2e 전부, 개발 서버를 켜 사설 IP 로 접속이 거절되는 것.

### T1b. 서버 설정 표 (스키마)
- 층: DB · 위험: `위험` (마이그레이션) · depends_on: 없음 · 담당: db-schema
- `server_settings` 표 (기획서 §5). `npx drizzle-kit generate --name server_settings` 까지만. 적용은 사람이(PGlite 는 자동).

### T1c. 처음 설정을 DB 로
- 층: 서버 · 위험: `위험` (비밀값·시작 순서) · depends_on: T1, T1b
- `setup/store.ts` 의 읽기·쓰기를 DB 로. 비밀값은 `seal`. `setup.json` 이 있으면 한 번 옮기고 `.moved` (§5).
- `main.ts` 시작 순서: DB 열기 → 설정 읽어 env 채우기 → `applyAdmin` → Nest 모듈.
- 화면·오류 문구의 `apps/api/.data/setup-code.txt` 를 기획서 §4.3 문구로 (`setup.controller.ts:62`, `TemplateSettings.tsx:767`).
- 완료 증거: API 시험(옮기기, 평문 없음, 재시작 후 설정 유지), 기존 setup 시험 전부. **사용자의 4310 서버는 이 변경 후 첫 시작 때 setup.json 을 옮긴다. 커밋 전에 사용자에게 알린다.**

### T2. 팀 서버 모드 (로그인·처음 설정 상태)
- 층: 서버 · 위험: `위험` (인증) · depends_on: T1c
- `CP_TEAM_SERVER=1`: dev 로그인이면 시작 거부, `x-user-id` 무시, `DEV_SEED` 무시, `CORS_ORIGINS` 기본 = `API_PUBLIC_URL`, `/auth/config` 의 `webUrl` = `API_PUBLIC_URL` (§4.1, §4.2).
- GitHub App 이 없으면 처음 설정 상태: 허용 목록 밖 API 는 503 `setup_required` (§4.3, §6). 이때는 로그인 설정이 없으므로 "dev 거부" 와 충돌하지 않게 `mode` 는 `"setup"` 으로 둔다(화면은 로그인 대신 시작하기만).
- `/setup/status` 에 `teamServer` 칸, `/health` 에 `version` (`CP_VERSION` 환경 변수, 없으면 `null`).
- 팀 서버 모드 + Postgres + `CP_MASTER_KEY` 없음 → 시작 거부 (§4.7).
- 완료 증거: API 시험(거부·503·헤더 무시·처음 설정 후 재시작 흐름은 가짜 GitHub 로).

### T3. 사설 주소는 웹훅 중계
- 층: 서버 · 위험: `단순` · depends_on: 없음
- `isLocal` → `isUnreachableFromGithub(url)` 로 넓힘 (§4.4 의 목록). 단위 시험.

### T4. API 가 웹 화면 내보내기 + 웹 same-origin
- 층: 서버 + 화면 · 위험: `단순` · depends_on: 없음
- `http/web-files.ts` 로 `CP_WEB_DIR` 의 `/`, `/assets/*`, 아이콘 (§4.2). `..` 막기 시험.
- `apps/web/src/api.ts` BASE 규칙, `vite.config.ts` CSP 를 `VITE_API_URL` 없으면 `'self'` 만.
- 완료 증거: API 하나만 띄운 e2e 한 개(`e2e/tests-team/`, 가짜 GitHub 로그인)로 로그인 → 보드 → 티켓 만들기까지.

## 2단계: B. 팀장 PC

### T5. 서버 묶음
- 층: 빌드 · 위험: `위험` (PGlite 자원·마이그레이션 경로) · depends_on: T1, T4
- (구현) `apps/api/scripts/bundle.mjs` → `apps/api/bundle/` : esbuild 한 파일 `main.mjs`, `drizzle/`, PGlite 자원, `web/`(팀 서버용 웹 빌드), 키트 파일. `CP_MIGRATIONS_DIR`·키트 경로가(`bundle-env.ts`) 묶음 안에서 맞게 풀리도록 (`import.meta.url` 쓰는 곳 grep).
- 완료 증거: 빈 데이터 폴더로 `node apps/api/bundle/main.mjs --lite` → 마이그레이션 → `/health` 200 → `/` 가 웹 → 처음 설정 상태 503.

### T6. 데스크톱: 팀 서버 켜기
- 층: 데스크톱 · 위험: `위험` · depends_on: T2, T3, T5
- 설치본에 `apps/api/bundle/` → `resources/team-server` 포함 (`package.mjs`, `electron-builder.yml` extraResources).
- 메인: `ELECTRON_RUN_AS_NODE=1` 자식 프로세스, 데이터 폴더·포트 4320~4329, 종료 코드 0 재시작 / 그 밖 3번 재시도, 새 마이그레이션 전 `pg/` 백업 3개 (§4.5).
- 주소 후보(`os.networkInterfaces` + `os.hostname()`), 공인 IP 경고, 저장된 콜백 주소와 다를 때 경고 (§4.4).
- 서버 주소 화면에 «이 PC를 팀 서버로 쓰기», 팀 서버 화면(상태·주소·처음 설정 코드·팀원 안내 복사·브라우저에서 처음 설정 열기·폴더·로그·끄기), `TeamServerState` IPC (§6). 문구는 기획서 그대로.
- 팀장 본인은 고른 `API_PUBLIC_URL` 로 붙는다.
- 완료 증거: 데스크톱 e2e (가짜 GitHub, 임시 데이터 폴더): 팀 서버 켜기 → 처음 설정 → 로그인 → 두 번째 Electron 이 같은 주소로 붙어 같은 티켓이 보임. (시험은 방화벽 창이 뜨지 않게 127.0.0.1 로만 연다. 사설 IP 바인드는 1단계에서 확인함)

### T6b. 데스크톱: 서버 꺼짐 안내·버전 비교
- 층: 데스크톱 + 화면 · 위험: `단순` · depends_on: T2
- §4.8 그대로. 서버가 필요한 데스크톱 동작(제출, 가져오기 등) 앞에서 연결을 확인하고 안내 문구. Herdr 는 지금 동작 유지(시험만 추가).
- 버전 비교 함수(단위 시험) + 연결 때 막기/머리말 칩.
- 완료 증거: 데스크톱 e2e (서버 끈 뒤 제출 → 문구, 요청 없음 / 버전 다른 가짜 `/health` → 칩·막힘).

### T7. 데스크톱: 트레이 상주·자동 실행
- 층: 데스크톱 · 위험: `단순` · depends_on: T6
- §4.6 그대로. Electron 39 `Tray`, `setLoginItemSettings` 문서 확인.
- 완료 증거: 데스크톱 e2e (창 닫기 → `/health` 200 유지 → «팀 서버 끄고 종료» → 프로세스 끝). 설치본에서 트레이 스크린샷 한 장.

### T8. 실제 GitHub 콜백 확인 (사용자 손)
- 층: 사람 · 위험: `무해` · depends_on: T6
- 설치본으로 팀장 PC 에서 처음 설정을 실제 GitHub 에 한 번. 사설 IP 콜백이 받아지면 §10 닫기, 아니면 기획서 §4.4 다시.

## 3단계: A. 클라우드(Render)

### T9. Dockerfile + render.yaml
- 층: 빌드 · 위험: `단순` · depends_on: T5, T1c
- §4.7 그대로(무료 플랜, 디스크 없음, `CP_MASTER_KEY` 필수). Render Blueprint 문서 확인(Docker 서비스, Postgres, 무료 한계).
- (구현) `Dockerfile`(만드는 단계에서 서버 묶음 → 실행 이미지엔 묶음만, node 사용자), `.dockerignore`(비밀·빌드 결과 제외), `render.yaml`(웹 Docker free + Postgres free, `CP_MASTER_KEY` generateValue), `bundle-env.ts` 의 `PORT`·`RENDER_EXTERNAL_URL`, 시작할 때 빠진 마이그레이션 알림.
- 완료 증거: 로컬 `docker build` → Postgres 컨테이너와 띄움 → 시험용으로 새로 만든 빈 컨테이너 DB 에 `pnpm db:migrate` (사용자의 DB 에는 하지 않음) → `/health`·웹·처음 설정 상태.

## 문서

### T10. 안내서
- 층: 문서 · 위험: `무해` · depends_on: T6, T9
- `docs/team-server.md` 새로 (B·A 처음 설정 순서, 팀원 초대, 백업: DB + `master.key`, 주소 바꾸기, 자주 묻는 질문).
- `docs/guide.md` 4장(데스크톱)·6장, `README.md` "주의" 의 개발 로그인 문단 갱신. 키트 안내서가 묶음에 들어가면 `pnpm --filter @cp/kit build`.

## 순서 요약

```
T1b ─┐
T1 ──┴─ T1c ─ T2 ─┬──────── T6 ─ T7 ─ T8
T3 ───────────────┤         T6b
T4 ─── T5 ────────┴─ T9 ─ T10
```

단계마다 끝에 qa-review, 단계마다 사용자 관문(커밋).
