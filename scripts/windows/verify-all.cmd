@echo off
chcp 65001 >nul
rem 8~9단계까지 PC 전체 검증 + 로그 탭 시험 준비
rem   1) 설치·타입 검사·단위 테스트·빌드·브라우저 E2E (verify-windows.ps1)
rem   2) GitHub 로그인 모드 E2E, 데스크톱 E2E (데스크톱 QA는 이 PC의 Claude Code로 스킬 변환을 몇 번 실행한다)
rem   3) 가짜 배포 서버를 켜고 시험용 배포 하나 만들기 (로그 탭 확인용)
rem 결과: logs\verify-all.log (요약), verify-log.txt, qa-desktop-log.txt
cd /d "%~dp0..\.."
if not exist logs mkdir logs
where pnpm >nul 2>nul || set "PATH=%LOCALAPPDATA%\control-plane-tools;%PATH%"
echo 전체 검증을 시작합니다. 20~30분쯤 걸리고, 중간에 앱 창이 떴다 닫힙니다. 창을 닫지 말고 기다려 주세요.
echo 시작 %date% %time% > logs\verify-all.log

echo [1/4] 설치·타입 검사·테스트·빌드·브라우저 E2E
powershell -NoProfile -ExecutionPolicy Bypass -File "%~dp0..\..\scripts\verify-windows.ps1" > logs\verify-step1.txt 2>&1
set "R1=%ERRORLEVEL%"
findstr /c:"ALL PASSED" verify-log.txt >nul && (set "R1=0") || (set "R1=1")
echo 1 설치·테스트·브라우저 E2E: %R1% >> logs\verify-all.log

echo [2/4] GitHub 로그인 모드 E2E
call pnpm e2e:auth > qa-desktop-log.txt 2>&1
set "R2=%ERRORLEVEL%"
echo 2 GitHub 모드 E2E: %R2% >> logs\verify-all.log

echo [3/4] 데스크톱 E2E (앱 창이 떴다 닫힙니다)
call pnpm e2e:desktop >> qa-desktop-log.txt 2>&1
set "R3=%ERRORLEVEL%"
call pnpm e2e:desktop-auth >> qa-desktop-log.txt 2>&1
set "R4=%ERRORLEVEL%"
echo 3 데스크톱 E2E: %R3% / 데스크톱 로그인 E2E: %R4% >> logs\verify-all.log

echo [4/4] 가짜 배포 서버 켜기 (새 창) + 시험용 배포 만들기
start "fake-deploy" cmd /c scripts\windows\fake-deploy.cmd
powershell -NoProfile -Command "for($i=0;$i -lt 30;$i++){ try { Invoke-RestMethod -Method Post -Uri http://localhost:4397/_mock/deploy -ContentType 'application/json' -Body '{\"target\":\"web-local\",\"commitSha\":\"0000000000000000000000000000000000000000\"}' | Out-Null; exit 0 } catch { Start-Sleep 2 } }; exit 1"
set "R5=%ERRORLEVEL%"
echo 4 가짜 배포 서버: %R5% >> logs\verify-all.log

echo 끝 %date% %time% >> logs\verify-all.log
echo.
type logs\verify-all.log
echo.
echo (0이면 통과) 끝났습니다. Claude에게 "했어"라고 알려 주세요. 가짜 배포 서버 창은 켜 둔 채로 두세요.
pause
