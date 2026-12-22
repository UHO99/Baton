/**
 * Notion 에서 읽어 오는 쪽의 순수 함수.
 *  - 상태·우선순위 이름 풀기 (한국어·영어, 띄어쓰기 상관없이)
 *  - 속성 값 읽기
 *  - 페이지 블록 → 마크다운 (기획서 원문, 티켓 설명). 체크 목록은 완료 조건으로 따로 모을 수 있다
 */
import type { Priority, TicketStatus } from "@cp/shared";

/** Notion 에 쓰는 상태 이름 */
export const STATUS_NAME: Record<TicketStatus, string> = {
  backlog: "백로그",
  assigned: "할당",
  in_progress: "진행",
  review: "리뷰",
  done: "완료",
  on_hold: "보류",
  cancelled: "취소",
};
export const STATUS_COLOR: Record<string, string> = { 백로그: "gray", 할당: "blue", 진행: "purple", 리뷰: "yellow", 완료: "green", 보류: "orange", 취소: "red" };

const norm = (s: string) => s.toLowerCase().replace(/[\s_\-·.:/]/g, "");

const STATUS_ALIASES: Record<TicketStatus, string[]> = {
  backlog: ["백로그", "대기", "할일", "시작전", "backlog", "todo", "notstarted", "open", "new"],
  assigned: ["할당", "할당됨", "배정", "배정됨", "assigned"],
  in_progress: ["진행", "진행중", "작업중", "개발중", "inprogress", "doing", "wip", "started"],
  review: ["리뷰", "리뷰중", "검토", "검토중", "review", "inreview", "codereview"],
  done: ["완료", "완료됨", "done", "complete", "completed", "closed", "resolved"],
  on_hold: ["보류", "onhold", "hold", "paused", "blocked"],
  cancelled: ["취소", "취소됨", "cancelled", "canceled", "wontdo", "wontfix"],
};

/** Notion 상태 이름 → 우리 상태. 모르는 이름이면 null (그 변경은 무시한다) */
export function parseStatus(name?: string | null): TicketStatus | null {
  if (!name) return null;
  const n = norm(name);
  for (const [s, list] of Object.entries(STATUS_ALIASES) as [TicketStatus, string[]][]) if (list.includes(n)) return s;
  return null;
}

/**
 * 우리 상태를 그 데이터베이스의 선택지 이름으로. 이미 있는 선택지(예전 이름 «진행 중», 영어 «In progress»)가 있으면 그걸 쓴다.
 * (status 종류 속성은 API 로 선택지를 새로 만들 수 없다)
 */
export function statusOption(status: TicketStatus, options: string[]): string {
  const want = STATUS_NAME[status];
  if (options.includes(want)) return want;
  return options.find((o) => parseStatus(o) === status) ?? want;
}

const PRIORITY_ALIASES: Record<Priority, string[]> = {
  low: ["낮음", "low", "p3", "p4", "minor"],
  medium: ["보통", "중간", "medium", "normal", "p2"],
  high: ["높음", "high", "p1", "major"],
  urgent: ["긴급", "urgent", "p0", "critical", "blocker"],
};
export function parsePriority(name?: string | null): Priority | null {
  if (!name) return null;
  const n = norm(name);
  for (const [p, list] of Object.entries(PRIORITY_ALIASES) as [Priority, string[]][]) if (list.includes(n)) return p;
  return null;
}

/** 우리 우선순위를 그 데이터베이스의 선택지 이름으로 (예: P0~P3, High). 맞는 선택지가 없으면 우리 이름 */
export function priorityOption(priority: Priority, want: string, options: string[]): string {
  if (options.includes(want)) return want;
  return options.find((o) => parsePriority(o) === priority) ?? want;
}

/**
 * 태그·라벨 하나 → 템플릿 토픽. 도구마다 계층을 다르게 쓴다:
 * Notion «결제 › 환불», GitLab 범위 라벨 «진료::예약», GitHub «area/billing», Jira(공백 불가) «과제-채점».
 * 그대로 → 구분자를 «>»로 → «-»·«_»도 구분자로 → 하위 이름만(«문진» → «진료>문진», 하나뿐일 때) 순서로 찾는다.
 */
