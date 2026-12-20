import { can } from "@cp/shared";
import { useMutation, useQuery, useQueryClient } from "@tanstack/react-query";
import { useEffect, useMemo, useState } from "react";
import { confirmDialog } from "./ui";
import { client, type DevAccount, type Member, type NewDevAccount, type Project } from "./api";

const HIDE_AFTER_MS = 20_000;
const ENV_HINT = { dev: "dev 서버 계정 (팀장·개발자만)", "local-copy": "내 PC 사본 계정 (기획자도)" } as const;

/** 개발 계정 탭: dev·local-copy 테스트 로그인 계정. 비밀값은 [보기]·[복사] 때만 서버에서 받아 오고, 그때마다 감사 로그에 남는다 */
export function DevAccounts({ project, me }: { project: Project; me: Member }) {
  const api = useMemo(() => client(me.userId), [me.userId]);
  const qc = useQueryClient();
  const canRegister = can(me.role, "devAccount.register");
  const list = useQuery({ queryKey: ["dev-accounts", project.id, me.userId], queryFn: () => api.devAccounts(project.id) });
  const [msg, setMsg] = useState<{ kind: "ok" | "error"; text: string }>();
  const onError = (e: Error) => setMsg({ kind: "error", text: e.message });
  const refresh = () => void qc.invalidateQueries({ queryKey: ["dev-accounts", project.id] });

  return (
    <main className="specs">
      <section className="card" aria-label="개발 계정">
        <h3>개발 계정</h3>
        <p className="hint">
          dev·사본(local-copy) 환경의 테스트 로그인 계정과 외부 서비스 샌드박스 계정입니다. 운영(prod) 계정은 등록할 수 없습니다. 비밀값은 암호화해 두고,
          [보기]·[복사]를 누를 때만 풀며 누가 언제 봤는지 감사 로그에 남습니다. {me.role === "planner" && "기획자는 사본 계정만 볼 수 있습니다."}
        </p>
        {msg && (
          <p className={msg.kind === "error" ? "error" : "hint"} role={msg.kind === "error" ? "alert" : "status"}>
            {msg.text}
          </p>
        )}
        {list.error && <p className="error">{(list.error as Error).message}</p>}
        <table className="audit" aria-label="개발 계정 목록">
          <thead>
            <tr>
              <th>이름</th>
              <th>환경</th>
              <th>서비스·로그인 주소</th>
              <th>아이디</th>
              <th>비밀번호</th>
              {canRegister && <th />}
            </tr>
          </thead>
          <tbody>
            {list.data?.map((a) => (
              <Row key={a.id} a={a} project={project} me={me} canRegister={canRegister} onMsg={setMsg} onChanged={refresh} />
            ))}
            {list.data?.length === 0 && (
              <tr>
                <td colSpan={6} className="empty">
                  등록된 계정이 없습니다. 아래에서 추가하세요.
                </td>
              </tr>
            )}
          </tbody>
        </table>
        {canRegister && <AddForm project={project} me={me} onDone={(t) => (setMsg({ kind: "ok", text: t }), refresh())} onError={onError} />}
      </section>
    </main>
  );
}

