/**
 * cplane db: 고객 dev DB를 개인정보를 가린 사본으로 내 PC에 만든다. 데이터는 Control Plane 서버를 거치지 않는다.
 * 서버에는 마스킹 규칙을 받아 오고, 구조(스키마)만 올려 드리프트를 비교한다.
 */
import { createWriteStream, readFileSync } from "node:fs";
import { once } from "node:events";
import type { CpClient } from "@cp/agent";
import { ApiError } from "@cp/agent";
import { basename } from "node:path";
import { connect, dump, dumpToString, isLocalUrl, isSqliteUrl, type MaskRules, readSchema, restore, sqliteKey } from "@cp/agent/db";
import type { Io } from "./cli.js";

export const DB_FLAGS = ["from", "to", "out", "rules", "url", "project", "source", "label", "salt", "schema", "max-rows"];

export const DB_HELP = `DB 사본 (데이터는 서버를 거치지 않습니다):
  db dump --from URL --out FILE [--project KEY | --rules FILE]   개인정보를 가린 SQL 덤프 만들기
  db restore --to URL FILE [--clean] [--force]                     덤프를 사본 DB에 넣기 (기본: 이 PC의 DB만)
  db copy --from URL --to URL [--project KEY] [--clean]            덤프 + 복원을 한 번에 (사본 구조도 올림)
  db snapshot --url URL --project KEY [--source dev|copy]          DB 구조(데이터 없음)를 올려 드리프트 비교
  db drift --project KEY                                           dev DB 구조 변경과 사본들과의 차이
  공통: [--schema public] [--max-rows N(테이블마다)]
  URL 예: postgres://app:비밀번호@localhost:5433/app · mysql://app:비밀번호@localhost:3306/app  (주소는 화면·서버에 남기지 않습니다)
  MySQL·MariaDB: 사본은 옆 DB(<이름>__cp_restore)에 먼저 넣고 다 되면 옮깁니다 (사본 계정에 CREATE·DROP DATABASE 권한 필요)
  SQL Server: mssql://app:비밀번호@localhost:1433/app (sqlserver:// 도). 사본은 한 트랜잭션으로 넣어 실패하면 그대로. 이 PC 밖 서버의 자체 서명 인증서는 ?trustServerCertificate=true
  SQLite: sqlite:./dev.db · sqlite:C:/data/app.db 처럼 파일 경로 (Node 22.13 이상). 원본은 읽기 전용으로 엽니다
  CI에서는 --url/--from 대신 환경변수 DEV_DB_URL, --project 대신 CPLANE_PROJECT 를 쓸 수 있습니다`;

type Flags = Record<string, string | true>;
interface Ctx {
  io: Io;
  print: (human: string, data: unknown) => void;
  session: () => Promise<CpClient>;
}

const str = (f: Flags, k: string) => (typeof f[k] === "string" ? (f[k] as string) : undefined);
/** CI에서 비밀이 명령 줄에 드러나지 않도록 환경변수로도 받는다 */
const ENV_FALLBACK: Record<string, string> = { url: "DEV_DB_URL", from: "DEV_DB_URL", project: "CPLANE_PROJECT" };
let envNow: NodeJS.ProcessEnv = {};
const need = (f: Flags, k: string, example: string) => {
  const v = str(f, k) ?? (ENV_FALLBACK[k] ? envNow[ENV_FALLBACK[k]!] : undefined);
  if (!v) throw new ApiError(400, `--${k} 가 필요합니다. 예: ${example}`);
  return v;
};

/** 접속 주소에서 비밀번호를 뺀 이름 (화면·서버에는 이것만) */
export function safeLabel(url: string): string {
  // SQLite 는 파일 이름만 (폴더 경로에 PC 사용자 이름이 들어 있을 수 있다)
  if (isSqliteUrl(url)) return `sqlite:${basename(url.replace(/^sqlite:/i, "")) || "db"}`;
  try {
    const u = new URL(url);
    return `${u.hostname}${u.port ? `:${u.port}` : ""}${u.pathname}`;
  } catch {
    return "db";
  }
}

