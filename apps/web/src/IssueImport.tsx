/** 이미 쓰던 이슈 가져오기: 연결된 저장소(GitHub·GitLab·Azure Boards)나 Jira 의 열린 이슈를 골라 티켓으로 (팀장) */
import { useMutation, useQuery, useQueryClient } from "@tanstack/react-query";
import { useMemo, useState } from "react";
import { client, type IssueFrom, type IssueImportResult, type Member, type Project } from "./api";
import { Modal } from "./ui";

const PRIORITY: Record<string, string> = { low: "낮음", medium: "보통", high: "높음", urgent: "긴급" };

export function IssueImportDialog({ project, me, onClose, onOpen }: { project: Project; me: Member; onClose: () => void; onOpen: (ticketId: string) => void }) {
  const api = useMemo(() => client(me.userId), [me.userId]);
  const qc = useQueryClient();
  const [picked, setPicked] = useState<Set<string>>(new Set());
  const [q, setQ] = useState("");
  const [done, setDone] = useState<IssueImportResult | null>(null);
  const sources = useQuery({ queryKey: ["issue-sources", project.id, me.userId], queryFn: () => api.issueSources(project.id) });
  const [chosen, setChosen] = useState<IssueFrom | null>(null);
  // 저장소가 있으면 저장소부터, 없고 Jira 만 있으면 Jira
  const from: IssueFrom = chosen ?? (sources.data && !sources.data.repo && sources.data.jira ? "jira" : "repo");
  const both = !!sources.data?.repo && !!sources.data?.jira;
  const list = useQuery({
    queryKey: ["issue-import", project.id, me.userId, from],
    queryFn: () => api.issuePreview(project.id, from),
    enabled: !!sources.data && !!(sources.data.repo || sources.data.jira),
    retry: false,
    refetchOnWindowFocus: false,
  });
  const pick = (f: IssueFrom) => {
    setChosen(f);
    setPicked(new Set());
    setDone(null);
    setQ("");
  };
  const run = useMutation({
    mutationFn: () => api.importIssues(project.id, from, [...picked]),
    onSuccess: (r) => {
      setDone(r);
      setPicked(new Set());
      void qc.invalidateQueries({ queryKey: ["tickets", project.id] });
      void qc.invalidateQueries({ queryKey: ["issue-import", project.id] });
    },
  });

  const items = list.data?.items ?? [];
  const open = items.filter((i) => !i.importedAs);
  const shown = q.trim() ? items.filter((i) => `${i.ref} ${i.title} ${i.labels.join(" ")}`.toLowerCase().includes(q.trim().toLowerCase())) : items;
  const shownOpen = shown.filter((i) => !i.importedAs);
  const allPicked = shownOpen.length > 0 && shownOpen.every((i) => picked.has(i.externalId));
  const toggle = (id: string) =>
    setPicked((s) => {
      const n = new Set(s);
      if (n.has(id)) n.delete(id);
      else n.add(id);
      return n;
    });
  const src = list.data?.source;

  return (
    <Modal
      title="이슈 가져오기"
      onClose={onClose}
      width={760}
      height="min(84vh, 760px)"
      className="import-modal"
      footer={
        <div className="import-foot">
          <span className="hint">담당자가 멤버(이름·GitHub 아이디)와 맞으면 그 사람에게 할당하고, 아니면 백로그로 둡니다. 가져온 뒤에는 원본과 맞추지 않습니다.</span>
          <button className="primary" disabled={!picked.size || run.isPending} onClick={() => run.mutate()}>
            {run.isPending ? "가져오는 중…" : picked.size ? `선택한 ${picked.size}개 가져오기` : "가져올 이슈를 고르세요"}
          </button>
        </div>
      }
    >
      {both && (
        <div className="seg" role="radiogroup" aria-label="가져올 곳">
          {(["repo", "jira"] as const).map((f) => (
            <button key={f} type="button" role="radio" aria-checked={from === f} className={from === f ? "on" : ""} onClick={() => pick(f)}>
              {f === "repo" ? `${sources.data!.repo!.label} 이슈` : "Jira"}
            </button>
          ))}
        </div>
      )}
      {sources.data && !sources.data.repo && !sources.data.jira && (
        <p className="empty-state">가져올 곳이 없습니다. 설정에서 GitHub·GitLab·Azure DevOps 저장소나 Jira 를 먼저 연결하세요.</p>
      )}
      {sources.error && (
        <p className="error" role="alert">
          {(sources.error as Error).message}
        </p>
      )}
      {list.isFetching && !list.data && <p className="hint">{from === "jira" ? "Jira 의 끝나지 않은 이슈를" : "연결된 저장소의 열린 이슈를"} 읽는 중…</p>}
      {list.error && (
        <p className="error" role="alert">
          {(list.error as Error).message}
        </p>
      )}
      {run.error && (
        <p className="error" role="alert">
          {(run.error as Error).message}
        </p>
      )}
      {done && (
        <div className="import-done" role="status">
          {done.created.length ? (
            <>
              티켓 {done.created.length}개를 만들었습니다:{" "}
              {done.created.map((c, n) => (
                <span key={c.id}>
                  {n > 0 && ", "}
                  <button className="link" onClick={() => onOpen(c.id)}>
                    {c.key}
                  </button>
                  {c.assignee && ` (${c.assignee})`}
                </span>
              ))}
            </>
          ) : (
            "새로 만든 티켓이 없습니다."
          )}
          {done.skipped > 0 && ` 이미 가져온 ${done.skipped}개는 건너뛰었습니다.`}
          {done.missing > 0 && ` ${done.missing}개는 그새 닫혔거나 없어져 가져오지 않았습니다.`}
        </div>
      )}
      {src && (
        <>
          <div className="import-head">
            <div>
              <strong>
                {src.label} {src.name}
              </strong>
              <span className="hint">
                {" "}
                · {from === "jira" ? "끝나지 않은" : "열린"} 이슈 {items.length}개{items.length - open.length > 0 && ` · 이미 가져옴 ${items.length - open.length}개`}
                {list.data!.truncated && " · 최근 300개만 보입니다"}
              </span>
            </div>
            <input value={q} onChange={(e) => setQ(e.target.value)} placeholder="제목·번호·라벨로 찾기" aria-label="이슈 찾기" />
          </div>
          {items.length === 0 ? (
            <p className="empty-state">가져올 열린 이슈가 없습니다.</p>
          ) : (
            <>
              <label className="import-all">
                <input
                  type="checkbox"
                  checked={allPicked}
                  disabled={!shownOpen.length}
                  onChange={() =>
                    setPicked((s) => {
                      const n = new Set(s);
                      for (const i of shownOpen) allPicked ? n.delete(i.externalId) : n.add(i.externalId);
                      return n;
                    })
                  }
                />
                {q.trim() ? "찾은 것 중 가져오지 않은 것 모두" : "가져오지 않은 것 모두"} ({shownOpen.length})
              </label>
              <ul className="import-list" aria-label="열린 이슈">
                {shown.map((i) => (
                  <li key={i.externalId} className={i.importedAs ? "imported" : ""}>
                    <label>
                      <input type="checkbox" disabled={!!i.importedAs} checked={picked.has(i.externalId)} onChange={() => toggle(i.externalId)} aria-label={`${i.ref} ${i.title}`} />
                      <span className="import-ref">{i.ref}</span>
                      <span className="import-title">{i.title}</span>
                    </label>
                    <div className="import-meta">
                      {i.kind && <span className="tag">{i.kind}</span>}
                      {i.priority && <span className="tag">우선순위 {PRIORITY[i.priority]}</span>}
                      {i.criteria > 0 && <span className="tag">완료 조건 {i.criteria}</span>}
                      {i.labels.slice(0, 4).map((l) => (
                        <span key={l} className="tag mode">
                          {l}
                        </span>
                      ))}
                      {i.assignee && (
                        <span className="hint">{i.assigneeMember ? `→ ${i.assigneeMember.name}` : `담당 ${i.assignee} (멤버가 아니라 백로그로)`}</span>
                      )}
                      {i.importedAs && <span className="badge ok">{i.importedAs} 로 가져옴</span>}
                      <a href={i.url} target="_blank" rel="noreferrer" className="hint">
                        원본
                      </a>
                    </div>
                    {i.excerpt && <p className="import-excerpt">{i.excerpt}</p>}
                  </li>
                ))}
              </ul>
            </>
          )}
        </>
      )}
    </Modal>
  );
}
