<p align="center">
  <img src="apps/desktop/assets/icon.png" alt="Baton 아이콘" width="112" />
</p>

<h1 align="center">Baton</h1>

<p align="center">
  기획서를 티켓으로 바꾸고, 할당·작업·제출·검토·배포까지 한 보드에서 잇는 개발 협업 도구<br/>
  <a href="https://github.com/UHO99/Baton/releases/latest"><b>Windows 설치 프로그램 받기</b></a>
</p>

개발자와 기획자는 각자 PC 의 Claude Code 로 작업하고, 직접 commit·push 하지 않고 «제출»만 합니다.
팀장 PC 하나를 팀 서버로 켜면 별도 서버 비용 없이 팀이 함께 쓸 수 있습니다.

## 화면

| 티켓 보드 | 티켓 상세 |
| --- | --- |
| ![티켓 보드: 백로그·할당됨·진행 중·리뷰·완료 칸](docs/images/board.png) | ![티켓 상세: 작업 안내, 담당자, 상태, 하위 티켓, 타임라인](docs/images/ticket.png) |

![마인드맵: 프로젝트 → 토픽 → 티켓을 한눈에](docs/images/mindmap.png)

<sub>스크린샷은 시험용 데모 데이터입니다.</sub>

## 할 수 있는 것

- **기획서 → 티켓**: 기획서를 올리면 데스크톱 앱이 Claude Code 스킬로 상위·하위 티켓 초안을 만들고, 팀장이 승인하면 티켓이 생깁니다.
- **티켓 보드**: 백로그에서 «가져오기», 하위 티켓 위임, 우선순위·토픽·담당자 필터, 보류·취소 칸. 동시에 고쳐도 버전 번호로 충돌을 막습니다.
- **작업과 제출**: 티켓마다 draft 브랜치. 내 PC 로 가져와 작업하고 «제출»하면 다른 사람이 검토해 커밋하고, PR 머지로 완료됩니다.
- **저장소 연동**: GitHub(App)·GitLab·Azure DevOps·Bitbucket. 브랜치 보호, PR 상태를 티켓에 반영, 이미 쓰던 이슈·Jira 가져오기.
- **Notion 연동**: 티켓을 Notion 데이터베이스로 기록하고, Notion 에서 바꾼 상태·새 행·기획서를 가져옵니다.
- **공통 Claude 키트**: 검증 규칙·QA 스킬·.env 출력 막기·보호 브랜치 push 막기 훅·CI 를 PR 로 저장소에 넣습니다.
- **배포·DB**: 배포 대상과 승인, 개발 계정, 마스킹한 DB 사본과 구조 드리프트 감지, ERD·마인드맵·로그 뷰어.
- **실시간·감사**: 바뀐 내용이 바로 반영되고 알림이 오며, 쓰기 작업은 감사 로그에 남습니다.
- **도구**: Windows 데스크톱 앱(터미널·도우미 패널), 명령줄 도구 `baton`, VS Code 확장, Herdr 연동.

## 쓰기 시작하기 (설치본)

