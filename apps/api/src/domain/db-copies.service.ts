/**
 * DB 사본 (8단계): 마스킹 규칙과 스키마 스냅샷·드리프트.
 *
 * 실데이터는 SaaS를 거치지 않는다. 덤프·마스킹·복원은 고객 쪽(개발자 PC의 cplane, 고객 저장소의 GitHub Actions)에서 하고,
 * 여기에는 마스킹 규칙과 "구조만" 담긴 스냅샷이 온다. 스냅샷 형식을 엄격히 검사해 데이터 행이 섞여 들어올 틈을 막는다.
 */
import { createHash } from "node:crypto";
import { and, desc, eq } from "drizzle-orm";
import { type Change, describeChange, diffSchemas, isStrategy, type SchemaSnapshot } from "@cp/agent/db";
import { can } from "@cp/shared";
import { z } from "zod";
import type { Db } from "../db/client.js";
import { dbSettings, schemaSnapshots, submissions, tickets, users } from "../db/schema.js";
import { isMigration, previewMigrations, PreviewError } from "./schema-preview.js";
import { type Actor, require } from "./access.js";
import { assertId, forbidden, invalid, notFound } from "./errors.js";

const name = z.string().min(1).max(128);
/** 형: SQLite 는 형 없는 칸이 있어 빈 글을 받는다 */
const Column = z.object({ name, type: z.string().max(200), nullable: z.boolean(), default: z.string().max(500).nullable() }).strict();
const Table = z
  .object({
    name,
    columns: z.array(Column).max(500),
    primaryKey: z.array(name).max(32),
    uniques: z.array(z.object({ name, columns: z.array(name).max(32) }).strict()).max(100),
    foreignKeys: z
      .array(z.object({ name, columns: z.array(name).max(32), refTable: name, refColumns: z.array(name).max(32), onDelete: z.string().max(20) }).strict())
      .max(100),
    indexes: z.array(z.object({ name, def: z.string().max(2000) }).strict()).max(200),
  })
  .strict();
/** 스냅샷 형식. 정의 밖의 필드(예: rows)는 거절한다 */
export const Snapshot = z
  .object({
    version: z.literal(1),
    dialect: z.enum(["postgres", "mysql", "sqlite", "mssql"]).optional(),
    schema: name,
    enums: z.array(z.object({ name, values: z.array(z.string().max(200)).max(500) }).strict()).max(200),
    sequences: z.array(z.object({ name, ownedBy: z.string().max(260).nullable() }).strict()).max(1000),
    tables: z.array(Table).max(1000),
  })
  .strict();

export const UploadSnapshot = z.object({
  source: z.enum(["dev", "copy"]),
  label: z.string().trim().max(80).default(""),
  snapshot: Snapshot,
});

const RULE_KEY = /^(\*|[^.\s]{1,128})\.(\*|[^.\s]{1,128})$/;
export const MaskRules = z
  .record(z.string(), z.string().max(300).refine(isStrategy, "전략은 keep·email·phone·name·hash·null·redact·auto·fixed:<값> 중 하나입니다"))
  .superRefine((r, ctx) => {
    const keys = Object.keys(r);
    if (keys.length > 500) ctx.addIssue({ code: "custom", message: "규칙은 500개까지입니다" });
    const bad = keys.find((k) => !RULE_KEY.test(k));
    if (bad !== undefined) ctx.addIssue({ code: "custom", path: [bad], message: "규칙 대상은 \"테이블.칸\" 또는 \"*.칸\" 형식입니다" });
  });

/** 정렬된 JSON의 해시 (같은 구조면 같은 값) */
function hashOf(s: SchemaSnapshot): string {
  const sorted = {
    ...s,
    tables: [...s.tables].sort((a, b) => a.name.localeCompare(b.name)),
    enums: [...s.enums].sort((a, b) => a.name.localeCompare(b.name)),
    sequences: [...s.sequences].sort((a, b) => a.name.localeCompare(b.name)),
  };
  return createHash("sha256").update(JSON.stringify(sorted)).digest("hex");
}

const meta = (r: typeof schemaSnapshots.$inferSelect, login: string | null) => ({
  id: r.id,
  source: r.source,
  label: r.label,
  user: login,
  createdAt: r.createdAt,
  tables: (r.snapshot as SchemaSnapshot).tables.length,
});

export class DbCopiesService {
  constructor(private readonly db: Db) {}

