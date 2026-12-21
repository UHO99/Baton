/**
 * 6단계 제출 흐름.
 * 기획자(티켓 담당자) → 작업 폴더의 변경을 제출 → 개발자·팀장이 diff를 보고 수락/반려 → 수락하면 draft 브랜치에 커밋.
 *
 * 핵심 원칙: 리뷰어가 보는 diff는 서버가 만든다. GitHub의 원본(baseSha)과 제출된 실제 파일 내용을 비교한다.
 * 기획자 PC가 보낸 패치를 그대로 보여 주면, 보여 준 것과 커밋될 것이 달라질 수 있기 때문이다.
 */
import { and, asc, desc, eq, sql } from "drizzle-orm";
import { createTwoFilesPatch, structuredPatch } from "diff";
import type { Db } from "../db/client.js";
import { azureLinks, bitbucketLinks, gitlabLinks, repoLinks, submissionFiles, submissions, ticketEvents, tickets, users } from "../db/schema.js";
import type { GithubAppClient } from "../github/app-client.js";
import { HostError } from "../repo/errors.js";
import { hostFor, hostMessage, type Tree } from "../repo/host.js";
import { type Actor, require } from "./access.js";
import { assertId, conflict, forbidden, invalid, notFound } from "./errors.js";

/** 제출 한도. lockfile(pnpm-lock.yaml 등)이 수 MB 라 파일 하나 5MB, 한 번에 20MB·500개까지 (요청 본문 한도 BODY_LIMIT 와 맞춘다) */
export const LIMITS = { files: 500, fileBytes: 5 << 20, totalBytes: 20 << 20, message: 500, path: 300 };

export interface SubmitInput {
  baseSha: string;
  message: string;
  /** mode: git 파일 모드. 없으면 고친 파일은 원본 모드, 새 파일은 100644 */
  changes: { path: string; action: "add" | "modify" | "delete"; contentBase64?: string | null; mode?: FileMode }[];
}

/** 저장소 안의 상대 경로만 받는다. (.git, 절대 경로, 상위 폴더, 역슬래시 차단) */
export function checkPath(path: string): string | null {
  if (!path || path.length > LIMITS.path) return "경로가 비었거나 너무 깁니다";
  if (path.startsWith("/") || path.includes("\\") || /^[A-Za-z]:/.test(path)) return "저장소 안의 상대 경로여야 합니다";
  const parts = path.split("/");
  if (parts.some((p) => p === "" || p === "." || p === "..")) return "경로에 빈 이름이나 . / .. 을 쓸 수 없습니다";
  if (parts.some((p) => p.toLowerCase() === ".git")) return ".git 폴더는 제출할 수 없습니다";
  if (/[\u0000-\u001f]/.test(path)) return "경로에 제어 문자를 쓸 수 없습니다";
  return null;
}

const isBinary = (b: Buffer) => b.subarray(0, 8000).includes(0);

export type FileMode = "100644" | "100755" | "120000";
/** Git LFS 포인터 파일. 실제 내용 없이 포인터만 커밋되면 GitHub 에서 파일이 깨진다 */
const LFS_POINTER = Buffer.from("version https://git-lfs.github.com/spec/v1");

export class SubmissionsService {
  constructor(
    private readonly db: Db,
    private readonly gh: GithubAppClient | null,
  ) {}

  private async ticketAndLink(actor: Actor, ticketId: string) {
    assertId(ticketId, "티켓");
    const [t] = await this.db
      .select()
      .from(tickets)
      .where(and(eq(tickets.id, ticketId), eq(tickets.projectId, actor.projectId)));
    if (!t) throw notFound("티켓이 없습니다");
    const link = await hostFor(this.db, this.gh, actor.projectId);
    if (!link) throw notFound("이 프로젝트에 연결된 저장소가 없습니다");
    return { t, link };
  }

