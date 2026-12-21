/**
 * 저장소를 연결한 뒤의 설정을 한 번에: 기본 브랜치 보호 · Claude 공통 키트 PR · 웹훅 확인.
 * suggest 는 저장소를 보고 추천값을 정하고(바꾸지 않는다), apply 는 고른 단계만 차례로 실행한다.
 * 한 단계가 실패해도 다음 단계는 계속하고, 다시 누르면 남은 단계만 하면 된다 (각 단계가 되풀이해도 안전하다).
 */
import { and, eq, inArray } from "drizzle-orm";
import { z } from "zod";
import type { Db } from "../db/client.js";
import { githubInstallations, memberships, repoLinks } from "../db/schema.js";
import type { GithubAppClient } from "../github/app-client.js";
import { type Actor, require } from "./access.js";
import { invalid } from "./errors.js";
import { type GithubService, type Protection, ProtectInput } from "./github.service.js";
import { InstallKit, type KitService } from "./kit.service.js";

export const ApplySetup = z.object({
  protection: ProtectInput.nullish(),
  kit: InstallKit.nullish(),
});

/** main(기본 브랜치)에 직접 push 하는 워크플로 단계 (태그만 올리는 것은 빼고) */
const PUSHES_TO_BRANCH = [
  { re: /\bgit\s+push\b(?![^\n]*--tags)/, why: "git push" },
  { re: /semantic-release/, why: "semantic-release" },
  { re: /stefanzweifel\/git-auto-commit-action/, why: "git-auto-commit-action" },
  { re: /EndBug\/add-and-commit/, why: "add-and-commit" },
  { re: /ad-m\/github-push-action/, why: "github-push-action" },
];

export function pushingWorkflows(files: Map<string, string>): string[] {
  const out: string[] = [];
  for (const [path, text] of files) {
    const hit = PUSHES_TO_BRANCH.find((p) => p.re.test(text));
    if (hit) out.push(`${path.split("/").pop()} (${hit.why})`);
  }
  return out;
}

export class ConnectService {
  constructor(
    private readonly db: Db,
    private readonly gh: GithubAppClient | null,
    private readonly github: GithubService,
    private readonly kit: KitService,
  ) {}

  private async link(actor: Actor) {
    require(actor, "repo.manage");
    if (!this.gh) throw invalid("GitHub App이 설정되지 않았습니다 (설정 → GitHub App 만들기)");
    const [link] = await this.db.select().from(repoLinks).where(eq(repoLinks.projectId, actor.projectId));
    if (!link) throw invalid("먼저 저장소를 연결하세요");
    return { gh: this.gh, link };
  }

  async suggest(actor: Actor) {
    const { gh, link } = await this.link(actor);
    const ids = [link.installationId, link.repoId, link.fullName] as const;

    // 리뷰할 사람: 팀장·개발자. 혼자면 승인 0명 (자기 PR 은 자기가 승인할 수 없다)
    const reviewers = await this.db
      .select({ userId: memberships.userId })
      .from(memberships)
      .where(and(eq(memberships.projectId, actor.projectId), inArray(memberships.role, ["lead", "developer"])));
    const reasons: string[] = [];
    const approvals = reviewers.length >= 2 ? 1 : 0;
    reasons.push(approvals ? `리뷰할 수 있는 사람(팀장·개발자)이 ${reviewers.length}명이라 승인 1명` : "리뷰할 수 있는 사람이 1명뿐이라 승인 0명 (PR 은 거치되 바로 머지 가능)");

    // main 에 직접 push 하는 워크플로가 있으면 GitHub Actions 를 예외로
    let pushers: string[] = [];
    try {
      const head = await gh.branchSha(...ids, link.defaultBranch);
      const { files } = await gh.treeOf(...ids, head, { dirs: [".github/workflows"] });
      const wf = [...files.keys()].filter((p) => /^\.github\/workflows\/[^/]+\.ya?ml$/.test(p)).slice(0, 30);
      const text = new Map<string, string>();
      await Promise.all(wf.map(async (p) => text.set(p, (await gh.blob(...ids, files.get(p)!)).toString("utf8"))));
      pushers = pushingWorkflows(text);
    } catch {
      /* 읽지 못하면 예외 없이 추천 */
    }
    if (pushers.length) reasons.push(`워크플로가 ${link.defaultBranch} 에 직접 push 해서 GitHub Actions 를 예외로: ${pushers.join(", ")}`);

    const current = await this.github.protection(actor).catch(() => null);
    const suggested: Protection = current ?? { approvals, bypass: { admins: false, actions: pushers.length > 0, deployKeys: false, users: [] } };
    if (current) reasons.splice(0, reasons.length, "이미 보호 규칙이 있어 지금 설정을 그대로 둡니다");
    // 이 저장소에 원래 있던 보호: Control Plane 규칙과 함께 걸려 더 엄격한 쪽이 적용된다
    const others = await this.github.otherProtection(actor).catch(() => []);
    if (others.length) reasons.push(`이미 다른 보호가 걸려 있습니다: ${others.join(", ")}. 함께 걸려 더 엄격한 쪽이 적용됩니다 (겹치지 않게 하려면 GitHub 설정 → Rules·Branches 에서 정리)`);

    const kit = await this.kit.status(actor).then(
      (s) => ({
        ok: true as const,
        installed: s.installed,
        latest: s.latest,
        pull: s.pull,
        options: s.options,
        changes: s.files.filter((f) => f.action !== "skip" && f.action !== "same").length,
        // 키트가 건너뛰어 사람이 직접 할 일 (원래 있던 파일·다른 훅 도구·다른 CI)
        skipped: s.files.filter((f) => f.action === "skip" && f.note).map((f) => ({ path: f.path, note: f.note! })),
      }),
      (e: Error) => ({ ok: false as const, message: e.message }),
    );

    const [inst] = await this.db.select().from(githubInstallations).where(eq(githubInstallations.installationId, link.installationId));
    return {
      repo: link.fullName,
      defaultBranch: link.defaultBranch,
      protection: { current, suggested, reasons, others },
      kit,
      webhook: { lastWebhookAt: inst?.lastWebhookAt ?? null },
    };
  }

  async apply(actor: Actor, input: z.infer<typeof ApplySetup>) {
    await this.link(actor);
    const results: { step: "protection" | "kit"; ok: boolean; message: string; url?: string }[] = [];
    if (input.protection) {
      try {
        const r = await this.github.protect(actor, input.protection);
        results.push({ step: "protection", ok: true, message: r.created ? "보호 규칙을 걸었습니다" : "보호 규칙을 고쳤습니다" });
      } catch (e) {
        results.push({ step: "protection", ok: false, message: (e as Error).message });
      }
    }
    if (input.kit) {
      try {
        const r = await this.kit.install(actor, input.kit);
        results.push({ step: "kit", ok: true, message: r.pull ? `키트 PR #${r.pull.number} 을 ${r.pull.created ? "열었습니다" : "고쳤습니다"}` : r.message, url: r.pull?.url });
      } catch (e) {
        results.push({ step: "kit", ok: false, message: (e as Error).message });
      }
    }
    return { results, ok: results.every((r) => r.ok) };
  }
}
