/**
 * 팀장의 초안 결정 화면: 승인 / 고쳐서 승인 / 수정 요청 / 반려.
 * 수정 요청·반려는 사유를 적어야 보낼 수 있고, 사유는 기획자 화면과 다음 스킬 실행에 전달된다.
 */
import type { TicketDraft, TicketTemplate } from "@cp/shared";
import { useMutation } from "@tanstack/react-query";
import { useState } from "react";
import type { DraftTicket, SpecDraft } from "./api";

type Decide = (body: {
  decision: "approved" | "rejected" | "changes_requested";
  note?: string;
  edited?: TicketDraft;
}) => Promise<unknown>;

export function DecisionBar({
  draft,
  template,
  decide,
  onDone,
  onError,
}: {
  draft: SpecDraft;
  template?: TicketTemplate;
  decide: Decide;
  onDone: () => void;
  onError: (e: Error) => void;
}) {
  const [mode, setMode] = useState<"none" | "changes_requested" | "rejected" | "edit">("none");
  const [note, setNote] = useState("");
  const send = useMutation({ mutationFn: decide, onSuccess: onDone, onError });

  if (mode === "edit") {
    return (
      <DraftEditor
        draft={draft.outputJson}
        template={template}
        busy={send.isPending}
        onCancel={() => setMode("none")}
        onSubmit={(edited) => send.mutate({ decision: "approved", edited })}
      />
    );
  }
  if (mode === "changes_requested" || mode === "rejected") {
    const label = mode === "rejected" ? "반려 사유" : "수정 요청 내용";
    return (
      <div className="decision-note">
        <textarea
          aria-label={label}
          rows={3}
          maxLength={2000}
          value={note}
          autoFocus
          placeholder={mode === "rejected" ? "왜 진행하지 않는지 적어 주세요" : "무엇을 고쳐야 하는지 적어 주세요. 다시 만들 때 Claude에게도 전달됩니다"}
          onChange={(e) => setNote(e.target.value)}
        />
        <div className="actions">
          <button disabled={!note.trim() || send.isPending} onClick={() => send.mutate({ decision: mode, note })}>
            {mode === "rejected" ? "반려하기" : "수정 요청 보내기"}
          </button>
          <button onClick={() => setMode("none")}>취소</button>
        </div>
      </div>
    );
  }
  return (
    <div className="actions">
      <button disabled={send.isPending} onClick={() => send.mutate({ decision: "approved" })}>
        승인 → 티켓 생성
      </button>
      <button onClick={() => setMode("edit")}>고쳐서 승인</button>
      <button onClick={() => setMode("changes_requested")}>수정 요청</button>
      <button onClick={() => setMode("rejected")}>반려</button>
    </div>
  );
}

const PRIORITIES = [
  ["low", "낮음"],
  ["medium", "보통"],
  ["high", "높음"],
  ["urgent", "긴급"],
] as const;
const IMPACTS = [
  ["front", "화면"],
  ["back", "서버"],
  ["db", "DB"],
] as const;

/** 초안을 항목별로 고치는 폼. JSON을 직접 만지지 않게 한다. */
export function DraftEditor({
  draft,
  template,
  busy,
  onCancel,
  onSubmit,
}: {
  draft: TicketDraft;
  template?: TicketTemplate;
  busy: boolean;
  onCancel: () => void;
  onSubmit: (d: TicketDraft) => void;
}) {
  const [value, setValue] = useState<TicketDraft>(() => structuredClone(draft));
  const root = value.ticket;
  const setRoot = (patch: Partial<DraftTicket>) => setValue((v) => ({ ...v, ticket: { ...v.ticket, ...patch } }));
  const setChild = (i: number, patch: Partial<DraftTicket>) =>
    setValue((v) => ({
      ...v,
      ticket: { ...v.ticket, children: v.ticket.children.map((c, j) => (j === i ? { ...c, ...patch } : c)) },
    }));
  const removeChild = (i: number) =>
    setValue((v) => ({ ...v, ticket: { ...v.ticket, children: v.ticket.children.filter((_, j) => j !== i) } }));

  return (
    <form
      className="draft-editor"
      aria-label="초안 고치기"
      onSubmit={(e) => {
        e.preventDefault();
        onSubmit(tidy(value));
      }}
    >
      <fieldset>
        <legend>상위 티켓</legend>
        <TicketFields prefix="상위" value={root} template={template} onChange={setRoot} />
      </fieldset>
      {root.children.map((c, i) => (
        <fieldset key={i}>
          <legend>
            하위 {i + 1}{" "}
            <button type="button" onClick={() => removeChild(i)}>
              하위 {i + 1} 빼기
            </button>
          </legend>
          <TicketFields prefix={`하위 ${i + 1}`} value={c} template={template} onChange={(p) => setChild(i, p)} />
        </fieldset>
      ))}
      <div className="actions">
        <button disabled={busy}>고친 내용으로 승인</button>
        <button type="button" onClick={onCancel}>
          취소
        </button>
      </div>
      <p className="hint">원래 초안은 그대로 보관되고, 티켓은 고친 내용으로 만들어집니다.</p>
    </form>
  );
}

