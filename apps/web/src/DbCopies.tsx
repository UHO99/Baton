import { can } from "@cp/shared";
import { useMutation, useQuery, useQueryClient } from "@tanstack/react-query";
import { useEffect, useMemo, useState } from "react";
import { API_BASE, client, type DriftChange, type Member, type Project, type SnapshotMeta } from "./api";

const STRATEGIES = [
  ["auto", "자동 (칸 이름으로)"],
  ["keep", "그대로"],
  ["email", "가짜 이메일"],
  ["phone", "가짜 전화번호"],
  ["name", "가짜 이름"],
  ["hash", "해시"],
  ["null", "비우기(NULL)"],
  ["redact", "글 속 개인정보만 가림"],
  ["fixed", "고정 값"],
] as const;

const when = (s: string) => new Date(s).toLocaleString();
const who = (m: SnapshotMeta) => `${m.label || (m.source === "dev" ? "dev DB" : "사본")} · ${m.user ? `@${m.user} · ` : ""}${when(m.createdAt)}`;

/** DB 탭 (8단계): 사본 DB와 팀 dev DB의 구조 차이(드리프트), 마스킹 규칙. 데이터는 서버를 거치지 않고 구조만 온다 */
export function DbCopies({ project, me }: { project: Project; me: Member }) {
  const api = useMemo(() => client(me.userId), [me.userId]);
  const drift = useQuery({ queryKey: ["db-drift", project.id, me.userId], queryFn: () => api.dbDrift(project.id) });
  const d = drift.data;
  return (
    <main className="specs">
      <section className="card" aria-label="DB 구조 차이">
        <h3>
          DB 구조 차이 (드리프트){" "}
          <button className="link" onClick={() => void drift.refetch()} disabled={drift.isFetching}>
            {drift.isFetching ? "불러오는 중…" : "새로 고침"}
          </button>
        </h3>
        <p className="hint">
          팀 dev DB와 각자 PC의 사본 DB 구조(테이블·칸·인덱스·제약)를 비교합니다. 서버에는 구조만 올라오고 데이터는 오지 않습니다.
        </p>
        {drift.error && <p className="error">{(drift.error as Error).message}</p>}
        {d && !d.dev && <p className="hint">아직 올라온 dev DB 구조가 없습니다. 팀장이 아래 "사용 방법"의 snapshot 명령으로 올리면 비교가 시작됩니다.</p>}
        {d?.dev && (
          <div aria-label="dev DB">
            <div className="meta-line">
              <strong>dev DB</strong>
              <span>테이블 {d.dev.tables}개</span>
              <span className="dot-sep" />
              <span>{who(d.dev)}</span>
            </div>
            {d.devChanges && (
              <Changes
                title={`지난번(${when(d.devChanges.since.createdAt)})보다 바뀐 점`}
                changes={d.devChanges.changes}
                empty="지난번과 같습니다"
              />
            )}
          </div>
        )}
        {d && d.copies.length > 0 && (
          <table className="audit" aria-label="사본 목록">
            <thead>
              <tr>
                <th>사본</th>
                <th>올린 때</th>
                <th>dev와 비교</th>
              </tr>
            </thead>
            <tbody>
              {d.copies.map((c) => (
                <tr key={c.id} className={c.mine ? "mine" : undefined}>
                  <td>
                    <span style={{ color: "var(--fg)" }}>{c.mine ? "내 사본" : `@${c.user}의 사본`}</span>
                    <div className="hint">{c.label}</div>
                  </td>
                  <td className="num">{when(c.createdAt)}</td>
                  <td>
                    {!d.dev ? (
                      <span className="hint">비교할 dev 구조 없음</span>
                    ) : c.changes.length === 0 ? (
                      <span className="pill pill-ok">dev와 같음</span>
                    ) : (
                      <Changes title={`dev와 ${c.changes.length}곳 다름`} changes={c.changes} warn />
                    )}
                  </td>
                </tr>
              ))}
            </tbody>
          </table>
        )}
        {d && d.copies.length === 0 && d.dev && <p className="hint">아직 올라온 사본 구조가 없습니다.</p>}
      </section>
      {can(me.role, "db.snapshot") && <MaskRulesCard project={project} me={me} />}
      {can(me.role, "db.rules.manage") && <PipelineCard project={project} me={me} />}
      {can(me.role, "db.snapshot") && <HowTo project={project} me={me} />}
    </main>
  );
}

