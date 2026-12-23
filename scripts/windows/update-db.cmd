@echo off
chcp 65001 >nul
cd /d "%~dp0..\.."
echo [1/3] 의존성 연결 (pg 드라이버를 @cp/agent에 연결)
call pnpm install --offline || call pnpm install || goto :err
echo [2/3] 공통 패키지 빌드
call pnpm --filter @cp/shared --filter @cp/agent --filter @cp/cli build || goto :err
echo [3/3] 테스트
call pnpm --filter @cp/agent --filter @cp/cli --filter @cp/api test || goto :err
echo.
echo 완료. start-desktop.cmd 로 앱을 다시 켜세요.
pause
exit /b 0
:err
echo 실패했습니다. 위 메시지를 확인하세요.
pause
exit /b 1
