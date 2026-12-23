/**
 * 처음 설정 저장소. 화면에서 "GitHub App 자동 만들기"를 마치면 여기에 저장하고,
 * 서버가 시작할 때 .env에 없는 값만 채워 넣는다 (.env가 항상 우선).
 * 비밀값(Client Secret·개인 키·웹훅 비밀)은 봉투 암호화(seal)해서 둔다.
 *
 * 서버는 initSetupStore(db) 로 DB 의 server_settings(key "setup")에 둔다 (디스크 없는 클라우드에서도 재배포 뒤 남게).
 * 예전 파일(.data/setup.json)이 있으면 처음 한 번 DB 로 옮기고 setup.json.moved 로 이름을 바꾼다.
 * initSetupStore 를 부르지 않으면(단위 시험 등) 지금처럼 파일(CP_SETUP_FILE)을 쓴다.
 */
import { randomBytes } from "node:crypto";
import { existsSync, mkdirSync, readFileSync, renameSync, rmSync, writeFileSync } from "node:fs";
import { dirname, resolve } from "node:path";
import { eq, sql } from "drizzle-orm";
import type { Db } from "../db/client.js";
import { serverSettings } from "../db/schema.js";
import { open, seal } from "../deploy/secrets.js";
import { dataDir, dataPath } from "../infra/data-dir.js";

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
  /** 처음 설정 때 고른 첫 프로젝트의 키·이름 (비우면 PRJ · 첫 프로젝트) */
  firstProject?: { key?: string; name?: string };
  /** 로컬 실행용 웹훅 중계 채널 (https://smee.io/…). API가 직접 중계한다 */
  webhookProxyUrl?: string;
  /** Vercel Integration (팀장이 Vercel Integration Console에서 만든 것). Client Secret은 봉인 */
  vercel?: { slug: string; clientId: string; sealedSecret: string; savedAt: string };
}

const file = (env: NodeJS.ProcessEnv = process.env) => (env.CP_SETUP_FILE ? resolve(env.CP_SETUP_FILE) : dataPath("setup.json", env));
const SETUP_KEY = "setup";

/** DB 에 둘 때: 시작할 때 읽어 둔 값 (읽기는 동기로 쓰는 곳이 많아 메모리에 둔다. 쓰기는 DB 에 바로) */
let store: { db: Db; value: SetupFile } | null = null;

function readFile(env: NodeJS.ProcessEnv): SetupFile {
  const f = file(env);
  if (!existsSync(f)) return {};
  try {
    return JSON.parse(readFileSync(f, "utf8")) as SetupFile;
  } catch {
    return {};
  }
}

/** 서버 시작 때 한 번: 설정을 DB 에서 읽는다. 예전 setup.json 이 있고 DB 가 비어 있으면 옮긴다. 반환: 옮겼는지 */
export async function initSetupStore(db: Db, env: NodeJS.ProcessEnv = process.env): Promise<{ moved: boolean }> {
  const [row] = await db.select().from(serverSettings).where(eq(serverSettings.key, SETUP_KEY));
  if (row) {
    store = { db, value: row.value as SetupFile };
    return { moved: false };
  }
  const f = file(env);
  const old = existsSync(f) ? readFile(env) : null;
  store = { db, value: {} };
  if (!old) return { moved: false };
  await save(old);
  renameSync(f, `${f}.moved`);
  return { moved: true };
}

/** 시험용: DB 저장을 끊고 파일 방식으로 되돌린다 */
export function resetSetupStoreForTest() {
  store = null;
}

async function save(value: SetupFile) {
  const s = store!;
  await s.db
    .insert(serverSettings)
    .values({ key: SETUP_KEY, value })
    .onConflictDoUpdate({ target: serverSettings.key, set: { value, updatedAt: sql`now()` } });
  s.value = value;
}

export function readSetup(env: NodeJS.ProcessEnv = process.env): SetupFile {
  if (store) return structuredClone(store.value);
  return readFile(env);
}

export async function writeSetup(s: SetupFile, env: NodeJS.ProcessEnv = process.env): Promise<void> {
  if (store) return save(structuredClone(s));
  const f = file(env);
  mkdirSync(dirname(f), { recursive: true });
  writeFileSync(f, JSON.stringify(s, null, 2), { mode: 0o600 });
}

export async function saveGithubApp(
  g: Omit<StoredGithubApp, "sealed" | "createdAt"> & { clientSecret: string; privateKey: string; webhookSecret: string },
  extra: { webhookProxyUrl?: string; adminLogin?: string; firstProject?: { key?: string; name?: string } } = {},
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
  if (extra.firstProject) s.firstProject = extra.firstProject;
  await writeSetup(s, env);
  // 처음 설정을 마쳤으니 처음 설정 코드는 더 쓸 데가 없다 (데이터 폴더에 남기지 않는다)
  rmSync(setupCodeFile(env), { force: true });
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

/** 처음 설정 코드: GitHub App이 없을 때만 만든다. 서버 콘솔과 데이터 폴더의 setup-code.txt 에서 확인 (화면에서 설정할 사람이 서버 주인인지 확인) */
const setupCodeFile = (env: NodeJS.ProcessEnv) => resolve(env.CP_SETUP_FILE ? dirname(resolve(env.CP_SETUP_FILE)) : dataDir(env), "setup-code.txt");
export function setupCode(env: NodeJS.ProcessEnv = process.env): string {
  const f = setupCodeFile(env);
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
  const key = s.firstProject?.key || "PRJ";
  const name = s.firstProject?.name || "첫 프로젝트";
  let [p] = await db.select().from(projects).limit(1);
  if (!p) {
    const [org] = await db.insert(organizations).values({ name: "내 조직" }).returning();
    [p] = await db
      .insert(projects)
      .values({ orgId: org!.id, key, name, ticketTemplate: { version: 1, topics: ["일반"], maxChildren: 10, requireAcceptanceCriteria: true } })
      .returning();
  } else if (s.firstProject && p.ticketSeq === 0) {
    // 이미 빈 프로젝트가 있으면(티켓 없음) 고른 키·이름으로 바꾼다. 같은 키가 다른 프로젝트에 있으면 키는 그대로
    const [dup] = await db.select({ id: projects.id }).from(projects).where(and(eq(projects.orgId, p.orgId), eq(projects.key, key)));
    const set = dup && dup.id !== p.id ? { name } : { name, key };
    [p] = await db.update(projects).set(set).where(eq(projects.id, p.id)).returning();
  }
  let [u] = await db.select().from(users).where(sql`lower(${users.githubLogin}) = lower(${s.adminLogin})`);
  if (!u) [u] = await db.insert(users).values({ githubLogin: s.adminLogin, name: s.adminLogin }).returning();
  const [m] = await db.select().from(memberships).where(and(eq(memberships.projectId, p!.id), eq(memberships.userId, u!.id)));
  if (!m) await db.insert(memberships).values({ projectId: p!.id, userId: u!.id, orgId: p!.orgId, role: "lead" });
  else if (m.role !== "lead") await db.update(memberships).set({ role: "lead" }).where(and(eq(memberships.projectId, p!.id), eq(memberships.userId, u!.id)));
  await writeSetup({ ...s, adminApplied: true }, env);
  return `${s.adminLogin} → ${p!.key} 팀장`;
}