  /** 목록 보기는 저장소 서버를 부르지 않는다 (연결만 확인) */
  private async ticketLinked(actor: Actor, ticketId: string) {
    assertId(ticketId, "티켓");
    const [t] = await this.db
      .select({ id: tickets.id })
      .from(tickets)
      .where(and(eq(tickets.id, ticketId), eq(tickets.projectId, actor.projectId)));
    if (!t) throw notFound("티켓이 없습니다");
    const [gh] = await this.db.select({ p: repoLinks.projectId }).from(repoLinks).where(eq(repoLinks.projectId, actor.projectId));
    const [gl] = gh ? [gh] : await this.db.select({ p: gitlabLinks.projectId }).from(gitlabLinks).where(eq(gitlabLinks.projectId, actor.projectId));
    const [az] = gl ? [gl] : await this.db.select({ p: azureLinks.projectId }).from(azureLinks).where(eq(azureLinks.projectId, actor.projectId));
    const [bb] = az ? [az] : await this.db.select({ p: bitbucketLinks.projectId }).from(bitbucketLinks).where(eq(bitbucketLinks.projectId, actor.projectId));
    if (!bb) throw notFound("이 프로젝트에 연결된 저장소가 없습니다");
  }

  private gh404(e: unknown, what: string): never {
    if (e instanceof HostError && e.status === 404) throw invalid(`${what}을(를) ${e.host}에서 찾을 수 없습니다. 다시 동기화한 뒤 제출하세요`);
    if (e instanceof HostError) throw invalid(hostMessage(e));
    throw e;
  }

