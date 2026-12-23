@echo off
chcp 65001 >nul
cd /d "%~dp0..\.."
if not exist logs mkdir logs
echo 새 기능에 필요한 패키지를 받고 빌드합니다. 내용은 logs\update.log 에도 저장됩니다. 잠시 기다려 주세요...
call :main > logs\update.log 2>&1
set RC=%ERRORLEVEL%
type logs\update.log
echo.
if %RC%==0 (echo 끝났습니다. 켜 둔 앱을 닫고 start-desktop.cmd 로 다시 켜 주세요.) else (echo 실패했습니다. Claude에게 알려 주세요.)
pause
exit /b %RC%

:main
echo [1/2] 패키지 받기
call pnpm install || exit /b 1
echo.
echo [2/2] 공통 패키지 빌드
call pnpm --filter @cp/shared --filter @cp/agent --filter @cp/cli build || exit /b 1
exit /b 0
