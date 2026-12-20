/**
 * 보고서를 Slack·Notion 으로 보낸다. 보고서 본문은 우리가 만든 단순한 마크다운이라 (#, ##, -, 빈 줄, 일반 문단) 그것만 옮긴다.
 *
 * - Slack: Incoming Webhook 주소로 POST. 웹훅은 정해 둔 채널 하나에만 쓸 수 있어 토큰보다 위험이 작다.
 * - Notion: 내부 통합 토큰으로 상위 페이지 아래에 새 페이지를 만든다 (상위 페이지를 그 통합과 «연결»해 두어야 한다).
 *
 * 주소는 테스트에서 가짜 서버로 바꿀 수 있다: NOTION_API_BASE, CP_REPORT_WEBHOOK_HOSTS(웹훅으로 받을 추가 호스트, 쉼표로).
 */
export type Fetch = typeof fetch;

export class SendError extends Error {}

const SLACK_HOST = "hooks.slack.com";

/** 웹훅 주소 검사. Slack 이 준 주소(https://hooks.slack.com/services/...)만 받는다 */
export function checkWebhook(url: string, env: NodeJS.ProcessEnv = process.env): string | null {
  let u: URL;
  try {
    u = new URL(url);
  } catch {
    return "웹훅 주소 형식이 올바르지 않습니다";
  }
  const extra = (env.CP_REPORT_WEBHOOK_HOSTS ?? "")
    .split(",")
    .map((h) => h.trim())
    .filter(Boolean);
  if (extra.includes(u.host)) return null;
  if (u.protocol !== "https:" || u.host !== SLACK_HOST || !u.pathname.startsWith("/services/")) return "Slack Incoming Webhook 주소(https://hooks.slack.com/services/...)가 필요합니다";
  return null;
}

