import { describe, expect, it } from "vitest";
import { attachCommand, type Exec, listTabs, normalizeState, openTicketTab, pollStates } from "./herdr.js";

const bins = { app: "herdr-app.exe" };
function fakeHerdr(initial: Record<string, string | null> = {}) {
  const tabs = new Map(Object.entries(initial).map(([k, st], i) => [k, { id: `tb${i}`, status: st }]));
  const calls: string[][] = [];
  const exec: Exec = async (_bin, args) => {
    calls.push(args);
    if (args[0] === "ls")
      return {
        ok: true,
        err: "",
        out: JSON.stringify({ spaces: [{ tabs: [...tabs].map(([name, t]) => ({ id: t.id, name, terminals: t.status === null ? [] : [{ terminal: `t-${t.id}`, status: t.status }] })) }] }),
      };
    if (args[0] === "do" && args[1] === "tab.new") {
      const name = args[args.indexOf("--name") + 1]!;
      const id = `tb${tabs.size}`;
      tabs.set(name, { id, status: "working" });
      return { ok: true, err: "", out: JSON.stringify({ tab: id, terminal: `t-${id}` }) };
    }
    return { ok: true, err: "", out: "{}" };
  };
  return { exec, calls, tabs };
}

describe("Herdr 연동", () => {
  it("상태 글을 Control Plane 상태로", () => {
    expect(["working", "busy", "idle", "blocked", "waiting_for_input", "done", "exited", "", "zzz"].map(normalizeState)).toEqual([
      "working",
      "working",
      "idle",
      "blocked",
      "blocked",
      "done",
      "stopped",
      "unknown",
      "unknown",
    ]);
  });

  it("티켓 탭이 없으면 작업 폴더에서 Claude를 띄운 새 탭, 있으면 그 탭으로", async () => {
    const h = fakeHerdr({ "PRJ-1": "idle" });
    const a = await openTicketTab(h.exec, bins, { key: "PRJ-2", folder: "C:\\ws\\PRJ-2", contextFile: "C:\\tmp\\PRJ-2.md" });
    expect(a.reused).toBe(false);
    const nw = h.calls.find((c) => c[1] === "tab.new")!;
    expect(nw).toEqual(["do", "tab.new", "--name", "PRJ-2", "--folder", "C:\\ws\\PRJ-2", "--argv", JSON.stringify(["claude", "--append-system-prompt-file", "C:\\tmp\\PRJ-2.md"])]);
    const b = await openTicketTab(h.exec, bins, { key: "PRJ-1", folder: "x", contextFile: "y" });
    expect(b).toMatchObject({ reused: true, tab: "tb0" });
    expect(h.calls.at(-1)).toEqual(["do", "tab.select", "--id", "tb0"]);
  });

  it("지켜보는 티켓의 상태가 바뀐 것만, 탭이 닫히면 stopped", async () => {
    const h = fakeHerdr({ "PRJ-1": "working", "PRJ-2": "idle" });
    expect(await pollStates(h.exec, bins, [{ key: "PRJ-1", last: "working" }, { key: "PRJ-2", last: "working" }])).toEqual([{ key: "PRJ-2", state: "done" }]);
    h.tabs.delete("PRJ-1");
    expect(await pollStates(h.exec, bins, [{ key: "PRJ-1", last: "working" }])).toEqual([{ key: "PRJ-1", state: "stopped" }]);
    expect((await listTabs(h.exec, bins)).get("PRJ-2")?.terminal).toBe("t-tb1");
  });

  it("hc의 끝난 차례 수로 5초 안에 끝난 짧은 차례도 끝남으로 알린다", async () => {
    let core = { status: "idle", turn: 0 };
    const exec: Exec = async (bin, args) => {
      if (bin === "hc.exe") return { ok: true, err: "", out: JSON.stringify({ terminals: [{ address: "t5", status: core.status, turn: core.turn }] }) };
      if (args[0] === "ls") return { ok: true, err: "", out: JSON.stringify({ spaces: [{ tabs: [{ id: "tb", name: "PRJ-4", terminals: [{ terminal: "t5", status: "idle" }] }] }] }) };
      return { ok: true, err: "", out: "{}" };
    };
    const b = { app: "herdr-app.exe", hc: "hc.exe" };
    expect(await pollStates(exec, b, [{ key: "PRJ-4", last: null }])).toEqual([{ key: "PRJ-4", state: "idle", turn: 0 }]);
    // 5초 사이에 한 차례가 시작해서 끝났다
    core = { status: "done", turn: 1 };
    expect(await pollStates(exec, b, [{ key: "PRJ-4", last: "idle", turn: 0 }])).toEqual([
      { key: "PRJ-4", state: "working", turn: 1 },
      { key: "PRJ-4", state: "done", turn: 1 },
    ]);
    expect(await pollStates(exec, b, [{ key: "PRJ-4", last: "done", turn: 1 }])).toEqual([]);
    core = { status: "working", turn: 1 };
    expect(await pollStates(exec, b, [{ key: "PRJ-4", last: "done", turn: 1 }])).toEqual([{ key: "PRJ-4", state: "working", turn: 1 }]);
    core = { status: "blocked", turn: 1 };
    expect(await pollStates(exec, b, [{ key: "PRJ-4", last: "working", turn: 1 }])).toEqual([{ key: "PRJ-4", state: "blocked", turn: 1 }]);
  });

  it("안에서 보기: 티켓 탭의 터미널에 붙는 hc attach 명령 (hc가 없거나 탭이 없으면 null)", async () => {
    const h = fakeHerdr({ "PRJ-1": "working" });
    expect(await attachCommand(h.exec, { app: "herdr-app.exe", hc: "hc.exe" }, "PRJ-1")).toEqual({ file: "hc.exe", args: ["attach", "t-tb0"], terminal: "t-tb0" });
    expect(await attachCommand(h.exec, { app: "herdr-app.exe", hc: "hc.exe" }, "PRJ-9")).toBeNull();
    expect(await attachCommand(h.exec, { app: "herdr-app.exe" }, "PRJ-1")).toBeNull();
  });

  it("Herdr가 꺼져 있으면 알아듣게", async () => {
    await expect(listTabs(async () => ({ ok: false, out: "", err: "connection refused" }), bins)).rejects.toThrow("Herdr 앱이 켜져 있는지");
  });
});
