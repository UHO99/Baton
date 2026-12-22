# 기획서: 팀 서버 (한 팀에 한 서버)

상태: 초안 (사용자 합의 전) · 작성 2026-12-22 · 작업 계획: `docs/plans/team-server.md`

## 1. 목적과 범위

팀장·개발자·기획자가 **같은 서버 하나**에 붙어 서로의 티켓·제출·알림·Herdr 상태를 보게 한다.
서버를 두는 곳은 두 가지를 모두 지원한다.

- **B. 팀장 PC 또는 사무실 PC 를 팀 서버로**: 설치한 데스크톱 앱이 있는 아무 PC 에서 «이 PC를 팀 서버로»를 켠다. 팀장은 처음 설정에서 GitHub 아이디로 지정한다. 같은 사내망·VPN 의 팀원(팀장 포함)이 붙는다.
- **A. 클라우드**: Render 에 Docker 서비스 + 관리형 Postgres 로 올린다. **무료 플랜에서도 되게** 디스크 없이 동작한다.

진행 순서: 공통 기반 → B → A.

### 해결할 막힘 (앞선 분석 보고)

| # | 막힘 | 해결 |
|---|---|---|
| 1 | 웹 화면이 API 주소를 빌드 때 `localhost` 로 박음 | 서버가 내보내는 웹은 API 를 **같은 주소(same-origin)** 로 부른다 (§4.2) |
| 2 | 웹을 내보내는 곳이 Vite 개발 서버뿐 | API 가 빌드된 웹 화면도 내보낸다 (§4.2) |
| 3 | 설치 앱은 서버를 못 켬 | 서버 묶음(bundle)을 설치 앱에 넣고 앱이 자식 프로세스로 켠다 (§4.5) |
| 4 | 개발 로그인을 사내망에 열면 누구나 팀장 | 팀 서버 모드는 GitHub 로그인만, 개발 모드는 `127.0.0.1` 에만 연다 (§4.1, §4.3) |
| 5 | 배포 파일 없음 | Dockerfile + `render.yaml` + 배포 안내서 (§4.7) |
| 6 | 웹·API 를 다른 사이트에 두면 `SameSite=Lax` 쿠키가 끊김 | 웹과 API 를 한 주소로 합친다. 나눠 두는 구성은 지원하지 않는다 (§4.2) |

### 범위 밖

- 여러 팀이 한 서버를 같이 쓰는 것, 조직 간 격리(Postgres RLS). 한 팀에 한 서버라 필요 없다.
- KMS 키 관리. 마스터 키는 지금처럼 파일 또는 `CP_MASTER_KEY` 를 쓴다 (§5).
- 사내망 HTTPS(자체 서명 인증서). 사용자 결정으로 사내망은 http 를 허용한다.
- 지금 이 PC 의 4310 데이터를 팀 서버로 옮기기. 사용자 결정으로 빈 상태에서 시작한다.
- 백업 자동화, macOS 판 팀 서버.
- B 에서 A 로 데이터 옮기기(내장 DB → Postgres). 나중에 따로 기획한다.
- 꺼진 동안의 제출을 모아 두었다가 보내기. 제출은 막고 안내한다(§4.8).

## 2. 사용자가 정한 것 (이 대화)

| 질문 | 답 (원문) |
|---|---|
| 서버 구조 | "한 팀에 한 서버인거지 클라우드 배포도 가능하고 사무실 PC 한대를 서버로 팀장 PC에 연결을 하고 팀원들이 작업하는 방식도 할 수 있도록" |
| 진행 순서 | "응 권장 순서대로 기획서부터 진행해줘" (권장 순서 = 공통 기반 → B → A) |
| 창을 닫을 때 | "트레이에 남겨 계속 켜기 (권장)" |
| 기존 데이터 | "빈 상태로 시작 (권장)" |
| 클라우드 | "Render (권장)" |
| 사내망 보안 | "믿을 수 있는 사내망·VPN에서 http 허용 (권장)" |
| 서버 PC | "아무 PC나, 팀장은 처음 설정에서 지정 (권장)" |
| 서버가 꺼졌을 때 | "제출은 막고 안내, Herdr 상태는 다시 연결되면 최신만 보냄 (권장)" |
| 버전 차이 | "경고만, 큰 버전이 다르면 막음 (권장)" |
| Render 비용·설정 보관 | "무료로 되게, 설정을 DB에 저장" (B→A 옮기기는 고르지 않음 → 범위 밖) |

