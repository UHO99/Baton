@echo off
chcp 65001 >nul
rem 데스크톱 앱 실행: 내장 DB로 API+웹을 띄운 뒤 Electron 창을 연다. (Docker 불필요)
rem 4000번처럼 다른 개발 서버와 겹치기 쉬운 포트를 피해 전용 포트를 쓴다.
cd /d "%~dp0"
if not defined API_PORT set "API_PORT=4310"
set "VITE_API_URL=http://localhost:%API_PORT%"
set "CP_API_URL=http://localhost:%API_PORT%"
where pnpm >nul 2>nul || set "PATH=%LOCALAPPDATA%\control-plane-tools;%PATH%"

rem 이미 서버가 떠 있으면 다시 띄우지 않는다. (두 벌이 뜨면 포트가 부딪힌다)
node scripts\wait-for.mjs --once http://localhost:%API_PORT%/health http://localhost:5173
if errorlevel 1 (
  start "control-plane api+web" cmd /k "chcp 65001 >nul & pnpm dev:lite"
  rem .env에 WEBHOOK_PROXY_URL(smee 채널)이 있으면 GitHub 웹훅 중계 창도 띄운다
  findstr /r /b /c:"WEBHOOK_PROXY_URL=..*" .env >nul 2>nul && start "control-plane webhook" cmd /k "chcp 65001 >nul & node scripts\webhook-relay.mjs"
  echo API(%API_PORT%^)와 웹(5173^) 서버가 뜨기를 기다리는 중입니다...
) else (
  echo 이미 실행 중인 API·웹 서버를 그대로 사용합니다.
)
node scripts\wait-for.mjs http://localhost:%API_PORT%/health http://localhost:5173
if errorlevel 1 (
  echo API 또는 웹 서버가 뜨지 않았습니다. "control-plane api+web" 창과 apps\api\.data\api-start.log 를 확인하세요.
  pause
  exit /b 1
)
pnpm dev:desktop
