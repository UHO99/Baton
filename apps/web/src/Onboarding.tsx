/** 시작하기 점검표: 팀장은 설정, 기획자는 기획서→초안→결정, 개발자는 가져오기→브랜치→제출. 빠진 단계로 바로 가기 */
import { useQuery } from "@tanstack/react-query";
import { useMemo } from "react";
import { API_BASE, client, type Member, type OnboardingTab, type Project } from "./api";

export function Onboarding({ project, me, go }: { project: Project; me: Member; go: (tab: OnboardingTab, card?: string) => void }) {
  const api = useMemo(() => client(me.userId), [me.userId]);
  const q = useQuery({ queryKey: ["onboarding", project.id, me.userId], queryFn: () => api.onboarding(project.id) });
  const herdr = useQuery({ queryKey: ["herdr-available"], queryFn: () => window.cp!.herdr!.available(), enabled: !!window.cp?.herdr });
  const server = useQuery({ queryKey: ["desktop-server"], queryFn: () => window.cp!.server!.info(), enabled: !!window.cp?.server });
  const required = q.data?.items.filter((i) => !i.optional) ?? [];
  const optional = q.data?.items.filter((i) => i.optional) ?? [];
  const intro =
    me.role === "planner"
      ? "기획자는 기획서를 올리고, AI 로 티켓 초안을 만들어 팀장의 결정을 받습니다. 결정되면 알림이 옵니다."
      : me.role === "developer"
        ? "개발자는 티켓을 가져와 draft 브랜치에서 작업하고, 바뀐 파일을 '제출'로 올립니다. 직접 commit·push 하지 않습니다. 다른 사람이 검토해 수락하면 커밋됩니다."
        : "위에서부터 하나씩. 버튼 하나로 끝나도록 만들어 둔 단계는 \"가기\"를 누르면 그 화면으로 갑니다.";
  const row = (i: { id: string; title: string; done: boolean; detail: string; tab?: OnboardingTab; card?: string; action?: { label: string; run: () => void } }) => (
    <li key={i.id} className={i.done ? "ok" : ""}>
      <strong>{i.title}</strong> <span className="hint">{i.detail.replace(/\d{4}-\d\d-\d\dT[\d:.]+Z/g, (d) => new Date(d).toLocaleString("ko-KR"))}</span>{" "}
      {!i.done && i.tab && (
        <button className="link" onClick={() => go(i.tab!, i.card ?? (i.id === "repo" || i.id === "protection" ? "GitHub 저장소" : undefined))}>
          가기 →
        </button>
      )}
      {i.action && (
        <button className="link" onClick={i.action.run}>
          {i.action.label}
        </button>
      )}
    </li>
  );
  return (
    <main className="specs">
      <section className="card" aria-label="시작하기">
        <h3>{q.data ? (q.data.remaining ? `필수 ${q.data.remaining}개 남음` : "필수 설정 끝") : "\u00a0"}</h3>
        <p className="hint">{intro}</p>
        {q.isError && <p className="error">{(q.error as Error).message}</p>}
        <h4>필수</h4>
        <ul className="checks" aria-label="필수 단계">
          {required.map(row)}
        </ul>
        <h4>있으면 좋은 것</h4>
        <ul className="checks" aria-label="선택 단계">
          {optional.map(row)}
          {row({
            id: "desktop",
            title: "데스크톱 앱 (작업 폴더·제출)",
            done: !!window.cp,
            detail: window.cp
              ? server.data
                ? server.data.kind === "local"
                  ? `이 창이 데스크톱 앱입니다 · 이 PC에서 켠 서버(${server.data.api})`
                  : `이 창이 데스크톱 앱입니다 · 팀 서버 ${server.data.api}`
                : "이 창이 데스크톱 앱입니다"
              : `브라우저에서는 PC 작업 폴더를 못 씁니다. 데스크톱 앱을 열고 서버 주소에 ${API_BASE} 를 넣으세요 (저장소에서 start-desktop 으로 띄웠다면 시작 화면의 «팀 서버에 연결»)`,
            action: window.cp?.server ? { label: "서버 주소 바꾸기", run: () => void window.cp!.server!.change() } : undefined,
          })}
          {window.cp?.herdr &&
            row({
              id: "herdr",
              title: "Herdr 연동 (AI 작업 상태 배지)",
              done: !!herdr.data?.available,
              detail: herdr.data?.available ? "이 PC에서 Herdr를 찾았습니다. 티켓 상세 → Herdr에서 작업 시작" : "Herdr 앱을 설치하면 티켓 상세에서 바로 시작할 수 있습니다",
            })}
        </ul>
      </section>
    </main>
  );
}
