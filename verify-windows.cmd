@echo off
chcp 65001 >nul
rem 더블클릭으로 Windows 검증을 실행한다. 결과는 verify-log.txt 에 저장된다.
rem 첫 줄에서 코드 페이지를 UTF-8(65001)로 바꿔 Node·Playwright의 한글 출력이 깨지지 않게 한다.
cd /d "%~dp0"
powershell -NoProfile -ExecutionPolicy Bypass -File "%~dp0scripts\verify-windows.ps1"
echo.
echo 결과가 verify-log.txt 에 저장되었습니다. 아무 키나 누르면 닫힙니다.
pause > nul