/** 승인 직전에 앞뒤 공백과 빈 완료 조건 줄을 정리한다. */
function tidy(d: TicketDraft): TicketDraft {
  const clean = <T extends DraftTicket>(t: T): T => ({
    ...t,
    title: t.title.trim(),
    background: t.background.trim(),
    acceptanceCriteria: t.acceptanceCriteria.map((l) => l.trim()).filter(Boolean),
  });
  return { ...d, ticket: { ...clean(d.ticket), children: d.ticket.children.map(clean) } };
}

function TicketFields({
  prefix,
  value,
  template,
  onChange,
}: {
  prefix: string;
  value: DraftTicket;
  template?: TicketTemplate;
  onChange: (p: Partial<DraftTicket>) => void;
}) {
  // 템플릿에서 빠진 토픽도 보여 줘야 팀장이 알아보고 뺄 수 있다.
  const allTopics = [...new Set([...(template?.topics ?? []), ...value.topics])];
  const toggle = <T extends string>(list: T[], item: T) => (list.includes(item) ? list.filter((x) => x !== item) : [...list, item]);
  return (
    <div className="fields">
      <label>
        제목
        <input aria-label={`${prefix} 제목`} value={value.title} maxLength={120} onChange={(e) => onChange({ title: e.target.value })} />
      </label>
      <label>
        배경
        <textarea aria-label={`${prefix} 배경`} rows={2} value={value.background} onChange={(e) => onChange({ background: e.target.value })} />
      </label>
      <label>
        완료 조건 (한 줄에 하나)
        <textarea
          aria-label={`${prefix} 완료 조건`}
          rows={3}
          value={value.acceptanceCriteria.join("\n")}
          // 입력 중에는 줄을 그대로 둔다. (여기서 빈 줄을 지우면 Enter로 새 줄을 만들 수 없다) 정리는 승인할 때 한다.
          onChange={(e) => onChange({ acceptanceCriteria: e.target.value.split("\n") })}
        />
      </label>
      <div role="group" aria-label={`${prefix} 토픽`} className="checks">
        토픽
        {allTopics.map((t) => {
          const stale = template && !template.topics.includes(t);
          return (
            <label key={t} className={stale ? "stale" : ""}>
              <input type="checkbox" checked={value.topics.includes(t)} onChange={() => onChange({ topics: toggle(value.topics, t) })} />
              {t}
              {stale ? " (템플릿에 없음)" : ""}
            </label>
          );
        })}
      </div>
      <div className="row">
        <label>
          우선순위
          <select aria-label={`${prefix} 우선순위`} value={value.priority} onChange={(e) => onChange({ priority: e.target.value as DraftTicket["priority"] })}>
            {PRIORITIES.map(([v, l]) => (
              <option key={v} value={v}>
                {l}
              </option>
            ))}
          </select>
        </label>
        <div role="group" aria-label={`${prefix} 영향 범위`} className="checks">
          영향 범위
          {IMPACTS.map(([v, l]) => (
            <label key={v}>
              <input type="checkbox" checked={value.impact.includes(v)} onChange={() => onChange({ impact: toggle(value.impact, v) })} />
              {l}
            </label>
          ))}
        </div>
      </div>
    </div>
  );
}
