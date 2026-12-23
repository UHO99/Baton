@echo off
chcp 65001 >nul
rem GitHub Actions 자체 호스팅 러너 설치·등록·실행 (DB 파이프라인 시험용)
cd /d "%~dp0..\.."
powershell -NoProfile -ExecutionPolicy Bypass -File "%~dp0..\..\scripts\runner-setup.ps1"
echo.
pause