`[사용자]` 표시는 위 답에 있는 것에만 붙인다. 답을 구현하려고 덧붙인 세부는 `[기본값·조정 가능]` 또는 `[기술 추천]` 이다.

## 3. 근거 문서 (원문 인용)

- `CLAUDE.md` 관례: "비밀은 `deploy/secrets.ts` seal/open 으로 저장하고 응답·감사 로그에 내보내지 않는다."
- `CLAUDE.md` 명령: "마이그레이션: ... (pglite 는 자동 적용, Postgres 는 `pnpm db:migrate` 를 사용자가)"
- `.claude/KIT.md` §4: "마이그레이션은 만들기(generate)까지만. 적용은 사람이 SQL 을 검토한 뒤 직접 합니다."
- `README.md` 주의: "**로컬 키**: `LocalKeyManager`는 개발 전용입니다. 실제 고객 시크릿을 받기 전에 AWS KMS 또는 Cloud KMS 구현으로 바꿉니다."
- `apps/api/src/auth/config.ts`: "dev: x-user-id 헤더로 사용자를 고른다. 로컬 개발·테스트 전용이며 운영(NODE_ENV=production)에서는 켤 수 없다."
- `apps/api/src/main.ts`: `await app.listen(port, "0.0.0.0");` (개발 모드도 모든 네트워크에 열려 있음, 막힘 4)
- `apps/web/src/api.ts`: `const BASE = import.meta.env.VITE_API_URL ?? "http://localhost:4000";` (막힘 1)
- `apps/api/src/http/auth.controller.ts`: 쿠키 `"SameSite=Lax"`, `Secure` 는 `cookieSecure`(= `API_PUBLIC_URL` 이 `https://`) 일 때만 (막힘 6)
- `apps/api/src/setup/setup.controller.ts`: `const isLocal = (u: string) => /^https?:\/\/(localhost|127\.0\.0\.1|\[::1\])(:\d+)?(\/|$)/.test(u);` 와 "웹훅: 공개 주소면 바로, 이 PC(localhost)면 중계 채널을 만들어 그리로" (사설 IP 는 공개 주소로 잘못 판단됨)
- `apps/api/src/setup/setup.controller.ts`: "서버를 다시 시작한다: 개발 실행(tsx watch)이면 main.ts 시각을 바꿔 다시 띄우게 하고, 아니면 종료해 프로세스 관리자가 다시 띄운다"
- `apps/api/src/setup/store.ts`: 처음 설정은 `.data/setup.json` 에 저장하고 비밀값은 `seal` 한다. "로그인도 같은 App으로 (따로 OAuth App을 만들 필요가 없다)"
- `apps/api/src/deploy/secrets.ts`: "마스터 키: CP_MASTER_KEY(base64 32바이트). 없으면 apps/api/.data/master.key를 처음 한 번 만들어 쓴다 (권한 0600)."
- `apps/api/src/main.ts`: "웹훅이 한 번도 오지 않은 GitHub 설치는 1분마다 GitHub 을 직접 확인해 티켓 상태를 맞춘다 (CP_POLL_SECONDS=0 이면 끔)"
- `apps/desktop/src/main.ts`: 설치본에서 이 PC 서버는 꺼져 있음 `canLocal: !app.isPackaged`
- `apps/desktop/scripts/package.mjs`: "esbuild 로 main·preload 를 파일 하나씩으로 묶고(@cp/agent·@cp/shared·DB 드라이버 포함)"
- `apps/api/tsconfig.json`: `emitDecoratorMetadata` 없음, 서비스는 `useFactory` 로, 컨트롤러는 명시적 `@Inject(...)` 로 주입받는다 (`http/app.module.ts`). 그래서 esbuild 로 묶어도 Nest 주입이 깨지지 않는다 (tsx 도 타입 메타데이터 없이 이미 같은 조건에서 돈다).

## 4. 결정

표시: **[근거]** 근거 있음 · **[사용자]** 이 대화에서 정함 · **[기본값·조정 가능]** · **[기술 추천]** 선택지 중 추천.

### 4.1 서버 실행 모드 (구조)

