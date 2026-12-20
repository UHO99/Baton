# Control Plane herdr 플러그인

`herdr plugin link plugins/herdr` 로 연결합니다. 사용법은 저장소 README의 "herdr 플러그인"을 보세요.

- `herdr-plugin.toml`: 창 1개(내 티켓), 명령 2개(내 티켓 열기, 마지막 티켓 이어서 작업)
- `pane.mjs`: 티켓 목록 터미널 화면 · `action.mjs`: 명령 진입점 · `lib.mjs`: cplane·herdr 호출
- 테스트: `pnpm --filter @cp/herdr-plugin test` (herdr 없이 가짜 실행 파일로 확인)
