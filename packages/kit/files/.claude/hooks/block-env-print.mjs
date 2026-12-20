#!/usr/bin/env node
// .env 값을 화면(=대화 기록)에 내보내는 읽기·출력을 막는다. 키 이름만 보려면 env-info.mjs 를 쓴다.
// Read / Grep(content) / Bash(cat·grep·node -e … .env) 를 본다. .env.example·sample·template·dist 는 통과.
import { basename } from "node:path";
import { block, input, stripHeredocs } from "./lib.mjs";

const SAFE = /\.(example|sample|template|dist)$/;
const ENV_FILE = /^\.env(\.[A-Za-z0-9_-]+)?$/;
const ENV_RE = /(^|[^A-Za-z0-9_])\.env(\.[A-Za-z0-9_-]+)?([^A-Za-z0-9_.-]|$)/;
const SAFE_MENTION = /\.env\.(example|sample|template|dist)\b/g;
const MSG = ".env 값은 읽거나 출력하지 않습니다 (대화 기록에 비밀이 남습니다). 키 이름만 필요하면: node .claude/hooks/env-info.mjs [.env 경로]";

const PRINTER = /(^|[\s(<])(cat|type|head|tail|less|more|bat|nl|sed|awk|grep|egrep|fgrep|rg|cut|strings|xxd|od|hexdump|base64|diff|sort|uniq|tr|tee|column|jq|perl|ruby|Get-Content|gc|Select-String|sls)(\s|$)/;
const SEARCH = /^(grep|egrep|fgrep|rg)$/;

/** 따옴표 밖의 구분자로 나눈다 (grep "a|b" 의 | 는 나누지 않는다) */
function splitTop(s, seps) {
  const out = [];
  let cur = "";
  let q = "";
  for (let i = 0; i < s.length; i++) {
    const c = s[i];
    if (q) {
      if (c === "\\" && q === '"' && i + 1 < s.length) {
        cur += c + s[++i];
        continue;
      }
      if (c === q) q = "";
      cur += c;
      continue;
    }
    if (c === "'" || c === '"') {
      q = c;
      cur += c;
      continue;
    }
    const sep = seps.find((x) => s.startsWith(x, i) && !(x === "|" && (s[i + 1] === "|" || s[i - 1] === "|")));
    if (sep) {
      out.push(cur);
      cur = "";
      i += sep.length - 1;
      continue;
    }
    cur += c;
  }
  out.push(cur);
  return out.map((x) => x.trim()).filter(Boolean);
}

/** 낱말로 나눈다 (따옴표 묶음은 한 낱말) */
const words = (s) => s.match(/(?:[^\s'"]+|'[^']*'|"(?:[^"\\]|\\.)*")+/g) ?? [];
const bareWord = (w) => w.replace(/^['"]|['"]$/g, "");

/** grep·rg 의 검색어(-e 값, 또는 옵션이 아닌 첫 낱말)는 파일이 아니므로 뺀다. -f 파일은 남긴다 */
function dropSearchPattern(stage) {
  const ws = words(stage);
  const at = ws.findIndex((w) => SEARCH.test(bareWord(w).split("/").pop()));
  if (at < 0) return stage;
  const keep = ws.slice(0, at + 1);
  const explicit = ws.slice(at + 1).some((w) => /^(-e|--regexp)(=|$)/.test(w));
  let patternDone = explicit;
  for (let i = at + 1; i < ws.length; i++) {
    const w = ws[i];
    if (w === "-e" || w === "--regexp") {
      i++; // 검색어 건너뜀
      continue;
    }
    if (/^--regexp=/.test(w)) continue;
    if (w === "--") {
      if (!patternDone) {
        i++;
        patternDone = true;
      }
      continue;
    }
    if (w.startsWith("-")) {
      keep.push(w);
      // 값을 받는 옵션의 값은 그대로 둔다 (-f 파일 · -A 3 · -m 1 · --glob x …)
      if (/^(-[fABCmgt]|--file|--glob|--type|--max-count|--context|--after-context|--before-context)$/.test(w) && i + 1 < ws.length) keep.push(ws[++i]);
      continue;
    }
    if (!patternDone) {
      patternDone = true;
      continue;
    }
    keep.push(w);
  }
  return keep.join(" ");
}

/** 내용을 출력하는 단계인지 (grep -l·-c·-q·-L, 키 이름만 뽑는 grep -o 'KEY=' 은 아니다) */
function isPrinter(stage) {
  if (!PRINTER.test(stage)) return false;
  const ws = words(stage);
  const at = ws.findIndex((w) => SEARCH.test(bareWord(w).split("/").pop()));
  if (at >= 0 && ws.slice(at + 1).some((w) => /^-[a-zA-Z]*[lcqL][a-zA-Z]*$/.test(w) || /^--(files-with-matches|count|quiet|files-without-match)$/.test(w))) {
    // 이 grep 은 이름·개수만 낸다. 같은 단계에 다른 출력 명령이 없으면 출력 아님
    const rest = ws.filter((_, i) => i !== at).join(" ");
    return PRINTER.test(rest);
  }
  return true;
}

const inp = input();
const t = inp.tool_input ?? {};
const isEnv = (p) => !!p && ENV_FILE.test(basename(String(p))) && !SAFE.test(String(p));

if (inp.tool_name === "Read") {
  if (isEnv(t.file_path)) block(MSG);
} else if (inp.tool_name === "Grep") {
  if (t.output_mode === "content") {
    const glob = String(t.glob ?? "").replace(SAFE_MENTION, "");
    if (isEnv(t.path) || /(^|[/{,*])\.env/.test(glob)) block(MSG);
  }
} else if (inp.tool_name === "Bash") {
  let cmd = stripHeredocs(String(t.command ?? ""));
  // 커밋 메시지·gh 본문에 .env 라는 글자가 들어가는 건 괜찮다 (뒤에 다른 명령을 잇지 않았으면)
  const bare = cmd.replace(/'[^']*'/g, "").replace(/"(?:[^"\\]|\\.)*"/g, "");
  if (/^\s*(git\s+commit|gh\s)/.test(cmd) && !/&&|\|\||;|\|/.test(bare)) process.exit(0);
  cmd = cmd.replace(SAFE_MENTION, "");
  if (!ENV_RE.test(cmd)) process.exit(0);
  // 띄어쓰기가 있는 작은따옴표 글(설명문)은 빼고 본다
  cmd = cmd.replace(/'[^']* [^']*'/g, "''");
  // 명령 단위(; && ||)로, 그 안에서는 파이프 단계(|)별로 본다.
  // 한 단계가 .env 를 출력하는 명령이거나, .env 가 나온 단계의 출력을 뒤 단계가 출력하면 막는다.
  for (const statement of splitTop(cmd, ["&&", "||", ";", "\n"])) {
    let envSeen = false;
    for (const raw of splitTop(statement, ["|"])) {
      const stage = dropSearchPattern(raw);
      const env = ENV_RE.test(stage);
      // grep -o 'KEY=' 은 키 이름만 낸다 (값 없음)
      const keyOnly = /(^|\s)(grep|egrep|rg)\s+(-[a-zA-Z]+\s+)*-[a-zA-Z]*o[a-zA-Z]*\s+(-[a-zA-Z]+\s+)*['"]?\^?[A-Za-z0-9_]*=['"]?(\s|$)/.test(raw);
      const printer = !keyOnly && isPrinter(stage);
      if (printer && (env || envSeen)) block(MSG);
      envSeen ||= env;
    }
  }
  const INLINE = /(node|python3?|ruby|perl|deno|bun|tsx)\b[^|;&]*(\s-[a-z]*[epc][a-z]*\s|--eval|--print)[^|;&]*\.env/;
  const ENVFILE_EVAL = /--env-file=?\S*\.env\S*[^|;&]*\s(-e|-p|--eval|--print)\s/;
  if (INLINE.test(cmd) || ENVFILE_EVAL.test(cmd)) block(MSG);
}
process.exit(0);
