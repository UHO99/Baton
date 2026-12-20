import { defineConfig } from "vitest/config";

// 시험 파일마다 PGlite 를 띄우고 마이그레이션을 모두 적용한다. 전체 시험(pnpm run test)으로 다른 패키지와 함께 돌면
// 한 시험이 기본 5초를 넘길 때가 있어 넉넉히 준다. (혼자 돌리면 1~2초)
export default defineConfig({
  test: {
    testTimeout: 20_000,
    hookTimeout: 60_000,
  },
});