function Row({
  a,
  project,
  me,
  canRegister,
  onMsg,
  onChanged,
}: {
  a: DevAccount;
  project: Project;
  me: Member;
  canRegister: boolean;
  onMsg: (m: { kind: "ok" | "error"; text: string }) => void;
  onChanged: () => void;
}) {
  const api = useMemo(() => client(me.userId), [me.userId]);
  const [shown, setShown] = useState<string>();
  const [rotating, setRotating] = useState(false);
  const [newSecret, setNewSecret] = useState("");
  const [viewers, setViewers] = useState<string>();
  useEffect(() => {
    if (!shown) return;
    const t = setTimeout(() => setShown(undefined), HIDE_AFTER_MS);
    return () => clearTimeout(t);
  }, [shown]);
  const onError = (e: Error) => onMsg({ kind: "error", text: e.message });
  const reveal = useMutation({
    mutationFn: (purpose: "view" | "copy") => api.revealDevAccount(project.id, a.id, purpose).then((r) => ({ ...r, purpose })),
    onSuccess: async ({ secret, purpose }) => {
      if (purpose === "view") return setShown(secret);
      try {
        await navigator.clipboard.writeText(secret);
        onMsg({ kind: "ok", text: `${a.label} 비밀번호를 복사했습니다. 붙여 넣은 뒤에는 클립보드를 비워 두세요` });
      } catch {
        setShown(secret);
        onMsg({ kind: "error", text: "클립보드에 쓸 수 없어 화면에 잠깐 보여 줍니다" });
      }
    },
    onError,
  });
  const rotate = useMutation({
    mutationFn: () => api.updateDevAccount(project.id, a.id, { secret: newSecret }),
    onSuccess: () => {
      setRotating(false);
      setNewSecret("");
      onMsg({ kind: "ok", text: `${a.label} 비밀번호를 바꿨습니다` });
      onChanged();
    },
    onError,
  });
  const remove = useMutation({ mutationFn: () => api.removeDevAccount(project.id, a.id), onSuccess: onChanged, onError });
  const who = useMutation({
    mutationFn: () => api.devAccountViewers(project.id, a.id),
    onSuccess: (v) => setViewers(v.length ? v.map((x) => `${x.name} (${new Date(x.lastAt).toLocaleString("ko-KR")})`).join(", ") : "아직 아무도 보지 않았습니다"),
    onError,
  });
  return (
    <tr className={a.needsRotation ? "denied" : ""}>
      <td>
        <strong>{a.label}</strong>
        {a.needsRotation && (
          <div className="error" role="note">
            교체 필요: {a.needsRotation}
          </div>
        )}
        {a.note && <div className="hint">{a.note}</div>}
        {viewers && <div className="hint">본 사람: {viewers}</div>}
      </td>
      <td>
        <span className={`env env-${a.environment === "dev" ? "dev" : "copy"}`} title={ENV_HINT[a.environment]}>
          {a.environment}
        </span>
      </td>
      <td>
        {a.service}
        {a.loginUrl && (
          <div>
            <a href={a.loginUrl} target="_blank" rel="noreferrer">
              {a.loginUrl}
            </a>
          </div>
        )}
      </td>
      <td>
        <code>{a.username}</code>
      </td>
      <td>
        <code aria-label={`${a.label} 비밀번호`}>{shown ?? "••••••••"}</code>{" "}
        {shown ? (
          <button onClick={() => setShown(undefined)}>가리기</button>
        ) : (
          <button disabled={reveal.isPending} onClick={() => reveal.mutate("view")}>
            보기
          </button>
        )}{" "}
        <button disabled={reveal.isPending} onClick={() => reveal.mutate("copy")}>
          복사
        </button>
      </td>
      {canRegister && (
        <td>
          {rotating ? (
            <form
              onSubmit={(e) => {
                e.preventDefault();
                rotate.mutate();
              }}
            >
              <input aria-label="새 비밀번호" type="password" autoComplete="new-password" value={newSecret} onChange={(e) => setNewSecret(e.target.value)} size={14} />
              <button disabled={!newSecret || rotate.isPending}>저장</button>
              <button type="button" onClick={() => setRotating(false)}>
                취소
              </button>
            </form>
          ) : (
            <>
              <button onClick={() => setRotating(true)}>비밀번호 바꾸기</button> <button onClick={() => who.mutate()}>본 사람</button>{" "}
              <button
                className="danger"
                onClick={() =>
                  void confirmDialog({ title: "계정 삭제", body: `${a.label} 계정을 삭제합니다. 되돌릴 수 없습니다.`, ok: "삭제", danger: true }).then(
                    (ok) => ok && remove.mutate(),
                  )
                }
              >
                지우기
              </button>
            </>
          )}
        </td>
      )}
    </tr>
  );
}

function AddForm({ project, me, onDone, onError }: { project: Project; me: Member; onDone: (t: string) => void; onError: (e: Error) => void }) {
  const api = useMemo(() => client(me.userId), [me.userId]);
  const empty: NewDevAccount = { label: "", environment: "dev", service: "", loginUrl: "", username: "", note: "", secret: "" };
  const [f, setF] = useState<NewDevAccount>(empty);
  const add = useMutation({
    mutationFn: () => api.addDevAccount(project.id, { ...f, loginUrl: f.loginUrl || undefined }),
    onSuccess: (a) => {
      setF(empty);
      onDone(`${a.label} 계정을 등록했습니다`);
    },
    onError,
  });
  const set = (k: keyof NewDevAccount, v: string) => setF({ ...f, [k]: v });
  return (
    <form
      className="add-box"
      aria-label="개발 계정 추가"
      onSubmit={(e) => {
        e.preventDefault();
        add.mutate();
      }}
    >
      <h4>계정 추가</h4>
      <div className="form-grid">
        <label className="field">
          <span>이름</span>
          <input aria-label="계정 이름" placeholder="예: 관리자" value={f.label} onChange={(e) => set("label", e.target.value)} />
        </label>
        <label className="field">
          <span>환경</span>
          <select aria-label="계정 환경" value={f.environment} onChange={(e) => set("environment", e.target.value)}>
            <option value="dev">dev</option>
            <option value="local-copy">local-copy (사본)</option>
          </select>
        </label>
        <label className="field">
          <span>서비스</span>
          <input aria-label="서비스" placeholder="예: web 관리자 화면" value={f.service} onChange={(e) => set("service", e.target.value)} />
        </label>
        <label className="field">
          <span>
            로그인 주소 <small>(선택)</small>
          </span>
          <input aria-label="로그인 주소" placeholder="https://dev.…/login" value={f.loginUrl ?? ""} onChange={(e) => set("loginUrl", e.target.value)} />
        </label>
        <label className="field">
          <span>아이디</span>
          <input aria-label="아이디" placeholder="아이디·이메일" value={f.username} onChange={(e) => set("username", e.target.value)} />
        </label>
        <label className="field">
          <span>비밀번호</span>
          <input aria-label="비밀번호" type="password" autoComplete="new-password" placeholder="비밀번호·키" value={f.secret} onChange={(e) => set("secret", e.target.value)} />
        </label>
        <label className="field wide">
          <span>
            메모 <small>(선택)</small>
          </span>
          <input aria-label="메모" placeholder="예: 결제 샌드박스, 매일 초기화됨" value={f.note} onChange={(e) => set("note", e.target.value)} />
        </label>
      </div>
      <div className="form-actions">
        <p className="hint">비밀번호는 암호화해 저장하고, 볼 때마다 감사 로그에 남습니다.</p>
        <button className="primary" disabled={!f.label || !f.secret || add.isPending}>
          등록
        </button>
      </div>
    </form>
  );
}
