/**
 * 처음 설정 저장소 (.data/setup.json). 화면에서 "GitHub App 자동 만들기"를 마치면 여기에 저장하고,
 * 서버가 시작할 때 .env에 없는 값만 채워 넣는다 (.env가 항상 우선).
 * 비밀값(Client Secret·개인 키·웹훅 비밀)은 봉투 암호화(seal)해서 둔다.
 */
import { randomBytes } from "node:crypto";
import { existsSync, mkdirSync, readFileSync, writeFileSync } from "node:fs";
import { dirname, resolve } from "node:path";
import { open, seal } from "../deploy/secrets.js";

export interface StoredGithubApp {
  appId: string;
  slug: string;
  clientId: string;
  owner: string;
  htmlUrl: string;
  createdAt: string;
  sealed: { clientSecret: string; privateKey: string; webhookSecret: string };
}
export interface SetupFile {
  github?: StoredGithubApp;
  /** 처음 설정을 한 사람의 GitHub 아이디: 첫 로그인 전에 팀장으로 등록해 둔다 (한 번만) */
  adminLogin?: string;
  adminApplied?: boolean;
  /** 로컬 실행용 웹훅 중계 채널 (https://smee.io/…). API가 직접 중계한다 */
  webhookProxyUrl?: string;
  /** Vercel Integration (팀장이 Vercel Integration Console에서 만든 것). Client Secret은 봉인 */
  vercel?: { slug: string; clientId: string; sealedSecret: string; savedAt: string };
}

const file = (env: NodeJS.ProcessEnv = process.env) => resolve(env.CP_SETUP_FILE ?? ".data/setup.json");

export function readSetup(env: NodeJS.ProcessEnv = process.env): SetupFile {
  const f = file(env);
  if (!existsSync(f)) return {};
  try {
    return JSON.parse(readFileSync(f, "utf8")) as SetupFile;
  } catch {
    return {};
  }
}

export function writeSetup(s: SetupFile, env: NodeJS.ProcessEnv = process.env) {
  const f = file(env);
  mkdirSync(dirname(f), { recursive: true });
  writeFileSync(f, JSON.stringify(s, null, 2), { mode: 0o600 });
}

export function saveGithubApp(
  g: Omit<StoredGithubApp, "sealed" | "createdAt"> & { clientSecret: string; privateKey: string; webhookSecret: string },
  extra: { webhookProxyUrl?: string; adminLogin?: string } = {},
  env: NodeJS.ProcessEnv = process.env,
) {
  const s = readSetup(env);
  s.github = {
    appId: g.appId,
    slug: g.slug,
    clientId: g.clientId,
    owner: g.owner,
    htmlUrl: g.htmlUrl,
    createdAt: new Date().toISOString(),
    sealed: { clientSecret: seal(g.clientSecret), privateKey: seal(g.privateKey), webhookSecret: seal(g.webhookSecret) },
  };
  if (extra.webhookProxyUrl) s.webhookProxyUrl = extra.webhookProxyUrl;
  if (extra.adminLogin) {
    s.adminLogin = extra.adminLogin;
    s.adminApplied = false;
  }
  writeSetup(s, env);
}

/** 저장된 설정으로 env의 빈 칸을 채운다. 반환: 무엇을 채웠는지 (로그용, 비밀값 없음) */
export function applyStoredSetup(env: NodeJS.ProcessEnv = process.env): string[] {
  const s = readSetup(env);
  const filled: string[] = [];
  const put = (k: string, v: string | undefined) => {
    if (v && !env[k]) {
      env[k] = v;
      filled.push(k);
    }
  };
  if (s.github && !env.GITHUB_APP_ID) {
    put("GITHUB_APP_ID", s.github.appId);
    put("GITHUB_APP_SLUG", s.github.slug);
    put("GITHUB_APP_CLIENT_ID", s.github.clientId);
    put("GITHUB_APP_CLIENT_SECRET", open(s.github.sealed.clientSecret));
    put("GITHUB_APP_PRIVATE_KEY", open(s.github.sealed.privateKey));
    put("GITHUB_WEBHOOK_SECRET", open(s.github.sealed.webhookSecret));
    // 로그인도 같은 App으로 (따로 OAuth App을 만들 필요가 없다)
    if (!env.GITHUB_CLIENT_ID) {
      put("GITHUB_CLIENT_ID", s.github.clientId);
      put("GITHUB_CLIENT_SECRET", open(s.github.sealed.clientSecret));
      if (!env.AUTH_MODE) put("AUTH_MODE", "github");
    }
  }
  if (s.webhookProxyUrl && !env.WEBHOOK_PROXY_URL) {
    env.CP_RELAY_URL = s.webhookProxyUrl; // .env의 WEBHOOK_PROXY_URL은 별도 중계 창이 맡는다. 저장된 채널은 API가 직접 중계
    filled.push("CP_RELAY_URL");
  }
  return filled;
}

/** 처음 설정 코드: GitHub App이 없을 때만 만든다. 서버 콘솔과 .data/setup-code.txt 에서 확인 (화면에서 설정할 사람이 서버 주인인지 확인) */
export function setupCode(env: NodeJS.ProcessEnv = process.env): string {
  const f = resolve(dirname(file(env)), "setup-code.txt");
  if (existsSync(f)) return readFileSync(f, "utf8").trim();
  const code = randomBytes(5).toString("hex").toUpperCase();
  mkdirSync(dirname(f), { recursive: true });
  writeFileSync(f, code, { mode: 0o600 });
  return code;
}

/** 처음 설정을 한 사람을 첫 프로젝트의 팀장으로 (프로젝트가 없으면 하나 만든다). 한 번만 한다 */
export async function applyAdmin(db: import("../db/client.js").Db, env: NodeJS.ProcessEnv = process.env): Promise<string | null> {
  const s = readSetup(env);
  if (!s.adminLogin || s.adminApplied) return null;
  const { memberships, organizations, projects, users } = await import("../db/schema.js");
  const { and, eq, sql } = await import("drizzle-orm");
  let [p] = await db.select().from(projects).limit(1);
  if (!p) {
    const [org] = await db.insert(organizations).values({ name: "내 조직" }).returning();
    [p] = await db
      .insert(projects)
      .values({ orgId: org!.id, key: "PRJ", name: "첫 프로젝트", ticketTemplate: { version: 1, topics: ["일반"], maxChildren: 10, requireAcceptanceCriteria: true } })
      .returning();
  }
  let [u] = await db.select().from(users).where(sql`lower(${users.githubLogin}) = lower(${s.adminLogin})`);
  if (!u) [u] = await db.insert(users).values({ githubLogin: s.adminLogin, name: s.adminLogin }).returning();
  const [m] = await db.select().from(memberships).where(and(eq(memberships.projectId, p!.id), eq(memberships.userId, u!.id)));
  if (!m) await db.insert(memberships).values({ projectId: p!.id, userId: u!.id, orgId: p!.orgId, role: "lead" });
  else if (m.role !== "lead") await db.update(memberships).set({ role: "lead" }).where(and(eq(memberships.projectId, p!.id), eq(memberships.userId, u!.id)));
  writeSetup({ ...s, adminApplied: true }, env);
  return `${s.adminLogin} → ${p!.key} 팀장`;
}
