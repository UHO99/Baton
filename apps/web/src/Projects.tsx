import { can } from "@cp/shared";
import { useMutation, useQuery, useQueryClient } from "@tanstack/react-query";
import { useEffect, useMemo, useState } from "react";
import { client, type Member, type Project } from "./api";
import { Modal } from "./ui";

/** 마지막으로 고른 프로젝트 (이 PC 에 기억) */
const KEY = "cp.project";
export const rememberedProject = () => {
  try {
    return localStorage.getItem(KEY) ?? undefined;
  } catch {
    return undefined;
  }
};
export const rememberProject = (id: string) => {
  try {
    localStorage.setItem(KEY, id);
  } catch {
    /* 저장소를 못 쓰면 기억하지 않는다 */
  }
};
const refreshProjects = (qc: ReturnType<typeof useQueryClient>) => Promise.all([qc.invalidateQueries({ queryKey: ["dev-projects"] }), qc.invalidateQueries({ queryKey: ["me"] })]);

/** 새 프로젝트 창: 지금 프로젝트와 같은 조직에, 내가 팀장으로 */
export function NewProjectDialog({ project, me, onClose, onCreated }: { project: Project; me: Member; onClose: () => void; onCreated: (id: string) => void }) {
  const api = useMemo(() => client(me.userId), [me.userId]);
  const qc = useQueryClient();
  const [key, setKey] = useState("");
  const [name, setName] = useState("");
  // 토픽: 처음엔 지금 프로젝트의 토픽. 업종이 다르면 여기서 바로 바꾼다
  const template = useQuery({ queryKey: ["template", project.id, me.userId], queryFn: () => api.template(project.id) });
  const current = (template.data?.template.topics ?? []).join(", ");
  const [topicsText, setTopicsText] = useState<string | null>(null);
  const topicsValue = topicsText ?? current;
  const topics = topicsValue
    .split(/[,\n]/)
    .map((t) => t.trim())
    .filter(Boolean);
  const go = useMutation({
    mutationFn: () => api.createProject(project.id, { key, name, topics: topicsText === null || topicsValue === current ? undefined : topics }),
    onSuccess: async (p) => {
      await refreshProjects(qc);
      onCreated(p.id);
    },
  });
  const ok = /^[A-Za-z][A-Za-z0-9]{1,9}$/.test(key.trim()) && name.trim().length > 0 && topics.length > 0;
  return (
    <Modal
      title="새 프로젝트"
      width={460}
      onClose={onClose}
      footer={
        <>
          <button onClick={onClose}>취소</button>
          <button className="primary" type="submit" form="new-project" disabled={!ok || go.isPending}>
            {go.isPending ? "만드는 중…" : "만들기"}
          </button>
        </>
      }
    >
      <form
        id="new-project"
        className="form-grid"
        onSubmit={(e) => {
          e.preventDefault();
          if (ok) go.mutate();
        }}
      >
        <label>
          키
          <input aria-label="프로젝트 키" value={key} maxLength={10} onChange={(e) => setKey(e.target.value.toUpperCase())} placeholder="예: SHOP" data-autofocus autoFocus />
        </label>
        <p className="hint">티켓 번호 앞에 붙습니다 (SHOP-1). 영문 대문자로 시작하는 2~10자이고, 만든 뒤에는 바꿀 수 없습니다.</p>
        <label>
          이름
          <input aria-label="프로젝트 이름" value={name} maxLength={60} onChange={(e) => setName(e.target.value)} placeholder="예: 쇼핑몰 리뉴얼" />
        </label>
        <label>
          토픽
          <input aria-label="토픽" value={topicsValue} onChange={(e) => setTopicsText(e.target.value)} placeholder="예: 진료>예약, 진료>문진, 수납" />
        </label>
        <p className="hint">
          티켓을 나누는 분류입니다. 처음엔 «{project.name}»의 토픽이 들어 있으니, 업종이 다르면 바꾸세요. 쉼표로 나누고, 하위 토픽은 «진료&gt;예약»처럼 쓰면 «진료»도 저절로 들어갑니다. 만든 뒤에는 설정의
          티켓 템플릿에서 고칩니다.
        </p>
        <p className="hint">내가 팀장으로 들어갑니다. 나머지 템플릿 설정은 «{project.name}»에서 복사하고, 팀원 초대와 저장소 연결은 새 프로젝트의 설정에서 합니다.</p>
        {go.error && (
          <p className="error" role="alert">
            {(go.error as Error).message}
          </p>
        )}
      </form>
    </Modal>
  );
}

