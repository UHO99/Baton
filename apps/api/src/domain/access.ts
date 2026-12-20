import { and, eq } from "drizzle-orm";
import { can, type Action, type Role } from "@cp/shared";
import type { Db } from "../db/client.js";
import { memberships, projects } from "../db/schema.js";
import { assertId, forbidden, notFound } from "./errors.js";

export interface Actor {
  userId: string;
  role: Role;
  orgId: string;
  projectId: string;
}

/** 사용자의 프로젝트 내 역할을 확인한다. 멤버가 아니면 403. */
export async function resolveActor(db: Db, userId: string, projectId: string): Promise<Actor> {
  assertId(projectId, "프로젝트");
  const [row] = await db
    .select({ role: memberships.role, orgId: memberships.orgId })
    .from(memberships)
    .where(and(eq(memberships.userId, userId), eq(memberships.projectId, projectId)));
  if (!row) {
    const [p] = await db.select({ id: projects.id }).from(projects).where(eq(projects.id, projectId));
    throw p ? forbidden("프로젝트 멤버가 아닙니다") : notFound("프로젝트가 없습니다");
  }
  return { userId, role: row.role, orgId: row.orgId, projectId };
}

export function require(actor: Actor, action: Action): void {
  if (!can(actor.role, action)) throw forbidden(`권한이 없습니다: ${action}`);
}