| 모드 | 켜는 법 | 로그인 | 여는 주소 |
|---|---|---|---|
| 개발 (지금) | `pnpm dev`, `start-desktop.cmd` | 개발(`x-user-id`) 또는 GitHub | **`127.0.0.1` 만** (바뀜) |
| 팀 서버 | `CP_TEAM_SERVER=1` (B 는 앱이, A 는 `NODE_ENV=production` 도 함께) | **GitHub 만** | `0.0.0.0` |

- 개발 모드도 `CP_LISTEN_HOST=0.0.0.0` 으로 열 수 있다. 기본은 `localhost`(Fastify 가 127.0.0.1 과 ::1 모두에 연다). **[기술 추천]**
- 팀 서버 모드에서 `AUTH_MODE=dev` 면 시작을 거부한다. 문구: "팀 서버에서는 개발용 로그인을 쓸 수 없습니다. GitHub App 을 먼저 설정하세요". **[근거: auth/config.ts 의 운영 차단과 같은 규칙]**
- `x-user-id` 헤더는 팀 서버 모드에서 완전히 무시한다(401). **[기술 추천]**

### 4.2 웹 화면 내보내기 (기술·계약)

- API 가 빌드된 웹(`apps/web/dist`)을 내보낸다. 위치는 `CP_WEB_DIR`, 없으면 내보내지 않는다(개발은 지금처럼 Vite).
  - `GET /` → `index.html` (캐시 안 함), `GET /assets/*` → 파일 (해시 이름이라 1년 캐시), `favicon.png`, `apple-touch-icon.png`.
  - 웹은 경로 라우팅이 없다(`?project=` 만 씀). 그래서 그 밖의 경로는 지금처럼 API 가 받는다. 모르는 경로는 404 그대로.
- 웹의 API 주소: `VITE_API_URL` 이 주소면 그 주소, `same-origin` 이거나 빌드에 없으면 `location.origin`(개발 서버에서 비어 있으면 지금처럼 `http://localhost:4000`). 팀 서버용 빌드는 `VITE_API_URL=same-origin` 으로 만든다(저장소 `.env` 에 주소가 있어도 덮도록). **[기술 추천, 구현에서 확정]**
- CSP `connect-src 'self'` 에 API 주소를 더하던 것은 팀 서버 빌드에서 `'self'` 만 남는다.
- `CORS_ORIGINS` 의 기본값은 팀 서버 모드에서 `API_PUBLIC_URL` 하나. 데스크톱 앱도 이 주소의 웹을 연다(`/auth/config` 의 `webUrl` = `API_PUBLIC_URL`).
- 웹과 API 를 다른 사이트로 나눠 두는 구성은 지원하지 않는다. 안내서에 적는다. **[근거: 막힘 6]**

### 4.3 팀 서버 모드의 처음 설정 (동작)

GitHub App 이 아직 없으면 서버는 **처음 설정 상태**로 켜진다.

- 열리는 것: `/health`, `/auth/config`, `/setup/*`, 웹 화면. 나머지 API 는 503 `{"error":"setup_required","message":"처음 설정 전입니다. 팀장이 시작하기에서 GitHub App 을 만들어야 합니다"}`.
- 팀장은 웹 화면 시작하기 → «GitHub App 자동 만들기» → 처음 설정 코드 입력 (기존 흐름). 끝나면 서버가 다시 시작된다(exit 0 → B 는 앱이, A 는 Render 가 다시 띄움). **[근거: setup.controller.ts 재시작 규칙]**
- 처음 설정 코드를 어디서 보나: B 는 그 PC 앱의 팀 서버 화면에, A 는 Render 로그에. 코드는 `CP_DATA_DIR/setup-code.txt` 에도 있다. **[근거: store.ts]** 지금 화면·오류 문구에 박힌 `apps/api/.data/setup-code.txt`(`setup.controller.ts:62`, `TemplateSettings.tsx:767`)는 "서버를 켠 창(팀 서버면 그 PC 의 팀 서버 화면 또는 서버 로그)"으로 바꾼다.
- 팀장 지정: 처음 설정 화면에서 **손으로 적은** GitHub 아이디(`adminLogin`)가 첫 프로젝트의 팀장으로 등록되고, 그 아이디로 로그인하면 팀장으로 들어간다. 로그인으로 확인한 아이디가 아니므로 처음 설정 코드를 아는 사람(= 서버 PC 화면이나 서버 로그를 볼 수 있는 사람)만 할 수 있게 하는 것이 보호 장치다. **[근거: setup.controller.ts:95, store.ts applyAdmin]** 사무실 PC 에서는 서버만 켜고 그 PC 에서 아무도 로그인하지 않아도 된다. **[사용자: 아무 PC나]**
- 지금 4310 데이터는 옮기지 않는다. **[사용자: 빈 상태로 시작]** 데모 데이터(`DEV_SEED`)도 넣지 않는다 **[기술 추천: 데모 사용자(demo-lead 등)가 실제 팀 서버에 섞이지 않게]**. 대신 `applyAdmin` 이 프로젝트가 없으면 "내 조직 / 첫 프로젝트(PRJ)" 를 하나 만든다(지금 동작 그대로).
- 팀원 참여: 팀장이 설정 → 멤버에서 GitHub 아이디와 역할로 초대해야 들어온다. 초대 안 된 사람은 로그인해도 프로젝트가 없다. **[근거: docs/guide.md 6장 "팀원을 초대하려면?"]**
- 팀원 PC 의 원래 로컬 데이터: 건드리지 않는다. 앱은 붙을 서버만 바꾼다(`server.json`). 개발용 로컬 서버를 쓰던 사람은 그 데이터가 그대로 남는다. **[근거: desktop server-config.ts]**

