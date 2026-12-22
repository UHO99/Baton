import { useMutation, useQuery, useQueryClient } from "@tanstack/react-query";
import { useEffect, useMemo, useRef, useState } from "react";
import { client, type KitModule, type Member, type Project } from "./api";

const ACTION = { create: "새로", update: "고침", merge: "합침", same: "그대로", skip: "건너뜀" } as const;
const ORDER: KitModule[] = ["claude", "githooks", "ci", "pr"];

/**
 * 설정 → Claude 공통 키트. 어느 프로젝트에나 도움이 되는 규칙·스킬·에이전트·안전 훅과 push 전 검사·CI·PR 틀을
 * 연결된 저장소에 PR 로 넣는다. 머지는 사람이 한다. 로컬에서는 cplane kit 으로 같은 것을 넣을 수 있다.
 */
const STACK_LABEL: Record<string, string> = { node: "Node", python: "Python", go: "Go", rust: "Rust", java: "Java", dotnet: ".NET", ruby: "Ruby", php: "PHP", cpp: "C/C++", dart: "Dart/Flutter", swift: "Swift", deno: "Deno", terraform: "Terraform" };

export function ClaudeKit({ project, me }: { project: Project; me: Member }) {
  const api = useMemo(() => client(me.userId), [me.userId]);
  const qc = useQueryClient();
  // 저장소를 잇기 전에는 묻지 않는다 (묻으면 400 이 콘솔에 남는다). 시작하기 점검표의 «저장소 연결»을 본다
  const onb = useQuery({ queryKey: ["onboarding", project.id, me.userId], queryFn: () => api.onboarding(project.id), staleTime: 30_000 });
  const noRepo = onb.data ? !onb.data.items.find((i) => i.id === "repo")?.done : false;
  const q = useQuery({ queryKey: ["kit", project.id, me.userId], queryFn: () => api.kit(project.id), retry: false, enabled: !!onb.data && !noRepo });
  const s = q.data;
  /** GitLab 이면 MR, GitHub 이면 PR */
  const pr = s?.host === "gitlab" ? "MR" : "PR";
  const [mods, setMods] = useState<KitModule[]>(ORDER);
  const [check, setCheck] = useState("");
  const [lint, setLint] = useState("");
  const [test, setTest] = useState("");
  const [branches, setBranches] = useState("");
  const [dbGuard, setDbGuard] = useState(false);
  const [msg, setMsg] = useState<{ kind: "ok" | "error"; text: string; url?: string }>();
  const [showFiles, setShowFiles] = useState(false);

  // 처음 불러왔을 때만 짐작한 묶음으로 고른다 (다른 CI 가 있으면 CI 는 빠져 있다). 다시 불러와도 사람이 고른 것은 그대로
  const picked = useRef(false);
  useEffect(() => {
    if (!s) return;
    if (!picked.current) {
      picked.current = true;
      setMods(ORDER.filter((m) => s.options.modules.includes(m)));
    }
    setCheck(s.options.checkCommand);
    setLint(s.options.lintCommand);
    setTest(s.options.testCommand);
    setBranches(s.options.protectedBranches.join(", "));
    setDbGuard(s.options.dbGuard);
  }, [s]);

  const go = useMutation({
    mutationFn: () =>
      api.installKit(project.id, {
        modules: mods.filter((m) => shown.includes(m)),
        checkCommand: check,
        lintCommand: lint,
        testCommand: test,
        protectedBranches: branches.split(/[,\s]+/).filter(Boolean),
        dbGuard,
      }),
    onSuccess: (r) => {
      setMsg({ kind: "ok", text: r.message, url: r.pull?.url });
      void qc.invalidateQueries({ queryKey: ["kit", project.id] });
    },
    onError: (e: Error) => setMsg({ kind: "error", text: e.message }),
  });

  // Bitbucket Cloud 는 파일로 된 PR 틀이 없어 그 묶음을 보이지 않는다
  const shown = s?.host === "bitbucket" ? ORDER.filter((m) => m !== "pr") : ORDER;
  const toggle = (m: KitModule) => setMods((cur) => (cur.includes(m) ? cur.filter((x) => x !== m) : ORDER.filter((x) => x === m || cur.includes(x))));
  const changed = s?.files.filter((f) => f.action !== "same" && !(f.action === "skip" && f.note)) ?? [];
  const skipped = s?.files.filter((f) => f.action === "skip" && f.note) ?? [];
  const io = s?.options.infra;
  const infra: [string, string][] = [
    ...(s?.options.dockerfiles ?? []).map((f): [string, string] => ["Dockerfile", f]),
    ...(io?.compose ?? []).map((f): [string, string] => ["docker compose", f]),
    ...(io?.charts ?? []).map((d): [string, string] => ["Helm 차트", `${d}/`]),
    ...(io?.kustomize ?? []).map((d): [string, string] => ["kustomize", `${d}/`]),
    ...(io?.manifests ?? []).map((d): [string, string] => ["Kubernetes YAML", `${d}/`]),
  ];

  return (
    <section className="card" aria-label="Claude 공통 키트">
      <h3>Claude 공통 키트</h3>
      <p className="hint">
        Claude Code 로 일할 때 어느 프로젝트에나 도움이 되는 것들을 저장소에 넣습니다. 검증은 실행한 증거로만 하는 규칙, QA·기획 스킬과 에이전트, .env 출력·보호 브랜치 push·DB 쓰기·민감 정보
        로그를 막는 훅, push 전 검사와 CI 가 들어 있습니다. PR(GitLab 은 MR)로 열리므로 머지 전에 확인할 수 있습니다. 내 PC 폴더에 바로 넣으려면 <code>cplane kit</code>.
      </p>
      {noRepo && <p className="hint">먼저 위에서 GitHub·GitLab·Azure DevOps·Bitbucket 저장소 중 하나를 연결하세요</p>}
      {q.error && <p className="hint">{(q.error as Error).message}</p>}
      {msg && (
        <p className={msg.kind === "error" ? "error dismiss" : "notice"} role={msg.kind === "error" ? "alert" : "status"} onClick={() => setMsg(undefined)} title="눌러서 닫기">
          {msg.text}{" "}
          {msg.url && (
            <a href={msg.url} target="_blank" rel="noreferrer">
              {pr} 열기
            </a>
          )}
        </p>
      )}
      {s && (
        <div className="kit">
          <div className="nt-row">
            <span className="hint">{s.repo}</span>
            <span className={`pill ${s.installed === s.latest ? "pill-ok" : s.installed ? "pill-warn" : ""}`}>{s.installed ? `${s.branch} 에 v${s.installed}` : `${s.branch} 에 아직 없음`}</span>
            {s.pull && (
              <a href={s.pull.url} target="_blank" rel="noreferrer">
                열린 {pr} {pr === "MR" ? "!" : "#"}
                {s.pull.number}
              </a>
            )}
          </div>
          <fieldset className="kit-mods">
            <legend>넣을 묶음</legend>
            {shown.map((m) => (
              <label key={m} className="kit-mod">
                <input type="checkbox" checked={mods.includes(m)} onChange={() => toggle(m)} />
                <span>
                  <b>{s.modules[m].label}</b>
                  <span className="hint">
                    {s.modules[m].detail}
                    {m === "ci" && !s.options.modules.includes("ci") && " · 이 저장소에 이미 다른 CI 가 있어 기본으로 빼 두었습니다 (고르면 함께 돕니다)"}
                  </span>
                </span>
              </label>
            ))}
          </fieldset>
          <div className="kit-cmds">
            <label>
              타입 검사 명령
              <input aria-label="타입 검사 명령" value={check} onChange={(e) => setCheck(e.target.value)} placeholder="예: pnpm run typecheck (비우면 건너뜀)" />
            </label>
            <label>
              린트 명령
              <input aria-label="린트 명령" value={lint} onChange={(e) => setLint(e.target.value)} placeholder="예: pnpm run lint" />
            </label>
            <label>
              시험 명령
              <input aria-label="시험 명령" value={test} onChange={(e) => setTest(e.target.value)} placeholder="예: pnpm run test" />
            </label>
            <label>
              보호 브랜치
              <input aria-label="보호 브랜치" value={branches} onChange={(e) => setBranches(e.target.value)} placeholder="main, develop" />
            </label>
          </div>
          {!!s.options.parts?.length && (
            <section className="kit-parts" aria-label="폴더별 검사">
              <h4>
                폴더별 검사 <span className="hint">언어가 다른 폴더는 그 폴더에서 따로 검사합니다 (push 전에는 바뀐 폴더만). 넣은 뒤 .claude/kit.json 의 parts 에서 고칠 수 있습니다</span>
              </h4>
              <ul>
                {s.options.parts.map((p) => (
                  <li key={p.dir}>
                    <code>{p.dir}/</code>
                    <span className="kit-stack">{STACK_LABEL[p.stack ?? "node"] ?? p.stack}</span>
                    <span className="kit-part-cmds">
                      {[
                        ["타입", p.checkCommand],
                        ["린트", p.lintCommand],
                        ["시험", p.testCommand],
                      ]
                        .filter(([, c]) => c)
                        .map(([k, c]) => (
                          <span key={k}>
                            {k} <code>{c}</code>
                          </span>
                        ))}
                    </span>
                  </li>
                ))}
              </ul>
            </section>
          )}
          {infra.length > 0 && (
            <section className="kit-parts" aria-label="인프라 검사">
              <h4>
                인프라 검사 <span className="hint">CI 묶음을 넣으면 PR 마다 이 파일·폴더를 검사합니다 (Dockerfile 은 hadolint, Kubernetes 는 kubeconform). 대상은 CI 파일에서 고칠 수 있습니다</span>
              </h4>
              <ul>
                {infra.map(([k, v]) => (
                  <li key={`${k}:${v}`}>
                    <span className="kit-stack">{k}</span>
                    <code>{v}</code>
                  </li>
                ))}
              </ul>
            </section>
          )}
          {skipped.length > 0 && (
            <section className="kit-parts kit-manual" aria-label="직접 할 일">
              <h4>
                직접 할 일 <span className="hint">키트가 건드리지 않은 파일입니다. PR 본문에도 같은 목록이 적힙니다</span>
              </h4>
              <ul>
                {skipped.map((f) => (
                  <li key={f.path}>
                    <code>{f.path}</code>
                    <span className="hint">{f.note}</span>
                  </li>
                ))}
              </ul>
            </section>
          )}
          <label className="nt-auto">
            <input type="checkbox" checked={dbGuard} onChange={(e) => setDbGuard(e.target.checked)} /> AI 의 DB 쓰기 명령 막기 (마이그레이션 적용·psql 쓰기 등)
          </label>
          <div className="nt-actions">
            <button type="button" className="link" onClick={() => setShowFiles((v) => !v)} aria-expanded={showFiles}>
              바뀔 파일 {changed.length}개 {showFiles ? "접기" : "보기"}
            </button>
            <span className="erd-bar-push" />
            <button className="primary" onClick={() => go.mutate()} disabled={!mods.some((m) => shown.includes(m)) || go.isPending}>
              {go.isPending ? `${pr} 만드는 중…` : s.pull ? `${pr} 갱신` : `${pr} 열기`}
            </button>
          </div>
          {showFiles && (
            <ul className="kit-files" aria-label="바뀔 파일">
              {changed.map((f) => (
                <li key={f.path}>
                  <span className={`kit-act ${f.action}`}>{ACTION[f.action]}</span>
                  <code>{f.path}</code>
                  {f.note && <span className="hint">{f.note}</span>}
                </li>
              ))}
            </ul>
          )}
        </div>
      )}
    </section>
  );
}
