/**
 * 프로젝트 만들기·이름 바꾸기.
 * 새 프로젝트는 지금 프로젝트와 같은 조직에 만들고, 만든 사람이 팀장이 된다. 티켓 템플릿은 지금 프로젝트에서 복사하되,
 * 업종이 다르면 토픽이 다르므로 만들 때 토픽을 새로 정할 수 있다.
 * 키(PRJ)는 티켓 번호(PRJ-12)에 들어가므로, 티켓을 한 번이라도 만든 뒤에는 바꾸지 않는다 (그 전에는 바꿀 수 있다).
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
/** 프로젝트 키: 영문 대문자로 시작하는 2~10자. 소문자로 적어도 대문자로 바꾼다 */
export const ProjectKey = z
  .string()
  .trim()
  .transform((s) => s.toUpperCase())
  .pipe(z.string().regex(/^[A-Z][A-Z0-9]{1,9}$/, "키는 영문 대문자로 시작하는 2~10자(영문·숫자)입니다. 예: SHOP"));
export const NewProject = z.object({
  key: ProjectKey,
  name: Name,
  /** 비우면 지금 프로젝트의 토픽을 그대로. «진료>예약»만 적어도 «진료»는 저절로 들어간다 */
  topics: z.array(z.string().trim().min(1).max(60)).max(100).optional(),
});
/** 이름은 늘 바꿀 수 있고, 키는 티켓을 만들기 전에만 */
export const RenameProject = z.object({ name: Name, key: ProjectKey.optional() });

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
    const [cur] = await this.db.select().from(projects).where(eq(projects.id, actor.projectId));
    if (!cur) throw notFound("프로젝트가 없습니다");
    const key = input.key && input.key !== cur.key ? input.key : undefined;
    if (key) {
      if (cur.ticketSeq > 0) throw conflict(`티켓을 만든 뒤에는 키를 바꿀 수 없습니다 (티켓 번호 ${cur.key}-1 처럼 들어가 있어서). 새 키가 필요하면 새 프로젝트를 만드세요`);
      const [dup] = await this.db.select({ id: projects.id }).from(projects).where(and(eq(projects.orgId, cur.orgId), eq(projects.key, key)));
      if (dup) throw conflict(`키 ${key} 는 이미 쓰고 있습니다. 다른 키를 고르세요`);
    }
    // 키는 티켓이 없을 때만: 같은 때 티켓이 생겼으면 ticket_seq 가 0 이 아니어서 바뀌지 않는다
    const [p] = await this.db
      .update(projects)
      .set(key ? { name: input.name, key } : { name: input.name })
      .where(key ? and(eq(projects.id, cur.id), eq(projects.ticketSeq, 0)) : eq(projects.id, cur.id))
      .returning();
    if (!p) throw conflict("그사이 티켓이 생겨 키를 바꿀 수 없습니다");
    return { id: p.id, key: p.key, name: p.name, keyFixed: p.ticketSeq > 0 };
  }
}