function guardTarget(url: string, flags: Flags) {
  if (!isLocalUrl(url) && flags.force !== true)
    throw new ApiError(400, `사본은 이 PC의 DB(localhost)에만 넣습니다: ${safeLabel(url)}. 다른 곳이 맞다면 --force`);
}

async function loadRules(flags: Flags, ctx: Ctx): Promise<{ rules: MaskRules; from: string }> {
  const file = str(flags, "rules");
  if (file) {
    const j = JSON.parse(readFileSync(file, "utf8")) as { rules?: MaskRules } | MaskRules;
    return { rules: ((j as { rules?: MaskRules }).rules ?? j) as MaskRules, from: file };
  }
  const project = str(flags, "project");
  if (!project) return { rules: {}, from: "기본 규칙(칸 이름으로 자동)" };
  const c = await ctx.session();
  const p = await c.findProject(project);
  return { rules: (await c.dbRules(p.id)).rules as MaskRules, from: `${p.key} 프로젝트 규칙` };
}

const dumpOpts = (flags: Flags, rules: MaskRules) => ({
  rules,
  schema: str(flags, "schema"),
  salt: str(flags, "salt"),
  maxRows: str(flags, "max-rows") ? Number(str(flags, "max-rows")) : undefined,
});

function summary(report: { tables: { name: string; rows: number; masked: { column: string; strategy: string }[] }[] }) {
  return report.tables
    .map((t) => `  ${t.name}: ${t.rows}행${t.masked.length ? ` · 가림 ${t.masked.map((m) => `${m.column}(${m.strategy})`).join(", ")}` : ""}`)
    .join("\n");
}

