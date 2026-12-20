// herdr 명령(action) 진입점: open-tickets | resume-last
import { herdr, lastTicket, startTicket } from "./lib.mjs";

const which = process.argv[2];
try {
  if (which === "open-tickets") {
    await herdr(["plugin", "pane", "open", "--plugin", process.env.HERDR_PLUGIN_ID || "controlplane.tickets", "--entrypoint", "tickets"]);
  } else if (which === "resume-last") {
    const key = lastTicket();
    if (!key) throw new Error("아직 작업을 시작한 티켓이 없습니다. '내 티켓 열기'에서 고르세요");
    const r = await startTicket(key);
    console.log(`${key}: ${r.dir} 에서 Claude Code를 시작했습니다`);
  } else {
    throw new Error(`알 수 없는 명령: ${which}`);
  }
} catch (e) {
  console.error(e.message);
  process.exit(1);
}
