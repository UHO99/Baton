/**
 * 6단계 제출: 티켓 상세 안의 "제출" 영역.
 * - 담당자(데스크톱 앱): 작업 폴더의 바뀐 파일을 확인하고 설명을 적어 제출
 * - 팀장·개발자: 서버가 만든 diff를 보고 수락(→ draft 브랜치에 커밋) 또는 반려(사유 필수)
 */
import { can } from "@cp/shared";
import { useMutation, useQuery, useQueryClient } from "@tanstack/react-query";
import { useMemo, useState } from "react";
import { client, type Member, type Project, type Submission, type Ticket } from "./api";
import { openErd } from "./Erd";

const STATUS: Record<Submission["status"], string> = {
  pending: "검토 대기",
  accepted: "수락됨",
  rejected: "반려됨",
  superseded: "새 제출로 대체",
};
const ACTION: Record<string, string> = { add: "추가", modify: "수정", delete: "삭제" };
const tidy = (e: Error) => new Error(e.message.replace(/^Error invoking remote method '[^']+': (Error: )?/, ""));

export function Submissions({
  project,
  me,
  ticket,
  onChanged,
  onError,
}: {
  project: Project;
  me: Member;
  ticket: Ticket;
  onChanged: () => void;
  onError: (e: Error) => void;
}) {
  const api = useMemo(() => client(me.userId), [me.userId]);
  const qc = useQueryClient();
  const list = useQuery({
    queryKey: ["submissions", ticket.id, me.userId],
    queryFn: () => api.submissions(project.id, ticket.id),
  });
  const refresh = () => {
    void qc.invalidateQueries({ queryKey: ["submissions", ticket.id] });
    onChanged();
  };
  const isOwner = ticket.assigneeId === me.userId;
  const canSubmit = isOwner && !!window.cp?.workspace && ticket.status !== "done" && ticket.status !== "cancelled";
  const nameOf = (id: string | null) => project.members.find((m) => m.userId === id)?.name ?? "알 수 없음";

  return (
    <div className="submissions">
      <h4>제출</h4>
      {canSubmit && <SubmitForm project={project} me={me} ticket={ticket} onDone={refresh} onError={onError} />}
      {list.data?.length === 0 && !canSubmit && <p className="hint">아직 제출이 없습니다.</p>}
      <ul className="submission-list">
        {list.data?.map((s) => (
          <SubmissionItem
            key={s.id}
            s={s}
            author={nameOf(s.authorId)}
            reviewer={s.reviewedBy ? nameOf(s.reviewedBy) : null}
            canReview={s.status === "pending" && can(me.role, "submission.review") && s.authorId !== me.userId}
            review={(decision, note) => api.reviewSubmission(project.id, s.id, decision, note)}
            onDone={refresh}
            onError={onError}
            schema={can(me.role, "erd.view") && s.files.some((f) => isMigration(f.path)) ? <SchemaChanges project={project} me={me} submissionId={s.id} /> : null}
          />
        ))}
      </ul>
    </div>
  );
}

function SubmitForm({
  project,
  me,
  ticket,
  onDone,
  onError,
}: {
  project: Project;
  me: Member;
  ticket: Ticket;
  onDone: () => void;
  onError: (e: Error) => void;
}) {
  const [message, setMessage] = useState("");
  const args = { projectId: project.id, ticketId: ticket.id, userId: me.userId };
  const preview = useMutation({ mutationFn: () => window.cp!.workspace!.changes(args), onError: (e: Error) => onError(tidy(e)) });
  const submit = useMutation({
    mutationFn: () => window.cp!.workspace!.submit({ ...args, message }),
    onSuccess: () => {
      setMessage("");
      preview.reset();
      onDone();
    },
    onError: (e: Error) => onError(tidy(e)),
  });
  const files = preview.data?.changes;
  return (
    <div className="submit-form">
      <button onClick={() => preview.mutate()} disabled={preview.isPending}>
        {preview.isPending ? "확인 중…" : "바뀐 파일 확인"}
      </button>
      {files && files.length === 0 && <p className="hint">작업 폴더에 바뀐 파일이 없습니다.</p>}
      {files && files.length > 0 && (
        <>
          <ul className="changed-files" aria-label="바뀐 파일">
            {files.map((f) => (
              <li key={f.path}>
                <span className={`tag ${f.action}`}>{ACTION[f.action]}</span> <code>{f.path}</code>
              </li>
            ))}
          </ul>
          <textarea
            aria-label="제출 설명"
            rows={2}
            maxLength={500}
            placeholder="무엇을 바꿨는지 한두 줄로 적어 주세요"
            value={message}
            onChange={(e) => setMessage(e.target.value)}
          />
          <button disabled={!message.trim() || submit.isPending} onClick={() => submit.mutate()}>
            {submit.isPending ? "제출 중…" : `파일 ${files.length}개 제출`}
          </button>
        </>
      )}
    </div>
  );
}

function SubmissionItem({
  s,
  author,
  reviewer,
  canReview,
  review,
  onDone,
  onError,
  schema,
}: {
  schema?: React.ReactNode;
  s: Submission;
  author: string;
  reviewer: string | null;
  canReview: boolean;
  review: (d: "accept" | "reject", note?: string) => Promise<unknown>;
  onDone: () => void;
  onError: (e: Error) => void;
}) {
  const [open, setOpen] = useState(s.status === "pending");
  const [rejecting, setRejecting] = useState(false);
  const [note, setNote] = useState("");
  const act = useMutation({
    mutationFn: (v: { d: "accept" | "reject"; note?: string }) => review(v.d, v.note),
    onSuccess: onDone,
    onError,
  });
  const add = s.files.reduce((n, f) => n + f.additions, 0);
  const del = s.files.reduce((n, f) => n + f.deletions, 0);
  return (
    <li className={`submission ${s.status}`} aria-label={`제출 #${s.number}`}>
      <div className="row">
        <strong>#{s.number}</strong> {s.message}
        <span className={`badge ${s.status === "accepted" ? "ok" : ""}`}>{STATUS[s.status]}</span>
      </div>
      <small className="hint">
        {author} · 파일 {s.files.length}개 (+{add} −{del}) · 기준 {s.baseSha.slice(0, 7)}
        {s.commitSha && ` · 커밋 ${s.commitSha.slice(0, 7)}`}
        {reviewer && ` · 검토 ${reviewer}`}
      </small>
      {s.reviewNote && <div className="decision-note-view">검토 의견: {s.reviewNote}</div>}
      <button className="link" onClick={() => setOpen(!open)}>
        {open ? "변경 접기" : "변경 보기"}
      </button>
      {schema}
      {open && <DiffView files={s.files} />}
      {canReview &&
        (rejecting ? (
          <div className="decision-note">
            <textarea aria-label="반려 사유" rows={2} value={note} onChange={(e) => setNote(e.target.value)} placeholder="무엇을 고쳐야 하는지" />
            <div className="actions">
              <button disabled={!note.trim() || act.isPending} onClick={() => act.mutate({ d: "reject", note })}>
                반려하기
              </button>
              <button onClick={() => setRejecting(false)}>취소</button>
            </div>
          </div>
        ) : (
          <div className="actions">
            <button disabled={act.isPending} onClick={() => act.mutate({ d: "accept" })}>
              {act.isPending ? "커밋하는 중…" : "수락 → draft 브랜치에 커밋"}
            </button>
            <button onClick={() => setRejecting(true)}>반려</button>
          </div>
        ))}
    </li>
  );
}

/** 마이그레이션 파일로 볼 것 (서버의 판단과 같게) */
const isMigration = (path: string) => /\.sql$/i.test(path) && !/(^|\/)(seed|seeds|fixtures?|test|tests|__tests__)(\/|$)/i.test(path);

/** 제출의 스키마 변경: 마이그레이션을 최신 dev 구조에 실행해 본 결과. ERD에 겹쳐 볼 수 있다 */
function SchemaChanges({ project, me, submissionId }: { project: Project; me: Member; submissionId: string }) {
  const api = useMemo(() => client(me.userId), [me.userId]);
  const q = useQuery({ queryKey: ["schema-preview", project.id, submissionId, me.userId], queryFn: () => api.schemaPreview(project.id, submissionId), staleTime: 60_000 });
  const d = q.data;
  return (
    <div className="schema-changes" aria-label="스키마 변경">
      <strong>스키마 변경</strong>{" "}
      {q.isLoading && <span className="hint">마이그레이션을 dev 구조에 실행해 보는 중…</span>}
      {q.error && <span className="error">{(q.error as Error).message}</span>}
      {d?.hasMigrations && d.error && <div className="error">미리 보기 실패: {d.error}</div>}
      {d?.hasMigrations && !d.error && d.changes && (
        <>
          <span className="hint">
            최신 dev 구조 기준 · {d.files?.map((f) => f.path).join(", ")}
            {d.files?.some((f) => f.partial) && " (수정된 파일은 추가된 줄만 반영)"}
          </span>
          {d.changes.length === 0 ? (
            <div className="hint">구조 변화 없음</div>
          ) : (
            <ul className="changes">
              {d.changes.map((c, i) => (
                <li key={i} className={`chg ${c.kind}`}>
                  {c.text}
                </li>
              ))}
            </ul>
          )}
          <button className="link" onClick={() => openErd({ submissionId })}>
            ERD에서 보기
          </button>
        </>
      )}
    </div>
  );
}

const MODE: Record<string, string> = { "100644": "일반 파일", "100755": "실행 파일", "120000": "심볼릭 링크" };

/** 서버가 만든 unified diff를 파일별로 보여 준다. */
function DiffView({ files }: { files: Submission["files"] }) {
  return (
    <div className="diff">
      {files.map((f) => (
        <div key={f.path} className="diff-file">
          <div className="diff-head">
            <span className={`tag ${f.action}`}>{ACTION[f.action]}</span> <code>{f.path}</code>{" "}
            <small>
              +{f.additions} −{f.deletions}
            </small>
            {f.mode && (
              <span className="tag mode" title={`git 파일 모드 ${f.modeFrom ? `${f.modeFrom} → ` : ""}${f.mode}`}>
                {f.modeFrom ? `${MODE[f.modeFrom] ?? f.modeFrom} → ${MODE[f.mode] ?? f.mode}` : (MODE[f.mode] ?? f.mode)}
              </span>
            )}
          </div>
          {f.binary ? (
            <p className="hint">바이너리 파일이라 내용을 비교해 보여 줄 수 없습니다.</p>
          ) : (
            <pre>
              {f.patch
                .split("\n")
                .filter((l) => !/^(Index: |={5,}|--- |\+\+\+ )/.test(l))
                .map((l, i) => (
                  <div key={i} className={l.startsWith("+") ? "add" : l.startsWith("-") ? "del" : l.startsWith("@@") ? "hunk" : ""}>
                    {l || " "}
                  </div>
                ))}
            </pre>
          )}
        </div>
      ))}
    </div>
  );
}