function Changes({ title, changes, empty, warn }: { title: string; changes: DriftChange[]; empty?: string; warn?: boolean }) {
  if (!changes.length) return <p className="hint">{empty}</p>;
  return (
    <details open={changes.length <= 6}>
      <summary className={warn ? "warn" : undefined}>{title}</summary>
      <ul className="changes">
        {changes.map((c, i) => (
          <li key={i} className={`chg ${c.kind}`}>
            {c.text}
          </li>
        ))}
      </ul>
    </details>
  );
}

type RuleRow = { key: string; strategy: string; value: string };
const toRows = (r: Record<string, string>): RuleRow[] =>
  Object.entries(r).map(([key, s]) => (s.startsWith("fixed:") ? { key, strategy: "fixed", value: s.slice(6) } : { key, strategy: s, value: "" }));
const fromRows = (rows: RuleRow[]) =>
  Object.fromEntries(rows.filter((r) => r.key.trim()).map((r) => [r.key.trim(), r.strategy === "fixed" ? `fixed:${r.value}` : r.strategy]));

function MaskRulesCard({ project, me }: { project: Project; me: Member }) {
  const api = useMemo(() => client(me.userId), [me.userId]);
  const qc = useQueryClient();
  const editable = can(me.role, "db.rules.manage");
  const q = useQuery({ queryKey: ["db-rules", project.id, me.userId], queryFn: () => api.dbRules(project.id) });
  const [rows, setRows] = useState<RuleRow[]>([]);
  const [msg, setMsg] = useState<{ kind: "ok" | "error"; text: string }>();
  useEffect(() => {
    if (q.data) setRows(toRows(q.data.rules));
  }, [q.data]);
  const save = useMutation({
    mutationFn: () => api.setDbRules(project.id, fromRows(rows)),
    onSuccess: () => {
      setMsg({ kind: "ok", text: "마스킹 규칙을 저장했습니다. 다음 덤프부터 적용됩니다." });
      void qc.invalidateQueries({ queryKey: ["db-rules", project.id] });
    },
    onError: (e: Error) => setMsg({ kind: "error", text: e.message }),
  });
  const set = (i: number, patch: Partial<RuleRow>) => setRows((rs) => rs.map((r, j) => (j === i ? { ...r, ...patch } : r)));

  return (
    <section className="card" aria-label="마스킹 규칙">
      <h3>마스킹 규칙</h3>
      <p className="hint">
        덤프할 때 칸마다 값을 어떻게 가릴지 정합니다. 규칙이 없는 칸은 이름으로 판단합니다 (email → 가짜 이메일, phone·전화 → 가짜 번호, name·이름 → 가짜 이름,
        password·token → 해시, birth·주민 → 비우기, 그 밖의 글자 칸은 글 속 이메일·전화·카드번호·토큰만 가림). 같은 값은 같은 가짜 값이 되어 조인이 유지됩니다.
        {editable ? "" : " 규칙은 팀장이 정합니다."}
      </p>
      {q.error && <p className="error">{(q.error as Error).message}</p>}
      {msg && (
        <p className={msg.kind === "error" ? "error" : "hint"} role={msg.kind === "error" ? "alert" : "status"}>
          {msg.text}
        </p>
      )}
      <table className="audit" aria-label="규칙 목록">
        <thead>
          <tr>
            <th>대상 (테이블.칸 또는 *.칸)</th>
            <th>처리</th>
            {editable && <th />}
          </tr>
        </thead>
        <tbody>
          {rows.map((r, i) => (
            <tr key={i}>
              <td>
                {editable ? (
                  <input aria-label={`대상 ${i + 1}`} value={r.key} placeholder="members.email" onChange={(e) => set(i, { key: e.target.value })} />
                ) : (
                  <code>{r.key}</code>
                )}
              </td>
              <td>
                {editable ? (
                  <>
                    <select aria-label={`처리 ${i + 1}`} value={r.strategy} onChange={(e) => set(i, { strategy: e.target.value })}>
                      {STRATEGIES.map(([v, l]) => (
                        <option key={v} value={v}>
                          {l}
                        </option>
                      ))}
                    </select>
                    {r.strategy === "fixed" && (
                      <input aria-label={`고정 값 ${i + 1}`} value={r.value} placeholder="예: 사본 로그인용 비밀번호 해시" onChange={(e) => set(i, { value: e.target.value })} />
                    )}
                  </>
                ) : (
                  <span>
                    {STRATEGIES.find(([v]) => v === r.strategy)?.[1] ?? r.strategy}
                    {r.strategy === "fixed" && <code> {r.value}</code>}
                  </span>
                )}
              </td>
              {editable && (
                <td>
                  <button className="link" onClick={() => setRows((rs) => rs.filter((_, j) => j !== i))}>
                    빼기
                  </button>
                </td>
              )}
            </tr>
          ))}
          {rows.length === 0 && (
            <tr>
              <td colSpan={3} className="hint">
                정한 규칙이 없습니다 (모두 자동).
              </td>
            </tr>
          )}
        </tbody>
      </table>
      {editable && (
        <p>
          <button onClick={() => setRows((rs) => [...rs, { key: "", strategy: "keep", value: "" }])}>규칙 추가</button>{" "}
          <button className="primary" onClick={() => save.mutate()} disabled={save.isPending}>
            {save.isPending ? "저장 중…" : "저장"}
          </button>
        </p>
      )}
    </section>
  );
}

