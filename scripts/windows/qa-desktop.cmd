@echo off
chcp 65001 >nul
rem 데스크톱 페르소나 QA: 실제 데스크톱 앱을 띄워 팀장·개발자·기획자 흐름을 자동으로 따라간다.
rem 기획자 단계에서 이 PC의 Claude Code로 실제 스킬 변환을 몇 번 실행한다. (Claude 계정 사용량이 조금 쓰인다)
rem 이어서 GitHub 로그인 흐름을 가짜 GitHub 서버로 웹·데스크톱 모두 확인한다. (실제 GitHub 계정 불필요)
rem 결과: qa-desktop-log.txt, e2e\desktop-qa\ (단계별 화면 + summary.json)
cd /d "%~dp0..\.."
where pnpm >nul 2>nul || set "PATH=%LOCALAPPDATA%\control-plane-tools;%PATH%"
echo 의존성을 확인합니다...
call pnpm install --frozen-lockfile > qa-desktop-install.txt 2>&1
if errorlevel 1 (
  type qa-desktop-install.txt
  echo pnpm install 실패
  pause
  exit /b 1
)
echo [1/3] 데스크톱 페르소나 QA를 실행합니다. 앱 창이 잠시 떴다가 자동으로 닫힙니다...
call pnpm e2e:desktop > qa-desktop-log.txt 2>&1
set "R1=%ERRORLEVEL%"
echo [2/3] 웹 GitHub 로그인 QA (가짜 GitHub)...
call pnpm e2e:auth >> qa-desktop-log.txt 2>&1
set "R2=%ERRORLEVEL%"
echo [3/3] 데스크톱 GitHub 로그인 QA (가짜 GitHub)...
call pnpm e2e:desktop-auth >> qa-desktop-log.txt 2>&1
set "R3=%ERRORLEVEL%"
type qa-desktop-log.txt | findstr /v /c:" LOG "
echo.
echo 결과: 데스크톱=%R1% 웹로그인=%R2% 데스크톱로그인=%R3% (0이면 통과)
if "%R1%%R2%%R3%"=="000" (echo QA 통과) else (echo QA 실패: qa-desktop-log.txt 와 e2e\desktop-qa 를 확인하세요)
echo 아무 키나 누르면 닫힙니다.
pause > nul
