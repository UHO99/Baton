@echo off
chcp 65001 >nul
cd /d "%~dp0"
if not exist logs mkdir logs
echo DB 구조 차이(드리프트) 시험을 시작합니다. 내용은 logs\drift-try.log 에도 저장됩니다.
set CPL=node apps\cli\bin\cplane.js
%CPL% whoami >nul 2>&1
if errorlevel 1 (
  echo cplane 로그인이 필요합니다. 브라우저가 열리면 GitHub으로 로그인해 주세요.
  %CPL% login --api http://localhost:4310 || (echo 로그인하지 못했습니다. & pause & exit /b 1)
)
call :main > logs\drift-try.log 2>&1
set RC=%ERRORLEVEL%
type logs\drift-try.log
echo.
if %RC%==0 (echo 끝났습니다. Claude에게 "했어"라고 알려 주세요.) else (echo 실패했습니다. Claude에게 "했어"라고 알려 주세요.)
pause
exit /b %RC%

:main
echo [1/5] 로그인 확인
call node apps\cli\bin\cplane.js whoami || exit /b 1
echo.
echo [2/5] 팀 dev DB(customer-pg) 구조 올리기 (구조만, 데이터 없음)
call node apps\cli\bin\cplane.js db snapshot --url postgres://app:app@localhost:5433/app --project PRJ --source dev --label customer-pg || exit /b 1
echo.
echo [3/5] 가린 사본을 다시 만들고 사본 구조 올리기
call node apps\cli\bin\cplane.js db copy --from postgres://app:app@localhost:5433/app --to postgres://app:app@localhost:5434/app --clean --project PRJ --label copy-pg || exit /b 1
echo.
echo [4/5] dev DB 구조 바꾸기: members.grade 칸, coupons 테이블 추가
docker compose exec -T customer-pg psql -U app -d app -c "alter table members add column if not exists grade text not null default 'basic'; create table if not exists coupons (code text primary key, discount int not null);" || exit /b 1
call node apps\cli\bin\cplane.js db snapshot --url postgres://app:app@localhost:5433/app --project PRJ --source dev --label customer-pg || exit /b 1
echo.
echo [5/5] 드리프트 보기
call node apps\cli\bin\cplane.js db drift --project PRJ || exit /b 1
exit /b 0