export function matchTopic(name: string, topics: string[]): string | undefined {
  const key = (s: string) => s.replace(/\s*(?:›|>|::|\/)\s*/g, ">").trim().toLowerCase();
  const byKey = new Map(topics.map((t) => [key(t), t]));
  const k = key(name);
  if (!k) return undefined;
  const hit = byKey.get(k) ?? byKey.get(k.replace(/\s*[-_]\s*/g, ">"));
  if (hit) return hit;
  const leaf = topics.filter((t) => t.includes(">") && key(t.split(">").at(-1)!) === k);
  return leaf.length === 1 ? leaf[0] : undefined;
}

/** 태그·라벨 목록 → 템플릿 토픽들. 템플릿에 없는 것은 버린다 */
export function matchTopics(names: string[], topics: string[]): string[] {
  return [...new Set(names.map((n) => matchTopic(n, topics)).filter((t): t is string => !!t))];
}

export interface NRich {
  plain_text?: string;
  href?: string | null;
  annotations?: { bold?: boolean; code?: boolean; italic?: boolean; strikethrough?: boolean };
}
export type NProp = { type: string } & Record<string, unknown>;

/** 속성 값을 글로 */
export function propText(p?: NProp): string {
  if (!p) return "";
  const v = p[p.type] as unknown;
  switch (p.type) {
    case "title":
    case "rich_text":
      return ((v as NRich[]) ?? []).map((r) => r.plain_text ?? "").join("");
    case "select":
    case "status":
      return (v as { name?: string } | null)?.name ?? "";
    case "multi_select":
      return ((v as { name: string }[]) ?? []).map((o) => o.name).join(", ");
    case "people":
      return ((v as { name?: string }[]) ?? []).map((u) => u.name ?? "").filter(Boolean).join(", ");
    case "created_by":
    case "last_edited_by":
      return (v as { name?: string } | null)?.name ?? "";
    case "url":
    case "email":
    case "phone_number":
      return (v as string | null) ?? "";
    case "number":
      return v === null || v === undefined ? "" : String(v);
    default:
      return "";
  }
}

/** 여러 값 속성 → 이름 목록 (multi_select·people) */
export function propList(p?: NProp): string[] {
  if (!p) return [];
  if (p.type === "multi_select") return ((p.multi_select as { name: string }[]) ?? []).map((o) => o.name);
  if (p.type === "people") return ((p.people as { name?: string }[]) ?? []).map((u) => u.name ?? "").filter(Boolean);
  const t = propText(p);
  return t ? t.split(/\s*,\s*/) : [];
}

/** 글자 꾸밈을 마크다운으로 (굵게·코드·링크만. 화면의 마크다운 보기가 이것만 안다) */
export function richToMd(rt: NRich[] = []): string {
  return rt
    .map((r) => {
      let s = r.plain_text ?? "";
      if (!s) return "";
      if (r.annotations?.code) s = `\`${s}\``;
      else if (r.annotations?.bold && s.trim()) s = `**${s}**`;
      if (r.href && !r.annotations?.code) s = `[${s}](${r.href})`;
      return s;
    })
    .join("");
}

export interface NBlock {
  id: string;
  type: string;
  has_children?: boolean;
  /** 읽어 온 하위 블록 */
  children?: NBlock[];
  [k: string]: unknown;
}

const CRITERIA_HEADING = /^(완료\s*조건|인수\s*조건|acceptance\s*criteria|definition\s*of\s*done|done\s*when)$/i;

/**
 * 블록 → 마크다운 줄. criteria 를 주면 체크 목록은 거기로 모으고 «완료 조건» 제목은 뺀다 (티켓으로 가져올 때).
 */