  async rules(actor: Actor) {
    require(actor, "db.snapshot");
    const [row] = await this.db.select().from(dbSettings).where(eq(dbSettings.projectId, actor.projectId));
    return { rules: row?.maskRules ?? {}, updatedAt: row?.updatedAt ?? null };
  }

  async setRules(actor: Actor, rules: Record<string, string>) {
    require(actor, "db.rules.manage");
    const now = new Date();
    await this.db
      .insert(dbSettings)
      .values({ projectId: actor.projectId, orgId: actor.orgId, maskRules: rules, updatedBy: actor.userId, updatedAt: now })
      .onConflictDoUpdate({ target: dbSettings.projectId, set: { maskRules: rules, updatedBy: actor.userId, updatedAt: now } });
    return { rules, updatedAt: now };
  }

  /** 스냅샷 올리기. 팀 dev DB 구조는 팀장만, 내 사본은 개발자도. 직전 것과 같으면 새로 쌓지 않는다 */
  async upload(actor: Actor, input: z.infer<typeof UploadSnapshot>) {
    if (input.source === "dev" && !can(actor.role, "db.rules.manage")) throw forbidden("팀 dev DB 구조는 팀장만 올릴 수 있습니다 (내 사본은 source=copy)");
    require(actor, "db.snapshot");
    if (JSON.stringify(input.snapshot).length > 2_000_000) throw invalid("스냅샷이 너무 큽니다 (2MB까지)");
    const snapshot = input.snapshot as SchemaSnapshot;
    const hash = hashOf(snapshot);
    const where =
      input.source === "dev"
        ? and(eq(schemaSnapshots.projectId, actor.projectId), eq(schemaSnapshots.source, "dev"))
        : and(eq(schemaSnapshots.projectId, actor.projectId), eq(schemaSnapshots.source, "copy"), eq(schemaSnapshots.userId, actor.userId));
    const [last] = await this.db.select().from(schemaSnapshots).where(where).orderBy(desc(schemaSnapshots.createdAt)).limit(1);
    if (last && last.hash === hash && last.label === input.label) return { id: last.id, unchanged: true };
    const [row] = await this.db
      .insert(schemaSnapshots)
      .values({ orgId: actor.orgId, projectId: actor.projectId, source: input.source, userId: actor.userId, label: input.label, hash, snapshot })
      .returning({ id: schemaSnapshots.id });
    return { id: row!.id, unchanged: false };
  }

  private async latest(projectId: string, source: "dev" | "copy", skip = 0) {
    const rows = await this.db
      .select({ s: schemaSnapshots, login: users.githubLogin })
      .from(schemaSnapshots)
      .leftJoin(users, eq(users.id, schemaSnapshots.userId))
      .where(and(eq(schemaSnapshots.projectId, projectId), eq(schemaSnapshots.source, source)))
      .orderBy(desc(schemaSnapshots.createdAt))
      .limit(skip + 1)
      .offset(0);
    return rows[skip] ?? null;
  }

  /** 스냅샷 이력 (ERD 버전 비교용). 구조만 들어 있어 ERD를 볼 수 있는 사람은 모두 본다 */
  async list(actor: Actor, source?: "dev" | "copy") {
    require(actor, "erd.view");
    const rows = await this.db
      .select({ s: schemaSnapshots, login: users.githubLogin })
      .from(schemaSnapshots)
      .leftJoin(users, eq(users.id, schemaSnapshots.userId))
      .where(source ? and(eq(schemaSnapshots.projectId, actor.projectId), eq(schemaSnapshots.source, source)) : eq(schemaSnapshots.projectId, actor.projectId))
      .orderBy(desc(schemaSnapshots.createdAt))
      .limit(100);
    return rows.map((r) => meta(r.s, r.login));
  }

  async get(actor: Actor, id: string) {
    require(actor, "erd.view");
    assertId(id, "스냅샷");
    const [r] = await this.db
      .select({ s: schemaSnapshots, login: users.githubLogin })
      .from(schemaSnapshots)
      .leftJoin(users, eq(users.id, schemaSnapshots.userId))
      .where(and(eq(schemaSnapshots.id, id), eq(schemaSnapshots.projectId, actor.projectId)));
    if (!r) throw notFound("스냅샷이 없습니다");
    return { ...meta(r.s, r.login), snapshot: r.s.snapshot as SchemaSnapshot };
  }

  private previewCache = new Map<string, object>();