  async submit(actor: Actor, ticketId: string, input: SubmitInput) {
    const { t, link } = await this.ticketAndLink(actor, ticketId);
    if (t.assigneeId !== actor.userId) throw forbidden("자기 티켓에만 제출할 수 있습니다");
    if (!t.branch) throw invalid("draft 브랜치를 먼저 만드세요");
    if (t.status === "done" || t.status === "cancelled") throw conflict("완료·취소된 티켓에는 제출할 수 없습니다");
    if (!/^[0-9a-f]{40}$/.test(input.baseSha)) throw invalid("기준 커밋이 올바르지 않습니다");
    const message = input.message.trim();
    if (!message || message.length > LIMITS.message) throw invalid(`제출 설명을 1~${LIMITS.message}자로 적어 주세요`);
    if (input.changes.length === 0) throw invalid("바뀐 파일이 없습니다");
    if (input.changes.length > LIMITS.files) throw invalid(`한 번에 ${LIMITS.files}개 파일까지 제출할 수 있습니다`);

    const errors: { path: string; message: string }[] = [];
    const seen = new Set<string>();
    let total = 0;
    const decoded = input.changes.map((c) => {
      const bad = checkPath(c.path);
      if (bad) errors.push({ path: c.path, message: bad });
      if (seen.has(c.path)) errors.push({ path: c.path, message: "같은 파일이 두 번 들어 있습니다" });
      seen.add(c.path);
      if (c.action === "delete") {
        if (c.contentBase64) errors.push({ path: c.path, message: "삭제에는 내용을 보내지 않습니다" });
        return { ...c, content: null as Buffer | null };
      }
      if (typeof c.contentBase64 !== "string") {
        errors.push({ path: c.path, message: "내용이 없습니다" });
        return { ...c, content: null };
      }
      const content = Buffer.from(c.contentBase64, "base64");
      if (content.subarray(0, LFS_POINTER.length).equals(LFS_POINTER))
        errors.push({ path: c.path, message: "Git LFS 파일은 제출로 올릴 수 없습니다. 저장소에 push 권한이 있는 사람(팀장)에게 직접 올려 달라고 하세요" });
      if (content.length > LIMITS.fileBytes) errors.push({ path: c.path, message: `파일 하나는 ${LIMITS.fileBytes >> 20}MB까지 제출할 수 있습니다. 더 큰 파일은 저장소에 push 권한이 있는 사람(팀장)에게 직접 올려 달라고 하세요` });
      total += content.length;
      return { ...c, content };
    });
    if (total > LIMITS.totalBytes) errors.push({ path: "(전체)", message: `한 번에 ${LIMITS.totalBytes >> 20}MB까지 제출할 수 있습니다. 나눠서 제출하세요` });
    if (errors.length) throw invalid("제출할 수 없는 파일이 있습니다", errors);

    // 저장소 서버의 원본과 비교해 diff를 만든다.
    let base: Tree;
    try {
      base = await link.treeOf(input.baseSha, { paths: decoded.map((c) => c.path) });
    } catch (e) {
      this.gh404(e, "제출 기준 커밋");
    }
    const files: (typeof submissions.$inferInsert)["files"] = [];
    const kept: typeof decoded = [];
    for (const c of decoded) {
      const blobSha = base.files.get(c.path);
      if (c.action === "add" && blobSha) errors.push({ path: c.path, message: "이미 있는 파일입니다 (수정으로 보내야 합니다)" });
      if (c.action !== "add" && !blobSha) errors.push({ path: c.path, message: "원본에 없는 파일입니다" });
      if (errors.length) continue;
      const before = blobSha ? await link.blob(blobSha) : Buffer.alloc(0);
      const after = c.content ?? Buffer.alloc(0);
      const modeFrom = base.modes.get(c.path);
      const mode = c.action === "delete" ? undefined : (c.mode ?? (c.action === "modify" ? modeFrom : undefined) ?? "100644");
      const modeChanged = c.action === "modify" && !!modeFrom && mode !== modeFrom;
      if (c.action === "modify" && before.equals(after) && !modeChanged) continue; // 실제로 바뀌지 않은 파일은 뺀다
      const binary = isBinary(before) || isBinary(after);
      let additions = 0;
      let deletions = 0;
      let patch = "";
      if (!binary) {
        const a = before.toString("utf8");
        const b = after.toString("utf8");
        for (const h of structuredPatch(c.path, c.path, a, b).hunks) {
          for (const l of h.lines) {
            if (l.startsWith("+")) additions++;
            else if (l.startsWith("-")) deletions++;
          }
        }
        patch = createTwoFilesPatch(
          c.action === "add" ? "/dev/null" : `a/${c.path}`,
          c.action === "delete" ? "/dev/null" : `b/${c.path}`,
          a,
          b,
          undefined,
          undefined,
          { context: 3 },
        );
      }
      files.push({
        path: c.path,
        action: c.action,
        additions,
        deletions,
        binary,
        patch,
        ...(mode && mode !== "100644" ? { mode } : {}),
        ...(modeChanged ? { mode, modeFrom } : {}),
      });
      kept.push({ ...c, mode: mode as FileMode | undefined });
    }
    if (errors.length) throw invalid("제출할 수 없는 파일이 있습니다", errors);
    if (files.length === 0) throw invalid("원본과 달라진 내용이 없습니다");

    const created = await this.db.transaction(async (tx) => {
      // 같은 티켓의 검토 대기 제출은 새 제출로 대체한다. 리뷰어는 항상 최신 제출만 수락한다.
      await tx
        .update(submissions)
        .set({ status: "superseded" })
        .where(and(eq(submissions.ticketId, t.id), eq(submissions.status, "pending")));
      const [n] = await tx
        .select({ max: sql<number>`coalesce(max(${submissions.number}), 0)::int` })
        .from(submissions)
        .where(eq(submissions.ticketId, t.id));
      const [s] = await tx
        .insert(submissions)
        .values({
          orgId: actor.orgId,
          projectId: actor.projectId,
          ticketId: t.id,
          number: n!.max + 1,
          authorId: actor.userId,
          branch: t.branch!,
          baseSha: input.baseSha,
          message,
          files,
        })
        .returning();
      await tx.insert(submissionFiles).values(
        kept.map((c) => ({
          submissionId: s!.id,
          path: c.path,
          action: c.action,
          contentBase64: c.content ? c.content.toString("base64") : null,
          mode: c.mode ?? null,
        })),
      );
      const toReview = t.status === "assigned" || t.status === "in_progress";
      if (toReview) {
        await tx.update(tickets).set({ status: "review", version: sql`${tickets.version} + 1` }).where(eq(tickets.id, t.id));
      }
      await tx.insert(ticketEvents).values({
        orgId: actor.orgId,
        ticketId: t.id,
        type: "submitted",
        actorId: actor.userId,
        payload: { number: s!.number, files: files.length, ...(toReview ? { from: t.status, to: "review" } : {}) },
      });
      return s!;
    });
    return created;
  }

  async list(actor: Actor, ticketId: string) {
    await this.ticketLinked(actor, ticketId);
    return this.db
      .select()
      .from(submissions)
      .where(and(eq(submissions.ticketId, ticketId), eq(submissions.projectId, actor.projectId)))
      .orderBy(desc(submissions.number));
  }

