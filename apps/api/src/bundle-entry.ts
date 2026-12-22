/**
 * 서버 묶음(bundle)의 시작점. 묶음 폴더 안의 파일 위치를 환경 변수로 알려 준 뒤 main 을 띄운다.
 * (소스에서는 import.meta.url 로 저장소 안 경로를 찾지만, 묶으면 그 경로가 없다)
 * 묶음 폴더: main.mjs · pglite.wasm/.data · drizzle/ · web/ · docs/ · cplane.cjs
 * import 순서대로 실행되므로 이 파일의 env 설정이 다른 모듈보다 먼저 된다.
 */
import "./bundle-env.js";
import "./main.js";
