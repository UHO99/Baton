#!/usr/bin/env node
// gh pr merge 전에 그 PR 의 CI 가 모두 통과했는지 gh pr checks 로 확인한다. 아니면 멈춘다.
// PR 번호를 명령에 꼭 적어야 한다 (지금 브랜치로 추측하지 않는다). kit.json mergeGate: false 로 끌 수 있다.
import { block, config, cwdOf, input, run } from "./lib.mjs";

const inp = input();
if (inp.tool_name !== "Bash") process.exit(0);
const cmd = String(inp.tool_input?.command ?? "").replace(/\n/g, ";");
const MERGE = /(^|[\s;&|("'])gh\s+pr\s+merge([\s;&|)"']|$)/g;
const n = (cmd.match(MERGE) ?? []).length;
if (!n) process.exit(0);
const cwd = cwdOf(inp);
if (config(cwd).mergeGate === false) process.exit(0);
if (n > 1) block("한 명령에서 PR 을 하나만 머지하세요.");
const seg = cmd.replace(/'[^']*'|"[^"]*"/g, "").split(/gh\s+pr\s+merge/)[1]?.split(/[;&|)]/)[0] ?? "";
const num = seg.match(/\/pull\/(\d+)/)?.[1] ?? seg.match(/(?:^|\s)#?(\d+)(?:\s|$)/)?.[1];
if (!num) block("gh pr merge 에 PR 번호를 적으세요 (예: gh pr merge 123).");
const r = run("gh", ["pr", "checks", num], cwd, 30_000);
if (r.error) block("gh 를 실행하지 못했습니다. GitHub CLI 를 설치·로그인한 뒤 다시 하세요.");
if (r.code === 0) process.exit(0);
const why = r.code === 8 ? "CI 가 아직 끝나지 않았습니다" : /no checks reported/i.test(r.out) ? "이 PR 에 CI 결과가 없습니다" : "CI 가 실패했습니다";
block(`PR #${num}: ${why}. 통과한 뒤 머지하세요.\n${r.out.split(/\r?\n/).slice(0, 15).join("\n")}`);
