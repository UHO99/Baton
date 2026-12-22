# 클라우드 팀 서버 (docs/team-server.md «클라우드(Render)»).
# 만드는 곳에서 API·웹을 서버 묶음(apps/api/bundle)으로 만들고, 실행 이미지에는 그 묶음만 넣는다.
#   docker build -t control-plane .
#   docker run -p 10000:10000 -e DATABASE_URL=... -e CP_MASTER_KEY=... -e API_PUBLIC_URL=https://... control-plane
# Postgres 마이그레이션은 자동으로 하지 않는다: 배포 전에 사람이 pnpm db:migrate (빠졌으면 시작할 때 알려 준다)

FROM node:22-bookworm-slim AS build
ENV CI=1 ELECTRON_SKIP_BINARY_DOWNLOAD=1
RUN npm install -g pnpm@10.28.0
WORKDIR /repo
COPY . .
# 서버 묶음에 필요한 것만 설치·빌드 (데스크톱 앱·Electron 은 빼고)
RUN pnpm install --frozen-lockfile --filter "@cp/api..." --filter "@cp/web..." --filter "@cp/cli..."
RUN pnpm --filter "@cp/cli..." --filter "@cp/api^..." --filter "@cp/web^..." run build
RUN pnpm --filter @cp/api bundle

FROM node:22-bookworm-slim
# 팀 서버 모드: 바깥에서 붙게 0.0.0.0, 데모 로그인 없음, 처음 설정은 시작하기 화면에서
ENV NODE_ENV=production CP_TEAM_SERVER=1 CP_DATA_DIR=/app/data PORT=10000
WORKDIR /app
COPY --from=build --chown=node:node /repo/apps/api/bundle ./
RUN mkdir -p /app/data && chown node:node /app/data
USER node
EXPOSE 10000
CMD ["node", "main.mjs"]
