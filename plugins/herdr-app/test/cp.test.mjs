// mod의 CLI 호출 로직 확인 (Herdr 앱 없이): config.json 읽기, --json 오류 처리, 작업 시작 계획
import { mkdirSync, mkdtempSync, readFileSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join, dirname } from "node:path";
import { fileURLToPath } from "node:url";
import { describe, expect, it } from "vitest";
import { state } from "./herdr-fake.mjs";

const here = dirname(fileURLToPath(import.meta.url));
const home = mkdtempSync(join(tmpdir(), "herdr-app-"));
state.home = home;
const fake = join(home, "fake-cplane.mjs");
writeFileSync(fake, `const [cmd, key] = process.argv.slice(2);
if (cmd === "tickets") console.log(process.env.CP_FAIL ? JSON.stringify({ error: "로그인이 필요합니다: cplane login --api <서버 주소>" }) : JSON.stringify([{ key: "PRJ-1", title: "결제", status: "in_progress", branch: "draft/PRJ-1-me" }]));
else if (cmd === "start") { console.error("새 커밋을 받음 · 작업 폴더: C:/ws/shop"); console.log(JSON.stringify({ dir: "C:/ws/shop", contextFile: "C:/tmp/control-plane-context/PRJ-1.md", ticket: key })); }
else if (cmd === "sync") { console.log("이미 최신"); }
else { console.error("알 수 없는 명령"); process.exit(1); }
process.exitCode = process.env.CP_FAIL && cmd === "tickets" ? 3 : 0;`);
mkdirSync(join(home, "mods", "control-plane"), { recursive: true });
writeFileSync(join(home, "mods", "control-plane", "config.json"), JSON.stringify({ node: process.execPath, cplane: fake }));

const cp = await import("../control-plane/cp.js");

describe("Control Plane mod", () => {
  it("config.json의 cplane을 node로 실행하고 --json을 풀어 준다", async () => {
    const { data } = await cp.cplane(["tickets", "--json"]);
    expect(data[0].key).toBe("PRJ-1");
  });
  it("작업 시작 계획: 작업 폴더에서 맥락 파일을 붙여 claude를 새 탭으로", async () => {
    const plan = await cp.startPlan("PRJ-1");
    expect(plan.tab).toEqual({ name: "PRJ-1", folder: "C:/ws/shop", argv: ["claude", "--append-system-prompt-file", "C:/tmp/control-plane-context/PRJ-1.md"] });
    expect(plan.notice).toContain("새 커밋을 받음");
  });
  it("로그인 필요 오류는 메시지와 함께, needsLogin으로 알아본다", async () => {
    process.env.CP_FAIL = "1";
    try {
      const e = await cp.cplane(["tickets", "--json"]).catch((e) => e);
      expect(e.message).toContain("로그인이 필요합니다");
      expect(cp.needsLogin(e)).toBe(true);
    } finally {
      delete process.env.CP_FAIL;
    }
  });
  it("일반 명령의 실패는 stderr를 그대로", async () => {
    expect((await cp.cplane(["sync", "PRJ-1"])).out).toBe("이미 최신");
    await expect(cp.cplane(["nope"])).rejects.toThrow("알 수 없는 명령");
  });
  it("같은 티켓 탭이 이미 열려 있으면 찾아 준다 (이름 붙은 탭만)", () => {
    const sp = [
      { id: "s1", tabs: [{ id: "t1", name: "1", named: false }, { id: "t2", name: "PRJ-1", named: true }] },
      { id: "s2", tabs: [{ id: "t3", name: "PRJ-2", named: true }] },
    ];
    expect(cp.findTicketTab(sp, "PRJ-2")).toMatchObject({ space: { id: "s2" }, tab: { id: "t3" } });
    expect(cp.findTicketTab(sp, "PRJ-1").tab.id).toBe("t2");
    expect(cp.findTicketTab(sp, "PRJ-3")).toBeNull();
    expect(cp.findTicketTab([{ id: "s", tabs: [{ id: "x", name: "PRJ-9", named: false }] }], "PRJ-9")).toBeNull();
  });
  it("mod.json: 위치는 none, 명령 팔레트에서 mod.open으로 연다", () => {
    const m = JSON.parse(readFileSync(join(here, "..", "control-plane", "mod.json"), "utf8"));
    expect(m.place).toBe("none");
    expect(m.palette[0]).toMatchObject({ command: "mod.open", args: { name: "control-plane" } });
  });
});
