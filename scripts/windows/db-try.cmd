@echo off
chcp 65001 >nul
cd /d "%~dp0..\.."
if not exist logs mkdir logs
echo DB 사본 시험을 시작합니다. 진행 내용은 logs\db-try.log 에도 저장됩니다. 잠시 기다려 주세요...
call :main > logs\db-try.log 2>&1
set RC=%ERRORLEVEL%
type logs\db-try.log
echo.
if %RC%==0 (echo 끝났습니다. Claude에게 "했어"라고 알려 주세요.) else (echo 실패했습니다. Claude에게 "했어"라고 알려 주세요. 로그를 읽고 고칩니다.)
pause
exit /b %RC%

:main
echo ===== DB 사본 시험 (원본 customer-pg 5433 → 사본 copy-pg 5434) =====
echo.
echo [1/5] 의존성 연결과 빌드
call pnpm install --offline || call pnpm install || goto :err
call pnpm --filter @cp/shared --filter @cp/agent --filter @cp/cli build || goto :err
echo.
echo [2/5] Docker 시험용 DB 켜기 (처음 한 번은 postgres:16 이미지를 내려받습니다)
docker compose up -d customer-pg copy-pg || goto :err
echo.
echo [3/5] DB가 준비될 때까지 기다리는 중
for /l %%i in (1,1,30) do (
  docker compose exec -T customer-pg pg_isready -U app -d app >nul 2>&1 && docker compose exec -T copy-pg pg_isready -U app -d app >nul 2>&1 && goto :ready
  timeout /t 2 /nobreak >nul
)
echo DB가 준비되지 않았습니다.
goto :err
:ready
timeout /t 2 /nobreak >nul
echo.
echo [4/5] 가린 사본 만들기
call node apps\cli\bin\baton.js db copy --from postgres://app:app@localhost:5433/app --to postgres://app:app@localhost:5434/app --clean || goto :err
echo.
echo [5/5] 비교: 원본 / 사본
echo --- 원본 (customer-pg) ---
docker compose exec -T customer-pg psql -U app -d app -c "select id, name, email, phone from members order by id"
echo --- 사본 (copy-pg) ---
docker compose exec -T copy-pg psql -U app -d app -c "select id, name, email, phone from members order by id"
docker compose exec -T copy-pg psql -U app -d app -c "select count(*) as orders from orders"
echo.
echo 완료. 이 창의 내용을 확인한 뒤 닫으세요. (DB를 끄려면: docker compose stop customer-pg copy-pg)
exit /b 0
:err
echo.
echo 실패했습니다. 위 메시지를 확인하세요. Docker Desktop이 켜져 있어야 합니다.
exit /b 1
