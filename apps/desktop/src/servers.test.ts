import { execFileSync } from "node:child_process";
import { mkdtempSync, rmSync } from "node:fs";
import { createServer, type Server } from "node:net";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { afterAll, describe, expect, it } from "vitest";
import { diagnose, isFree, launchServers, repairDb, StartFailed } from "./servers";

const ROOT = join(__dirname, "..", "..", "..");
const NODE = { path: process.execPath, env: {} };
/** 시험에서는 외부 서비스(smee 중계)를 부르지 않는다 */
const OFFLINE = { relay: false, env: { CP_RELAY_URL: "", WEBHOOK_PROXY_URL: "" } };
const tmp = mkdtempSync(join(tmpdir(), "cp-servers-"));
afterAll(() => rmSync(tmp, { recursive: true, force: true }));

describe("서버 출력으로 원인 고르기", () => {
  it("마이그레이션·포트·패키지 없음을 구분한다", () => {
    expect(diagnose("...\n[CP_DB_MIGRATION_FAILED] code=42P07 relation \"spec_notion_pages\" already exists\n").kind).toBe("migration");
    expect(diagnose("Error: listen EADDRINUSE: address already in use 0.0.0.0:4310").kind).toBe("port");
    expect(diagnose("Error [ERR_MODULE_NOT_FOUND]: Cannot find package 'x'").kind).toBe("missing");
    expect(diagnose("뭔가 이상함\n끝").message).toContain("끝");
  });
});

describe("앱이 서버를 직접 켠다 (실제 API·웹)", () => {
  const prefer = { api: 4391, web: 5191 };
  const pgliteDir = join(tmp, "pg");
  let blocker: Server;

  it("기본 포트가 잡혀 있으면 빈 포트로 켜고 알려 주며, 끄면 다 꺼진다", async () => {
    blocker = createServer().listen(prefer.web, "0.0.0.0");
    await new Promise((r) => blocker.once("listening", r));
    const s = await launchServers({ root: ROOT, prefer, reuse: [], pgliteDir, logDir: tmp, node: NODE, ...OFFLINE, timeoutMs: 150_000 });
    try {
      expect(s.ports.api).toBe(prefer.api);
      expect(s.ports.web).not.toBe(prefer.web);
      expect(s.notes.join(" ")).toContain(`${prefer.web} 대신`);
      const health = await (await fetch(`http://localhost:${s.ports.api}/health`)).json();
      expect(health).toMatchObject({ ok: true });
      // 바뀐 웹 주소에서 오는 요청을 API 가 받아 준다 (CORS)
      const pre = await fetch(`http://localhost:${s.ports.api}/health`, { headers: { origin: `http://localhost:${s.ports.web}` } });
      expect(pre.headers.get("access-control-allow-origin")).toBe(`http://localhost:${s.ports.web}`);
    } finally {
      s.stop();
      blocker.close();
    }
    await new Promise((r) => setTimeout(r, 1000));
    expect(await isFree(s.ports.api)).toBe(true);
    expect(await isFree(s.ports.web)).toBe(true);
  }, 200_000);

  it("내장 DB 마이그레이션이 꼬이면 원인을 알려 주고, 고치기 → 다시 켜면 뜬다", async () => {
    // 마지막 마이그레이션 기록을 '예전에 만든 판'처럼 바꿔 둔다 (표는 이미 있다)
    execFileSync(
      process.execPath,
      [
        "--input-type=module",
        "-e",
        `import { PGlite } from "@electric-sql/pglite";
         const db = new PGlite(process.argv[1]);
         await db.query("update drizzle.__drizzle_migrations set created_at = created_at - 1, hash = 'old' where id = (select id from drizzle.__drizzle_migrations order by created_at desc limit 1)");
         await db.close();`,
        pgliteDir,
      ],
      { cwd: join(ROOT, "apps", "api") },
    );
    const err = await launchServers({ root: ROOT, prefer, reuse: [], pgliteDir, logDir: tmp, node: NODE, ...OFFLINE, timeoutMs: 150_000 }).catch((e) => e);
    expect(err).toBeInstanceOf(StartFailed);
    expect((err as StartFailed).diagnosis.kind).toBe("migration");
    expect(await isFree(prefer.web)).toBe(true); // 실패하면 웹 서버도 끈다

    const r = repairDb({ root: ROOT, pgliteDir, node: NODE });
    expect(r.ok).toBe(true);
    expect(r.backup).toContain("pg-backup-");
    const s = await launchServers({ root: ROOT, prefer, reuse: [], pgliteDir, logDir: tmp, node: NODE, ...OFFLINE, timeoutMs: 150_000 });
    s.stop();
    expect(s.ports.api).toBe(prefer.api);
  }, 400_000);
});
