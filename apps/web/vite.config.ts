import react from "@vitejs/plugin-react";
import { defineConfig, type Plugin } from "vite";

/** 빌드 결과(배포·Electron)에만 CSP를 넣는다. 개발 서버는 React Refresh 인라인 스크립트가 필요해 제외한다. */
function csp(apiUrl: string): Plugin {
  return {
    name: "csp",
    apply: "build",
    transformIndexHtml: (html) =>
      html.replace(
        "<head>",
        `<head>\n    <meta http-equiv="Content-Security-Policy" content="default-src 'self'; script-src 'self'; connect-src 'self' ${apiUrl}; style-src 'self' 'unsafe-inline'" />`,
      ),
  };
}

export default defineConfig({
  plugins: [react(), csp(process.env.VITE_API_URL ?? "http://localhost:4000")],
  // Electron에서 file:// 로 열 수 있도록 상대 경로로 빌드
  base: "./",
  envDir: "../..",
  server: { port: 5173, strictPort: true },
});