### 4.4 주소와 웹훅 (동작)

- `isLocal` 을 "GitHub 이 닿을 수 없는 주소"로 넓힌다: localhost, 127.0.0.0/8, ::1, **10/8, 172.16/12, 192.168/16, 100.64/10(Tailscale), `*.local`, 점 없는 PC 이름**. 이런 주소면 웹훅은 smee 중계, 아니면 직접. **[기술 추천]**
- 중계를 못 쓰거나 끊겨도 1분마다 GitHub 을 직접 확인하는 기존 기능으로 상태가 맞춰진다. **[근거: main.ts]**
- B 의 `API_PUBLIC_URL`: 앱이 PC 의 사설 IPv4 와 PC 이름을 후보로 보여 주고 팀장이 고른다. 기본 추천은 첫 사설 IPv4. **[기본값·조정 가능]**
- 고른 주소가 공인 IP 면 경고: "이 주소는 인터넷에서 보일 수 있습니다. 팀 서버는 사내망·VPN 안에서만 쓰세요". **[사용자: 사내망 http 허용 + 공인 IP 경고]**
- GitHub App 의 콜백 주소는 처음 설정 때의 `API_PUBLIC_URL` 로 고정된다. 주소가 바뀌면 로그인이 깨지므로, 시작할 때 저장된 주소와 지금 고른 주소가 다르면 앱이 알린다: "GitHub App 에 등록된 주소(…)와 다릅니다. PC 의 IP 를 고정하거나 GitHub App 설정에서 콜백 주소를 바꾸세요". **[기술 추천]**
- 확인 필요(구현 첫 작업에서 실제로 확인): GitHub App 매니페스트가 `http://192.168.x.x:포트` 콜백을 받아 주는지. 안 받으면 B 의 로그인 설계를 다시 정한다.

### 4.5 B. 설치 앱의 «이 PC를 팀 서버로» (구조·동작)

