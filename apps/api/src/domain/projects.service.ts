/**
 * 프로젝트 만들기·이름 바꾸기.
 * 새 프로젝트는 지금 프로젝트와 같은 조직에 만들고, 만든 사람이 팀장이 된다. 티켓 템플릿은 지금 프로젝트에서 복사하되,
 * 업종이 다르면 토픽이 다르므로 만들 때 토픽을 새로 정할 수 있다.
 * 키(PRJ)는 티켓 번호(PRJ-12)에 들어가므로 만든 뒤 바꾸지 않는다.
 * 권한: project.manage (팀장).
 */
import { and, eq } from "drizzle-orm";
import { topicProblems, withParentTopics } from "@cp/shared";
import { z } from "zod";
import type { Db } from "../db/client.js";
import { memberships, projects } from "../db/schema.js";
import { type Actor, require } from "./access.js";
import { conflict, invalid, notFound } from "./errors.js";

const Name = z.string().trim().min(1, "이름을 입력하세요").max(60, "이름은 60자까지입니다");
export const NewProject = z.object({
  key: z
    .string()
    .trim()
    .transform((s) => s.toUpperCase())
    .pipe(z.string().regex(/^[A-Z][A-Z0-9]{1,9}$/, "키는 영문 대문자로 시작하는 2~10자(영문·숫자)입니다. 예: SHOP")),
  name: Name,
  /** 비우면 지금 프로젝트의 토픽을 그대로. «진료>예약»만 적어도 «진료»는 저절로 들어간다 */
  topics: z.array(z.string().trim().min(1).max(60)).max(100).optional(),
});
export const RenameProject = z.object({ name: Name });

export class ProjectsService {
  constructor(private readonly db: Db) {}

  async create(actor: Actor, input: z.infer<typeof NewProject>) {
    require(actor, "project.manage");
    const [src] = await this.db.select().from(projects).where(eq(projects.id, actor.projectId));
    if (!src) throw notFound("프로젝트가 없습니다");
    const [dup] = await this.db.select({ id: projects.id }).from(projects).where(and(eq(projects.orgId, src.orgId), eq(projects.key, input.key)));
    if (dup) throw conflict(`키 ${input.key} 는 이미 쓰고 있습니다. 다른 키를 고르세요`);
    const topics = input.topics?.length ? withParentTopics(input.topics) : null;
    if (topics) {
      const problems = topicProblems(topics);
      if (problems.length) throw invalid("토픽을 확인하세요", problems.map((message) => ({ path: "topics", where: "토픽", message })));
      if (topics.length > 100) throw invalid("토픽은 100개까지입니다");
    }
    const ticketTemplate = topics ? { ...src.ticketTemplate, version: 1, topics } : src.ticketTemplate;
    return this.db.transaction(async (tx) => {
      const [p] = await tx.insert(projects).values({ orgId: src.orgId, key: input.key, name: input.name, ticketTemplate }).returning();
      await tx.insert(memberships).values({ projectId: p!.id, userId: actor.userId, orgId: src.orgId, role: "lead" });
      return { id: p!.id, key: p!.key, name: p!.name };
    });
  }

  async rename(actor: Actor, input: z.infer<typeof RenameProject>) {
    require(actor, "project.manage");
    const [p] = await this.db.update(projects).set({ name: input.name }).where(eq(projects.id, actor.projectId)).returning();
    if (!p) throw notFound("프로젝트가 없습니다");
    return { id: p.id, key: p.key, name: p.name };
  }
}
