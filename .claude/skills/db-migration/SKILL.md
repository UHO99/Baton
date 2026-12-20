---
name: db-migration
description: DB 스키마를 바꿀 때의 안전 절차. 마이그레이션은 만들기(generate)까지만 하고, 사람이 SQL 을 검토한 뒤 직접 적용한다. DROP·위험한 ALTER 는 멈추고 알린다. 수동 SQL 파일 머리말과 되풀이해도 안전한 작성법을 정한다.
---

# DB 마이그레이션 안전 절차

자동 push·migrate 는 운영 표를 지울 수 있습니다. 그래서 AI 는 만들기까지만 합니다.

## 흐름
1. 스키마 코드를 고칩니다.
2. 도구의 **만들기 명령만** 씁니다 (drizzle-kit generate, prisma migrate diff/--create-only, alembic revision --autogenerate 등).
3. 만든 SQL 을 사람이 읽을 수 있게 요약합니다: 표·칸 추가/삭제/형 변경, 잠금이 길게 걸릴 수 있는 작업.
4. **DROP 이나 위험한 ALTER**(칸 삭제, 형 축소, NOT NULL 추가, 큰 표 재작성)가 있으면 멈추고 알립니다.
5. 적용은 사용자가 직접 합니다 (push / migrate / deploy 금지. dbGuard 훅이 막습니다).

## 결정 전에 볼 네 가지
기존 데이터·코드 영향 · SQL 비용(잠금, 시간) · 적용 뒤 운영(백필, 인덱스) · 위험과 되돌리기.

## 수동 SQL 파일
머리말 세 줄을 꼭 씁니다.
```sql
-- 대상 DB: dev / staging / prod
-- 적용 시점: 배포 전 / 배포 후
-- 확인 쿼리: SELECT … (적용됐는지 보는 읽기 쿼리)
```
- 되풀이해도 안전하게 씁니다 (`IF NOT EXISTS`, `ON CONFLICT DO NOTHING`).
- 이미 배포된 파일은 고치지 않고 새 파일을 더합니다.
- 시각은 UTC 로 저장합니다.
- 마이그레이션도 시험합니다 (빈 DB 에 처음부터 적용 + 되풀이 적용).