1. 설치 프로그램: [Releases](https://github.com/UHO99/Baton/releases/latest) 에서 `Baton-Setup-<버전>.exe` 를 받습니다. 직접 만들려면 `pnpm --filter @cp/desktop package` → `apps/desktop/release/Baton-Setup-<버전>.exe`.
   팀원은 이 파일만 받아 설치하면 됩니다(저장소·pnpm 불필요). 코드 서명을 하지 않아 처음 실행 때 SmartScreen 이 "추가 정보 → 실행"을 묻습니다.
2. **팀장**: 앱을 실행하고 서버 주소 화면에서 **«이 PC를 팀 서버로 쓰기»** → 팀원이 붙을 사내 주소(예: `http://192.168.0.10:4320`) → **«팀 서버 켜기»**
   → **«브라우저에서 처음 설정 열기»** 에서 처음 설정 코드와 내 GitHub 아이디, 첫 프로젝트 키(예: `SHOP`, 비우면 `PRJ`)를 넣고 GitHub App 을 만듭니다 → **«이 팀 서버로 작업하기»** 로 로그인.
   처음 로그인한 팀장이 첫 프로젝트의 팀장이 됩니다. 설정 → 멤버에서 팀원을 GitHub 아이디로 초대합니다.
3. **팀원**: 앱을 실행하고 서버 주소 화면에 팀장이 알려 준 주소를 넣고 **«연결»** → GitHub 으로 로그인. 초대 링크(`baton://…`, 예전 `controlplane://` 도 됩니다)로 열면 주소가 채워져 있습니다.

인터넷 어디서나 붙어야 하면 클라우드(Render)에 올립니다(`Dockerfile`, `render.yaml`).
자세한 순서와 백업·주소 변경은 [`docs/team-server.md`](docs/team-server.md), 화면별 사용법은 [`docs/guide.md`](docs/guide.md) 를 보세요.

## 구성

pnpm + turbo 모노레포입니다.

| 경로 | 내용 |
| --- | --- |
| `apps/api` | NestJS(Fastify) + Drizzle + PostgreSQL(또는 내장 PGlite). 티켓·기획서·연동·배포 API, 비밀값 봉투 암호화. 팀 서버에서는 웹 화면도 내보냅니다 |
| `apps/web` | React 19 + Vite 화면. 티켓 보드, 기획서, 설정, ERD·마인드맵 등 |
| `apps/desktop` | Electron 앱. 서버 주소 화면, «이 PC를 팀 서버로», 작업 폴더·터미널·도우미 패널, 로컬 에이전트 |
| `apps/cli` | 명령줄 도구 `baton` (로그인, 티켓, 키트, DB 구조 올리기 등) |
| `apps/vscode` | VS Code 확장 (내 티켓 보기) |
| `packages/shared` | 역할·권한 매트릭스, 티켓 템플릿·초안 스키마(zod → JSON Schema) |
| `packages/agent` | 로컬 에이전트 (docker·git·claude 점검, 스킬 실행, Herdr 연동) |
| `packages/kit` | 공통 Claude 키트 (규칙·스킬·훅·CI 파일) |
| `plugins/` | Herdr 플러그인과 Herdr 데스크톱 앱 mod |
| `skills/ticket-template` | 기획서 → 티켓 초안 변환 규칙 (Claude Code 가 사용) |
| `docs/` | 사용 안내서, 팀 서버 안내서, 기획서(`specs/`)·작업 계획(`plans/`), CI 예시 |
| `Dockerfile`, `render.yaml` | 팀 서버 클라우드 배포 |
| `docker-compose.yml` | 개발용 인프라: PostgreSQL, S3 호환 저장소(SeaweedFS), 고객 개발 DB 샘플 |

# 개발하기

## 사전 준비 (Windows·macOS 공통)

- Node.js 22 이상, pnpm (`corepack enable`로 활성화)
- Docker Desktop (Docker 로 실행할 때만. Windows는 WSL 2 활성화 필요)
- Claude Code (티켓 양식 스킬 실행용, 본인 Claude 계정으로 로그인)

## Windows 한 번에 검증

탐색기에서 `verify-windows.cmd`를 더블클릭하면 pnpm 준비 → 설치 → 타입 검사 → 테스트 → 빌드 → 브라우저 E2E를
차례로 실행하고 결과를 `verify-log.txt`에 남깁니다. 관리자 권한은 필요 없습니다.

## 데스크톱 앱 바로 실행 (Windows)

`start-desktop.cmd`를 더블클릭하면 내장 DB로 API(4310)와 웹(5173)을 띄운 뒤 Electron 창을 엽니다.
설치 없이 설치본만 확인하려면 `pnpm --filter @cp/desktop package --dir` (→ `release/win-unpacked`),
점검 시험은 `npx playwright test -c playwright.desktop.config.ts tests-desktop/packaged.spec.ts`.

고른 서버는 앱 사용자 폴더의 `server.json` 에 남아 다음부터 바로 붙습니다. 바꾸려면 시작하기 → 데스크톱 앱 → **서버 주소 바꾸기**.
초대 링크(`baton://open?project=…&api=…`)만으로 서버를 바꾸지는 않습니다. 서버의 웹 화면이 안 열리면 빈 창 대신 서버 주소 화면이 뜨고,
서버가 다시 켜지면 저절로 다시 붙습니다.

## 가장 빠른 실행 (Docker 없이)

```bash
corepack enable
pnpm install
pnpm dev:lite      # 내장 DB(PGlite, apps/api/.data/pg에 저장) + 데모 데이터 자동 생성
```

웹 http://localhost:5173 , API http://localhost:4000 . 데이터를 지우려면 `apps/api/.data` 폴더를 삭제합니다.

## Docker로 실행 (운영과 같은 PostgreSQL)

```bash
corepack enable
pnpm install
cp .env.example .env          # PowerShell: Copy-Item .env.example .env
pnpm infra:up                 # PostgreSQL, SeaweedFS, 고객 DB 샘플
pnpm db:migrate
pnpm db:seed                  # 데모 조직·프로젝트·팀장/개발자/기획자 생성
pnpm dev                      # API http://localhost:4000 + 웹 http://localhost:5173
```

데스크톱 앱은 다른 터미널에서 `pnpm dev:desktop`으로 실행합니다. (API와 웹이 먼저 떠 있어야 합니다)

화면 오른쪽 위 "개발용 사용자 전환"으로 팀장·개발자·기획자를 바꿔 가며 흐름을 확인할 수 있습니다.

## 지금 동작하는 흐름

1. 팀장이 티켓을 만들고, 개발자가 백로그에서 "가져오기"(동시에 눌러도 한 명만 성공)
2. 개발자가 자기 티켓 아래 하위 티켓을 만들어 기획자에게만 위임
3. 누구나 기획서를 제출 → 데스크톱 앱에서 "Claude 스킬로 티켓 초안 만들기"
   (또는 웹에서 수동 양식으로 초안 업로드)
4. 서버는 Claude를 부르지 않고 초안을 템플릿 스키마로 검증만 함 → 팀장 승인 시 상위·하위 티켓 생성
   - 작업: 담당자가 draft 브랜치를 만들면 진행 중 → 내 PC로 가져와 작업 → **제출**하면 리뷰 → 다른 사람이 수락하면 draft 브랜치에 커밋 → PR 머지로 완료.
     **개발자·기획자 모두 직접 commit·push 하지 않고 제출만 합니다** (AI 에 넘기는 티켓 맥락에도 같은 규칙이 들어 있음)
5. 상태 변경은 버전 번호로 충돌을 막음 (동시에 수정하면 늦은 쪽이 거부됨)

## 테스트

```bash
pnpm test        # 공통 스키마·권한, API 도메인(PGlite 내장 DB), 에이전트
pnpm typecheck
pnpm build
```

API 테스트는 PGlite(메모리 PostgreSQL)를 써서 Docker 없이도 돌아갑니다.

### 페르소나 QA

- `apps/api/src/http/persona.test.ts`: 팀장·개발자·기획자의 흐름과 실수(잘못된 ID, 깨진 JSON, 권한 밖 동작,
  동시 승인, CORS)를 HTTP 레벨에서 재현합니다. `pnpm test`에 포함됩니다.
- `e2e/tests-desktop/persona-desktop.spec.ts`: 실제 데스크톱(Electron) 앱을 띄워 같은 페르소나 흐름을 따라가고,
  기획자 단계에서 이 PC의 Claude Code로 실제 스킬 변환을 실행합니다. Windows에서는 `scripts/windows/qa-desktop.cmd`를 더블클릭하면
  되고, 단계별 화면과 요약이 `e2e/desktop-qa/`에 남습니다. (`QA_SKIP_SKILL=1`이면 스킬 대신 수동 양식 사용)
- `e2e/tests/persona.spec.ts`: 브라우저에서 팀장 → 개발자 → 기획자 → 팀장 순으로 실제 클릭 흐름을 따라갑니다.
  API(메모리 내장 DB)와 웹을 E2E 전용 포트(4100/5174)로 알아서 띄우므로 Docker도, 개발 서버도 필요 없습니다.

  ```bash
  pnpm e2e:install   # 처음 한 번: Playwright용 Chromium 설치
  pnpm e2e           # 실패하면 e2e/playwright-report 에 화면·추적 기록이 남습니다
  ```

## 주의

- **개발 모드 인증**: GitHub 로그인을 설정하지 않은 개발 실행에서는 `x-user-id` 헤더로 사용자를 바꿉니다(화면 오른쪽 위 "개발용 사용자 전환").
  `NODE_ENV=production` 과 팀 서버에서는 켜지지 않고 GitHub 로그인만 씁니다.
- **개발 서버는 이 PC 에서만 열립니다**: 개발 실행은 `localhost` 에만 열어, 개발용 로그인이 사내망에 열리지 않게 합니다.
  다른 PC 에서 붙어야 하면 `CP_LISTEN_HOST=0.0.0.0` (GitHub 로그인일 때만 권장). 팀이 함께 쓰는 서버는 팀 서버(`CP_TEAM_SERVER=1`)로 켭니다: 사무실 PC 는 데스크톱 앱의 «이 PC를 팀 서버로 쓰기», 클라우드는 `Dockerfile`·`render.yaml`. 순서는 `docs/team-server.md`, 설계는 `docs/specs/team-server.md`.
- **데이터 폴더**: 처음 설정 코드·마스터 키·내장 DB·시작 기록은 `CP_DATA_DIR`(기본 `.data`) 아래에 둡니다. 처음 설정(GitHub App 값)은 DB(`server_settings`)에 두며, 예전 `.data/setup.json` 은 처음 시작 때 DB 로 옮기고 `setup.json.moved` 로 남깁니다.
- **로컬 키**: `LocalKeyManager`는 개발 전용입니다. 실제 고객 시크릿을 받기 전에 AWS KMS 또는 Cloud KMS 구현으로 바꿉니다.
- **Claude Code `--bare` 금지**: bare 모드는 claude.ai 구독 로그인을 쓰지 않고 API 키를 요구합니다.
  "제출자 개인 계정으로 실행, SaaS 비용 0원" 설계를 지키기 위해 스킬 규칙은 `--append-system-prompt-file`로 넘깁니다.
- **줄바꿈**: `.gitattributes`로 저장소 안 텍스트를 LF로 고정했습니다. Windows에서도 그대로 두세요.

## 남은 일

- [ ] PostgreSQL RLS 정책으로 테넌트 격리
- [ ] 비밀값 열쇠를 AWS KMS·Cloud KMS 로 (지금은 `LocalKeyManager`)
- [ ] 데스크톱 앱 코드 서명·자동 업데이트, macOS 설치본

## GitHub 로그인

`GITHUB_CLIENT_ID`가 없으면 **개발 모드**로 동작합니다. 로그인 없이 화면 오른쪽 위에서 사용자를 바꿔 가며 씁니다.
운영(`NODE_ENV=production`)에서는 개발 모드가 켜지지 않습니다.

실제 GitHub 로그인을 쓰려면:

1. GitHub → Settings → Developer settings → OAuth Apps → **New OAuth App**
   - Homepage URL: `http://localhost:5173`
   - Authorization callback URL: `http://localhost:4310/auth/github/callback` (start-desktop.cmd 기준 API 포트)
2. 저장소 루트의 `.env`에 아래를 넣고 서버를 다시 띄운다.
   ```
   GITHUB_CLIENT_ID=<Client ID>
   GITHUB_CLIENT_SECRET=<Generate a new client secret 으로 만든 값>
   API_PUBLIC_URL=http://localhost:4310
   ```
3. 처음 로그인한 사람은 프로젝트가 없습니다. 팀장이 **설정 → 멤버**에서 GitHub 아이디로 초대합니다.
   데모 데이터의 팀장(`demo-lead`)은 실제 GitHub 아이디가 아닙니다. `.env`를 넣기 전에 개발 모드에서
   팀장으로 전환해 **설정 → 멤버**에서 본인 GitHub 아이디를 팀장으로 초대해 두면, 로그인하자마자 팀장으로 들어갑니다.

동작 방식

- 웹: GitHub 로그인 → API 콜백 → HttpOnly 세션 쿠키. 상태를 바꾸는 요청은 `x-cp-csrf` 헤더가 있어야 한다(CSRF 방지).
- 데스크톱: 앱 안에 로그인 창을 띄우지 않고 **기본 브라우저**로 로그인한다. 결과는 앱이 잠시 여는
  `http://127.0.0.1:<임의 포트>/callback`으로 일회용 코드가 전달되고(60초, 1회), 앱이 세션 토큰으로 바꿔 앱 쿠키에 저장한다.
- 요청 권한은 `read:user`(아이디·이름 확인)뿐이다. 저장소 권한은 4단계 GitHub App 설치 토큰으로 따로 받는다.
- 세션·state·일회용 코드는 해시로만 저장한다.

테스트는 가짜 GitHub 서버(`apps/api/src/dev/mock-github.ts`)로 돌아간다: `pnpm e2e:auth`, `pnpm e2e:desktop-auth`.

## GitHub App (저장소 연동)

`GITHUB_APP_ID`가 없으면 저장소 기능은 꺼져 있고, 설정 화면과 티켓 상세에 안내만 보입니다.

1. GitHub → Settings → Developer settings → **GitHub Apps → New GitHub App**
   - **Callback URL**: `http://localhost:4310/github/setup`, **Request user authorization (OAuth) during installation** 켜기
     (설치하고 돌아올 때 "그 사람이 정말 그 설치에 접근할 수 있는지" 확인하는 데 쓴다. 꺼져 있으면 연결을 거부한다.
     이 옵션을 켜면 GitHub이 Setup URL 칸을 막고 설치 뒤 Callback URL로 보낸다. 그래서 주소는 Callback URL 칸에 넣는다)
   - 무료 플랜에서는 기본 브랜치 보호(Ruleset)가 **공개 저장소에서만** 된다. 비공개 저장소는 Pro·Team 이상.
   - Webhook URL: 로컬 개발이면 smee.io 채널 주소 (아래 **웹훅 중계**)
   - Webhook secret: 임의의 긴 값 (`.env`의 `GITHUB_WEBHOOK_SECRET`와 같게)
   - 권한: Contents(Read & write), Administration(Read & write), Metadata(Read), Pull requests(Read)
   - 이벤트 구독: Pull request, Push, Installation, Installation repositories
2. App을 만든 뒤 Private key를 내려받아 `apps/api/.keys/github-app.pem`에 두고 (`.env`의 경로는 저장소 루트 기준, apps/api 기준 모두 찾는다), `.env`에 App ID·Slug·Client ID/Secret·Webhook secret을 넣는다. (`.env.example` 참고)
### 웹훅 중계 (로컬 PC에서 PR 상태를 티켓에 반영)

GitHub은 내 PC의 localhost로 직접 보낼 수 없어서 smee.io 채널을 거쳐 받습니다. 설치할 것은 없습니다.

1. 브라우저에서 https://smee.io/new → 채널 주소(`https://smee.io/...`)를 복사
2. `.env`에 `WEBHOOK_PROXY_URL=<채널 주소>`
3. GitHub App 설정 → **Webhook: Active** 체크, **Webhook URL**에 채널 주소, **Webhook secret**은 `.env`의 `GITHUB_WEBHOOK_SECRET`과 같은 값 →
   **Permissions & events → Subscribe to events**에서 **Pull request**, **Push** 체크 (권한이 바뀌면 설치 화면에서 승인)
4. `start-desktop.cmd` 로 켠 데스크톱 앱이 API 와 함께 웹훅 중계도 켭니다 (창은 따로 뜨지 않고, 기록은 `apps\desktop\.dev\servers.log`). 따로 띄우려면 `webhook-relay.cmd`.
5. 설정 화면의 **웹훅: N분 전에 마지막으로 받음**으로 들어오는지 확인합니다. `servers.log` 에도 `[relay] pull_request.opened → 201 pr_opened` 처럼 한 줄씩 남습니다 (`webhook-relay.cmd` 로 띄웠으면 그 창에).

받으면 일어나는 일:
- draft 브랜치(또는 제목에 티켓 키)로 **PR을 열면 → 리뷰**, **머지하면 → 완료**, 머지 없이 닫으면 리뷰 → 진행 중
- 담당자는 직접 push 하지 않으므로, draft 브랜치를 **만들거나 연결하면 할당됨 → 진행 중** (예외로 push 권한이 있는 사람이 처음 push 해도 진행 중)
- App 설치를 지우거나 저장소를 빼면 연결도 정리

서명이 틀린 요청(남이 채널 주소로 보낸 것)은 401로 버립니다. 같은 전달 ID는 한 번만 처리합니다.

3. 팀장: **설정 → GitHub 저장소 → GitHub App 설치** → 저장소 선택 → **연결** → **기본 브랜치 보호 규칙 적용**
   - GitHub에 **이미 App을 설치해 두었다면** "GitHub App 설치" 대신 **이미 설치한 App 가져오기**를 누른다.
     (이미 설치된 상태로 설치 화면에 가면 GitHub 설정 화면에서 끝나 이쪽으로 돌아오지 않는다)
     App 사용자 인증을 거쳐 그 GitHub 계정이 접근할 수 있는 설치만 가져온다. 하나면 바로 연결되고, 여럿이면 화면에서 고른다.
     다른 조직에 이미 연결된 설치는 후보에서 빠진다.

동작

| 기능 | 내용 |
|---|---|
| 기본 브랜치 보호 | Ruleset: PR 필수 + 승인 1명, 강제 푸시·삭제 금지 |
| draft 브랜치 | 티켓 상세 → `draft/<티켓키>-<담당자 GitHub 아이디>`를 기본 브랜치에서 생성 (팀장·개발자, 또는 그 티켓 담당자) |
| 읽기 전용 토큰 | `POST /projects/:id/github/read-token` → 이 저장소 하나, contents:read, 1시간 (데스크톱 clone용) |
| 웹훅 → 티켓 | draft 브랜치 첫 푸시 → 진행 중, PR 열림 → 리뷰, 머지 → 완료, 머지 없이 닫힘 → 진행 중. 서명 검증, 같은 전달 ID는 한 번만 처리 |

설치 토큰은 작업마다 필요한 권한과 저장소 하나로 좁혀서 받는다. 테스트는 가짜 GitHub(`apps/api/src/dev/mock-github.ts`)로 돌아간다.

## GitLab 저장소 (gitlab.com · 사내 GitLab)

GitHub App 없이도 됩니다. 한 프로젝트에는 GitHub·GitLab·Azure DevOps·Bitbucket 중 저장소 하나만 연결합니다.

1. GitLab 프로젝트(또는 그룹) → 설정 → **액세스 토큰**: 역할 **Maintainer**, 범위 **api** 로 만든다.
2. 팀장: **설정 → GitLab 저장소**에 GitLab 주소(`https://gitlab.com` 또는 사내 주소), 프로젝트 경로(`group/repo`, 하위 그룹도 됨), 토큰을 넣고 **GitLab 연결**.
   토큰은 `deploy/secrets.ts` 로 봉인해 두고 화면·감사 로그에 다시 나오지 않는다.
3. 연결할 때 프로젝트 웹훅(`<API_PUBLIC_URL>/gitlab/webhook`, 비밀 토큰 확인)을 만든다. GitLab 이 이 서버에 닿지 않으면(내 PC 등) 1분마다 GitLab 을 직접 확인한다.

| 기능 | 내용 |
|---|---|
| 기본 브랜치 보호 | 보호 브랜치: 직접 push 금지(관리자 예외를 켜면 Maintainer 만), 머지는 Maintainer, 강제 push 금지. MR 승인 수는 GitLab Premium 이상에서만 |
| draft 브랜치·제출 | GitHub 과 같다. 제출 수락은 커밋 API 한 번 (브랜치가 그 사이 움직였으면 거부). 심볼릭 링크는 못 올린다 |
| MR → 티켓 | 브랜치 첫 푸시 → 진행 중, MR 열림 → 리뷰, 머지 → 완료(머지 커밋 기록), 닫힘 → 진행 중. 같은 전달(Idempotency-Key)은 한 번만 |
| 읽기 토큰 | 데스크톱·`baton` clone 용 배포 토큰(read_repository, 8시간, 1시간 넘게 남으면 다시 씀) |
| 키트 | MR 로 넣는다. GitHub Actions 파일(`.github/`)은 넣지 않는다 |
| 아직 안 됨 (다음 단계) | 티켓에서 main 합치기(MR 화면의 Rebase 를 쓴다), GitLab CI DB 파이프라인, 배포 승인, GitLab 로그인 |

주소는 https 만 받는다 (사내 GitLab 이 http 면 `GITLAB_ALLOW_HTTP=1`). 테스트는 가짜 GitLab(`apps/api/src/dev/mock-gitlab.ts`)으로 돌아간다.

## Azure DevOps 저장소 (dev.azure.com · Azure DevOps Server)

GitHub App 없이도 됩니다. 한 프로젝트에는 GitHub·GitLab·Azure DevOps·Bitbucket 중 저장소 하나만 연결합니다.

1. Azure DevOps → 사용자 설정 → **Personal access tokens**: 범위 **Code (Read & write)** 와 **Build (Read & execute)** 로 만든다 (Build 는 PR 검사·DB 파이프라인을 파이프라인으로 등록할 때 쓴다). 서비스 훅·브랜치 정책·PR 검사 등록까지 하려면 토큰 주인이 그 프로젝트의 **프로젝트 관리자**여야 한다.
2. 팀장: **설정 → Azure DevOps 저장소**에 조직 주소(`https://dev.azure.com/조직` 또는 사내 컬렉션 주소), 저장소(`프로젝트/저장소` 또는 저장소 주소를 그대로), 토큰을 넣고 **Azure DevOps 연결**. 토큰은 `deploy/secrets.ts` 로 봉인해 두고 화면·감사 로그에는 남기지 않는다.
3. 연결할 때 서비스 훅 3개(git.push, PR 만들어짐·바뀜 → `<API_PUBLIC_URL>/azure/webhook`, `X-CP-Token` 헤더로 확인)를 만든다. 못 만들면(권한 부족, 내 PC 처럼 Azure 가 닿지 않는 주소) 1분마다 Azure DevOps 를 직접 확인한다.

| 기능 | 내용 |
|---|---|
| 기본 브랜치 보호 | 기본 브랜치에 필수 브랜치 정책. 승인 1~2명이면 최소 승인자 정책(작성자 투표 제외), 0명이면 병합 방식 정책으로 PR 만 거치게. 키트의 `azure-pipelines.yml` 이 기본 브랜치에 있으면 파이프라인을 `\Baton` 폴더에 등록하고 빌드 유효성 검사(PR 검사)로 건다. 예외는 저장소 보안의 'Bypass policies when pushing' 권한으로 직접 |
| draft 브랜치·제출 | GitHub 과 같다. 제출 수락은 push API 한 번 (브랜치가 그 사이 움직였으면 거부). 심볼릭 링크는 못 올리고, 실행 권한은 Azure DevOps 가 따로 두지 않는다 |
| PR → 티켓 | 브랜치 push → 진행 중, PR 열림(draft 가 아니면) → 리뷰, 완료 → 완료(머지 커밋 기록), 버림 → 진행 중. 같은 이벤트 id 는 한 번만 |
| 작업 폴더 받기 | Azure DevOps 에는 읽기 전용 배포 토큰이 없어서, 데스크톱·`baton`·VS Code 는 각자 PC 의 Git 로그인(Git Credential Manager)으로 clone 한다. 연결 토큰은 PC 로 내려가지 않는다 |
| 키트 | PR 로 넣는다. `azure-pipelines.yml`(Microsoft 호스팅 ubuntu 에이전트에서 언어 이미지를 `docker run`), `.azuredevops/pull_request_template.md`. Azure Repos 는 YAML `pr:` 트리거를 쓰지 않아 `trigger: none` 이고, PR 검사는 위 브랜치 정책으로 건다. CODEOWNERS 는 Azure DevOps 에 없어 넣지 않는다 |
| DB 파이프라인 | 설정 → DB → 설치: `.azuredevops/control-plane-db.yml`(원본: `docs/db-pipeline-azure.yml`)을 PR 로 올린다. 머지한 뒤 **한 번 더 설치**하면 `\Baton` 폴더에 "저장소 - Baton DB" 파이프라인을 등록하고 그 파이프라인의 변수(`BATON_API_URL`·`BATON_PROJECT`)와 비밀 변수(`BATON_TOKEN`·`DEV_DB_URL`)를 넣는다 (Azure Pipelines 는 파일이 기본 브랜치에 있어야 등록된다). 매일 03:17 한국 시간(`schedules` cron 은 UTC 라 `17 18 * * *`, `always: true`)과 기본 브랜치의 마이그레이션 push 때 돈다. 자체 에이전트는 풀 이름을 넣으면 파일의 `pool:` 을 고치는 PR 이 열린다. 가린 덤프는 실행 아티팩트로 남고 보관 기간은 프로젝트의 실행 보존 정책을 따른다 |
| 아직 안 됨 (다음 단계) | 티켓에서 main 합치기, 배포 승인, Azure DevOps 로그인 |

주소는 https 만 받는다 (사내 서버가 http 면 `AZURE_ALLOW_HTTP=1`). 테스트는 가짜 Azure DevOps(`apps/api/src/dev/mock-azure.ts`)로 돌아간다.

## Bitbucket 저장소 (bitbucket.org)

GitHub App 없이도 됩니다. Bitbucket Cloud 만 다루고, 사내 설치판(Bitbucket Data Center)은 API 가 달라 아직 다루지 않습니다. 한 프로젝트에는 GitHub·GitLab·Azure DevOps·Bitbucket 중 저장소 하나만 연결합니다.

1. 토큰은 둘 중 하나:
   - **저장소(또는 워크스페이스) 액세스 토큰**: 저장소 설정 → Security → Access tokens. 권한 Repositories 쓰기·관리(Admin), Pull requests 쓰기, Webhooks 읽기·쓰기.
   - **Atlassian API 토큰**(Bitbucket 범위): 그 계정 이메일과 함께 넣는다. 앱 비밀번호는 Bitbucket 이 없애는 중이라 받지 않는다.
2. 팀장: **설정 → Bitbucket 저장소**에 저장소(`워크스페이스/저장소` 또는 저장소 주소를 그대로), 토큰 종류, 토큰(·이메일)을 넣고 **Bitbucket 연결**. 토큰과 이메일은 `deploy/secrets.ts` 로 봉인해 두고 화면·감사 로그에는 남기지 않는다.
3. 연결할 때 웹훅(`repo:push`, PR 만들어짐·바뀜·머지·거절 → `<API_PUBLIC_URL>/bitbucket/webhook`)을 비밀과 함께 만들고, 받은 본문을 `X-Hub-Signature`(HMAC-SHA256)로 확인한다. 못 만들면(저장소 관리자 권한이 없음, bitbucket.org 가 닿지 않는 내 PC 주소) 1분마다 Bitbucket 을 직접 확인한다.

| 기능 | 내용 |
|---|---|
| 기본 브랜치 보호 | 기본 브랜치에 브랜치 제한: 직접 push(예외 사용자·그룹 없음)·강제 push·삭제 금지, 승인 1~2명이면 승인 수, 키트의 `bitbucket-pipelines.yml` 이 기본 브랜치에 있으면 빌드 통과. 승인 수·빌드 통과를 머지 때 막는 것은 Bitbucket Premium 이다 (Standard 는 경고만). 예외는 저장소 설정 → 브랜치 제한에서 직접 |
| draft 브랜치·제출 | GitHub 과 같다. 제출 수락은 `/src` 커밋 한 번 (브랜치가 그 사이 움직였으면 거부). 실행 권한·심볼릭 링크는 그대로 둔다 |
| PR → 티켓 | 브랜치 push → 진행 중, PR 열림(draft 가 아니면) → 리뷰, 머지 → 완료(머지 커밋 기록, 짧은 해시는 늘림), 거절 → 진행 중. 같은 배달(`X-Request-UUID`)은 한 번만 |
| 작업 폴더 받기 | 읽기 전용 토큰을 API 로 만들 수 없어서, 데스크톱·`baton`·VS Code 는 각자 PC 의 Git 로그인으로 clone 한다 (처음이면 Atlassian API 토큰을 비밀번호로). 연결 토큰은 PC 로 내려가지 않는다 |
| 키트 | PR 로 넣는다. `bitbucket-pipelines.yml`: `pull-requests: '**'` 에서 타입·린트·시험을 `parallel` 로, 단계마다 GitLab 판과 같은 언어 이미지. 저장소 설정에서 Pipelines 를 켜야 돈다. Bitbucket Cloud 에는 파일로 된 PR 틀·CODEOWNERS 가 없어 넣지 않는다 |
| DB 파이프라인 | 설정 → DB → 설치: 저장소 변수(`BATON_API_URL`·`BATON_PROJECT`)와 Secured 변수(`BATON_TOKEN`·`DEV_DB_URL`)를 넣고, `bitbucket-pipelines.yml` 의 `pipelines:` 아래에 표시한 묶음(원본: `docs/db-pipeline-bitbucket.yml`. `custom: control-plane-db` 와 기본 브랜치의 마이그레이션 변경 push)을 PR 로 넣는다. Bitbucket 은 파이프라인 파일이 그 하나뿐이라, 키트가 그 파일을 다시 만들어도 묶음은 남긴다. 키트가 만들지 않은 파일이면 손대지 않고 묶음을 직접 더하라고 알린다. 머지한 뒤 **한 번 더 설치**하면 Pipelines 를 켜고 매일 03:17 한국 시간 일정(cron 은 UTC 7칸 `0 17 18 * * ? *`)을 만든다 (일정은 기본 브랜치 파일의 custom 파이프라인만 고를 수 있다). 자체 러너는 라벨을 넣으면 묶음의 `runs-on` 을 고치는 PR 이 열린다. 가린 덤프는 실행 아티팩트(기본 14일, 저장소를 읽을 수 있는 사람이 받음)로 남는다 |
| 아직 안 됨 (다음 단계) | 티켓에서 main 합치기, 배포 승인, Bitbucket 로그인 |

테스트는 가짜 Bitbucket(`apps/api/src/dev/mock-bitbucket.ts`, API 주소는 `BITBUCKET_API_URL`)으로 돌아간다.

## 실시간 갱신과 알림

- 화면(웹·데스크톱)은 `GET /projects/:id/stream`(text/event-stream)으로 서버와 연결해 둡니다. 다른 사람이나 GitHub 웹훅이 티켓을 바꾸면 **새로 고침 없이** 보드·열린 상세·제출 목록이 바뀝니다. 연결이 끊기면 머리말에 "실시간 끊김"이 보이고 자동으로 다시 연결합니다.
- 머리말 **알림** 버튼: 안 읽은 수, 최근 50개, 누르면 그 티켓 상세가 열리고 읽음 처리. **모두 읽음**.
- 새 알림은 오른쪽 아래에 잠깐 뜨고, 창이 뒤에 있으면 OS 알림도 띄웁니다 (브라우저는 알림 버튼을 처음 누를 때 허락을 묻습니다).
- 누구에게 가나 (자기가 한 일은 자기에게 알리지 않음):

  | 일 | 받는 사람 |
  |---|---|
  | 담당자 지정 | 새 담당자 |
  | 제출 | 팀장·개발자 (검토할 사람) |
  | 제출 수락·반려 | 제출한 사람 |
  | 상태 변경, PR 열림·머지·닫힘, 첫 푸시, main 합침 | 담당자 |

- 서버는 커밋된 티켓 이력을 1초마다 살펴 알림을 만듭니다 (이력을 쓰는 곳마다 코드를 넣지 않음). 같은 이력·같은 사람에게 알림은 한 번뿐입니다.

## 배포 어댑터와 Release Group (8단계)

설정 → **배포 대상**(팀장): Deployable 이름(web·api…) × 환경(dev·prod)마다 배포 플랫폼 프로젝트를 잇습니다.

| 플랫폼 | 플랫폼 프로젝트 ID | 토큰 |
|---|---|---|
| Vercel | 프로젝트 ID `prj_…` (Settings → General), 팀이면 팀 ID | Account Settings → Tokens |
| Render | 서비스 ID `srv-…` | Account Settings → API Keys |
| 가짜 서버 | 대상 이름 (예: `web-dev`) | 없음 |

- 1분마다(또는 **지금 확인**) 최근 배포 20개를 읽습니다. **성공한 배포에 PR 머지 커밋이 들어 있으면** 그 티켓을 그 배포에 묶습니다(Release Group). 처음 들어간 배포에만 묶이고, 실패·빌드 중 배포에는 묶이지 않습니다.
- 묶이면 티켓 이력에 **배포됨 (web prod)**, 담당자에게 알림, 보드 카드에 `web prod` 표시, 티켓 상세에 **배포** 칸이 생깁니다.
- **배포** 탭: 최근 배포(대상·상태·커밋)와 각 배포로 처음 나간 티켓.
- 머지 커밋은 PR 머지 웹훅에서 받습니다. 그래서 웹훅이 켜진 뒤 머지된 PR부터 묶입니다.
- 토큰은 봉투 암호화로 저장하고 다시 보여 주지 않습니다. 마스터 키: `CP_MASTER_KEY`(base64 32바이트) 또는 처음 실행 때 만든 `apps/api/.data/master.key`. **이 파일을 잃으면 저장한 토큰을 다시 넣어야 합니다.**
- 실제 플랫폼 없이 시험: `scripts/windows/fake-deploy.cmd`(가짜 배포 서버, 4397) → 설정에서 플랫폼 "가짜 서버"로 연결 →
  `curl -X POST localhost:4397/_mock/deploy -H "content-type: application/json" -d "{\"target\":\"web-dev\",\"commitSha\":\"<머지 커밋>\"}"`
  (`"result":"error"`로 실패, `"buildMs":30000`으로 빌드 지연 재현)

## 배포 승인 연동 (8단계)

GitHub 환경(예: `production`)에 이 App을 **사용자 지정 배포 보호 규칙**으로 겁니다. 그 환경을 쓰는 GitHub Actions 작업은 GitHub이 멈추고 우리에게 묻고(웹훅 `deployment_protection_rule`), **배포 탭**에서 팀장이 승인·거절하면 GitHub에 답해 이어지거나 멈춥니다.
(GitHub의 "필수 리뷰어"는 사람만 될 수 있어 App이 대신 누를 수 없습니다. 사용자 지정 규칙은 공개 저장소면 무료, 비공개는 Enterprise.)

1. GitHub App 설정 → Permissions → Repository → **Deployments: Read and write**, Subscribe to events → **Deployment protection rule** → 저장 후 설치에서 바뀐 권한 승인
2. 설정 → **배포 승인 연결** → 환경 이름(기본 `production`) → **승인 규칙 걸기** (환경이 없으면 만든다)
3. 저장소에 `environment: production`을 쓰는 워크플로를 둔다 (예: `docs/deploy-workflow-example.yml`)
4. 배포가 시작되면 팀장 머리말에 **배포 승인 대기 N**, 배포 탭에 요청(커밋·이 배포로 처음 나갈 티켓). 메모를 적고 **승인** 또는 **거절**(이유 필수)

- 결정은 한 번뿐이고(동시에 눌러도), 팀장만 할 수 있으며, 감사 로그에 남습니다.
- GitHub에 답할 때는 웹훅에 온 주소 중 **이 저장소의 GitHub API 주소만** 씁니다 (다른 주소로 토큰을 보내지 않음).
- 웹훅 중계(smee)가 켜져 있어야 요청을 받습니다.

## 개발 계정 (8단계)

**개발 계정** 탭: dev·사본(local-copy) 환경의 테스트 로그인 계정과 외부 서비스 샌드박스 계정을 보관합니다.

| | 팀장 | 개발자 | 기획자 |
|---|---|---|---|
| 등록·수정·지우기 | ✓ | ✓ | |
| dev 계정 보기 | ✓ | ✓ | |
| local-copy 계정 보기 | ✓ | ✓ | ✓ |

- **운영(prod) 계정은 등록할 수 없습니다.** 환경은 dev·local-copy만 되고, 이름·서비스·로그인 주소에 `prod`/`production`이 보이면 거부합니다.
- 비밀번호는 배포 토큰과 같은 봉투 암호화로 저장합니다. 목록에는 `••••••••`만 나오고, **보기**(20초 뒤 자동으로 가림)·**복사**를 누를 때만 서버가 풀어 줍니다. 누를 때마다 감사 로그에 "개발 계정 비밀번호 열람 (보기/복사)"이 남고, 권한이 없어 거부된 시도도 남습니다.
- **본 사람**: 누가 언제 비밀번호를 봤는지 (등록 권한이 있는 사람만).
- **교체 필요**: 비밀번호를 본 사람이 프로젝트에서 나가거나 역할이 바뀌어 더는 볼 수 없게 되면 그 계정에 빨간 "교체 필요"가 붙습니다. **비밀번호 바꾸기**로 새 값을 넣으면 사라지고, 본 사람 기록도 처음부터 다시 셉니다.
- 사본 DB 시드 계정과의 연결(사본에서 바로 로그인)은 사본 DB 단계에서 이어 붙입니다.

## DB 사본: 마스킹 덤프와 드리프트 감지 (8단계)

고객 dev DB를 개인정보를 가린 사본으로 내 PC에 만들고, 팀 dev DB와 사본의 구조 차이를 웹의 **DB** 탭에서 봅니다.
**데이터와 DB 접속 주소·비밀번호는 Baton 서버로 가지 않습니다.** 덤프·복원은 내 PC의 `baton`이 직접 하고, 서버에는 마스킹 규칙과 구조(테이블·칸·인덱스·제약)만 오갑니다. 서버는 구조 형식 밖의 필드(예: 행 데이터)가 섞이면 거절합니다.

```bat
:: 가린 사본 만들기 (원본 5433 → 사본 5434). --project 를 주면 팀장이 정한 마스킹 규칙을 받아 쓰고, 사본 구조를 올립니다
baton db copy --from postgres://app:비밀번호@localhost:5433/app --to postgres://app:비밀번호@localhost:5434/app --clean --project PRJ

:: 파일로 나눠서
baton db dump --from postgres://…@localhost:5433/app --out dev-copy.sql --project PRJ
baton db restore --to postgres://…@localhost:5434/app dev-copy.sql --clean

:: 팀장: 팀 dev DB 구조 올리기 (구조만)  /  누구나: 차이 보기
baton db snapshot --url postgres://…@localhost:5433/app --project PRJ --source dev --label customer-pg
baton db drift --project PRJ
```

- 가리는 방법: 규칙이 없는 칸은 이름으로 판단합니다 (email → `user_xxxx@example.test`, phone·전화 → `010-xxxx-xxxx`, name·이름 → `사용자xxxx`, password·token → 해시, birth·주민 → NULL, 주소 → 고정 문구, 그 밖의 글자 칸은 글 속 이메일·전화번호·카드번호·토큰만 가림). 같은 값은 같은 가짜 값이 되어 조인·UNIQUE가 유지됩니다. 팀장은 DB 탭에서 `테이블.칸`(또는 `*.칸`)마다 바꿀 수 있고, `고정 값`으로 사본 로그인용 비밀번호 해시를 넣으면 개발 계정의 local-copy 계정과 맞출 수 있습니다.
- 복원은 한 트랜잭션입니다. 중간에 실패하면 사본은 그대로입니다. 사본은 기본적으로 이 PC(localhost)의 DB에만 넣습니다 (`--force`로 해제).
- **SQL Server**: 주소만 `mssql://사용자:비밀번호@호스트:1433/DB`(또는 `sqlserver://`). 구조(IDENTITY·계산 칸·클러스터 인덱스·INCLUDE·필터 인덱스 포함)를 같은 모양으로 읽고, 날짜·실수·money 는 설정과 상관없는 글로 덤프한다. 사본은 한 트랜잭션으로 넣고 `--clean` 이면 표를 지운 뒤 넣는다. 이 PC 밖 서버가 자체 서명 인증서면 주소에 `?trustServerCertificate=true`, 이름 있는 인스턴스는 `?instance=이름`.
- 덤프에 쓰는 소금(`--salt`)을 같게 주면 덤프끼리 같은 가짜 값이 나옵니다. 주지 않으면 덤프마다 새로 정합니다.
- **매일 자동으로 (고객 저장소의 GitHub Actions)**: DB 탭(팀장) → 사용 방법 → **워크플로 내려받기**로 `control-plane-db.yml`(원본: `docs/db-pipeline-workflow.yml`)을 받아 고객 저장소의 `.github/workflows/`에 넣는다. 매일·마이그레이션 머지 때마다 dev 구조를 올리고(데이터 없음), 가린 덤프는 그 저장소의 Actions 아티팩트로만 3일 남긴다. 러너는 API의 `/tools/baton.cjs`(baton 한 파일, `pnpm --filter @cp/cli build`가 만든다)를 받아 쓰고, 토큰은 `BATON_TOKEN` 환경변수로 준다. 러너가 dev DB와 Baton API에 닿아야 한다 (사내망이면 자체 호스팅 러너, 변수 `CP_RUNNER`).
- **Bitbucket 저장소면**: 저장소 변수·Secured 변수를 넣고 `bitbucket-pipelines.yml` 에 DB 묶음을 넣는 PR 을 연다. 머지한 뒤 한 번 더 설치하면 Pipelines 를 켜고 일정을 만든다 (위 "Bitbucket 저장소" 절).
- **GitLab 저장소면**: 같은 버튼이 CI/CD 변수(`BATON_TOKEN`·`DEV_DB_URL` 은 가림·보호), 파이프라인 일정 "Baton DB"(매일 03:17 한국 시간, `CP_DB_PIPELINE=1`)를 넣고, `.gitlab/control-plane-db.yml`(원본: `docs/db-pipeline-gitlab.yml`)과 `.gitlab-ci.yml` 의 `include` 를 MR 로 올린다. 연결 토큰은 Maintainer 여야 한다. 보호 변수라 기본 브랜치를 보호해 두어야 하고, 가린 덤프는 작업 아티팩트(3일, Developer 이상)로만 남는다. 자체 러너는 변수 `CP_RUNNER` 에 그 러너의 태그를 적는다.
- 시험용: `docker compose up -d customer-pg copy-pg` - 원본 5433, 빈 사본 5434 (사용자·비밀번호·DB 모두 app).

## 9단계: ERD · 마인드맵 · 티켓 타임라인 · 로그 뷰어

- **ERD 탭**: `baton db snapshot --source dev`로 올린 dev DB 구조(데이터 없음)를 테이블·칸·FK 그림으로 그린다. 바로 이전 버전(또는 고른 버전·사본)과 겹쳐 추가(초록)·변경(노랑)·삭제(빨강 점선)를 표시하고, 티켓을 고르면 그 티켓 글에 이름이 나온 테이블을 강조한다. 모든 역할이 본다.
- **제출물 스키마 미리 보기**: 제출에 `.sql` 마이그레이션이 있으면, 최신 dev 구조를 빈 내장 DB(PGlite, 서버 메모리)에 만들고 그 SQL을 실행해 본 결과로 "칸 추가·테이블 추가·인덱스…"를 제출 검토 화면에 보여 준다. **ERD에서 보기**를 누르면 ERD 탭에서 그 결과를 dev 구조와 겹쳐 색으로 본다. 실제 DB에는 아무것도 하지 않는다. 수정된 SQL 파일은 추가된 줄만 반영한다.
- **마인드맵 탭**: 토픽(계층) → 상위 티켓 → 하위 티켓 → PR·제출. 색은 상태, 담당자는 역할(팀장·개발·기획)로 표시. 노드를 누르면 티켓 상세가 열린다. **2차 편집**: 팀장은 티켓을 토픽이나 다른 상위 티켓 위로 끌어 놓아 토픽·상위 티켓을 바꾼다 (확인 후 반영, 두 단계 규칙·낙관적 잠금 적용, 티켓 이력에 "옮김"으로 남음). 개발자는 자기에게 맡겨진 상위 티켓들 사이에서 하위 티켓만 옮길 수 있고, 기획자는 보기만 한다.
- **티켓 타임라인**: 티켓 상세의 이력이 기획서 제출 → AI 초안·결정 → 생성 → 하위 티켓 → 브랜치·제출·PR → 배포·배포 승인 → 로그 첨부까지 한 줄기로 묶인다 (묶음: 기획·작업·배포). 티켓 글에 나온 ERD 테이블도 함께 보인다.
- **로그 탭**: 배포 대상(Vercel·Render·fake)의 로그를 **저장하지 않고** 그때그때 읽어 보여 준다. 이메일·전화번호·카드번호·토큰·JWT·비밀번호·DB 접속 비밀번호는 서버에서 가린 뒤 보낸다 (찾기도 가린 글에서만). dev 로그는 팀장·개발자, 운영(prod) 로그는 팀장만 볼 수 있고, 본 기록은 감사 로그에 남는다(따라가기 새로 고침은 제외). dev 로그는 몇 줄(최대 50)을 골라 티켓에 붙일 수 있고, 다시 가려서 티켓 타임라인에 남는다. 티켓 상세의 배포 줄에 있는 **이후 로그**로 그 배포 시각부터 바로 열 수 있다.
  - Render: 배포 대상의 "팀 ID" 칸에 Render 워크스페이스 ID(`tea-…`)가 필요하다. Vercel: 최근 배포의 빌드 로그를 읽는다. 둘 다 실제 계정으로는 아직 확인 전(PoC 4)이며, 가짜 배포 서버(`scripts/windows/fake-deploy.cmd`)는 배포마다 개인정보가 섞인 시험용 로그를 만든다.

## 처음 설정: GitHub App 자동 만들기

`.env`에 GitHub 설정이 없는 새 설치에서는 로그인 화면 대신 **설정 → GitHub App 만들기** 양식이 나온다.
서버를 처음 켜면 콘솔과 `.data/setup-code.txt`에 나오는 **설정 코드**와 관리자 GitHub 아이디를 넣고 버튼을 누르면,
GitHub의 "App 만들기" 화면이 미리 채워진 채 열리고, 만들기를 누르면 App ID·개인 키·웹훅 비밀값·로그인용 Client ID/Secret이
암호화되어 `.data/setup.json`에 저장되고 서버가 스스로 다시 시작한다. 서버가 localhost이면 웹훅 중계 채널(smee)도 자동으로 만들어 안에서 중계한다.
`.env`에 값이 있으면 `.env`가 우선한다 (지금 PC처럼 이미 설정한 곳은 그대로).

## 설정 줄이기: 시작하기 · 배포 대상 고르기 · DB 파이프라인 원클릭

- **시작하기 탭 (팀장)**: GitHub App → 저장소 → 보호 규칙 → 팀원 → 첫 티켓(필수)과 배포·승인·DB 파이프라인·마스킹(선택)이 어디까지 됐는지 보고, "가기"로 그 화면을 연다.
- **배포 대상**: 플랫폼을 고르고 API 키(토큰)만 넣은 뒤 "서비스/프로젝트 불러오기" → 목록에서 고르면 이름이 채워진다. Vercel은 토큰이 볼 수 있는 팀이 하나면 자동으로 고른다. 연결한 대상은 "고치기"로 바꿀 수 있다(토큰을 비우면 그대로).
- **Vercel 연결 (토큰 없이)**: 설정 → 배포 대상 → "Vercel 연결". 처음 한 번만 Vercel Integration Console에서 Integration을 만들고(Redirect URL `{API 주소}/vercel/callback`, 권한 Projects·Deployments 읽기) slug·Client ID·Client Secret을 넣는다(Secret은 봉인 저장, `.env`의 `VERCEL_INTEGRATION_SLUG/CLIENT_ID/CLIENT_SECRET`이 있으면 우선). 이후에는 버튼 → Vercel 화면에서 팀·프로젝트 선택 → 서버가 팀 범위 토큰을 받아 봉인. 배포 대상에서 "Vercel 연결: 팀 이름"을 고르면 토큰 없이 프로젝트를 불러와 만든다. 다시 연결하면 그 연결을 쓰는 대상의 토큰도 함께 바뀐다.
- **DB 파이프라인 설치 (DB 탭, 팀장)**: 버튼 한 번으로 연결된 저장소에 변수 `BATON_API_URL`·`BATON_PROJECT`(·`CP_RUNNER`), 비밀 `BATON_TOKEN`(팀장 계정의 CI 전용 토큰을 새로 만들어 넣음)·`DEV_DB_URL`(저장소 공개 키로 봉인해 GitHub에만, Baton에는 저장하지 않음)을 넣고, 워크플로 파일을 PR로 올린다. PR을 머지하면 끝.
  - GitHub App에 **Secrets·Variables·Workflows (Read and write)** 권한이 있어야 한다. 새로 만든 App(설정 → GitHub App 만들기)에는 들어 있고, 예전에 손으로 만든 App은 App 설정 → Permissions에서 켠 뒤 설치 화면에서 새 권한을 수락한다.
- **키트 CI 의 인프라 검사 (키트 v10)**: 저장소에 docker compose 파일(`compose.yaml`·`docker-compose.yml`, override 제외), Helm 차트(`Chart.yaml` 폴더, 하위 차트 제외), kustomize(`kustomization.yaml`, overlays 가 있으면 overlays 만), Kubernetes YAML 폴더(`k8s`·`kube`·`kubernetes`·`manifests`)가 있으면 키트가 `.claude/ci/infra-check.sh` 와 CI 작업을 넣는다. compose 는 `docker compose config --quiet --no-env-resolution`, 차트는 의존 차트 받기 → `helm lint` → `helm template`, kustomize 는 `kustomize build`, 그 결과와 YAML 은 `kubeconform -strict -ignore-missing-schemas`(CRD 처럼 스키마가 없는 종류는 건너뜀). GitHub·Azure 는 ubuntu 러너 한 작업, GitLab·Bitbucket 은 `alpine:3.20`(Kubernetes·Helm, 도구는 스크립트가 받음)과 `docker:cli`(compose) 두 작업. 루트·맨 위 폴더·그 아래, 인프라 폴더(`k8s`·`deploy`·`charts`·`helm`·`infra` 등)는 세 단계까지 본다. 대상은 `.claude/kit.json` 이 아니라 CI 파일에 적히니 바꾸려면 CI 파일을 고친다

## Herdr 연동 (Baton이 Herdr를 조종)

데스크톱 앱의 티켓 상세에서 **Herdr에서 작업 시작**을 누르면: 작업 폴더 동기화 → 티켓 맥락 파일 → Herdr 앱에 티켓 키 이름의 탭을 열고 작업 폴더에서 Claude Code 실행
(이미 열려 있으면 그 탭으로 이동). 이후 데스크톱 앱이 5초마다 `herdr-app ls`로 탭 상태를 읽어 바뀔 때만 서버에 알리고,
보드·티켓 상세에 "AI 작업 중 / AI 입력 대기 / AI 끝남" 배지가 보인다. 입력 대기·끝남은 티켓 이력과 담당자 알림으로 남는다.
**여기서 보기**: Herdr 탭이 있는 티켓은 상세의 "여기서 보기"로 그 터미널을 Baton 안(xterm.js)에 띄워 답하거나 승인할 수 있다. 데스크톱 앱이 `hc attach <터미널>`을 node-pty로 돌리는 것이라, 닫아도 에이전트는 Herdr에서 계속 돈다.
Herdr 위치는 `%LOCALAPPDATA%\Programs\herdr-app\herdr-app.exe` 또는 `HERDR_APP_BIN`. Herdr 자체는 함께 배포하지 않는다(각자 설치).

## 감사 로그 (8단계)

설정 → **감사 로그** (팀장만): 누가 언제 무엇을 바꾸려 했는지, 결과(성공·권한 없음 등), IP·브라우저. 종류별·"실패·거부만" 걸러 보기, **CSV로 내려받기**(엑셀용 BOM 포함).

- 남기는 것: 상태를 바꾸는 요청 전부(티켓·기획서·초안·제출·GitHub 연결·멤버·토큰)와 로그인·설치 완료·GitHub 웹훅. **거부된 시도도** 남는다. 읽기 요청과 알림 읽음은 남기지 않는다.
- 본문은 정해 둔 칸만(제목·상태·담당자·역할·제출 설명 등). **파일 내용·토큰·비밀값은 남기지 않는다.**
- `audit_logs`는 DB 트리거로 **수정·삭제가 막혀 있다** (추가만).
- 무엇을 남길지는 `apps/api/src/http/audit.ts`의 표 하나에서 정한다. 새 API를 만들면 여기에 한 줄 더한다.

## 작업 폴더 (데스크톱, 5단계)

티켓 상세 → **내 PC로 가져오기**: 그 티켓의 draft 브랜치를 **티켓마다 따로** 받아 옵니다(`CP_WORKSPACE_DIR`로 위치 변경). 다시 누르면 최신 커밋으로 맞춥니다.

```
문서\Baton\
  .repos\<owner>__<repo>.git        저장소마다 하나 (git 기록 공유)
  <owner>__<repo>__PRJ-12\          티켓 PRJ-12의 작업 폴더 (git worktree)
  <owner>__<repo>__PRJ-13\          티켓 PRJ-13의 작업 폴더
```

- 같은 저장소의 티켓 여러 개를 **동시에** 작업할 수 있습니다 (Herdr 탭·VS Code 창·터미널을 티켓마다 하나씩). 변경은 자기 티켓으로만 잡힙니다.
- 같은 저장소의 받기·폴더 만들기는 저장소 잠금으로 차례대로 처리합니다 (동시에 눌러도 섞이지 않음).
- 티켓 폴더의 브랜치를 손으로 바꾸면 제출·동기화가 멈춥니다. 한 폴더 = 한 티켓.
- 예전 구조(`<owner>__<repo>` 하나)에서 넘어올 때, 그 폴더에 해당 티켓의 미제출 변경이 있으면 새 티켓 폴더로 옮겨 옵니다. 예전 폴더는 지우지 않습니다.
- 완료·취소된 티켓 폴더 정리: `baton clean` (`--dry-run`으로 미리 보기). 제출하지 않은 변경이 있는 폴더는 남깁니다.
- Herdr mod는 이미 열린 티켓 탭이 있으면 새로 띄우지 않고 그 탭으로 갑니다 (목록에 "탭 열림" 표시).

- 서버에서 읽기 전용 토큰(이 저장소 하나, 1시간)을 받아 git 실행 때 환경변수로만 넘깁니다. `.git/config`·원격 주소에는 남지 않습니다.
- 아직 올리지 않은 로컬 커밋이 있으면 덮어쓰지 않고 멈춥니다.
- 저장하지 않은 변경은 그대로 두고 새 커밋을 받습니다. 새 커밋이 **내가 고치는 파일과 겹칠 때만** 멈추고 어느 파일인지 알려 줍니다.

### main 따라잡기와 충돌 경고

티켓 상세의 GitHub 부분에서 draft 브랜치를 기본 브랜치(main)와 비교해 보여 줍니다.

- **main보다 N커밋 뒤처짐** + main에서 바뀐 파일 → **main 변경 가져오기**: GitHub에서 main을 draft에 합치는 커밋을 만든 뒤, 내 PC는 **다시 동기화**로 받습니다.
- **충돌 주의**: main과 이 티켓이 같은 파일을 고쳤으면 빨간 경고. 서로 다르게 고쳐 자동으로 합칠 수 없으면 합치지 않고, 개발자가 GitHub PR의 충돌 해결로 정리합니다.
- **같은 파일을 고치는 다른 티켓**: 진행 중인 다른 티켓의 draft(검토 대기 제출 포함)와 겹치는 파일을 알려 줍니다. 먼저 머지된 쪽 뒤에 나머지가 main을 다시 합치면 됩니다.
- 검토 대기 중인 제출이 있으면 합치지 않습니다 (그 제출의 기준 커밋이 바뀌므로). 수락·반려된 뒤에 합칩니다.
- CLI: `baton status PRJ-12`, `baton catchup PRJ-12` (그다음 `baton sync PRJ-12`). 기획자는 자기 티켓만, 개발자·팀장은 모든 티켓.
- 작업 폴더가 다른 저장소를 가리키거나, 작업 폴더 밖 경로·draft가 아닌 브랜치 이름이면 거부합니다.
- 회사 프록시·SSH 변환처럼 git `insteadOf` 설정이 있어도 같은 저장소로 알아봅니다.

## 제출과 검토 (6단계)

1. 티켓 담당자(기획자·개발자 누구나, 데스크톱 앱·`baton`·VS Code): 작업 폴더에서 파일을 고친 뒤 티켓 상세 → **바뀐 파일 확인** → 설명 → **제출**.
   직접 commit·push 하지 않습니다. 커밋은 검토를 거쳐 서버가 만듭니다.
   원격 draft 브랜치 대비 "지금 폴더에 보이는 내용"을 모은다(새 파일·삭제 포함, `.gitignore` 대상 제외). 티켓은 리뷰로 간다.
2. 개발자·팀장: 티켓 상세의 제출 목록에서 **변경 보기**로 diff를 확인하고 **수락**하거나 **반려**(사유 필수)한다.
3. 수락하면 서버가 GitHub Git Data API로 draft 브랜치에 커밋한다. 작성자는 제출한 사람(GitHub noreply 주소).
4. 제출한 사람은 **내 PC로 가져오기**를 다시 누르면, 폴더 내용이 수락된 커밋과 같으므로 막히지 않고 맞춰진다.

안전장치

- diff는 서버가 GitHub의 원본(기준 커밋)과 **제출된 실제 파일 내용**을 비교해 만든다. 리뷰어가 본 것과 커밋되는 것이 같다.
- 경로 검사(저장소 밖·`.git`·절대 경로·중복 거부), 파일 1MB·전체 5MB·200개 제한, 원본과 맞지 않는 추가/수정/삭제 거부.
- 새로 제출하면 검토 대기 중인 이전 제출은 "대체"되어 수락할 수 없다. 자기 제출은 스스로 검토할 수 없다.
- 제출 뒤 브랜치에 다른 커밋이 올라갔으면 덮어쓰지 않는다(앞으로 감기만 허용). 제출한 사람이 다시 동기화해 다시 제출한다.
- 제출로 못 올리는 것(Git LFS 파일, 1MB 넘는 파일)만 예외로, 저장소에 push 권한이 있는 사람이 직접 올린다.
- 동시에 두 사람이 수락해도 커밋은 한 번만 만들어진다.

## 개발 도구 연결 (7단계): CLI · VS Code · herdr

세 가지 모두 같은 공통 패키지(`packages/agent`)로 동기화·제출하므로 데스크톱 앱과 동작이 같습니다.
로그인은 **개인 API 토큰**(`cpat_…`, 90일)입니다. GitHub 모드에서는 브라우저 로그인 후 토큰을 받고, 개발 모드에서는 아이디로 바로 받습니다.

### 공통 CLI `baton`

```bash
pnpm --filter @cp/cli build
pnpm baton login                                  # 브라우저가 열림 (개발 모드: --as demo-planner)
                                                   # --api 가 없으면 지난 서버 → localhost:4310(start-desktop) → 4000(pnpm dev)
pnpm baton tickets                                # 내 티켓 (--all 전체, --json)
pnpm baton start PRJ-12                           # 동기화 후 작업 폴더에서 Claude Code 시작
pnpm baton changes PRJ-12
pnpm baton status PRJ-12                          # main보다 뒤처졌는지·겹치는 파일
pnpm baton catchup PRJ-12                         # main 변경을 draft에 합치기
pnpm baton submit PRJ-12 -m "결제 화면 문구 수정"
pnpm baton logout                                 # 서버의 토큰도 폐기
```

- 토큰은 OS 자격 증명 저장소에 둡니다: Windows DPAPI, macOS 키체인, Linux secret-tool (없으면 권한 0600 파일 + 경고).
- `start`는 티켓 맥락을 저장소 밖 임시 파일로 써서 `claude --append-system-prompt-file`로 넘깁니다. 맥락에는 "git commit·push는 하지 않는다"가 들어 있어 변경은 항상 제출·검토를 거칩니다.
- 제출 전 변경이 새로 받을 커밋과 겹쳐 동기화가 멈추면, 동기화를 건너뛰고 지금 폴더에서 이어서 시작합니다.

### VS Code 확장 (`apps/vscode`)

```bash
pnpm --filter baton package     # apps/vscode/baton.vsix
code --install-extension apps/vscode/baton.vsix
```

사이드바 **Baton → 내 티켓**: 상태별 목록, 항목 버튼으로 동기화 · 작업 폴더 열기 · 제출(파일 선택) · 제출 기록(diff) · Claude로 작업 시작(터미널) · 맥락 복사.
설정: `baton.apiUrl`, `baton.webUrl`, `baton.workspaceDir`. 토큰은 VS Code SecretStorage에 저장합니다.

### herdr 플러그인 (`plugins/herdr`)

```bash
pnpm --filter @cp/cli build && pnpm baton login --api http://localhost:4310
herdr plugin link plugins/herdr
```

- 명령 팔레트 **Baton: 내 티켓 열기** → 팝업 창에서 번호 선택 → 작업 시작 / 동기화 / 바뀐 파일 / 제출 / 상세.
- 작업 시작은 옆에 창을 하나 나눠(`herdr pane split --cwd <작업 폴더>`) Claude Code를 띄웁니다. herdr가 그 창의 에이전트 상태를 보여 줍니다.
- **Baton: 마지막 티켓 이어서 작업**: 마지막에 고른 티켓으로 바로 시작.
- 저장소 밖에 설치한 경우 `baton` 위치를 `BATON_BIN` 또는 플러그인 설정 폴더의 `config.json` `{"baton": "경로"}`로 알려 줍니다.
- herdr 플러그인은 샌드박스가 없어 사용자 권한으로 실행됩니다. 이 플러그인은 `baton`·`herdr`·`node` 외에는 실행하지 않습니다.

### Herdr 데스크톱 앱 mod (`plugins/herdr-app`)

Herdr에는 터미널용 **herdr(TUI)** 와 **Herdr 데스크톱 앱(herdr-app)** 두 가지가 있고, 확장 방식이 다릅니다.
TUI는 위의 `plugins/herdr`(herdr-plugin.toml)를, 데스크톱 앱은 이 mod(`~/.config/herdr-app/mods/baton`)를 씁니다.

```bash
scripts\windows\herdr-setup.cmd         # Windows: CLI 빌드 → mod 설치 → herdr-app check
# 또는
pnpm --filter "@cp/cli..." build && node plugins/herdr-app/install.mjs
```

- Herdr 앱에서 Ctrl+Shift+P → **Baton: 내 티켓**.
- 티켓을 누르면 **Claude로 작업 시작**(새 탭: 작업 폴더에서 `claude --append-system-prompt-file <맥락>`), 동기화, 바뀐 파일, 상세, 제출.
- 로그인이 안 되어 있으면 mod 안에서 서버 주소(개발 모드면 아이디)를 넣고 로그인합니다.
- `baton` 위치·서버 주소는 `mods/baton/config.json` (`install.mjs`가 이 저장소 기준으로 만듭니다).
- 작업 시작에는 draft 브랜치가 필요합니다. 개발 모드 서버에는 GitHub 저장소가 없으므로 목록·상세·로그인까지만 확인되고, 실제 작업 시작은 GitHub 모드에서 됩니다.
- **데모(가짜 GitHub)**: `scripts/windows/herdr-demo.cmd` 를 실행하면 GitHub 모드 서버(:4320)와 가짜 GitHub, 웹(:5176)이 뜨고, 기획자에게 draft 브랜치가 있는 티켓 2개가 맡겨집니다. 이 동안 Herdr mod는 데모 서버를 보고(창 머리에 "데모 서버" 표시), Ctrl+C로 끝내면 원래 설정으로 돌아갑니다. 데모의 로그인·작업 폴더는 `.demo/` 에 따로 둡니다.

## 라이선스

[MIT](LICENSE)
