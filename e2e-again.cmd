@echo off
chcp 65001 >nul
rem 브라우저 E2E만 다시 (verify-all 의 1단계 중 마지막 부분)
cd /d "%~dp0"
if not exist logs mkdir logs
where pnpm >nul 2>nul || set "PATH=%LOCALAPPDATA%\control-plane-tools;%PATH%"
echo 브라우저 E2E를 다시 실행합니다 (1분 정도)...
call pnpm e2e > logs\e2e-again.log 2>&1
set "RC=%ERRORLEVEL%"
findstr /c:" passed" /c:" failed" /c:"did not run" logs\e2e-again.log
echo.
if %RC%==0 (echo 통과했습니다.) else (echo 실패가 있습니다.)
echo Claude에게 "했어"라고 알려 주세요.
pause
