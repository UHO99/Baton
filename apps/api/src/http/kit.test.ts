/** 공통 키트 PR (가짜 GitHub): 미리 보기, 팀장만, 파일이 한 커밋으로 PR 브랜치에, 다시 누르면 같은 PR, 기존 CLAUDE.md 는 합침 */
import "reflect-metadata";
import { createHash, generateKeyPairSync, randomBytes } from "node:crypto";
import { fileURLToPath } from "node:url";
import { PGlite } from "@electric-sql/pglite";
import { NestFactory } from "@nestjs/core";
import { FastifyAdapter, type NestFastifyApplication } from "@nestjs/platform-fastify";
import { drizzle } from "drizzle-orm/pglite";
import { migrate } from "drizzle-orm/pglite/migrator";
import { eq } from "drizzle-orm";
import { afterAll, beforeAll, describe, expect, it } from "vitest";
import { readAuthConfig } from "../auth/config.js";
import type { Db } from "../db/client.js";
import { seedDemo } from "../db/demo-data.js";
import * as schema from "../db/schema.js";
import { setMasterKeyForTest } from "../deploy/secrets.js";
import { MOCK_APP_CLIENT_ID, MOCK_APP_CLIENT_SECRET, MOCK_APP_SLUG, startMockGithub } from "../dev/mock-github.js";
import { readGithubAppConfig } from "../github/config.js";
import { BODY_LIMIT, buildAppModule, configureApp } from "./app.module.js";

const REPO = "demo-org/shop";
let app: NestFastifyApplication;
let db: Db;
let gh: Awaited<ReturnType<typeof startMockGithub>>;
let P: string, LEAD: string, DEV: string;

async function call(user: string | null, method: string, url: string, body?: unknown) {
  const res = await app
    .getHttpAdapter()
    .getInstance()
    .inject({
      method: method as "GET",
      url,
      headers: { ...(user ? { "x-user-id": user } : {}), ...(body !== undefined ? { "content-type": "application/json" } : {}) },
      payload: body === undefined ? undefined : JSON.stringify(body),
    });
  let json: any;
  try {
    json = res.json();
  } catch {
    json = res.body;
  }
  return { status: res.statusCode, json };
}

beforeAll(async () => {
  setMasterKeyForTest(randomBytes(32));
  const { publicKey, privateKey } = generateKeyPairSync("rsa", { modulusLength: 2048 });
  gh = await startMockGithub(0, { appPublicKey: publicKey.export({ type: "spki", format: "pem" }).toString() });
  const d = drizzle(new PGlite(), { schema });
  await migrate(d, { migrationsFolder: fileURLToPath(new URL("../../drizzle", import.meta.url)) });
  db = d as unknown as Db;
  const seeded = await seedDemo(db);
  P = seeded.project.id;
  [LEAD, DEV] = seeded.people.map((p) => p.id) as [string, string];
  const env = {
    GITHUB_APP_ID: "12345",
    GITHUB_APP_SLUG: MOCK_APP_SLUG,
    GITHUB_APP_PRIVATE_KEY: privateKey.export({ type: "pkcs8", format: "pem" }).toString(),
    GITHUB_WEBHOOK_SECRET: "s",
    GITHUB_APP_CLIENT_ID: MOCK_APP_CLIENT_ID,
    GITHUB_APP_CLIENT_SECRET: MOCK_APP_CLIENT_SECRET,
    GITHUB_OAUTH_BASE: gh.url,
    GITHUB_API_BASE: gh.url,
  };
  app = await NestFactory.create<NestFastifyApplication>(
    buildAppModule(db, readAuthConfig({ CORS_ORIGINS: "http://web.test" }), readGithubAppConfig(env), { vercel: "http://x", render: "http://x", fake: "http://x" }),
    new FastifyAdapter({ bodyLimit: BODY_LIMIT }),
    { logger: false },
  );
  configureApp(app);
  await app.init();
  await app.getHttpAdapter().getInstance().ready();
});

afterAll(async () => {
  await app?.close();
  await gh?.close();
  setMasterKeyForTest(undefined);
});

const filesOf = (ref: string) => {
  const t = gh.state.trees[gh.state.commits[ref]!.tree]!;
  return Object.fromEntries(Object.entries(t).map(([p, b]) => [p, Buffer.from(gh.state.blobs[b]!, "base64").toString()]));
};

