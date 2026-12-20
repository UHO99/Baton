import { QueryClient, QueryClientProvider } from "@tanstack/react-query";
import { StrictMode } from "react";
import { createRoot } from "react-dom/client";
import { App } from "./App";
// 글꼴을 앱에 묶어 싣는다 (기획 키트와 같은 Pretendard 1.3.9). 없으면 Windows에서 맑은 고딕으로 떨어진다.
import "pretendard/dist/web/variable/pretendardvariable-dynamic-subset.css";
import "./styles.css";
import { UiHosts } from "./ui";
import { initMotion } from "./motion";

initMotion();

// 데스크톱 앱이면 제목 표시줄 대신 위쪽 띠로 창을 끈다 (styles.css의 body.desktop)
if (window.cp) document.body.classList.add("desktop");

const qc = new QueryClient({ defaultOptions: { queries: { retry: false } } });

createRoot(document.getElementById("root")!).render(
  <StrictMode>
    <QueryClientProvider client={qc}>
      <App />
      <UiHosts />
    </QueryClientProvider>
  </StrictMode>,
);
