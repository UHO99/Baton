import { defineConfig } from "vitest/config";

// 동기화 시험은 git 을 여러 번 띄운다. 전체 시험(pnpm run test)으로 다른 패키지와 함께 돌면 5초를 넘길 때가 있어 넉넉히 준다.
export default defineConfig({
  test: {
    testTimeout: 30_000,
    hookTimeout: 60_000,
  },
});