const STEP_LABEL = { variables: "변수", dev_db_url: "dev DB 주소", ci_token: "CI 토큰", schedule: "파이프라인 일정", workflow: "워크플로", pipeline: "파이프라인 등록" } as const;
const WORKFLOW_LABEL = { installed: "설치됨", outdated: "예전 버전 (다시 설치하면 갱신 PR)", missing: "아직 없음", unknown: "확인 못함" } as const;

/** 팀장: 고객 저장소에 DB 파이프라인을 버튼 한 번으로 (변수·비밀·CI 토큰·워크플로 PR) */
function PipelineCard({ project, me }: { project: Project; me: Member }) {
  const api = useMemo(() => client(me.userId), [me.userId]);
  const qc = useQueryClient();
  const st = useQuery({ queryKey: ["db-pipeline", project.id, me.userId], queryFn: () => api.dbPipeline(project.id), retry: false });
  const [apiUrl, setApiUrl] = useState("");
  const [devDbUrl, setDevDbUrl] = useState("");
  const [runner, setRunner] = useState<string>("");
  const [rotate, setRotate] = useState(false);
  useEffect(() => {
    if (!st.data) return;
    setApiUrl((u) => u || st.data.variables?.CPLANE_API_URL || API_BASE);
    setRunner(st.data.runner ?? st.data.variables?.CP_RUNNER ?? "");
  }, [st.data]);
  const install = useMutation({
    mutationFn: () => api.installDbPipeline(project.id, { apiUrl, devDbUrl: devDbUrl || undefined, runner, rotateToken: rotate }),
    onSuccess: () => {
      setDevDbUrl("");
      setRotate(false);
      void qc.invalidateQueries({ queryKey: ["db-pipeline", project.id] });
    },
  });
  const s = st.data;
  const hasDb = s?.secrets?.includes("DEV_DB_URL");
  const local = /\/\/(localhost|127\.0\.0\.1)/.test(apiUrl);
  const gitlab = s?.host === "gitlab";
  const azure = s?.host === "azure";
  const bitbucket = s?.host === "bitbucket";
  /** 워크플로가 아니라 파이프라인 파일 */
  const pipelineFile = gitlab || azure || bitbucket;
  const prLabel = (n: number) => (gitlab ? `MR !${n}` : `PR #${n}`);
  const runnerName = gitlab ? "GitLab 러너" : azure ? "Azure Pipelines 에이전트" : bitbucket ? "Bitbucket Pipelines 러너" : "GitHub Actions 러너";
  return (
    <section className="card" aria-label="DB 파이프라인 설치">
      <h3>매일 자동으로: DB 파이프라인 설치</h3>
      {bitbucket ? (
        <p className="hint">
          버튼 한 번으로 연결된 Bitbucket 저장소에 저장소 변수(<code>CPLANE_API_URL</code>·<code>CPLANE_PROJECT</code>)와 Secured 변수(<code>CPLANE_TOKEN</code>·
          <code>DEV_DB_URL</code>)를 넣고, <code>bitbucket-pipelines.yml</code> 에 DB 파이프라인(마이그레이션 변경 때 실행)을 넣는 PR을 올립니다. PR을 머지한 뒤{" "}
          <strong>한 번 더 설치</strong>를 누르면 Pipelines 를 켜고 매일 03:17 일정을 만듭니다. dev DB 주소는 Bitbucket Secured 변수로만 보내고 Control Plane에는 저장하지 않습니다.
        </p>
      ) : azure ? (
        <p className="hint">
          버튼 한 번으로 연결된 Azure DevOps 저장소에 파이프라인 파일(매일 03:17·마이그레이션 변경 때 실행)을 PR로 올립니다. PR을 머지한 뒤 <strong>한 번 더 설치</strong>를 누르면
          파이프라인을 등록하고 그 파이프라인의 변수(<code>CPLANE_API_URL</code>·<code>CPLANE_PROJECT</code>)와 비밀 변수(<code>CPLANE_TOKEN</code>·<code>DEV_DB_URL</code>)를
          넣습니다. dev DB 주소는 Azure DevOps 비밀 변수로만 보내고 Control Plane에는 저장하지 않습니다.
        </p>
      ) : gitlab ? (
        <p className="hint">
          버튼 한 번으로 연결된 GitLab 프로젝트에 CI/CD 변수(<code>CPLANE_API_URL</code>·<code>CPLANE_PROJECT</code>), 가림·보호 변수(<code>CPLANE_TOKEN</code>·
          <code>DEV_DB_URL</code>), 매일 03:17 파이프라인 일정을 넣고 파이프라인 파일을 MR로 올립니다. MR을 머지하면 매일 dev DB 구조가 올라오고 가린 덤프가 그 프로젝트에만
          남습니다. dev DB 주소는 GitLab 변수로만 보내고 Control Plane에는 저장하지 않습니다.
        </p>
      ) : (
        <p className="hint">
          버튼 한 번으로 연결된 저장소에 Actions 변수(<code>CPLANE_API_URL</code>·<code>CPLANE_PROJECT</code>), 비밀(<code>CPLANE_TOKEN</code>·<code>DEV_DB_URL</code>)을 넣고
          워크플로 파일을 PR로 올립니다. PR을 머지하면 매일 dev DB 구조가 올라오고 가린 덤프가 그 저장소에만 남습니다. dev DB 주소는 저장소 공개 키로 봉인해 GitHub에만
          보내고, Control Plane에는 저장하지 않습니다.
        </p>
      )}
      {st.isError && <p className="error">{(st.error as Error).message}</p>}
      {s && (
        <ul className="checks" aria-label="설치 상태">
          <li className={s.workflow === "installed" ? "ok" : ""}>
            {pipelineFile ? "파이프라인 파일" : "워크플로"}: {WORKFLOW_LABEL[s.workflow]}
            {s.pull && (
              <>
                {" "}
                · 머지 대기{" "}
                <a href={s.pull.url} target="_blank" rel="noreferrer">
                  {prLabel(s.pull.number)}
                </a>
              </>
            )}
          </li>
          {azure && (
            <li className={s.pipeline ? "ok" : ""}>
              파이프라인:{" "}
              {s.pipeline ? (
                <a href={s.pipeline.url} target="_blank" rel="noreferrer">
                  {s.pipeline.name}
                </a>
              ) : (
                "아직 등록 안 됨"
              )}
            </li>
          )}
          {pipelineFile && (
            <li className={s.schedule?.active ? "ok" : ""}>
              파이프라인 일정:{" "}
              {s.schedule ? `${s.schedule.cron} (${s.schedule.timezone})${s.schedule.active ? "" : " · 꺼짐"}${s.schedule.nextRunAt ? ` · 다음 ${new Date(s.schedule.nextRunAt).toLocaleString()}` : ""}` : "없음"}
            </li>
          )}
          <li className={s.variables?.CPLANE_API_URL && s.variables?.CPLANE_PROJECT ? "ok" : ""}>
            변수: {s.variables ? (s.variables.CPLANE_API_URL ? `${s.variables.CPLANE_API_URL} · ${s.variables.CPLANE_PROJECT ?? "?"}` : "없음") : "확인 못함"}
            {s.variables?.CP_RUNNER ? ` · ${azure ? "에이전트 풀" : "러너"} ${s.variables.CP_RUNNER}` : bitbucket && s.runner ? ` · 러너 ${s.runner}` : ""}
          </li>
          <li className={s.secrets?.includes("CPLANE_TOKEN") ? "ok" : ""}>
            CI 토큰: {!s.secrets ? "확인 못함" : s.secrets.includes("CPLANE_TOKEN") ? "있음" : "없음"}
            {s.ciToken ? ` (만료 ${new Date(s.ciToken.expiresAt).toLocaleDateString()}${s.ciToken.lastUsedAt ? `, 마지막 사용 ${when(s.ciToken.lastUsedAt)}` : ", 아직 안 씀"})` : ""}
          </li>
          <li className={hasDb ? "ok" : ""}>dev DB 주소: {!s.secrets ? "확인 못함" : hasDb ? "있음 (값은 볼 수 없음)" : "없음 - 아래에 넣어 주세요"}</li>
          {s.problems.map((p) => (
            <li key={p} className="error">
              {p}
            </li>
          ))}
        </ul>
      )}
      <form
        className="add-box"
        aria-label="DB 파이프라인 설치 양식"
        onSubmit={(e) => {
          e.preventDefault();
          install.mutate();
        }}
      >
        <div className="form-rows">
          <label className="lbl" htmlFor="pl-api">
            Control Plane 주소<small>{runnerName}에서 닿는 주소</small>
          </label>
          <div className="ctl">
            <input id="pl-api" aria-label="Control Plane 주소" value={apiUrl} onChange={(e) => setApiUrl(e.target.value)} placeholder="https://cp.example.com" />
          </div>
          <label className="lbl" htmlFor="pl-db">
            dev DB 주소<small>{gitlab ? "GitLab 가림·보호 변수로만 보냄" : azure ? "Azure DevOps 비밀 변수로만 보냄" : bitbucket ? "Bitbucket Secured 변수로만 보냄" : "GitHub에만 봉인해 보냄"} · 저장 안 함</small>
          </label>
          <div className="ctl">
            <input
              id="pl-db"
              aria-label="dev DB 주소"
              type="password"
              autoComplete="off"
              placeholder={hasDb ? "비워 두면 그대로" : "postgres://… · mssql://… 또는 mysql://읽기전용계정:비밀번호@호스트:3306/DB"}
              value={devDbUrl}
              onChange={(e) => setDevDbUrl(e.target.value)}
            />
          </div>
          <label className="lbl" htmlFor="pl-runner">
            {azure ? "에이전트 풀" : "러너"}<small>dev DB에 닿는 PC{azure || bitbucket ? " · 바꾸면 파일 PR" : ""}</small>
          </label>
          <div className="ctl">
            {azure ? (
              <input
                id="pl-runner"
                aria-label="에이전트 풀"
                value={runner}
                onChange={(e) => setRunner(e.target.value)}
                placeholder="비우면 Microsoft 호스팅 · 자체 에이전트면 풀 이름"
              />
            ) : bitbucket ? (
              <input id="pl-runner" aria-label="러너 라벨" value={runner} onChange={(e) => setRunner(e.target.value)} placeholder="비우면 Bitbucket 클라우드 러너 · 자체 Linux 러너면 그 라벨 (예: dev-db)" />
            ) : gitlab ? (
              <input id="pl-runner" aria-label="러너 태그" value={runner} onChange={(e) => setRunner(e.target.value)} placeholder="비우면 GitLab 러너 · 자체 러너면 그 태그 (예: dev-db)" />
            ) : (
              <select id="pl-runner" aria-label="러너" value={runner} onChange={(e) => setRunner(e.target.value)}>
                <option value="">GitHub 러너 (ubuntu-latest)</option>
                <option value="self-hosted">자체 호스팅 (self-hosted)</option>
                {runner && runner !== "self-hosted" && <option value={runner}>{runner}</option>}
              </select>
            )}
          </div>
          {local && !runner && (
            <p className="hint full">
              {azure
                ? "주소가 localhost이면 Microsoft 호스팅 에이전트에서는 닿지 않습니다. 이 PC에 자체 에이전트를 두었다면 그 에이전트 풀 이름을 적으세요."
                : gitlab
                ? "주소가 localhost이면 GitLab 러너에서는 닿지 않습니다. 이 PC에 자체 러너를 두었다면 그 러너의 태그를 적으세요."
                : bitbucket
                ? "주소가 localhost이면 Bitbucket 클라우드 러너에서는 닿지 않습니다. 이 PC에 자체 러너를 두었다면 그 러너의 라벨을 적으세요."
                : '주소가 localhost이면 GitHub 러너에서는 닿지 않습니다. 이 PC에 자체 호스팅 러너를 두었다면 "자체 호스팅"을 고르세요.'}
            </p>
          )}
          <span className="lbl">CI 토큰</span>
          <div className="ctl">
            <label>
              <input type="checkbox" checked={rotate} onChange={(e) => setRotate(e.target.checked)} /> 새로 만들기 (예전 자동 토큰은 폐기)
            </label>
          </div>
        </div>
        <div className="form-actions">
          <button className="primary" disabled={install.isPending || !apiUrl}>
            {install.isPending ? "설치하는 중…" : s?.workflow === "installed" ? "다시 설치 (갱신)" : "설치"}
          </button>
        </div>
      </form>
      {install.isError && <p className="error">{(install.error as Error).message}</p>}
      {install.data && (
        <ul className="checks" aria-label="설치 결과" aria-live="polite">
          {install.data.steps.map((x) => (
            <li key={x.step} className={x.pending ? "" : x.ok ? "ok" : "error"}>
              {pipelineFile && x.step === "workflow" ? "파이프라인 파일" : STEP_LABEL[x.step]}: {x.detail}
            </li>
          ))}
          {install.data.pull && (
            <li>
              <a href={install.data.pull.url} target="_blank" rel="noreferrer">
                {prLabel(install.data.pull.number)} 열기
              </a>{" "}
              - {azure || bitbucket ? "머지한 뒤 설치를 한 번 더 누르세요" : "머지하면 설치가 끝납니다"}
            </li>
          )}
        </ul>
      )}
    </section>
  );
}

