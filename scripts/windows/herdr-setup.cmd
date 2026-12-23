@echo off
chcp 65001 >nul
cd /d "%~dp0..\.."
powershell -NoProfile -ExecutionPolicy Bypass -File scripts\herdr-setup.ps1
echo.
echo 결과는 herdr-setup-log.txt 에 저장했습니다.
timeout /t 15
