@echo off
chcp 65001 >nul
rem 데스크톱 앱 실행: 앱이 API(4310)·웹(5173) 서버와 웹훅 중계를 직접 켜고, 앱을 닫으면 함께 끕니다. (Docker 불필요)
rem 서버 창이 따로 뜨지 않습니다. 서버 로그: apps\desktop\.dev\servers.log
rem 이미 pnpm dev:lite 로 띄워 둔 서버가 있으면 그것을 그대로 씁니다.
cd /d "%~dp0"
where pnpm >nul 2>nul || set "PATH=%LOCALAPPDATA%\control-plane-tools;%PATH%"
pnpm dev:desktop
if errorlevel 1 (
  echo 데스크톱 앱을 빌드하거나 실행하지 못했습니다. 위 메시지를 확인하세요. 처음이면 pnpm install 을 먼저 실행하세요.
  pause
)