function HowTo({ project, me }: { project: Project; me: Member }) {
  const lead = can(me.role, "db.rules.manage");
  const cmds = [
    lead && `# 팀 dev DB 구조 올리기 (구조만, 데이터 없음)\ncplane db snapshot --url postgres://…@localhost:5433/app --project ${project.key} --source dev --label customer-pg`,
    `# 가린 사본을 내 PC DB에 만들고 사본 구조를 올리기\ncplane db copy --from postgres://…@localhost:5433/app --to postgres://…@localhost:5434/app --clean --project ${project.key}`,
    `# 파일로 덤프만 / 파일을 사본에 넣기\ncplane db dump --from postgres://…@localhost:5433/app --out dev-copy.sql --project ${project.key}\ncplane db restore --to postgres://…@localhost:5434/app dev-copy.sql --clean`,
    `# MySQL·MariaDB 도 같은 명령 (주소만 mysql://). 사본 계정에 CREATE·DROP DATABASE 권한이 필요합니다\ncplane db copy --from mysql://…@localhost:3306/app --to mysql://…@localhost:3307/app --clean --project ${project.key}`,
    `# SQL Server 도 같은 명령 (주소만 mssql://). 사본 계정에 표를 만들고 지울 권한이 필요합니다. 이 PC 밖 서버의 자체 서명 인증서는 ?trustServerCertificate=true\ncplane db copy --from mssql://…@localhost:1433/app --to mssql://…@localhost:1434/app --clean --project ${project.key}`,
    `# SQLite 는 파일 경로로 (원본은 읽기 전용으로 엽니다)\ncplane db copy --from sqlite:./data/dev.db --to sqlite:./data/copy.db --clean --project ${project.key}`,
    `# 드리프트를 터미널에서\ncplane db drift --project ${project.key}`,
  ].filter(Boolean);
  return (
    <section className="card" aria-label="사용 방법">
      <h3>사용 방법</h3>
      <p className="hint">
        덤프·복원은 내 PC의 cplane이 직접 DB에 접속해 합니다. 데이터와 접속 주소·비밀번호는 서버로 가지 않습니다. 사본은 기본적으로 이 PC(localhost)의 DB에만 넣습니다.
      </p>
      <pre className="cmd">{cmds.join("\n\n")}</pre>
      {lead && (
        <>
          <h4>직접 넣기 (원클릭 설치 대신)</h4>
          <p className="hint">
            dev DB 구조를 매일·마이그레이션 머지 때마다 올리고, 가린 덤프를 그 저장소의 Actions 아티팩트(3일)로만 남깁니다. 워크플로 파일을 저장소의{" "}
            <code>.github/workflows/</code>에 넣고, 파일 맨 위 설명대로 변수 <code>CPLANE_API_URL</code>·<code>CPLANE_PROJECT</code>와 비밀 <code>CPLANE_TOKEN</code>·
            <code>DEV_DB_URL</code>을 등록하세요. 러너가 dev DB와 이 서버에 닿아야 합니다.
          </p>
          <p>
            <a href={`${API_BASE}/tools/db-workflow.yml?project=${encodeURIComponent(project.key)}`} download="control-plane-db.yml">
              워크플로 내려받기 (control-plane-db.yml)
            </a>{" "}
            ·{" "}
            <a href={`${API_BASE}/tools/db-workflow-gitlab.yml?project=${encodeURIComponent(project.key)}`} download="control-plane-db.yml">
              GitLab 판 (.gitlab/control-plane-db.yml 로 넣고 .gitlab-ci.yml 에서 include)
            </a>{" "}
            ·{" "}
            <a href={`${API_BASE}/tools/cplane.cjs`} download="cplane.cjs">
              cplane 한 파일 (cplane.cjs)
            </a>
          </p>
        </>
      )}
    </section>
  );
}