/** Notion 페이지 주소나 ID 에서 32자리 ID 를 꺼낸다 */
export function notionPageId(input: string): string | null {
  const s = input.trim();
  const m = s.replace(/-/g, "").match(/([0-9a-f]{32})(?:\?|#|$)/i) ?? s.replace(/-/g, "").match(/([0-9a-f]{32})/i);
  if (!m) return null;
  const h = m[1]!.toLowerCase();
  return `${h.slice(0, 8)}-${h.slice(8, 12)}-${h.slice(12, 16)}-${h.slice(16, 20)}-${h.slice(20)}`;
}

interface Section {
  heading: string;
  lines: string[];
}
function sections(md: string): { title: string; parts: Section[] } {
  let title = "";
  const parts: Section[] = [];
  for (const raw of md.split("\n")) {
    const line = raw.trimEnd();
    if (line.startsWith("# ")) title = line.slice(2);
    else if (line.startsWith("## ")) parts.push({ heading: line.slice(3), lines: [] });
    else if (line.trim()) {
      if (!parts.length) parts.push({ heading: "", lines: [] });
      parts[parts.length - 1]!.lines.push(line);
    }
  }
  return { title, parts };
}

const cut = (s: string, n: number) => (s.length > n ? `${s.slice(0, n - 1)}…` : s);
/** Slack mrkdwn 에서 특수한 글자 */
const slackEsc = (s: string) => s.replace(/&/g, "&amp;").replace(/</g, "&lt;").replace(/>/g, "&gt;");
/** **굵게** → *굵게*, `코드`는 그대로 */
const slackLine = (s: string) => slackEsc(s).replace(/\*\*(.+?)\*\*/g, "*$1*").replace(/^- /, "• ").replace(/^ {2}- /, "    ◦ ");

/** Slack 블록으로 바꾼다 (블록 50개·문단 3000자 제한 안에서) */
export function toSlack(md: string, link?: string) {
  const { title, parts } = sections(md);
  const blocks: Record<string, unknown>[] = [{ type: "header", text: { type: "plain_text", text: cut(title || "보고서", 150), emoji: true } }];
  for (const p of parts) {
    if (blocks.length >= 46) break;
    const text = [p.heading ? `*${slackEsc(p.heading)}*` : "", ...p.lines.map(slackLine)].filter(Boolean).join("\n");
    blocks.push({ type: "section", text: { type: "mrkdwn", text: cut(text, 2900) } });
  }
  if (link) blocks.push({ type: "context", elements: [{ type: "mrkdwn", text: `<${link}|Control Plane 에서 보기>` }] });
  return { text: title || "보고서", blocks };
}

type RichText = { type: "text"; text: { content: string }; annotations?: { bold?: boolean; code?: boolean } };
/** **굵게**·`코드`만 살려서 Notion 리치 텍스트로 */
function rich(s: string): RichText[] {
  const out: RichText[] = [];
  const re = /(\*\*(.+?)\*\*|`([^`]+)`)/g;
  let last = 0;
  for (let m = re.exec(s); m; m = re.exec(s)) {
    if (m.index > last) out.push({ type: "text", text: { content: s.slice(last, m.index) } });
    out.push(m[2] !== undefined ? { type: "text", text: { content: m[2] }, annotations: { bold: true } } : { type: "text", text: { content: m[3]! }, annotations: { code: true } });
    last = m.index + m[0].length;
  }
  if (last < s.length) out.push({ type: "text", text: { content: s.slice(last) } });
  return out.map((r) => ({ ...r, text: { content: cut(r.text.content, 1900) } }));
}

export function toNotionBlocks(md: string): Record<string, unknown>[] {
  const { parts } = sections(md);
  const blocks: Record<string, unknown>[] = [];
  for (const p of parts) {
    if (p.heading) blocks.push({ object: "block", type: "heading_2", heading_2: { rich_text: rich(p.heading) } });
    for (const l of p.lines) {
      const bullet = l.match(/^\s*- (.*)$/);
      blocks.push(
        bullet
          ? { object: "block", type: "bulleted_list_item", bulleted_list_item: { rich_text: rich(bullet[1]!) } }
          : { object: "block", type: "paragraph", paragraph: { rich_text: rich(l) } },
      );
    }
  }
  return blocks;
}

async function failText(res: Response) {
  const body = await res.text().catch(() => "");
  try {
    const j = JSON.parse(body) as { message?: string; code?: string };
    if (j.message) return j.message;
  } catch {
    /* 문자 그대로 */
  }
  return cut(body || `HTTP ${res.status}`, 200);
}

export async function sendSlack(f: Fetch, webhook: string, md: string, link?: string): Promise<{ url?: string }> {
  const res = await f(webhook, { method: "POST", headers: { "content-type": "application/json" }, body: JSON.stringify(toSlack(md, link)), signal: AbortSignal.timeout(15_000) });
  if (!res.ok) {
    const t = await failText(res);
    throw new SendError(
      res.status === 404 || /no_service|invalid_token|channel_not_found/.test(t) ? "Slack 이 웹훅을 찾지 못했습니다. 웹훅이 지워졌거나 주소가 바뀌었는지 확인하세요" : `Slack 이 받지 않았습니다: ${t}`,
    );
  }
  return {};
}

export async function sendNotion(f: Fetch, token: string, parent: string, md: string, env: NodeJS.ProcessEnv = process.env): Promise<{ url?: string }> {
  const base = (env.NOTION_API_BASE ?? "https://api.notion.com").replace(/\/$/, "");
  const headers = { authorization: `Bearer ${token}`, "notion-version": "2022-06-28", "content-type": "application/json" };
  const { title } = sections(md);
  const blocks = toNotionBlocks(md);
  // 한 번에 100개까지라 나머지는 이어 붙인다
  const res = await f(`${base}/v1/pages`, {
    method: "POST",
    headers,
    body: JSON.stringify({ parent: { page_id: parent }, properties: { title: { title: [{ type: "text", text: { content: cut(title || "보고서", 200) } }] } }, children: blocks.slice(0, 100) }),
    signal: AbortSignal.timeout(20_000),
  });
  if (!res.ok) {
    const t = await failText(res);
    if (res.status === 401) throw new SendError("Notion 이 토큰을 받지 않았습니다. 통합 토큰을 다시 넣으세요");
    if (res.status === 404) throw new SendError("Notion 상위 페이지를 찾지 못했습니다. 페이지의 «연결»에 이 통합을 추가했는지 확인하세요");
    throw new SendError(`Notion 이 받지 않았습니다: ${t}`);
  }
  const page = (await res.json()) as { id: string; url?: string };
  for (let i = 100; i < blocks.length; i += 100) {
    const more = await f(`${base}/v1/blocks/${page.id}/children`, { method: "PATCH", headers, body: JSON.stringify({ children: blocks.slice(i, i + 100) }), signal: AbortSignal.timeout(20_000) });
    if (!more.ok) throw new SendError(`Notion 페이지는 만들었지만 뒷부분을 붙이지 못했습니다: ${await failText(more)}`);
  }
  return { url: page.url };
}
