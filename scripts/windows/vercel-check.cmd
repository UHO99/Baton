@echo off
chcp 65001 >nul
rem Vercel 토큰이 Vercel에서 받아들여지는지, 프로젝트가 어느 팀에 있는지 확인한다 (토큰은 저장하지 않음)
cd /d "%~dp0..\.."
powershell -NoProfile -ExecutionPolicy Bypass -File "%~dp0..\..\scripts\vercel-check.ps1"
echo.
echo 결과(토큰 값 없음)를 Claude에게 알려 주세요.
pause