- **서버 묶음**: `scripts/bundle-server.mjs` 가 `apps/api/src/main.ts` 를 esbuild 로 한 파일로 묶고, drizzle 마이그레이션 폴더·PGlite 자원 파일(.wasm·.data)·`apps/web/dist`·키트 파일을 옆에 둔다. 데스크톱 설치본과 Docker 가 **같은 묶음**을 쓴다. **[기술 추천]**
- 실행: 앱이 `process.execPath` 를 `ELECTRON_RUN_AS_NODE=1` 로 자식 프로세스로 띄운다(Node 따로 설치 불필요). cwd 는 데이터 폴더. **[기술 추천]**
- 데이터 폴더: `%APPDATA%\Control Plane\team-server\` (`CP_DATA_DIR`). 안에 `pg/`, `master.key`, `setup.json`, `setup-code.txt`, `server.log`. **[기본값·조정 가능]**
- 포트: **4320** (개발용 4310 과 겹치지 않게). 쓰고 있으면 4321~4329 중 빈 곳. **[기본값·조정 가능]**
- DB: PGlite 파일 DB. 시작할 때 자동 마이그레이션(지금과 같음). **새 마이그레이션이 있으면 적용 전에 `pg/` 를 `backups/pg-<날짜시각>/` 로 복사**하고 최근 3개만 둔다. **[기본값·조정 가능]**
- 종료 코드 0 이면 다시 띄운다(처음 설정 후 재시작). 0 이 아니면 3번까지 다시 띄우고, 그래도 안 되면 화면에 로그와 함께 알린다. **[기술 추천]**
- 서버 PC 에서 누가 작업도 한다면(팀장 PC 인 경우) 같은 앱에서 그 서버로 붙는다(주소 = `http://127.0.0.1:포트` 가 아니라 고른 `API_PUBLIC_URL`. 로그인 콜백을 하나로 맞추기 위해). **[기술 추천]**
- 서버 PC 의 절전: 절전에 들어가면 팀원이 끊긴다. 팀 서버 화면에 "이 PC 가 절전에 들어가면 팀원이 끊깁니다. 전원 설정에서 절전을 끄세요"를 보여 준다. 앱이 전원 설정을 바꾸지는 않는다. **[기술 추천]**
- 화면 «팀 서버» (서버 주소 화면에 버튼 «이 PC를 팀 서버로 쓰기» 추가):
  - 상태: "팀 서버 켜짐 · http://192.168.0.10:4320" / "꺼짐" / "처음 설정 전" (+ 처음 설정 코드).
  - 주소 고르기, «팀원 안내 복사»(주소와 참여 순서를 글로 복사. 초대 링크 `controlplane://open` 은 프로젝트 id 가 있어야 해서 쓰지 않음), 처음 설정 전이면 «브라우저에서 처음 설정 열기»(앱 창 안에서는 GitHub 로 가는 폼 전송을 앱이 바깥 브라우저로 돌려 내용이 사라지므로), «데이터 폴더 열기», «로그 열기», «팀 서버 끄기».
  - 안내 문구: "같은 사내망·VPN 의 팀원만 붙을 수 있습니다. 이 PC 가 켜져 있어야 팀원이 보드·제출·알림을 씁니다."
- Windows 방화벽: 처음 열 때 Windows 가 묻는 창이 뜬다. 앱은 그 전에 "Windows 가 허용할지 물으면 «개인 네트워크»를 허용하세요"를 보여 준다. 앱이 방화벽 규칙을 직접 만들지는 않는다. **[기술 추천]**

### 4.6 트레이 상주 (동작)

- 창을 닫으면 앱은 트레이에 남고 서버는 계속 돈다. «팀 서버 끄고 종료»로만 완전히 끈다. Windows 시작 때 자동 실행은 켜고 끌 수 있다. **[사용자: 트레이에 남겨 계속 켜기]**
- 트레이 아이콘은 팀 서버가 켜져 있을 때만 둔다. **[기본값·조정 가능]**
- 처음 창을 닫을 때 한 번 알림 **[기본값·조정 가능]**: "팀 서버는 계속 켜져 있습니다. 끄려면 트레이 아이콘에서 «팀 서버 끄고 종료»를 누르세요."
- 트레이 메뉴: «열기», «팀원 안내 복사», «Windows 시작 때 자동 실행»(체크), «팀 서버 끄고 종료».
- «Windows 시작 때 자동 실행» 기본값: **꺼짐**. 켜면 로그인 때 창 없이 트레이로 시작해 팀 서버를 켠다. **[기본값·조정 가능]**
- 팀 서버가 꺼져 있으면 지금처럼 창을 닫으면 종료.

### 4.7 A. Render (구조) **[사용자: Render, 무료로 되게, 설정을 DB에 저장]**

