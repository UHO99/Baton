import { MutationCache, QueryClient, QueryClientProvider } from "@tanstack/react-query";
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

// 무엇이든 저장하면 시작하기 점검표(사이드바 남은 수)와 공통 키트 카드를 다시 읽는다 (저장소를 이은 직후에도 바로 맞게)
const qc: QueryClient = new QueryClient({
  defaultOptions: { queries: { retry: false } },
  mutationCache: new MutationCache({
    onSuccess: () => {
      void qc.invalidateQueries({ queryKey: ["onboarding"] });
      void qc.invalidateQueries({ queryKey: ["kit"] });
    },
  }),
});

createRoot(document.getElementById("root")!).render(
  <StrictMode>
    <QueryClientProvider client={qc}>
      <App />
      <UiHosts />
    </QueryClientProvider>
  </StrictMode>,
);
