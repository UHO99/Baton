@echo off
chcp 65001 >nul
rem Render API 키가 Render에서 받아들여지는지 직접 확인한다 (키는 저장하지 않음)
cd /d "%~dp0..\.."
powershell -NoProfile -ExecutionPolicy Bypass -File "%~dp0..\..\scripts\render-check.ps1"
echo.
echo 결과(키 값 없음)를 Claude에게 알려 주세요.
pause