describe("공통 키트 PR", () => {
  it("저장소 연결이 필요하고 팀장만 본다", async () => {
    expect((await call(LEAD, "GET", `/projects/${P}/kit`)).json.message).toContain("저장소를 연결");
    const [p] = await db.select().from(schema.projects).where(eq(schema.projects.id, P));
    await db.insert(schema.githubInstallations).values({ installationId: 777, orgId: p!.orgId, accountLogin: "demo-org" });
    await db.insert(schema.repoLinks).values({ projectId: P, orgId: p!.orgId, installationId: 777, repoId: 9001, fullName: REPO, defaultBranch: "main" });
    expect((await call(DEV, "GET", `/projects/${P}/kit`)).status).toBe(403);
    expect((await call(DEV, "POST", `/projects/${P}/kit`, { modules: ["claude"] })).status).toBe(403);
    expect((await call(LEAD, "POST", `/projects/${P}/kit`, { modules: [] })).status).toBe(400);
  });

  it("main 의 package.json 으로 짐작하고, 바뀔 파일을 보여 준다", async () => {
    // main 에 package.json·CLAUDE.md 를 더한다
    const main = gh.state.refs[REPO]!.main!;
    const add = (path: string, text: string) => {
      const b64 = Buffer.from(text).toString("base64");
      const sha = createHash("sha1").update(path).digest("hex");
      gh.state.blobs[sha] = b64;
      return [path, sha] as const;
    };
    const tree = { ...gh.state.trees[gh.state.commits[main]!.tree]!, ...Object.fromEntries([add("package.json", JSON.stringify({ scripts: { typecheck: "tsc --noEmit", test: "vitest run" } })), add("pnpm-lock.yaml", ""), add("CLAUDE.md", "# shop 규칙\n")]) };
    gh.state.trees["e".repeat(40)] = tree;
    gh.state.commits["d".repeat(40)] = { tree: "e".repeat(40), parents: [main], message: "add pkg" };
    gh.state.refs[REPO]!.main = "d".repeat(40);

    const st = (await call(LEAD, "GET", `/projects/${P}/kit`)).json;
    expect(st).toMatchObject({ repo: REPO, installed: null, latest: "11", pull: null, options: { packageManager: "pnpm", checkCommand: "pnpm run typecheck", testCommand: "pnpm run test", lintCommand: "" } });
    const by = Object.fromEntries(st.files.map((f: any) => [f.path, f.action]));
    expect(by).toMatchObject({ "CLAUDE.md": "merge", ".claude/KIT.md": "create", ".githooks/pre-push": "create", ".github/workflows/ci.yml": "create" });
  });

  it("여러 언어 저장소: 하위 폴더의 언어를 짐작한다 (큰 저장소라 목록이 잘려도 폴더를 하나씩 읽어 같게)", async () => {
    const main = gh.state.refs[REPO]!.main!;
    const add = (path: string, text: string) => {
      const sha = createHash("sha1").update(`mixed:${path}`).digest("hex");
      gh.state.blobs[sha] = Buffer.from(text).toString("base64");
      return [path, sha] as const;
    };
    const before = gh.state.trees[gh.state.commits[main]!.tree]!;
    gh.state.trees["f".repeat(40)] = {
      ...before,
      ...Object.fromEntries([
        add("backend/pom.xml", "<project><properties><java.version>21</java.version></properties></project>"),
        add("backend/mvnw", ""),
        add("backend/src/main/App.java", "class App {}"),
        add("services/billing/go.mod", "module billing\n"),
        add("services/billing/Dockerfile", "FROM golang:1.23"),
        add("infra/main.tf", "terraform {}"),
        add("infra/.tflint.hcl", ""),
        add("tools/edge/deno.json", '{ "tasks": { "check": "deno check main.ts" } }'),
        add("tools/edge/src/main.test.ts", ""),
        add("Dockerfile", "FROM node:22"),
        add("docs/guide.md", "x"),
        add("docker-compose.yml", "services: {}\n"),
        add("deploy/charts/web/Chart.yaml", "apiVersion: v2\nname: web\n"),
        add("deploy/charts/web/templates/d.yaml", "kind: Deployment"),
        add("k8s/base/kustomization.yaml", "resources: []\n"),
        add("k8s/overlays/prod/kustomization.yaml", "resources: [../../base]\n"),
      ]),
    };
    gh.state.commits["c".repeat(40)] = { tree: "f".repeat(40), parents: [main], message: "mixed" };
    gh.state.refs[REPO]!.main = "c".repeat(40);
    try {
      const expected = [
        { dir: "backend", stack: "java", checkCommand: "./mvnw -B -q test-compile" },
        { dir: "infra", stack: "terraform", lintCommand: "terraform fmt -check -recursive && tflint --init && tflint --recursive" },
        { dir: "services/billing", stack: "go", testCommand: "go test ./..." },
        { dir: "tools/edge", stack: "deno", checkCommand: "deno task check", testCommand: "deno test --allow-all" },
      ];
      const docker = ["Dockerfile", "services/billing/Dockerfile"];
      // 인프라 폴더는 세 단계까지 (deploy/charts/web, k8s/overlays/prod)
      const infra = { compose: ["docker-compose.yml"], charts: ["deploy/charts/web"], kustomize: ["k8s/overlays/prod"] };
      const st = (await call(LEAD, "GET", `/projects/${P}/kit`)).json;
      expect(st.options).toMatchObject({ stack: "node", checkCommand: "pnpm run typecheck", parts: expected, dockerfiles: docker, infra });
      expect(st.files.find((f: any) => f.path === ".claude/ci/infra-check.sh")).toMatchObject({ action: "create" });
      gh.state.truncateTrees = true;
      const big = (await call(LEAD, "GET", `/projects/${P}/kit`)).json;
      expect(big.options.parts).toMatchObject(expected);
      expect(big.options.dockerfiles).toEqual(docker);
      expect(big.options.infra).toEqual(infra);
    } finally {
      gh.state.truncateTrees = false;
      gh.state.refs[REPO]!.main = main;
    }
  });

  it("PR 을 열고, 모든 파일이 PR 브랜치에만 들어간다. 다시 누르면 같은 PR", async () => {
    const r = (await call(LEAD, "POST", `/projects/${P}/kit`, { modules: ["claude", "githooks", "ci", "pr"], lintCommand: "pnpm run lint" })).json;
    expect(r).toMatchObject({ ok: true, pull: { number: expect.any(Number), created: true } });
    const branch = filesOf(gh.state.refs[REPO]!["control-plane/claude-kit"]!);
    expect(branch["CLAUDE.md"]).toMatch(/^# shop 규칙[\s\S]*@\.claude\/KIT\.md/);
    expect(JSON.parse(branch[".claude/kit.json"]!)).toMatchObject({ checkCommand: "pnpm run typecheck", lintCommand: "pnpm run lint" });
    expect(JSON.parse(branch[".claude/settings.json"]!).hooks.PreToolUse[0].hooks.length).toBe(6);
    expect(branch[".github/workflows/ci.yml"]).toContain("pnpm run lint");
    expect(branch[".claude/skills/screen-qa/SKILL.md"]).toContain("11축");
    expect(filesOf(gh.state.refs[REPO]!.main!)[".claude/KIT.md"]).toBeUndefined();
    const pr = gh.state.pulls.find((p: any) => p.head === "control-plane/claude-kit")!;
    expect(pr.base).toBe("main");
    expect(pr.body).toContain("core.hooksPath");

    const again = (await call(LEAD, "POST", `/projects/${P}/kit`, { modules: ["claude"] })).json;
    expect(again.pull).toMatchObject({ number: r.pull.number, created: false });
    expect((await call(LEAD, "GET", `/projects/${P}/kit`)).json.pull.number).toBe(r.pull.number);
    await new Promise((res) => setTimeout(res, 50));
    expect(JSON.stringify((await call(LEAD, "GET", `/projects/${P}/audit?action=kit`)).json)).toContain("kit.install");
  });
});

describe("저장소 연결 뒤 한 번에 설정", () => {
  it("저장소를 보고 추천한다: 리뷰할 사람 수로 승인 수, main 에 push 하는 워크플로가 있으면 Actions 예외", async () => {
    // main 에 릴리스 워크플로(git push)와 평범한 CI 를 더한다
    const main = gh.state.refs[REPO]!.main!;
    const add = (path: string, text: string) => {
      const sha = createHash("sha1").update(path + text).digest("hex");
      gh.state.blobs[sha] = Buffer.from(text).toString("base64");
      return [path, sha] as const;
    };
    const tree = {
      ...gh.state.trees[gh.state.commits[main]!.tree]!,
      ...Object.fromEntries([
        add(".github/workflows/release.yml", "jobs:\n  r:\n    steps:\n      - run: npm version patch && git push origin main\n"),
        add(".github/workflows/tags.yml", "jobs:\n  t:\n    steps:\n      - run: git push --tags\n"),
      ]),
    };
    gh.state.trees["f".repeat(40)] = tree;
    gh.state.commits["9".repeat(40)] = { tree: "f".repeat(40), parents: [main], message: "release wf" };
    gh.state.refs[REPO]!.main = "9".repeat(40);

    expect((await call(DEV, "GET", `/projects/${P}/github/setup`)).status).toBe(403);
    const s = (await call(LEAD, "GET", `/projects/${P}/github/setup`)).json;
    expect(s.repo).toBe(REPO);
    expect(s.protection.current).toBeNull();
    expect(s.protection.suggested).toEqual({ approvals: 1, bypass: { admins: false, actions: true, deployKeys: false, users: [] } });
    expect(s.protection.reasons.join(" ")).toContain("release.yml (git push)");
    expect(s.protection.reasons.join(" ")).not.toContain("tags.yml");
    expect(s.kit).toMatchObject({ ok: true, installed: null, latest: "11", pull: { number: expect.any(Number) } });
    expect(s.webhook).toEqual({ lastWebhookAt: null });
  });

  it("고른 단계를 한 번에 적용하고, 다시 눌러도 안전하다 (규칙은 고치고, PR 은 같은 것)", async () => {
    const s = (await call(LEAD, "GET", `/projects/${P}/github/setup`)).json;
    const body = { protection: s.protection.suggested, kit: { modules: ["claude", "githooks"] } };
    const r = (await call(LEAD, "POST", `/projects/${P}/github/setup`, body)).json;
    expect(r.ok).toBe(true);
    expect(r.results.map((x: any) => x.step)).toEqual(["protection", "kit"]);
    expect(r.results[0].message).toBe("보호 규칙을 걸었습니다");
    expect(r.results[1].message).toMatch(/키트 PR #\d+ 을 고쳤습니다/);
    const rs = gh.state.rulesets[REPO]![0]!;
    expect(rs.bypass_actors).toEqual([expect.objectContaining({ actor_type: "Integration" })]);

    const again = (await call(LEAD, "POST", `/projects/${P}/github/setup`, body)).json;
    expect(again.results[0].message).toBe("보호 규칙을 고쳤습니다");
    // 이미 보호 중이면 지금 설정을 그대로 추천
    const s2 = (await call(LEAD, "GET", `/projects/${P}/github/setup`)).json;
    expect(s2.protection.current).toEqual(s.protection.suggested);
    expect(s2.protection.reasons[0]).toContain("이미 보호 규칙이 있어");
    // 한 단계가 실패해도 다른 단계는 한다
    const bad = (await call(LEAD, "POST", `/projects/${P}/github/setup`, { protection: { ...body.protection, bypass: { ...body.protection.bypass, users: ["no-such-user"] } }, kit: { modules: ["claude"] } })).json;
    expect(bad.ok).toBe(false);
    expect(bad.results[0]).toMatchObject({ step: "protection", ok: false });
    expect(bad.results[1]).toMatchObject({ step: "kit", ok: true });
  });

  it("이미 있는 저장소: 키트가 건너뛴 파일(루트 CODEOWNERS·lefthook)은 한 번에 설정과 PR 본문의 '직접 할 일'로 보인다", async () => {
    const main = gh.state.refs[REPO]!.main!;
    const add = (path: string, text: string) => {
      const sha = createHash("sha1").update(`manual:${path}${text}`).digest("hex");
      gh.state.blobs[sha] = Buffer.from(text).toString("base64");
      return [path, sha] as const;
    };
    gh.state.trees["e".repeat(40)] = {
      ...gh.state.trees[gh.state.commits[main]!.tree]!,
      ...Object.fromEntries([add("CODEOWNERS", "* @demo-org/team\n"), add("lefthook.yml", "pre-push:\n  commands: {}\n")]),
    };
    gh.state.commits["8".repeat(40)] = { tree: "e".repeat(40), parents: [main], message: "existing repo" };
    gh.state.refs[REPO]!.main = "8".repeat(40);
    // 앞 시험이 연 키트 PR 은 닫아 새 PR 이 열리게 한다 (본문은 새로 열 때 쓴다)
    for (const p of gh.state.pulls) if (p.repo === REPO) p.state = "closed";
    try {
      const s = (await call(LEAD, "GET", `/projects/${P}/github/setup`)).json;
      expect(s.kit.skipped.map((f: any) => f.path)).toEqual(expect.arrayContaining(["CODEOWNERS", "lefthook.yml"]));
      expect(s.kit.skipped.find((f: any) => f.path === "lefthook.yml").note).toContain("pre-push");
      const st = (await call(LEAD, "GET", `/projects/${P}/kit`)).json;
      expect(st.files.some((f: any) => f.path === ".github/CODEOWNERS")).toBe(false);
      const r = (await call(LEAD, "POST", `/projects/${P}/kit`, { modules: ["claude", "githooks", "pr"] })).json;
      expect(r.pull.created).toBe(true);
      const body = gh.state.pulls.find((p) => p.number === r.pull.number)!.body!;
      expect(body).toContain("### 직접 할 일 (키트가 건드리지 않은 파일)");
      expect(body).toContain("- [ ] `lefthook.yml`: lefthook 가 git 훅을 맡고 있어");
      expect(body).toContain("- [ ] `CODEOWNERS`: 이미 있는 CODEOWNERS 를 그대로 씁니다");
    } finally {
      gh.state.refs[REPO]!.main = main;
    }
  });
});
