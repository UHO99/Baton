/** 설정의 Jira 카드: Jira Cloud 프로젝트를 이어 두면 보드의 «가져오기»에서 그 이슈를 티켓으로 가져온다 */
import { useMutation, useQuery, useQueryClient } from "@tanstack/react-query";
import { useMemo, useState } from "react";
import { client, type Member, type Project } from "./api";

export function JiraCard({ project, me }: { project: Project; me: Member }) {
  const api = useMemo(() => client(me.userId), [me.userId]);
  const qc = useQueryClient();
  const st = useQuery({ queryKey: ["jira", project.id, me.userId], queryFn: () => api.jira(project.id) });
  const [editing, setEditing] = useState(false);
  const [msg, setMsg] = useState<{ kind: "ok" | "error"; text: string }>();
  const [form, setForm] = useState({ baseUrl: "", email: "", token: "", projectKey: "" });
  const done = (text: string) => {
    setMsg({ kind: "ok", text });
    setEditing(false);
    setForm((f) => ({ ...f, token: "" }));
    void qc.invalidateQueries({ queryKey: ["jira", project.id] });
    void qc.invalidateQueries({ queryKey: ["issue-sources", project.id] });
  };
  const onError = (e: Error) => setMsg({ kind: "error", text: e.message });
  const link = useMutation({ mutationFn: () => api.linkJira(project.id, form), onSuccess: (r) => done(`연결했습니다: ${r.link?.projectKey} ${r.link?.projectName}`), onError });
  const unlink = useMutation({ mutationFn: () => api.unlinkJira(project.id), onSuccess: () => done("연결을 끊었습니다. 이미 가져온 티켓은 그대로 남습니다"), onError });
  const l = st.data?.link;
  const set = (k: keyof typeof form) => (e: React.ChangeEvent<HTMLInputElement>) => setForm((f) => ({ ...f, [k]: e.target.value }));
  const ready = form.baseUrl.trim() && form.email.trim() && form.token.trim() && form.projectKey.trim();

  return (
    <section className="card" aria-label="Jira">
      <h3>Jira</h3>
      <p className="hint">이미 Jira 에서 쓰던 이슈를 티켓으로 가져옵니다. 보드의 «가져오기»에서 골라 옮기고, 가져온 뒤에는 Jira 와 맞추지 않습니다 (Jira Cloud).</p>
      {msg && (
        <p className={msg.kind === "error" ? "error dismiss" : "notice"} role={msg.kind === "error" ? "alert" : "status"} onClick={() => setMsg(undefined)} title="눌러서 닫기">
          {msg.text}
        </p>
      )}
      {st.error && <p className="error">{(st.error as Error).message}</p>}
      {l && !editing ? (
        <div className="row jira-linked">
          <span>
            연결됨: <strong>{l.projectKey}</strong> {l.projectName} ·{" "}
            <a href={l.baseUrl} target="_blank" rel="noreferrer">
              {l.baseUrl.replace(/^https?:\/\//, "")}
            </a>{" "}
            <span className="hint">({l.email})</span>
          </span>
          <span className="row">
            <button onClick={() => (setForm({ baseUrl: l.baseUrl, email: l.email, token: "", projectKey: l.projectKey }), setEditing(true))}>다시 연결</button>
            <button onClick={() => unlink.mutate()} disabled={unlink.isPending}>
              연결 끊기
            </button>
          </span>
        </div>
      ) : (
        st.data && (
          <form
            className="chan-form"
            aria-label="Jira 연결"
            onSubmit={(e) => {
              e.preventDefault();
              if (ready) link.mutate();
            }}
          >
            <label>
              Jira 주소
              <input aria-label="Jira 주소" placeholder="https://acme.atlassian.net" value={form.baseUrl} onChange={set("baseUrl")} />
            </label>
            <label>
              Jira 프로젝트 키
              <input aria-label="Jira 프로젝트 키" placeholder="ACME" value={form.projectKey} onChange={set("projectKey")} />
            </label>
            <label>
              Atlassian 계정 메일
              <input aria-label="Atlassian 계정 메일" type="email" autoComplete="off" placeholder="me@example.com" value={form.email} onChange={set("email")} />
            </label>
            <label>
              API 토큰
              <input aria-label="Jira API 토큰" type="password" autoComplete="off" placeholder="ATATT…" value={form.token} onChange={set("token")} />
            </label>
            <p className="hint">id.atlassian.com → 보안 → API 토큰에서 만드세요. 그 계정이 볼 수 있는 이슈만 읽고, 토큰은 암호화해 두고 다시 보여 주지 않습니다.</p>
            <div className="chan-form-foot">
              {l ? (
                <button type="button" onClick={() => setEditing(false)}>
                  취소
                </button>
              ) : (
                <span />
              )}
              <button className="primary" type="submit" disabled={!ready || link.isPending}>
                {link.isPending ? "확인하는 중…" : "Jira 연결"}
              </button>
            </div>
          </form>
        )
      )}
    </section>
  );
}
