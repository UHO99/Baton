import react from "@vitejs/plugin-react";
import { defineConfig, loadEnv, type Plugin } from "vite";

/** 빌드 결과(배포·Electron)에만 CSP를 넣는다. 개발 서버는 React Refresh 인라인 스크립트가 필요해 제외한다. */
function csp(apiUrl: string): Plugin {
  return {
    name: "csp",
    apply: "build",
    transformIndexHtml: (html) =>
      html.replace(
        "<head>",
        `<head>\n    <meta http-equiv="Content-Security-Policy" content="default-src 'self'; script-src 'self'; connect-src 'self'${apiUrl ? ` ${apiUrl}` : ""}; style-src 'self' 'unsafe-inline'" />`,
      ),
  };
}

const apiForCsp = (v: string | undefined) => (v && v !== "same-origin" ? v : "");

// 화면이 부를 API 주소: 셸 환경 변수 > 저장소 루트 .env. 비어 있으면 화면을 내보낸 서버(같은 주소)를 부른다 (팀 서버)
export default defineConfig(({ mode }) => ({
  plugins: [react(), csp(apiForCsp(process.env.VITE_API_URL ?? loadEnv(mode, "../..", "VITE_").VITE_API_URL))],
  // Electron에서 file:// 로 열 수 있도록 상대 경로로 빌드
  base: "./",
  envDir: "../..",
  server: { port: 5173, strictPort: true },
}));