  /**
   * 제출이 바꾸는 스키마: 최신 dev 구조에 제출의 마이그레이션 SQL을 (내장 DB에서) 실행해 본 결과.
   * 마이그레이션이 없으면 hasMigrations=false. 실행이 실패하면 error에 어느 파일인지 담는다.
   */
  async submissionPreview(actor: Actor, submissionId: string) {
    require(actor, "erd.view");
    assertId(submissionId, "제출");
    const [s] = await this.db
      .select({ id: submissions.id, number: submissions.number, files: submissions.files, ticketKey: tickets.key, ticketId: tickets.id })
      .from(submissions)
      .innerJoin(tickets, eq(tickets.id, submissions.ticketId))
      .where(and(eq(submissions.id, submissionId), eq(submissions.projectId, actor.projectId)));
    if (!s) throw notFound("제출이 없습니다");
    const head = { submissionId: s.id, number: s.number, ticket: { id: s.ticketId, key: s.ticketKey } };
    const migs = s.files.filter((f) => isMigration(f.path));
    if (!migs.length) return { ...head, hasMigrations: false as const };
    const dev = await this.latest(actor.projectId, "dev");
    if (!dev) return { ...head, hasMigrations: true as const, base: null, error: "비교할 dev DB 구조가 없습니다 (팀장이 cplane db snapshot --source dev 로 올리면 볼 수 있습니다)" };
    const key = `${s.id}:${dev.s.id}`;
    const cached = this.previewCache.get(key);
    if (cached) return cached;
    const base = dev.s.snapshot as SchemaSnapshot;
    let out;
    try {
      const r = await previewMigrations(base, s.files);
      const changes = diffSchemas(base, r.after).map((c) => ({ ...c, text: describeChange(c) }));
      out = { ...head, hasMigrations: true as const, base: meta(dev.s, dev.login), files: r.files, after: r.after, changes, error: null };
    } catch (e) {
      if (!(e instanceof PreviewError)) throw e;
      out = { ...head, hasMigrations: true as const, base: meta(dev.s, dev.login), files: migs.map((f) => ({ path: f.path, action: f.action, partial: f.action === "modify" })), error: e.message };
    }
    if (this.previewCache.size > 50) this.previewCache.delete(this.previewCache.keys().next().value!);
    this.previewCache.set(key, out);
    return out;
  }

  /** 최신 dev 구조 (9단계 ERD가 쓴다). 기획자도 볼 수 있다 */
  async schema(actor: Actor) {
    require(actor, "erd.view");
    const d = await this.latest(actor.projectId, "dev");
    if (!d) throw notFound("아직 올라온 dev DB 구조가 없습니다");
    return { ...meta(d.s, d.login), snapshot: d.s.snapshot as SchemaSnapshot };
  }

  /**
   * 드리프트: (1) dev DB가 지난번과 달라진 점, (2) 각 사람의 사본이 지금 dev와 다른 점.
   * 사본은 사람마다 가장 최근 것만 본다.
   */
  async drift(actor: Actor) {
    require(actor, "erd.view");
    const dev = await this.latest(actor.projectId, "dev");
    const prev = await this.latest(actor.projectId, "dev", 1);
    const copies = await this.db
      .select({ s: schemaSnapshots, login: users.githubLogin })
      .from(schemaSnapshots)
      .leftJoin(users, eq(users.id, schemaSnapshots.userId))
      .where(and(eq(schemaSnapshots.projectId, actor.projectId), eq(schemaSnapshots.source, "copy")))
      .orderBy(desc(schemaSnapshots.createdAt))
      .limit(500);
    const seen = new Set<string>();
    const latestCopies = copies.filter((c) => {
      const k = c.s.userId ?? "";
      if (seen.has(k)) return false;
      seen.add(k);
      return true;
    });
    const view = (changes: Change[]) => changes.map((c) => ({ ...c, text: describeChange(c) }));
    const devSnap = dev?.s.snapshot as SchemaSnapshot | undefined;
    return {
      dev: dev ? meta(dev.s, dev.login) : null,
      devChanges: dev && prev ? { since: meta(prev.s, prev.login), changes: view(diffSchemas(prev.s.snapshot as SchemaSnapshot, devSnap!)) } : null,
      copies: latestCopies.map((c) => ({
        ...meta(c.s, c.login),
        mine: c.s.userId === actor.userId,
        // 사본 → dev로 가려면 무엇이 바뀌어야 하나 (added = dev에는 있고 사본에는 없음)
        changes: devSnap ? view(diffSchemas(c.s.snapshot as SchemaSnapshot, devSnap)) : [],
      })),
    };
  }
}