export async function dbCommand(args: string[], flags: Flags, ctx: Ctx): Promise<number> {
  envNow = ctx.io.env;
  if (flags.project === undefined && envNow.CPLANE_PROJECT) flags = { ...flags, project: envNow.CPLANE_PROJECT };
  const sub = args[0];
  switch (sub) {
    case "dump": {
      const from = need(flags, "from", "--from postgres://app:…@localhost:5433/app");
      const out = need(flags, "out", "--out dev-copy.sql");
      const { rules, from: rulesFrom } = await loadRules(flags, ctx);
      const db = await connect(from, { readOnly: true });
      try {
        const w = createWriteStream(out, { encoding: "utf8" });
        const it = dump(db, dumpOpts(flags, rules));
        let report;
        for (;;) {
          const n = await it.next();
          if (n.done) {
            report = n.value;
            break;
          }
          if (!w.write(n.value)) await once(w, "drain");
        }
        w.end();
        await once(w, "finish");
        ctx.print(`마스킹 덤프를 만들었습니다: ${out} (${safeLabel(from)}, 규칙: ${rulesFrom})\n${summary(report)}`, { out, tables: report.tables });
      } finally {
        await db.close();
      }
      return 0;
    }

    case "restore": {
      const to = need(flags, "to", "--to postgres://app:…@localhost:5434/app");
      const file = args[1];
      if (!file) throw new ApiError(400, "덤프 파일이 필요합니다: cplane db restore --to URL dev-copy.sql");
      guardTarget(to, flags);
      const db = await connect(to);
      try {
        const r = await restore(db, readFileSync(file, "utf8"), { clean: flags.clean === true, schema: str(flags, "schema") });
        ctx.print(`사본 DB(${safeLabel(to)})에 넣었습니다 (문장 ${r.statements}개)`, r);
      } catch (e) {
        throw new ApiError(1, `복원하지 못했습니다 (사본은 그대로입니다): ${(e as Error).message}${flags.clean !== true ? "\n  → 이미 테이블이 있다면 --clean 으로 비우고 넣으세요" : ""}`);
      } finally {
        await db.close();
      }
      return 0;
    }

    case "copy": {
      const from = need(flags, "from", "--from postgres://…@localhost:5433/app");
      const to = need(flags, "to", "--to postgres://…@localhost:5434/app");
      guardTarget(to, flags);
      const same = isSqliteUrl(from) && isSqliteUrl(to) ? sqliteKey(from) === sqliteKey(to) : safeLabel(from) === safeLabel(to);
      if (same) throw new ApiError(400, "원본과 사본이 같은 DB입니다");
      const { rules, from: rulesFrom } = await loadRules(flags, ctx);
      const src = await connect(from, { readOnly: true });
      let text: string, report;
      try {
        ({ text, report } = await dumpToString(src, dumpOpts(flags, rules)));
      } finally {
        await src.close();
      }
      const dst = await connect(to);
      try {
        await restore(dst, text, { clean: flags.clean === true, schema: str(flags, "schema") });
        const lines = [`사본을 만들었습니다: ${safeLabel(from)} → ${safeLabel(to)} (규칙: ${rulesFrom})`, summary(report)];
        const project = str(flags, "project");
        if (project) {
          const c = await ctx.session();
          const p = await c.findProject(project);
          await c.uploadSnapshot(p.id, { source: "copy", label: str(flags, "label") ?? safeLabel(to), snapshot: await readSchema(dst, str(flags, "schema")) });
          lines.push(`사본 구조를 ${p.key}에 올렸습니다 (드리프트 비교용, 데이터 없음)`);
        }
        ctx.print(lines.join("\n"), { tables: report.tables });
      } catch (e) {
        if (e instanceof ApiError) throw e;
        throw new ApiError(1, `복원하지 못했습니다 (사본은 그대로입니다): ${(e as Error).message}${flags.clean !== true ? "\n  → 이미 테이블이 있다면 --clean 으로 비우고 넣으세요" : ""}`);
      } finally {
        await dst.close();
      }
      return 0;
    }

    case "snapshot": {
      const url = need(flags, "url", "--url postgres://…@localhost:5434/app");
      const project = need(flags, "project", "--project PRJ");
      const source = (str(flags, "source") ?? "copy") as "dev" | "copy";
      if (source !== "dev" && source !== "copy") throw new ApiError(400, "--source 는 dev 또는 copy 입니다");
      const db = await connect(url, { readOnly: true });
      let snapshot;
      try {
        snapshot = await readSchema(db, str(flags, "schema"));
      } finally {
        await db.close();
      }
      const c = await ctx.session();
      const p = await c.findProject(project);
      const r = await c.uploadSnapshot(p.id, { source, label: str(flags, "label") ?? safeLabel(url), snapshot });
      ctx.print(
        r.unchanged ? `구조가 지난번과 같습니다 (테이블 ${snapshot.tables.length}개)` : `${source === "dev" ? "dev DB" : "사본"} 구조를 올렸습니다 (테이블 ${snapshot.tables.length}개, 데이터 없음)`,
        { ...r, tables: snapshot.tables.length },
      );
      return 0;
    }

    case "drift": {
      const c = await ctx.session();
      const p = await c.findProject(need(flags, "project", "--project PRJ"));
      const d = await c.dbDrift(p.id);
      const lines: string[] = [];
      if (!d.dev) lines.push("아직 올라온 dev DB 구조가 없습니다 (팀장: cplane db snapshot --source dev)");
      else {
        lines.push(`dev DB: ${d.dev.label || "dev"} · 테이블 ${d.dev.tables}개 · ${new Date(d.dev.createdAt).toLocaleString()}`);
        if (d.devChanges?.changes.length) lines.push("  지난번보다 바뀐 점:", ...d.devChanges.changes.map((x) => `    ${x.text}`));
      }
      for (const cp of d.copies) {
        lines.push(`${cp.mine ? "내 사본" : `${cp.user}의 사본`} (${cp.label}): ${cp.changes.length ? `dev와 ${cp.changes.length}곳 다름` : "dev와 같음"}`);
        lines.push(...cp.changes.map((x) => `    ${x.text}`));
      }
      if (d.copies.some((x) => x.mine && x.changes.length)) lines.push("→ cplane db copy --from <dev> --to <사본> --clean 으로 다시 맞출 수 있습니다");
      ctx.print(lines.join("\n"), d);
      return 0;
    }

    default:
      throw new ApiError(400, `db 다음에 dump·restore·copy·snapshot·drift 중 하나가 필요합니다\n\n${DB_HELP}`);
  }
}
