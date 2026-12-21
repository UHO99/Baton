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

  it(".git/hooks 에 직접 둔 훅이 있으면 hooksPath 를 바꾸지 않는다 (바꾸면 그 훅이 꺼진다)", async () => {
    const d = mkdtempSync(join(tmpdir(), "cpkit-"));
    execFileSync("git", ["init", "-q"], { cwd: d });
    writeFileSync(join(d, "package.json"), "{}");
    const hooks = execFileSync("git", ["rev-parse", "--git-path", "hooks"], { cwd: d, encoding: "utf8" }).trim();
    writeFileSync(join(d, hooks, "pre-commit"), "#!/bin/sh\necho mine\n");
    const a = io();
    expect(await main(["kit", d], a.io)).toBe(0);
    expect(a.err.join("\n")).toContain("쓰고 있는 훅(pre-commit)이 있어 hooksPath 를 바꾸지 않았습니다");
    let cur = "";
    try {
      cur = execFileSync("git", ["config", "--get", "core.hooksPath"], { cwd: d, encoding: "utf8" }).trim();
    } catch {
      cur = "";
    }
    expect(cur).toBe("");
  });

  it("GitLab 저장소(origin 이 GitLab)에는 .gitlab-ci.yml·MR 틀을 넣고 .github/ 는 만들지 않는다", async () => {
    const d = mkdtempSync(join(tmpdir(), "cpkit-gl-"));
    execFileSync("git", ["init", "-q"], { cwd: d });
    execFileSync("git", ["remote", "add", "origin", "https://gitlab.example.test/team/shop.git"], { cwd: d });
    writeFileSync(join(d, "go.mod"), "module shop\n");
    const a = io();
    expect(await main(["kit", d], a.io)).toBe(0);
    expect(a.out.join("\n")).toContain("(GitLab)");
    expect(readFileSync(join(d, ".gitlab-ci.yml"), "utf8")).toContain('image: "golang:latest"');
    expect(existsSync(join(d, ".gitlab", "merge_request_templates", "Default.md"))).toBe(true);
    expect(existsSync(join(d, ".github"))).toBe(false);
    const b = io();
    expect(await main(["kit", d, "--host", "gitea"], b.io)).toBe(1);
    // --host 로 바꿀 수 있다
    const c = io();
    expect(await main(["kit", d, "--host", "github", "--dry-run"], c.io)).toBe(0);
    expect(c.out.join("\n")).toContain(".github/workflows/ci.yml");
  });

  it("Azure DevOps 저장소(origin 이 dev.azure.com)에는 azure-pipelines.yml·PR 틀을 넣는다", async () => {
    const d = mkdtempSync(join(tmpdir(), "cpkit-az-"));
    execFileSync("git", ["init", "-q"], { cwd: d });
    execFileSync("git", ["remote", "add", "origin", "https://contoso@dev.azure.com/contoso/Shop%20App/_git/shop"], { cwd: d });
    writeFileSync(join(d, "go.mod"), "module shop\n");
    const a = io();
    expect(await main(["kit", d], a.io)).toBe(0);
    expect(a.out.join("\n")).toContain("(Azure DevOps)");
    const yml = readFileSync(join(d, "azure-pipelines.yml"), "utf8");
    expect(yml).toContain("trigger: none");
    expect(yml).toContain("golang:latest");
    expect(existsSync(join(d, ".azuredevops", "pull_request_template.md"))).toBe(true);
    expect(existsSync(join(d, ".github"))).toBe(false);
  });

  it("Bitbucket 저장소(origin 이 bitbucket.org)에는 bitbucket-pipelines.yml 만 넣는다 (PR 틀은 파일이 없다)", async () => {
    const d = mkdtempSync(join(tmpdir(), "cpkit-bb-"));
    execFileSync("git", ["init", "-q"], { cwd: d });
    execFileSync("git", ["remote", "add", "origin", "git@bitbucket.org:acme/shop.git"], { cwd: d });
    writeFileSync(join(d, "go.mod"), "module shop\n");
    const a = io();
    expect(await main(["kit", d], a.io)).toBe(0);
    expect(a.out.join("\n")).toContain("(Bitbucket)");
    const yml = readFileSync(join(d, "bitbucket-pipelines.yml"), "utf8");
    expect(yml).toContain("  pull-requests:\n    '**':");
    expect(yml).toContain("golang:latest");
    expect(existsSync(join(d, ".github"))).toBe(false);
    expect(existsSync(join(d, ".azuredevops"))).toBe(false);
  });
});