  /** 수락하면 제출된 내용 그대로 draft 브랜치에 커밋한다. 반려는 사유가 필요하다. */
  async review(actor: Actor, submissionId: string, input: { decision: "accept" | "reject"; note?: string }) {
    require(actor, "submission.review");
    assertId(submissionId, "제출");
    const [s] = await this.db
      .select()
      .from(submissions)
      .where(and(eq(submissions.id, submissionId), eq(submissions.projectId, actor.projectId)));
    if (!s) throw notFound("제출이 없습니다");
    if (s.authorId === actor.userId) throw forbidden("자기 제출은 다른 사람이 검토해야 합니다");
    if (s.status !== "pending") throw conflict(s.status === "superseded" ? "새 제출로 대체된 제출입니다" : "이미 검토한 제출입니다");
    const note = input.note?.trim() || null;
    const { t, link } = await this.ticketAndLink(actor, s.ticketId);

    if (input.decision === "reject") {
      if (!note) throw invalid("반려 사유를 적어 주세요");
      const [done] = await this.db
        .update(submissions)
        .set({ status: "rejected", reviewNote: note, reviewedBy: actor.userId })
        .where(and(eq(submissions.id, s.id), eq(submissions.status, "pending")))
        .returning();
      if (!done) throw conflict("이미 검토한 제출입니다");
      if (t.status === "review") {
        await this.db.update(tickets).set({ status: "in_progress", version: sql`${tickets.version} + 1` }).where(eq(tickets.id, t.id));
      }
      await this.db.insert(ticketEvents).values({
        orgId: actor.orgId,
        ticketId: t.id,
        type: "submission_rejected",
        actorId: actor.userId,
        payload: { number: s.number, note, ...(t.status === "review" ? { from: "review", to: "in_progress" } : {}) },
      });
      return done;
    }

    // 동시에 두 사람이 수락해도 한 번만 커밋되도록 먼저 상태를 잡는다. 커밋이 실패하면 되돌린다.
    const [claimed] = await this.db
      .update(submissions)
      .set({ status: "accepted", reviewedBy: actor.userId, reviewNote: note })
      .where(and(eq(submissions.id, s.id), eq(submissions.status, "pending")))
      .returning();
    if (!claimed) throw conflict("이미 검토한 제출입니다");
    try {
      const fileRows = await this.db.select().from(submissionFiles).where(eq(submissionFiles.submissionId, s.id)).orderBy(asc(submissionFiles.path));
      const base = await link.treeOf(s.baseSha, { paths: fileRows.map((f) => f.path) });
      const [author] = await this.db.select().from(users).where(eq(users.id, s.authorId));
      const email = author!.githubId
        ? `${author!.githubId}+${author!.githubLogin}@users.noreply.github.com`
        : `${author!.githubLogin}@users.noreply.github.com`;
      const commitSha = await link.commitChanges({
        branch: s.branch,
        baseSha: s.baseSha,
        base,
        message: `${t.key}: ${s.message}\n\n제출 #${s.number} (Control Plane), 검토: ${actor.userId}`,
        author: { name: author!.name, email },
        // 모드: 제출에 적힌 것, 없으면(예전 제출) 원본 모드를 지킨다 (실행 파일이 일반 파일이 되지 않게)
        changes: fileRows.map((f) => ({
          path: f.path,
          contentBase64: f.action === "delete" ? null : f.contentBase64,
          mode: f.mode ?? base.modes.get(f.path) ?? "100644",
        })),
      });
      await this.db.update(submissions).set({ commitSha }).where(eq(submissions.id, s.id));
      await this.db.insert(ticketEvents).values({
        orgId: actor.orgId,
        ticketId: t.id,
        type: "submission_accepted",
        actorId: actor.userId,
        payload: { number: s.number, commit: commitSha },
      });
      return { ...claimed, commitSha };
    } catch (e) {
      await this.db.update(submissions).set({ status: "pending", reviewedBy: null, reviewNote: null }).where(eq(submissions.id, s.id));
      if (e instanceof HostError && e.status === 422 && /fast forward/i.test(e.message)) {
        throw conflict("제출한 뒤 브랜치에 다른 커밋이 올라갔습니다. 기획자가 다시 동기화한 뒤 다시 제출해야 합니다");
      }
      if (e instanceof HostError) throw invalid(hostMessage(e));
      throw e;
    }
  }
}
