/**
 * 로컬 에이전트 모듈. UI와 분리되어 있어 Electron 없이도 테스트할 수 있다.
 * 모든 외부 명령은 execFile/spawn으로 직접 실행하고(shell 미사용), 인자는 배열로 넘긴다.
 */
import { execFile, spawn } from "node:child_process";
import { mkdir, mkdtemp, rm, writeFile } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";

export interface ToolStatus {
  name: "docker" | "git" | "claude";
  ok: boolean;
  /** 지금 기능을 막는 문제(error)인지, 나중 기능에만 필요한 안내(warning)인지 */
  severity?: "error" | "warning";
  version?: string;
  hint?: string;
}

const HINTS: Record<ToolStatus["name"], string> = {
  docker:
    process.platform === "win32"
      ? "Docker Desktop이 없습니다. 사본 DB 기능을 쓰려면 Docker Desktop을 설치하고 WSL 2를 켜세요."
      : "Docker Desktop이 없습니다. 사본 DB 기능을 쓰려면 Docker Desktop을 설치하세요.",
  git: process.platform === "win32" ? "Git for Windows를 설치하세요." : "git을 설치하세요.",
  claude:
    process.platform === "win32"
      ? "PowerShell에서 Claude Code를 설치한 뒤 claude 명령으로 로그인하세요. (macOS 13+/Windows 10 1809+)"
      : "Claude Code를 설치한 뒤 claude 명령으로 로그인하세요.",
};

function run(cmd: string, args: string[], timeoutMs = 10_000): Promise<string> {
  return new Promise((resolve, reject) => {
    execFile(cmd, args, { timeout: timeoutMs, windowsHide: true }, (err, stdout) =>
      err ? reject(err) : resolve(stdout.trim()),
    );
  });
}

/**
 * 설치 마법사의 "점검" 단계.
 * docker는 설치 여부와 실행 여부(데몬 연결)를 구분한다. 설치는 됐는데 꺼져 있는 경우가 흔하고,
 * Docker는 사본 DB 기능에만 필요하므로 경고로만 알린다.
 */
export async function checkEnvironment(): Promise<ToolStatus[]> {
  const simple = async (name: "git" | "claude"): Promise<ToolStatus> => {
    try {
      return { name, ok: true, version: await run(name, ["--version"]) };
    } catch {
      return { name, ok: false, severity: "error", hint: HINTS[name] };
    }
  };
  return Promise.all([checkDocker(), simple("git"), simple("claude")]);
}

async function checkDocker(): Promise<ToolStatus> {
  let client: string;
  try {
    client = await run("docker", ["--version"]);
  } catch {
    return { name: "docker", ok: false, severity: "warning", hint: HINTS.docker };
  }
  try {
    const server = await run("docker", ["version", "--format", "{{.Server.Version}}"]);
    return { name: "docker", ok: true, version: `${client} (엔진 ${server})` };
  } catch {
    return {
      name: "docker",
      ok: false,
      severity: "warning",
      version: client,
      hint: "Docker Desktop이 설치되어 있지만 실행 중이 아닙니다. 사본 DB 기능을 쓸 때 Docker Desktop을 켜세요.",
    };
  }
}

/** 실패 원인 확인용: 마지막 스킬 실행의 인자(기획서 본문 제외)와 CLI 응답 전체를 남길 위치. 없으면 남기지 않는다. */
export interface SkillRunDebug {
  dir: string;
}

export interface SkillRunInput {
  specTitle: string;
  specBody: string;
  /** 이전 초안의 질문에 작성자가 단 답변. 있으면 기획서 아래에 붙여 함께 넘긴다. */
  answers?: { question: string; answer: string }[];
  /** 이전 초안의 질문 중 아직 답이 없는 것. 다시 만들 때 근거 없이 사라지지 않게 함께 넘긴다. */
  openQuestions?: string[];
  /** 팀장이 이전 초안에 남긴 수정 요청·반려 사유 */
  leadNote?: string;
  jsonSchema: Record<string, unknown>;
  /** 티켓 양식 스킬 파일(SKILL.md) 경로. 시스템 프롬프트에 덧붙여 실행한다. */
  skillFile: string;
  timeoutMs?: number;
  debug?: SkillRunDebug;
}

export interface SkillRunResult {
  output: unknown;
  costUsd?: number;
}

const AUTH_HINT =
  "Claude Code 로그인이 만료되었거나 되어 있지 않습니다. 터미널에서 claude 를 실행해 /login 으로 다시 로그인한 뒤 다시 시도하세요.";