- `Dockerfile` (저장소 루트): pnpm 설치 → 빌드 → 서버 묶음 → 실행 이미지에는 묶음만. `NODE_ENV=production`, `CP_TEAM_SERVER=1`, `CP_WEB_DIR` 고정.
- `render.yaml`: 웹 서비스(Docker, `plan: free`) + Postgres(`plan: free`). **디스크 없음.**
  - 디스크가 없으므로 다시 배포하면 컨테이너 파일은 사라진다. 그래서 잃으면 안 되는 것을 파일에 두지 않는다:
    - 처음 설정(GitHub App 값) → **DB 의 서버 설정 표** (§5).
    - 마스터 키 → 환경 변수 `CP_MASTER_KEY` (필수). 팀 서버 모드 + Postgres 인데 `CP_MASTER_KEY` 가 없으면 시작을 거부한다: "클라우드 팀 서버에는 CP_MASTER_KEY(base64 32바이트)가 필요합니다. Render 는 render.yaml 로 만들면 저절로 넣습니다. 안내서(docs/team-server.md)를 보세요". (구현) 값은 `render.yaml` 의 `generateValue: true` 로 Render 가 만든다(base64 256비트 = 필요한 모양과 같음, Render 문서 blueprint-spec). 사용자는 대시보드에서 값을 보고 따로 적어 둔다(백업).
    - 처음 설정 코드는 잃어도 된다(다시 켜면 새로 만들어 로그에 찍음).
  - `API_PUBLIC_URL` 은 비어 있으면 Render 가 주는 `RENDER_EXTERNAL_URL`(`https://<이름>.onrender.com`)을 쓰고, 포트는 Render 의 `PORT`(기본 10000)를 쓴다(구현: `bundle-env.ts`). 자기 도메인이면 사용자가 `API_PUBLIC_URL` 을 넣는다. `DATABASE_URL` 은 Render Postgres 에서 받는다.
- **무료 플랜의 한계** (안내서와 시작하기 화면에 적는다. 문서로 숫자를 다시 확인한다):
  - (Render 문서 2026-12 확인) 웹 서비스는 15분 동안 요청이 없으면 잠들고, 다음 요청 때 깨는 데 약 1분 걸린다. 잠든 동안 1분마다 GitHub 확인과 실시간 알림이 멈춘다. 웹훅은 직접 받으므로 깨어나면 들어온다.
  - 무료 Postgres 는 만든 지 30일 뒤 만료되고, 14일 안에 유료로 올리지 않으면 지워진다. 작업 공간당 하나, 1GB.
  - 그래서 무료는 "써 보기"용, 계속 쓰려면 유료 플랜으로 올린다고 안내한다. 유료로 올려도 코드·설정은 그대로.
- 마이그레이션: Postgres 는 자동 적용하지 않는다. 안내서에 "배포 전에 `DATABASE_URL=<Render 외부 주소>?sslmode=require pnpm db:migrate` 를 직접"으로 적는다. **[근거: CLAUDE.md, KIT §4]** (Render 문서: 무료 플랜에는 preDeployCommand 가 없다.) 팀 서버 + Postgres 는 시작할 때 적용 수를 세어, 빠졌으면 "DB 에 마이그레이션이 다 적용되지 않았습니다 (적용 a / 필요 b)…"를 찍고 종료 코드 1 로 끝난다(배포 실패로 보임).
- HTTPS 는 Render 가 준다. 그래서 쿠키는 `Secure` 로 나간다. **[근거: cookieSecure]**
- 안내서 `docs/team-server.md`: B 와 A 의 처음 설정 순서, 팀원 초대, 백업, 주소 바꾸기, 자주 묻는 질문.

### 4.8 서버가 꺼졌을 때와 버전 차이 (동작)

- 서버가 꺼졌거나 닿지 않을 때 팀원 앱 **[사용자: 제출은 막고 안내]**:
  - 머리말의 기존 "실시간 끊김" 표시 그대로.
  - «제출»·«내 PC로 가져오기» 등 서버가 필요한 버튼을 누르면 "팀 서버에 연결되지 않았습니다. 팀 서버 PC 가 켜져 있는지 확인하세요" 를 보여 주고 아무것도 보내지 않는다. 작업 폴더의 작업물은 그대로 둔다.
  - Herdr: 데스크톱 앱은 지금도 보내기에 성공해야 `last` 를 바꾸므로, 다시 붙으면 그때의 상태만 보낸다. 꺼진 동안의 중간 상태 알림은 없다. **[근거: desktop/src/main.ts herdrTick "서버가 잠깐 꺼져 있으면 다음에 다시"]**
- 버전 **[사용자: 경고만, 큰 버전이 다르면 막음]**:
  - `GET /health` 가 `{ ok: true, version: "<서버 버전>" }` 를 준다. 버전은 서버 묶음을 만들 때 데스크톱 `package.json` 의 `version` 을 넣는다(앱과 서버가 같은 번호를 쓴다).
  - 데스크톱 앱이 붙을 때 비교: 주 번호(첫 자리, `0.x` 동안은 둘째 자리까지)가 다르면 연결을 막고 "팀 서버(버전 a)와 이 앱(버전 b)이 맞지 않습니다. 둘 중 오래된 쪽을 업데이트하세요". 그 밖의 차이는 머리말 오른쪽 노란 칩 "팀 서버와 버전이 다릅니다 (서버 a, 내 앱 b)". **[기본값·조정 가능: 0.x 규칙]**
  - 웹 화면은 서버가 내보내므로 늘 서버와 같다.
  - 개발 실행(버전 없음)은 비교하지 않는다.

