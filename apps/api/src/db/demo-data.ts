import type { Db } from "./client.js";
import { memberships, organizations, projects, users } from "./schema.js";

/** 로컬 개발용 샘플 데이터: 조직 1, 프로젝트 1, 팀장·개발자·기획자 각 1명 */
export async function seedDemo(db: Db) {
  const [org] = await db.insert(organizations).values({ name: "데모 조직" }).returning();
  const [project] = await db
    .insert(projects)
    .values({
      orgId: org!.id,
      key: "PRJ",
      name: "데모 프로젝트",
      ticketTemplate: {
        version: 1,
        topics: ["결제", "결제>환불", "회원", "관리자"],
        maxChildren: 10,
        requireAcceptanceCriteria: true,
      },
    })
    .returning();
  const people = await db
    .insert(users)
    .values([
      { githubLogin: "demo-lead", name: "팀장" },
      { githubLogin: "demo-dev", name: "개발자" },
      { githubLogin: "demo-planner", name: "기획자" },
    ])
    .returning();
  const roles = ["lead", "developer", "planner"] as const;
  await db
    .insert(memberships)
    .values(people.map((u, i) => ({ projectId: project!.id, userId: u.id, orgId: org!.id, role: roles[i]! })));
  return { project: project!, people: people.map((u, i) => ({ ...u, role: roles[i]! })) };
}

/** 프로젝트가 하나도 없을 때만 시드한다. */
export async function seedIfEmpty(db: Db): Promise<boolean> {
  const existing = await db.select({ id: projects.id }).from(projects).limit(1);
  if (existing.length) return false;
  await seedDemo(db);
  return true;
}