export function toMarkdown(blocks: NBlock[], opts: { criteria?: string[] } = {}, indent = ""): string[] {
  const out: string[] = [];
  let num = 0;
  for (const b of blocks) {
    const d = (b[b.type] ?? {}) as { rich_text?: NRich[]; checked?: boolean; language?: string; url?: string; caption?: NRich[]; title?: string; expression?: string; icon?: { emoji?: string }; external?: { url: string }; file?: { url: string }; cells?: NRich[][] };
    const text = richToMd(d.rich_text);
    const kids = () => (b.children?.length ? toMarkdown(b.children, opts, `${indent}  `) : []);
    if (b.type !== "numbered_list_item") num = 0;
    switch (b.type) {
      case "paragraph":
        out.push(text ? `${indent}${text}` : "");
        out.push(...kids());
        break;
      case "heading_1":
      case "heading_2":
      case "heading_3": {
        const plain = (d.rich_text ?? []).map((r) => r.plain_text ?? "").join("").trim();
        if (opts.criteria && CRITERIA_HEADING.test(plain)) break;
        if (out.length && out.at(-1) !== "") out.push("");
        out.push(`${"#".repeat(Number(b.type.slice(-1)))} ${text}`);
        out.push(...kids());
        break;
      }
      case "bulleted_list_item":
      case "toggle":
        out.push(`${indent}- ${text}`, ...kids());
        break;
      case "numbered_list_item":
        out.push(`${indent}${++num}. ${text}`, ...kids());
        break;
      case "to_do": {
        const plain = (d.rich_text ?? []).map((r) => r.plain_text ?? "").join("").trim();
        if (opts.criteria) {
          if (plain) opts.criteria.push(plain);
        } else out.push(`${indent}- [${d.checked ? "x" : " "}] ${text}`);
        out.push(...kids());
        break;
      }
      case "quote":
        out.push(`${indent}> ${text}`, ...kids());
        break;
      case "callout":
        out.push(`${indent}> ${d.icon?.emoji ? `${d.icon.emoji} ` : ""}${text}`, ...kids());
        break;
      case "code":
        out.push(`${indent}\`\`\`${d.language && d.language !== "plain text" ? d.language : ""}`, ...(d.rich_text ?? []).map((r) => r.plain_text ?? "").join("").split("\n").map((l) => `${indent}${l}`), `${indent}\`\`\``);
        break;
      case "divider":
        out.push(`${indent}---`);
        break;
      case "equation":
        out.push(`${indent}$${d.expression ?? ""}$`);
        break;
      case "image":
      case "video":
      case "file":
      case "pdf": {
        const cap = richToMd(d.caption);
        out.push(`${indent}[${b.type === "image" ? "이미지" : "첨부"}${cap ? `: ${cap}` : ""}]${d.external?.url ? `(${d.external.url})` : ""}`);
        break;
      }
      case "bookmark":
      case "embed":
      case "link_preview":
        if (d.url) out.push(`${indent}${d.url}`);
        break;
      case "child_page":
        out.push(`${indent}[하위 페이지: ${d.title ?? ""}]`);
        break;
      case "child_database":
        out.push(`${indent}[데이터베이스: ${d.title ?? ""}]`);
        break;
      case "table": {
        const rows = (b.children ?? []).filter((r) => r.type === "table_row");
        rows.forEach((r, i) => {
          const cells = ((r.table_row as { cells?: NRich[][] })?.cells ?? []).map((c) => richToMd(c).replace(/\|/g, "\\|"));
          out.push(`${indent}| ${cells.join(" | ")} |`);
          if (i === 0) out.push(`${indent}|${cells.map(() => " --- ").join("|")}|`);
        });
        break;
      }
      case "column_list":
      case "column":
      case "synced_block":
        out.push(...(b.children?.length ? toMarkdown(b.children, opts, indent) : []));
        break;
      default:
        if (text) out.push(`${indent}${text}`);
    }
  }
  return out;
}

/** 줄 목록을 문서로: 빈 줄이 겹치지 않게 */
export function joinMarkdown(lines: string[]): string {
  return lines
    .filter((l, i, a) => !(l === "" && (i === 0 || a[i - 1] === "")))
    .join("\n")
    .trim();
}