### 4.9 Herdr 연동이 팀 서버에서 어떻게 되나 (구조, 바뀌는 것 없음)

Herdr 는 각 팀원 PC 에 설치되고 그 PC 의 데스크톱 앱이 조종한다. 앱은 5초마다 탭 상태를 읽어 바뀔 때 **팀 서버**에 알리고, 팀 서버가 보드 배지와 담당자 알림으로 모두에게 보여 준다. 팀 서버로 바뀌는 것은 "알리는 곳"뿐이다. **[근거: README.md "Herdr 연동"]**

## 5. 저장 위치 (기술)

- **서버 설정 표** (새 표, 마이그레이션 만들기까지만): 처음 설정(`setup.json` 의 `github`, `adminLogin`, `adminApplied`, `webhookProxyUrl`, `vercel`)을 DB 로 옮긴다. 비밀값은 지금처럼 `seal` 해서 넣는다. **[사용자: 설정을 DB에 저장]**
  - 모양(제안, db-schema 담당이 확정): `server_settings(key text primary key, value jsonb not null, updated_at timestamptz not null default now())`. 행 하나 `key = 'setup'`.
  - 한 팀에 한 서버라 조직별로 나누지 않는다.
  - 옮기기: 시작할 때 DB 에 `setup` 행이 없고 `setup.json` 이 있으면 한 번 옮기고 파일 이름을 `setup.json.moved` 로 바꾼다(지금 4310 처럼 이미 설정한 서버가 그대로 동작하게).
  - 시작 순서가 바뀐다: 지금은 DB 를 만들기 전에 `applyStoredSetup()` 을 부른다. DB 를 먼저 열고 설정을 읽어 env 빈 칸을 채운 뒤 Nest 모듈을 만든다.
  - B(PGlite)는 시작 때 자동 마이그레이션. A(Postgres)는 사람이 `pnpm db:migrate`. **[근거: CLAUDE.md]**
- **데이터 폴더 한 값**: 아직 파일로 남는 것(`setup-code.txt`, `master.key`(B), `pg/`(B), `api-start.log`)은 `CP_DATA_DIR`(기본 `.data`) 아래로 모은다. 기존 개별 변수(`CP_MASTER_KEY_FILE`, `CP_PGLITE_DIR`)는 그대로 우선한다.
- **마스터 키**: B 는 데이터 폴더의 `master.key`, A 는 `CP_MASTER_KEY` (필수, §4.7). 잃으면 저장한 비밀값(GitHub App 키, 배포 토큰 등)을 못 연다. 안내서에 B 는 "DB 폴더와 `master.key` 를 함께 백업", A 는 "`CP_MASTER_KEY` 를 안전한 곳에 따로 보관"을 적는다. KMS 는 범위 밖(§1).

## 6. 입력과 출력 (API 모양)

새 공개 API 는 없다. 바뀌는 것만:

| 경로 | 바뀜 |
|---|---|
| `GET /auth/config` | `{ mode, webUrl }` 그대로. 팀 서버 모드에서 `webUrl` = `API_PUBLIC_URL` |
| `GET /health` | `{ ok: true, version: string \| null }` (개발 실행은 `null`) |
| `GET /setup/status` | 칸 추가 `teamServer: boolean`. `webhook` 값은 그대로(`"중계(.env)" \| "중계(자동)" \| "없음" \| "직접"`) |
| 처음 설정 전 모든 API | 503 `{ error: "setup_required", message }` (위 문구) |
| `GET /`, `/assets/*` | `CP_WEB_DIR` 이 있을 때 웹 파일 |

데스크톱 내부(IPC, 화면 ↔ 메인):

```ts
type TeamServerState =
  | { state: "off" }
  | { state: "starting" }
  | { state: "setup"; url: string; setupCode: string }   // 처음 설정 전
  | { state: "on"; url: string }
  | { state: "failed"; message: string; logFile: string };
// 후보 주소
type AddressCandidate = { url: string; kind: "private" | "hostname" | "public"; label: string };
```

