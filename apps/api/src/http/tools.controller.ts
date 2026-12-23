/**
 * 내려받기 (로그인 없이): CI에서 쓰는 baton 한 파일과 DB 파이프라인 워크플로 예시.
 * 둘 다 비밀이 들어 있지 않다. 토큰·DB 주소는 고객 저장소의 Actions 비밀에만 둔다.
 */
import { existsSync, readFileSync } from "node:fs";
import { fileURLToPath } from "node:url";
import { Controller, Get, Query, Res } from "@nestjs/common";
import type { FastifyReply } from "fastify";
import { DomainError } from "../domain/errors.js";

const here = (p: string) => fileURLToPath(new URL(p, import.meta.url));
const bundlePath = () => process.env.BATON_BUNDLE_PATH ?? here("../../../cli/dist/baton.cjs");
const workflowPath = () => process.env.CP_DB_WORKFLOW_PATH ?? here("../../../../docs/db-pipeline-workflow.yml");
const gitlabPath = () => process.env.CP_DB_GITLAB_PATH ?? here("../../../../docs/db-pipeline-gitlab.yml");

@Controller("tools")
export class ToolsController {
  /** 이름을 바꾸기 전에 넣은 CI 는 /tools/cplane.cjs 를 받는다: 같은 파일을 그 이름으로도 내려준다 */
  @Get("cplane.cjs")
  legacy(@Res() res: FastifyReply) {
    return this.baton(res);
  }

  @Get("baton.cjs")
  baton(@Res() res: FastifyReply) {
    const p = bundlePath();
    if (!existsSync(p)) throw new DomainError("not_found", "baton 묶음 파일이 아직 없습니다 (pnpm --filter @cp/cli build)");
    void res
      .header("content-type", "application/javascript; charset=utf-8")
      .header("content-disposition", 'attachment; filename="baton.cjs"')
      .header("cache-control", "no-cache")
      .send(readFileSync(p));
  }

  /** ?project=PRJ 를 주면 예시 안의 프로젝트 키를 채운다 */
  @Get("db-workflow.yml")
  workflow(@Res() res: FastifyReply, @Query("project") project?: string) {
    return this.send(res, workflowPath(), project);
  }

  /** GitLab 판: .gitlab/control-plane-db.yml 로 넣고 .gitlab-ci.yml 에서 include */
  @Get("db-workflow-gitlab.yml")
  workflowGitlab(@Res() res: FastifyReply, @Query("project") project?: string) {
    return this.send(res, gitlabPath(), project);
  }

  private send(res: FastifyReply, p: string, project?: string) {
    if (project !== undefined && !/^[A-Za-z][A-Za-z0-9]{0,19}$/.test(project)) throw new DomainError("invalid", "프로젝트 키 형식이 아닙니다");
    if (!existsSync(p)) throw new DomainError("not_found", "워크플로 예시 파일이 없습니다");
    void res
      .header("content-type", "text/yaml; charset=utf-8")
      .header("content-disposition", 'attachment; filename="control-plane-db.yml"')
      .send(readFileSync(p, "utf8").replaceAll("__PROJECT__", project ?? "PRJ"));
  }
}
