/** cplane kit: 빈 git 저장소에 넣으면 파일·hooksPath 가 생기고, 다시 하면 바뀌는 것이 없다. 기존 CLAUDE.md 는 합친다 */
import { execFileSync } from "node:child_process";
import { existsSync, mkdtempSync, readFileSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { describe, expect, it } from "vitest";
import { main } from "./cli.js";

function io() {
  const out: string[] = [];
  const err: string[] = [];
  return { out, err, io: { out: (s: string) => out.push(s), err: (s: string) => err.push(s), env: {} } };
}

describe("cplane kit", () => {
  it("넣기 → 다시 넣기", async () => {
    const d = mkdtempSync(join(tmpdir(), "cpkit-"));
    execFileSync("git", ["init", "-q"], { cwd: d });
    writeFileSync(join(d, "package.json"), JSON.stringify({ scripts: { typecheck: "tsc", test: "vitest run" } }));
    writeFileSync(join(d, "CLAUDE.md"), "# 우리 규칙\n");
    const a = io();
    expect(await main(["kit", d, "--dry-run"], a.io)).toBe(0);
    expect(existsSync(join(d, ".claude"))).toBe(false);
    expect(a.out.join("\n")).toMatch(/합침\s+CLAUDE\.md/);

    const b = io();
    expect(await main(["kit", d], b.io)).toBe(0);
    expect(JSON.parse(readFileSync(join(d, ".claude", "kit.json"), "utf8"))).toMatchObject({ checkCommand: "npm run typecheck", testCommand: "npm run test" });
    expect(readFileSync(join(d, "CLAUDE.md"), "utf8")).toMatch(/^# 우리 규칙[\s\S]*@\.claude\/KIT\.md/);
    expect(existsSync(join(d, ".claude", "skills", "screen-qa", "SKILL.md"))).toBe(true);
    expect(existsSync(join(d, ".github", "workflows", "ci.yml"))).toBe(true);
    expect(execFileSync("git", ["config", "core.hooksPath"], { cwd: d, encoding: "utf8" }).trim()).toBe(".githooks");

    const c = io();
    expect(await main(["kit", d, "--only", "claude"], c.io)).toBe(0);
    expect(c.out.join("\n")).toContain("바뀌는 파일이 없습니다");
    const e = io();
    expect(await main(["kit", d, "--only", "nope"], e.io)).toBe(1);
  });
});
