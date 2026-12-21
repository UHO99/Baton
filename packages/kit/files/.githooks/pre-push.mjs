// push 전 검사 (Control Plane 키트)
// 1) 보호 브랜치로 push 막기  2) 코드가 바뀌었으면 검사·린트(동시에) → 시험(혼자)
// 설정: .claude/kit.json 의 protectedBranches · checkCommand · lintCommand · testCommand
//       parts: [{ dir, checkCommand, lintCommand, testCommand }] - 그 폴더가 바뀌었을 때만 그 폴더에서 돈다
// 급할 때: SKIP_VERIFY=1 git push (검사만 건너뜀. 보호 브랜치 막기는 그대로) - --no-verify 보다 이쪽을 씁니다.
import { spawn, spawnSync } from "node:child_process";
import { existsSync, readFileSync } from "node:fs";
import { join } from "node:path";

const root = spawnSync("git", ["rev-parse", "--show-toplevel"], { encoding: "utf8" }).stdout.trim() || process.cwd();
let cfg = {};
try {
  cfg = JSON.parse(readFileSync(join(root, ".claude", "kit.json"), "utf8"));
} catch {
  /* 설정이 없으면 기본값 */
}
const PROTECTED = cfg.protectedBranches ?? ["main", "master"];
const ZERO = /^0+$/;
const lines = readFileSync(0, "utf8").split(/\r?\n/).filter(Boolean);

const git = (...a) => spawnSync("git", a, { cwd: root, encoding: "utf8" }).stdout.trim();
const ranges = [];
for (const l of lines) {
  const [, localSha, remoteRef, remoteSha] = l.split(" ");
  const branch = remoteRef.replace(/^refs\/heads\//, "");
  if (PROTECTED.includes(branch)) {
    console.error(`✋ ${branch} 로 바로 push 하지 않습니다. 작업 브랜치(feat/…)를 만들어 PR 로 올리세요.`);
    process.exit(1);
  }
  if (ZERO.test(localSha)) continue; // 브랜치 지우기
  if (!ZERO.test(remoteSha)) ranges.push(`${remoteSha}..${localSha}`);
  else {
    // 새 브랜치: 기본 브랜치와 갈라진 곳부터
    const base = PROTECTED.map((b) => git("merge-base", `origin/${b}`, localSha)).find(Boolean);
    ranges.push(base ? `${base}..${localSha}` : localSha);
  }
}
if (!ranges.length) process.exit(0);
if (process.env.SKIP_VERIFY === "1") {
  console.error("SKIP_VERIFY=1: 검사를 건너뜁니다 (보호 브랜치 막기는 했습니다).");
  process.exit(0);
}
const changed = [...new Set(ranges.flatMap((r) => git("diff", "--name-only", r).split(/\r?\n/)).filter(Boolean))];
const parts = (Array.isArray(cfg.parts) ? cfg.parts : []).filter((p) => p && typeof p.dir === "string" && p.dir);
const inside = (f, dir) => f === dir || f.startsWith(`${dir.replace(/\/+$/, "")}/`);
const CODE = new RegExp(`\\.(${(cfg.codeExtensions ?? ["ts", "tsx", "js", "jsx", "mjs", "cjs", "json", "yml", "yaml", "py", "go", "rs", "java", "kt", "kts", "gradle", "cs", "fs", "csproj", "rb", "erb", "php", "c", "cc", "cpp", "cxx", "h", "hpp", "cmake", "dart", "swift", "tf", "tfvars", "hcl"]).join("|")})$`);
if (!changed.some((f) => CODE.test(f) && !f.startsWith("docs/"))) {
  console.error("문서만 바뀌어 검사를 건너뜁니다.");
  process.exit(0);
}

/** Windows 의 cmd 는 ./mvnw·vendor/bin/phpunit 같은 경로를 못 읽는다: .\mvnw·vendor\bin\phpunit 로 바꾼다 (.cmd·.bat 를 찾는다) */
const forShell = (cmd) => (process.platform === "win32" ? cmd.replace(/(^|&&\s*|\|\|\s*|;\s*)((?:\.\/|vendor\/bin\/)\S*)/g, (_, p, t) => p + t.replace(/^\.\//, ".\\").replace(/\//g, "\\")) : cmd);
const runP = (name, cmd, dir = "") =>
  new Promise((ok) => {
    if (!cmd) return ok({ name, code: 0, out: "" });
    let out = "";
    const p = spawn(forShell(cmd), { cwd: dir ? join(root, dir) : root, shell: true });
    p.stdout.on("data", (d) => (out += d));
    p.stderr.on("data", (d) => (out += d));
    p.on("close", (code) => ok({ name, code: code ?? 1, out }));
    p.on("error", (e) => ok({ name, code: 127, out: String(e) }));
  });
const report = (rs) => {
  const bad = rs.filter((r) => r.code !== 0);
  for (const r of bad) console.error(`\n✗ ${r.name} 실패\n${r.out.split(/\r?\n/).slice(-40).join("\n")}`);
  if (bad.length) {
    console.error("\npush 를 멈췄습니다. 고친 뒤 다시 push 하세요.");
    process.exit(1);
  }
};
// 검사할 곳: 루트(폴더별 검사 밖의 코드가 바뀌었을 때), 그리고 바뀐 파일이 있는 폴더
const code = changed.filter((f) => CODE.test(f) && !f.startsWith("docs/"));
const units = [
  ...(parts.length && code.every((f) => parts.some((p) => inside(f, p.dir))) ? [] : [{ label: "", dir: "", ...cfg }]),
  ...parts.filter((p) => changed.some((f) => inside(f, p.dir))).map((p) => ({ label: `${p.dir} `, ...p })),
];
console.error(`push 전 검사: 타입·린트 …${parts.length ? ` (${units.map((u) => u.dir || "루트").join(", ")})` : ""}`);
report(await Promise.all(units.flatMap((u) => [runP(`${u.label}타입 검사`, u.checkCommand, u.dir), runP(`${u.label}린트`, u.lintCommand, u.dir)])));
// 시험은 하나씩 돌린다 (같이 돌리면 CPU 경쟁으로 시간 초과가 거짓으로 난다)
for (const u of units.filter((x) => x.testCommand)) {
  console.error(`push 전 검사: ${u.label}시험 …`);
  report([await runP(`${u.label}시험`, u.testCommand, u.dir)]);
}
console.error("✓ push 전 검사 통과");
if (!existsSync(join(root, ".claude", "kit.json"))) console.error("(.claude/kit.json 이 없어 기본값으로 검사했습니다)");
