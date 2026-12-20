/**
 * 데모 전용: 가짜 GitHub에서 수락된(= Git Data API로 만든) 커밋을 로컬 git 저장소에도 커밋·푸시하고,
 * 가짜 GitHub의 브랜치를 그 git 커밋으로 맞춘다. 실제 GitHub에서는 필요 없다.
 */
import { execFileSync } from "node:child_process";
import { mkdirSync, rmdirSync, rmSync, statSync, writeFileSync } from "node:fs";
import { dirname, join } from "node:path";

export async function mirrorAccepted(opts) {
  // 데모 서버의 자동 반영과 검토 스크립트가 동시에 돌 수 있어, 한 번에 하나씩만
  const lock = `${opts.author}.mirror.lock`;
  for (let i = 0; ; i++) {
    try { mkdirSync(lock); break; } catch (e) {
      if (e.code !== "EEXIST") throw e;
      try { if (Date.now() - statSync(lock).mtimeMs > 60_000) rmdirSync(lock); } catch {}
      if (i > 400) throw new Error("반영 잠금을 얻지 못했습니다");
      await new Promise((r) => setTimeout(r, 100));
    }
  }
  try { return await mirrorOnce(opts); } finally { try { rmdirSync(lock); } catch {} }
}

async function mirrorOnce({ GH, author, fullName = "demo-org/shop", log = console.log, branches = null }) {
  const git = (...a) => execFileSync("git", ["-c", "user.name=demo", "-c", "user.email=demo@example.com", ...a], { cwd: author, encoding: "utf8" }).trim();
  const st = await (await fetch(`${GH}/_mock/state`)).json();
  const done = [];
  for (const [branch, sha] of Object.entries(st.refs[fullName] ?? {})) {
    if (!branch.startsWith("draft/") || !st.commits[sha] || (branches && !branches.includes(branch))) continue;
    // git 저장소에 없는 브랜치(가짜 GitHub에만 만든 것)나, 이미 같은 커밋이면 건너뛴다
    const remote = git("ls-remote", "origin", `refs/heads/${branch}`).split(/\s+/)[0];
    if (!remote || remote === sha) continue;
    const c = st.commits[sha];
    const files = Object.fromEntries(Object.entries(st.trees[c.tree]).map(([p, b]) => [p, Buffer.from(st.blobs[b], "base64").toString("utf8")]));
    git("fetch", "-q", "origin", branch);
    git("checkout", "-q", "-B", branch, "FETCH_HEAD");
    for (const f of git("ls-files").split("\n").filter(Boolean)) if (!(f in files)) rmSync(join(author, f));
    for (const [f, text] of Object.entries(files)) { mkdirSync(dirname(join(author, f)), { recursive: true }); writeFileSync(join(author, f), text); }
    git("add", "-A");
    git("commit", "-q", "--allow-empty", "-m", c.message);
    git("push", "-q", "origin", `HEAD:refs/heads/${branch}`);
    const head = git("rev-parse", "HEAD");
    await fetch(`${GH}/_mock/commit`, {
      method: "POST",
      headers: { "content-type": "application/json" },
      body: JSON.stringify({ fullName, sha: head, files, branch }),
    });
    log(`[데모] ${branch}: 수락된 제출을 git 저장소에 반영 (${head.slice(0, 7)})`);
    done.push({ branch, head });
  }
  return done;
}
