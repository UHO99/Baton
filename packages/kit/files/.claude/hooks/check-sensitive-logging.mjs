#!/usr/bin/env node
// git commit 전에, 새로 넣은 줄 중 로그 호출과 민감 정보(비밀번호·토큰·카드번호…)가 같이 있는 줄을 찾아 멈춘다.
// 시험 파일·문서·이 훅 폴더는 보지 않는다. 단어는 kit.json sensitiveWords 로 더할 수 있다.
import { block, config, cwdOf, git, input, isGit, stripHeredocs } from "./lib.mjs";

const inp = input();
if (inp.tool_name !== "Bash") process.exit(0);
const cmd = stripHeredocs(String(inp.tool_input?.command ?? ""));
if (!isGit(cmd, "commit")) process.exit(0);
const cwd = cwdOf(inp);
const cfg = config(cwd);
const diff = git(cwd, "diff", "--cached", "--unified=0", "--", ".", ":(exclude)*.test.*", ":(exclude)*.spec.*", ":(exclude)*.md", ":(exclude).claude/hooks/*");
const added = diff.split(/\r?\n/).filter((l) => l.startsWith("+") && !l.startsWith("+++"));

// 아래 두 줄을 한 줄에 쓰면 이 파일이 자기 자신에 걸린다
const LOGGER = new RegExp(["console\\.(log|error|warn|info|debug)", "logger\\.", "\\blog\\.", "\\bpino\\b", "Sentry\\.capture", "\\bprint\\(", "logging\\."].join("|"));
const WORDS = ["pass" + "word", "passwd", "secret", "api_?key", "access_?token", "refresh_?token", "auth" + "orization", "card_?number", "ssn", "주민", "계좌", ...(cfg.sensitiveWords ?? [])];
const SENSITIVE = new RegExp(WORDS.join("|"), "i");
const BODY = /\b(req|request)\.body\b/;
const hits = added.filter((l) => LOGGER.test(l) && (SENSITIVE.test(l) || BODY.test(l))).slice(0, 10);
if (hits.length)
  block(`민감 정보를 로그로 남기는 줄이 있습니다. 값을 빼거나 가려서 다시 커밋하세요.\n${hits.map((l) => l.slice(0, 200)).join("\n")}`);
process.exit(0);