## 7. 격리·권한 점검

- 새 권한 없음. 팀장 판단은 기존 `require(actor, 권한)` 그대로.
- `grep "x-user-id" apps/api/src` → `auth/config.ts`, `app.module.ts`(CORS 허용 헤더), 요청 훅. 팀 서버 모드에서 요청 훅이 이 헤더를 쓰지 않는지 시험으로 확인한다.
- `grep "listen(" apps/api/src/main.ts` → `"0.0.0.0"` 한 곳. §4.1 로 바꾼다.
- 감사 로그 `http/audit.ts` RULES: 새 쓰기 경로 없음.
- 비밀: 처음 설정 코드는 비밀은 아니지만 팀장만 봐야 한다. B 에서는 그 PC 화면에만, A 에서는 Render 로그에만. API 응답에는 넣지 않는다(지금도 안 넣음).
- 웹 파일 내보내기는 `CP_WEB_DIR` 밖 경로를 읽지 않는다(`..` 막기 시험).

## 8. 검증 방법

| 무엇 | 어떻게 |
|---|---|
| 개발 모드 `127.0.0.1` 바인딩 | 단위 시험 + 실제로 켜서 사설 IP 로 접속하면 거절 |
| 팀 서버 모드 거부 규칙 | 단위 시험: `CP_TEAM_SERVER=1` + dev 로그인 → 시작 실패, `x-user-id` → 401 |
| 처음 설정 상태 503 | API 시험 |
| 웹 내보내기·same-origin | e2e: API 하나만 띄워 `http://127.0.0.1:포트/` 로 보드까지 (가짜 GitHub 로그인, `e2e:auth` 방식) |
| `isLocal` 넓히기 | 단위 시험 (사설 대역·Tailscale·PC 이름·공인) |
| 서버 묶음 | 묶은 `main.js` 를 Node 로 띄워 `/health`, 웹, PGlite 마이그레이션까지 |
| B 설치 앱 | `package --dir` 로 만든 설치본에서 팀 서버 켜기 → 다른 데이터 폴더 → 두 번째 앱(팀원 역할)이 사설 IP 로 붙어 티켓 하나가 양쪽에 보임. 가짜 GitHub 사용 |
| 트레이 | 데스크톱 e2e: 창 닫기 후 `/health` 계속 200, «팀 서버 끄고 종료» 후 닫힘 |
| A Docker | `docker build` 후 새 빈 Postgres 컨테이너와 함께 띄워 `/health`·웹·처음 설정 상태, 다시 띄워도 설정이 남는지(DB 저장) 확인. Render 실제 배포는 사용자가 |
| 설정 DB 저장·옮기기 | API 시험: `setup.json` 이 있는 데이터 폴더로 켜면 DB 로 옮겨지고 파일이 `.moved` 가 됨, 비밀값이 평문으로 DB 에 없음 |
| 서버 꺼짐 | 데스크톱 e2e: 팀 서버를 끈 뒤 «제출» → 안내 문구, 서버 요청 없음 |
| 버전 | 단위 시험(비교 규칙) + 데스크톱 e2e(앱 버전을 `CP_APP_VERSION` 으로 바꿔 칩·막힘) |
| GitHub 콜백에 사설 IP | 실제 GitHub 에서 사용자가 한 번 (가짜 서버로는 확인 불가). 결과에 따라 §4.4 유지/수정 |

외부 서비스는 시험에서 가짜 서버만 부른다 (`CLAUDE.md`).

## 9. 의존성

- 웹 내보내기는 새 패키지 없이 `http/web-files.ts` 로 한다(파일 몇 개뿐이라 `@fastify/static` 이 필요 없음, 구현에서 확정).
- 새 표 `server_settings` (마이그레이션 만들기까지만, 적용은 사람이).
- Electron `Tray`, `app.setLoginItemSettings` (Electron 39 문서 확인).
- PGlite 를 esbuild 로 묶을 때 자원 파일 위치 지정 방법 (PGlite 문서 확인).
- Render Blueprint(`render.yaml`) 문법, 무료 플랜 잠들기·Postgres 만료 조건 (Render 문서 확인).

## 10. 열린 질문

- (구현 중 확인) GitHub App 콜백에 `http://사설IP` 가 되는지. §4.4.
