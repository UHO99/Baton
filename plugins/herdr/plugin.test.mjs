// herdr 없이 플러그인 확인: 매니페스트 검사 + 가짜 herdr·cplane 실행 파일로 작업 시작 흐름 확인
import { mkdtempSync, readFileSync, writeFileSync, existsSync, chmodSync } from "node:fs";
import { tmpdir } from "node:os";
import { join, dirname } from "node:path";
import { fileURLToPath } from "node:url";
import { parse } from "smol-toml";
import { describe, expect, it } from "vitest";
import { cplane, lastTicket, resolveCplane, startTicket } from "./lib.mjs";

const here = dirname(fileURLToPath(import.meta.url));

/** 호출 인자를 log 파일에 남기는 가짜 실행 파일 (node 스크립트) */
function fakeBin(dir, name, body) {
  const js = join(dir, `${name}.mjs`);
  writeFileSync(
    js,
    `import { appendFileSync } from "node:fs";\nconst argv = process.argv.slice(2);\nappendFileSync(${JSON.stringify(join(dir, `${name}.log`))}, JSON.stringify(argv) + "\\n");\n${body}\n`,
  );
  chmodSync(js, 0o755);
  return js;
}
const calls = (dir, name) =>
  existsSync(join(dir, `${name}.log`)) ? readFileSync(join(dir, `${name}.log`), "utf8").trim().split("\n").map((l) => JSON.parse(l)) : [];

describe("매니페스트", () => {
  const m = parse(readFileSync(join(here, "herdr-plugin.toml"), "utf8"));
  it("필수 항목과 플랫폼", () => {
    expect(m.id).toMatch(/^[a-z0-9.-]+$/);
    expect(m.platforms).toEqual(expect.arrayContaining(["windows", "macos", "linux"]));
    expect(m.min_herdr_version).toBeTruthy();
  });
  it("명령은 argv 배열이고 플러그인 안의 파일을 가리킨다", () => {
    for (const item of [...(m.actions ?? []), ...(m.panes ?? [])]) {
      expect(Array.isArray(item.command)).toBe(true);
      expect(existsSync(join(here, item.command[1]))).toBe(true);
    }
  });
  it("id 중복 없음, 창 배치 값이 올바름", () => {
    const ids = [...m.actions, ...m.panes].map((x) => x.id);
    expect(new Set(ids).size).toBe(ids.length);
    for (const p of m.panes) expect(["overlay", "popup", "split", "tab", "zoomed"]).toContain(p.placement);
  });
});

describe("cplane 찾기", () => {
  it("설정 파일 > CPLANE_BIN > 이 저장소의 apps/cli", () => {
    const cfg = mkdtempSync(join(tmpdir(), "herdr-cfg-"));
    expect(resolveCplane({})[1]).toMatch(/apps[\\/]cli[\\/]bin[\\/]cplane\.js$/);
    expect(resolveCplane({ CPLANE_BIN: "/x/cplane" })).toEqual(["/x/cplane"]);
    writeFileSync(join(cfg, "config.json"), JSON.stringify({ cplane: "/y/cplane.js" }));
    expect(resolveCplane({ CPLANE_BIN: "/x/cplane", HERDR_PLUGIN_CONFIG_DIR: cfg })).toEqual([process.execPath, "/y/cplane.js"]);
  });
});

describe("티켓 작업 시작", () => {
  const setup = () => {
    const dir = mkdtempSync(join(tmpdir(), "herdr-fake-"));
    const ws = join(dir, "ws", "demo-org", "shop");
    const cp = fakeBin(
      dir,
      "cplane",
      `const [cmd, key] = argv;
if (cmd === "start") { console.error("새 커밋을 받음"); console.log(${JSON.stringify(ws)}); }
else if (cmd === "context") console.log("# 티켓 " + key + "\\n- git commit·push는 하지 않는다");
else if (cmd === "tickets") console.log(JSON.stringify(process.env.FAIL ? { error: "로그인이 필요합니다" } : [{ key: "PRJ-1" }]));
else { console.error("모름"); process.exit(1); }`,
    );
    const hd = fakeBin(
      dir,
      "herdr",
      `if (argv[0] === "pane" && argv[1] === "split") console.log(JSON.stringify({ result: { pane: { pane_id: "w1:p7" } } }));
else console.log("{}");`,
    );
    const env = {
      ...process.env,
      CPLANE_BIN: cp,
      HERDR_BIN_PATH: hd,
      HERDR_PANE_ID: "w1:p1",
      HERDR_PLUGIN_STATE_DIR: join(dir, "state"),
    };
    return { dir, ws, env };
  };

  it("동기화 → 맥락 파일 → 옆 창 열기 → Claude 실행, 마지막 티켓 기억", async () => {
    const { dir, ws, env } = setup();
    const r = await startTicket("PRJ-1", env);
    expect(r.dir).toBe(ws);
    expect(r.notice).toBe("새 커밋을 받음"); // cplane의 stderr 안내가 그대로 전달된다
    expect(readFileSync(r.ctxFile, "utf8")).toContain("git commit·push는 하지 않는다");
    expect(r.ctxFile.startsWith(join(dir, "state"))).toBe(true); // 작업 폴더(저장소) 밖
    const h = calls(dir, "herdr");
    expect(h[0]).toEqual(["pane", "split", "--pane", "w1:p1", "--direction", "right", "--cwd", ws, "--focus"]);
    expect(h[1]).toEqual(["pane", "rename", "w1:p7", "PRJ-1 · Claude"]);
    expect(h[2]).toEqual(["pane", "run", "w1:p7", `claude --append-system-prompt-file "${r.ctxFile}"`]);
    expect(lastTicket(env)).toBe("PRJ-1");
  });

  it("cplane --json 오류는 사람이 읽을 메시지로", async () => {
    const { env } = setup();
    expect((await cplane(["tickets", "--json"], env)).data).toEqual([{ key: "PRJ-1" }]);
    await expect(cplane(["tickets", "--json"], { ...env, FAIL: "1" })).rejects.toThrow("로그인이 필요합니다");
    await expect(cplane(["nope"], env)).rejects.toThrow("모름");
  });

  it("herdr가 새 창 번호를 안 주면 멈춘다", async () => {
    const { dir, env } = setup();
    const bad = fakeBin(dir, "herdr2", `console.log("{}")`);
    await expect(startTicket("PRJ-1", { ...env, HERDR_BIN_PATH: bad })).rejects.toThrow("새 창 번호");
  });
});
