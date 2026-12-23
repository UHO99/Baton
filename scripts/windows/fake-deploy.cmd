@echo off
chcp 65001 >nul
rem 가짜 배포 서버 (실제 Vercel·Render 없이 배포 어댑터 시험). 포트 4397
cd /d "%~dp0..\.."
set "FAKE_DEPLOY_PORT=4397"
pnpm --filter @cp/api mock:deploy
pause