/** 설정 → 프로젝트 (이름 바꾸기, 티켓을 만들기 전이면 키도) */
export function ProjectSettings({ project, me }: { project: Project; me: Member }) {
  const api = useMemo(() => client(me.userId), [me.userId]);
  const qc = useQueryClient();
  const [name, setName] = useState(project.name);
  const [key, setKey] = useState(project.key);
  const [msg, setMsg] = useState<{ kind: "ok" | "error"; text: string }>();
  // 설정을 열 때 새로 읽는다: 그사이 티켓이 생겼으면 키 칸이 잠긴다
  useEffect(() => {
    void refreshProjects(qc);
  }, [qc, project.id]);
  // 다른 프로젝트로 바꾸거나 저장 뒤 새로 읽으면 칸도 맞춘다
  useEffect(() => {
    setName(project.name);
    setKey(project.key);
  }, [project.id, project.name, project.key]);
  const keyNext = key.trim().toUpperCase();
  const keyChanged = !project.keyFixed && keyNext !== project.key;
  const save = useMutation({
    mutationFn: () => api.renameProject(project.id, name.trim() || project.name, keyChanged ? keyNext : undefined),
    onSuccess: async (r) => {
      await refreshProjects(qc);
      setMsg({ kind: "ok", text: r.key !== project.key ? `키를 ${r.key} 로 바꿨습니다. 새 티켓은 ${r.key}-1 부터 시작합니다` : "이름을 바꿨습니다" });
    },
    onError: (e: Error) => setMsg({ kind: "error", text: e.message }),
  });
  if (!can(me.role, "project.manage")) return null;
  const dirty = (name.trim() !== project.name && name.trim().length > 0) || (keyChanged && keyNext.length > 0);
  return (
    <section className="card" aria-label="프로젝트">
      <h3>프로젝트</h3>
      <form
        className="proj-form"
        onSubmit={(e) => {
          e.preventDefault();
          if (dirty) save.mutate();
        }}
      >
        <label>
          키
          {project.keyFixed ? (
            <input value={project.key} disabled aria-label="프로젝트 키" title="티켓을 만든 뒤라 바꿀 수 없습니다 (티켓 번호에 들어가 있음)" />
          ) : (
            <input
              aria-label="프로젝트 키"
              value={key}
              maxLength={10}
              onChange={(e) => (setKey(e.target.value.toUpperCase()), setMsg(undefined))}
              title="티켓 번호 앞에 붙습니다 (예: SHOP-1). 티켓을 만들기 전에만 바꿀 수 있습니다"
            />
          )}
        </label>
        <label>
          이름
          <input aria-label="프로젝트 이름" value={name} maxLength={60} onChange={(e) => setName(e.target.value)} />
        </label>
        <button className="primary" type="submit" disabled={!dirty || save.isPending}>
          {save.isPending ? "저장하는 중…" : "저장"}
        </button>
      </form>
      {!project.keyFixed && <p className="hint">아직 티켓이 없어 키를 바꿀 수 있습니다. 첫 티켓을 만들면 키는 고정됩니다 (티켓 번호에 들어가므로).</p>}
      {msg && (
        <p className={msg.kind === "error" ? "error" : "notice"} role={msg.kind === "error" ? "alert" : "status"}>
          {msg.text}
        </p>
      )}
    </section>
  );
}