/** 로그인 만료·미로그인처럼 사용자가 바로 고칠 수 있는 원인은 한글 안내로 바꾼다. */
function friendly(reason: string): string {
  if (/failed to authenticate|oauth session expired|not logged in|please run \/login|invalid api key/i.test(reason)) {
    return `${AUTH_HINT} (원문: ${reason})`;
  }
  return reason;
}

/** 종료 코드가 0이 아닐 때 stdout의 JSON(result/errors)에서 원인 문장을 꺼낸다. */
export function failureReason(stdout: string, stderr: string): string {
  try {
    const j = JSON.parse(stdout) as { result?: string; errors?: unknown; subtype?: string };
    const parts = [j.subtype && j.subtype !== "success" ? j.subtype : "", j.result ?? "", j.errors ? JSON.stringify(j.errors) : ""];
    const reason = parts.filter(Boolean).join(" · ");
    if (reason) return friendly(cleanCliError(reason));
  } catch {
    /* JSON이 아니면 아래로 */
  }
  return friendly(cleanCliError(stderr || stdout));
}

/** CLI 오류 출력에서 색상 코드와 경고 줄을 걷어 내고 핵심 문장만 남긴다. */
export function cleanCliError(text: string): string {
  const plain = text.replace(/\u001b\[[0-9;]*m/g, "").replace(/\[[0-9;]*m/g, "");
  const lines = plain
    .split(/\r?\n/)
    .map((l) => l.trim())
    .filter((l) => l && !/^Warning:/i.test(l));
  return lines.join(" ").slice(0, 400) || "알 수 없는 오류";
}

export interface DraftLineage {
  id: string;
  basedOnDraftId: string | null;
  answers: { question: string; answer: string }[] | null;
  outputJson: { questions: string[] };
  decision: string | null;
  decisionNote: string | null;
}

/**
 * 다시 만들기에 넘길 입력을 모은다.
 * 답변은 기준 초안에서 basedOnDraftId를 따라 거슬러 올라가며 모은다. 초안을 여러 번 다시 만들어도
 * 앞서 답한 내용이 빠지지 않게 하기 위해서다. 같은 질문은 최근 초안의 답이 이긴다.
 * 미답변 질문과 팀장 의견은 기준 초안의 것만 쓴다.
 */
export function regenerationInput(drafts: DraftLineage[], baseId: string) {
  const byId = new Map(drafts.map((d) => [d.id, d]));
  const base = byId.get(baseId);
  if (!base) throw new Error("기준 초안을 찾을 수 없습니다");
  const answers = new Map<string, string>();
  const seen = new Set<string>();
  for (let d: DraftLineage | undefined = base; d && !seen.has(d.id); d = d.basedOnDraftId ? byId.get(d.basedOnDraftId) : undefined) {
    seen.add(d.id);
    for (const a of d.answers ?? []) if (a.answer.trim() && !answers.has(a.question)) answers.set(a.question, a.answer);
  }
  const answerList = [...answers].map(([question, answer]) => ({ question, answer }));
  return {
    answers: answerList,
    openQuestions: base.outputJson.questions.filter((q) => !answers.has(q)),
    leadNote:
      base.decision === "changes_requested" || base.decision === "rejected" ? (base.decisionNote ?? undefined) : undefined,
  };
}

/** Claude Code `--output-format json` 결과에서 초안 JSON을 꺼낸다. */
export function extractDraft(stdout: string): SkillRunResult {
  const parsed = JSON.parse(stdout) as {
    is_error?: boolean;
    result?: string;
    structured_output?: unknown;
    total_cost_usd?: number;
  };
  if (parsed.is_error) throw new Error(`Claude 실행 오류: ${friendly(cleanCliError(parsed.result ?? ""))}`);
  if (parsed.structured_output !== undefined) {
    return { output: parsed.structured_output, costUsd: parsed.total_cost_usd };
  }
  // 구조화 출력 필드가 없으면 result 텍스트를 JSON으로 해석한다.
  const text = (parsed.result ?? "").trim().replace(/^```(?:json)?\s*|\s*```$/g, "");
  return { output: JSON.parse(text), costUsd: parsed.total_cost_usd };
}

export function buildClaudeArgs(input: SkillRunInput): string[] {
  const lines = [
    "ticket-template 스킬의 규칙에 따라 아래 기획서를 티켓 초안 JSON으로 변환하라.",
    "",
    `# ${input.specTitle}`,
    "",
    input.specBody,
  ];
  const note = input.leadNote?.trim();
  if (note) {
    lines.push("", "## 팀장 수정 요청", "", "이전 초안을 본 팀장이 남긴 의견이다. 기획서 범위 안에서 반영한다.", "", note);
  }
  const answered = (input.answers ?? []).filter((a) => a.answer.trim());
  if (answered.length) {
    lines.push("", "## 질문과 답변", "", "이전 초안에서 나온 질문에 기획서 작성자가 답한 내용이다. 기획서 본문과 같은 근거로 쓴다.", "");
    for (const a of answered) lines.push(`- 질문: ${a.question}`, `  답변: ${a.answer.trim()}`);
  }
  const answeredSet = new Set(answered.map((a) => a.question));
  const open = (input.openQuestions ?? []).filter((q) => !answeredSet.has(q));
  if (answered.length && open.length) {
    lines.push("", "## 아직 답하지 않은 질문", "", "기획서와 답변으로도 답이 나오지 않으면 questions에 그대로 남긴다.", "");
    for (const q of open) lines.push(`- ${q}`);
  }
  const prompt = lines.join("\n");
  return [
    "-p",
    prompt,
    "--output-format",
    "json",
    "--json-schema",
    JSON.stringify(input.jsonSchema),
    // 스킬 규칙을 시스템 프롬프트에 직접 덧붙인다. 스킬 자동 탐색에 의존하지 않아 항상 같은 규칙이 적용된다.
    // 주의: --bare는 쓰지 않는다. bare 모드는 claude.ai 구독 로그인을 쓰지 않고 API 키를 요구하므로
    // "제출자 개인 Claude 계정으로 실행(SaaS 비용 0원)" 설계와 맞지 않는다.
    "--append-system-prompt-file",
    input.skillFile,
    // 승인이 필요한 동작은 모두 거부한다. 입력은 프롬프트의 기획서뿐이고 도구가 필요 없다.
    // (Windows 네이티브는 샌드박스를 지원하지 않으므로 권한 모드로 제한한다)
    "--permission-mode",
    "dontAsk",
  ];
}

/** 제출자 PC의 Claude Code(개인 계정)로 스킬을 실행한다. SaaS의 API 비용은 들지 않는다. */
export async function runTicketSkill(input: SkillRunInput): Promise<SkillRunResult> {
  // 빈 임시 폴더에서 실행해 프로젝트 파일이 컨텍스트에 들어가지 않게 한다.
  const cwd = await mkdtemp(join(tmpdir(), "cp-skill-"));
  try {
    const stdout = await new Promise<string>((resolve, reject) => {
      // stdin은 닫는다. 열어 두면 Claude Code가 입력을 3초 기다린 뒤 경고를 낸다.
      const child = spawn("claude", buildClaudeArgs(input), { cwd, windowsHide: true, stdio: ["ignore", "pipe", "pipe"] });
      let out = "";
      let err = "";
      const timer = setTimeout(() => {
        child.kill();
        reject(new Error("Claude 실행 시간이 초과되었습니다"));
      }, input.timeoutMs ?? 180_000);
      child.stdout.on("data", (d) => (out += d));
      child.stderr.on("data", (d) => (err += d));
      child.on("error", (e) => {
        clearTimeout(timer);
        reject(new Error(`claude 명령을 실행할 수 없습니다: ${e.message}`));
      });
      child.on("close", (code) => {
        clearTimeout(timer);
        void saveDebug(input, code, out, err);
        if (code === 0) resolve(out);
        else reject(new Error(`Claude Code 실행 실패 (종료 코드 ${code}): ${failureReason(out, err)}`));
      });
    });
    return extractDraft(stdout);
  } finally {
    await rm(cwd, { recursive: true, force: true });
  }
}

async function saveDebug(input: SkillRunInput, code: number | null, stdout: string, stderr: string) {
  if (!input.debug) return;
  try {
    await mkdir(input.debug.dir, { recursive: true });
    // 기획서 본문은 남기지 않는다. (사내 문서가 로그 파일로 퍼지지 않게)
    const args = buildClaudeArgs({ ...input, specBody: "(생략)", answers: input.answers?.length ? [{ question: "(생략)", answer: `${input.answers.length}개` }] : undefined, openQuestions: input.openQuestions?.length ? [`(생략) ${input.openQuestions.length}개`] : undefined, leadNote: input.leadNote ? "(생략)" : undefined }).map((a) => (a.length > 300 ? `${a.slice(0, 300)}…` : a));
    await writeFile(
      `${input.debug.dir}/last-skill-run.json`,
      JSON.stringify({ at: new Date().toISOString(), exitCode: code, args, stdout, stderr }, null, 2),
    );
  } catch {
    /* 디버그 기록 실패는 무시 */
  }
}
