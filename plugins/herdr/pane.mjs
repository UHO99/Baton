// herdr 창(pane) "내 티켓": 번호를 골라 작업 시작·동기화·바뀐 파일·제출·상세
import { createInterface } from "node:readline/promises";
import { cplane, startTicket } from "./lib.mjs";

const STATUS = { backlog: "백로그", assigned: "할당됨", in_progress: "진행 중", review: "리뷰", done: "완료", on_hold: "보류", cancelled: "취소" };
const rl = createInterface({ input: process.stdin, output: process.stdout });
const ask = async (q) => (await rl.question(q)).trim();

async function main() {
  let all = false;
  for (;;) {
    const { data: rows } = await cplane(["tickets", "--json", ...(all ? ["--all"] : [])]);
    console.log(`\n── Control Plane: ${all ? "프로젝트 전체" : "내 티켓"} ──`);
    if (!rows.length) console.log(all ? "티켓이 없습니다." : "나에게 할당된 티켓이 없습니다.");
    rows.forEach((t, i) => console.log(`${String(i + 1).padStart(2)}. ${t.key.padEnd(8)} ${(STATUS[t.status] ?? t.status).padEnd(5)} ${t.title}${t.branch ? "" : "  (브랜치 없음)"}`));
    const pick = await ask("\n번호 선택 · a: 전체/내 티켓 전환 · r: 새로 고침 · q: 닫기 > ");
    if (pick === "q" || pick === "") return;
    if (pick === "a") {
      all = !all;
      continue;
    }
    if (pick === "r") continue;
    const t = rows[Number(pick) - 1];
    if (!t) {
      console.log("목록에 없는 번호입니다.");
      continue;
    }
    console.log(`\n${t.key} ${t.title}\n 1) Claude Code로 작업 시작   2) 동기화   3) 바뀐 파일   4) 제출   5) 상세   (엔터: 목록)`);
    const act = await ask("> ");
    try {
      if (act === "1") {
        const r = await startTicket(t.key);
        if (r.notice) console.log(r.notice);
        console.log(`옆 창에서 Claude Code를 시작했습니다 (${r.dir})`);
        return;
      }
      if (act === "2") console.log((await cplane(["sync", t.key])).out);
      if (act === "3") console.log((await cplane(["changes", t.key])).out);
      if (act === "4") {
        const m = await ask("제출 설명 > ");
        if (m) console.log((await cplane(["submit", t.key, "-m", m])).out);
      }
      if (act === "5") console.log((await cplane(["show", t.key])).out);
    } catch (e) {
      console.log(`\n⚠ ${e.message}`);
    }
  }
}

try {
  await main();
} catch (e) {
  console.log(`\n⚠ ${e.message}`);
  if (/로그인/.test(e.message)) console.log("터미널에서 cplane login --api <서버 주소> 를 먼저 실행하세요.");
  await ask("엔터를 누르면 닫힙니다 ");
} finally {
  rl.close();
}
