@echo off
chcp 65001 >nul
rem 가짜 GitHub로 GitHub 모드 데모 서버를 띄운다. Herdr 앱 mod도 데모 서버를 보게 바뀐다. 끝낼 때 Ctrl+C.
cd /d "%~dp0..\.."
where pnpm >nul 2>nul || set "PATH=%LOCALAPPDATA%\control-plane-tools;%PATH%"
call pnpm --filter "@cp/cli..." build >nul
node plugins\herdr-app\install.mjs
node scripts\demo-github.mjs
pause
