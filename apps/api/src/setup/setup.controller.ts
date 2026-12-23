/**
 * 처음 설정: "GitHub App 자동 만들기" (GitHub App Manifest 흐름).
 *   1) 화면이 POST /setup/github/start {code, owner?} → GitHub의 App 만들기 주소와 미리 채운 설정(manifest)을 받는다
 *   2) 브라우저가 그 설정을 GitHub에 보내고, 사람은 "Create GitHub App" 한 번만 누른다
 *   3) GitHub이 /setup/github/done?code=… 로 돌려보내면, 그 code로 App ID·개인 키·웹훅 비밀·Client ID/Secret을 받아 저장하고
 *      서버를 다시 시작한다 (.env를 손으로 고칠 필요 없음)
 * 이미 GitHub App이 설정된 서버에서는 막는다. 처음 설정 코드(서버 콘솔·데이터 폴더의 setup-code.txt)를 아는 사람만 시작할 수 있다.
 */
import { randomBytes, timingSafeEqual } from "node:crypto";
import { existsSync, utimesSync } from "node:fs";
import { fileURLToPath } from "node:url";
import { Body, Controller, Get, Inject, Post, Query, Res } from "@nestjs/common";
import type { FastifyReply } from "fastify";
import { z } from "zod";
import type { AuthConfig } from "../auth/config.js";
import { ProjectKey } from "../domain/projects.service.js";
import { DomainError } from "../domain/errors.js";
import { AUTH_CONFIG } from "../http/auth.controller.js";
import { readSetup, saveGithubApp, setupCode } from "./store.js";
import { unreachableFromInternet } from "../infra/reachable.js";

const states = new Map<string, { at: number; webhookProxyUrl?: string; owner: string | null; adminLogin: string; firstProject?: { key?: string; name?: string } }>();
const STATE_TTL = 30 * 60_000;

/** GitHub 이 직접 닿을 수 없는 주소(이 PC·사내망)면 웹훅은 중계 채널로 */
const isLocal = unreachableFromInternet;

/** 서버를 다시 시작한다: 개발 실행(tsx watch)이면 main.ts 시각을 바꿔 다시 띄우게 하고, 아니면 종료해 프로세스 관리자가 다시 띄운다 */
export function requestRestart() {
  setTimeout(() => {
    if (process.env.CP_RESTART === "exit") {
      // 내장 DB 를 닫고 끝내도록 main.ts 의 정상 종료를 부른다 (없으면 바로 끝낸다). 띄운 쪽이 다시 띄운다
      if (process.listenerCount("SIGTERM") > 0) process.emit("SIGTERM", "SIGTERM");
      else process.exit(0);
      return;
    }
    const main = fileURLToPath(new URL("../main.ts", import.meta.url));
    if (existsSync(main)) {
      const t = new Date();
      utimesSync(main, t, t);
    } else process.exit(0);
  }, 800);
}

export interface SetupDeps {
  githubWeb: string;
  githubApi: string;
  /** smee 새 채널 만들기 (테스트에서 바꿔 끼운다) */
  newRelayChannel: () => Promise<string>;
  restart: () => void;
}
export const SETUP_DEPS = Symbol("SETUP_DEPS");

export function defaultSetupDeps(env: NodeJS.ProcessEnv = process.env): SetupDeps {
  return {
    githubWeb: (env.GITHUB_OAUTH_BASE ?? "https://github.com").replace(/\/$/, ""),
    githubApi: (env.GITHUB_API_BASE ?? "https://api.github.com").replace(/\/$/, ""),
    newRelayChannel: async () => {
      const r = await fetch("https://smee.io/new", { redirect: "manual" });
      const loc = r.headers.get("location");
      if (!loc || !/^https:\/\/smee\.io\/[A-Za-z0-9_-]+$/.test(loc)) throw new Error("웹훅 중계 채널을 만들지 못했습니다 (smee.io)");
      return loc;
    },
    restart: requestRestart,
  };
}

function checkCode(given: string) {
  const want = Buffer.from(setupCode());
  const got = Buffer.from(given.trim().toUpperCase());
  if (want.length !== got.length || !timingSafeEqual(want, got)) throw new DomainError("forbidden", "처음 설정 코드가 맞지 않습니다. 코드는 서버를 켠 창이나 서버 로그에 있습니다 (팀 서버면 그 PC 의 팀 서버 화면)");
}

@Controller("setup")
export class SetupController {
  constructor(
    @Inject(AUTH_CONFIG) private readonly cfg: AuthConfig,
    @Inject(SETUP_DEPS) private readonly deps: SetupDeps,
  ) {}

  private configured() {
    return !!process.env.GITHUB_APP_ID;
  }

  /** 무엇이 설정되어 있는지 (비밀값 없음). 로그인 전에도 볼 수 있다 */
  @Get("status")
  status() {
    const s = readSetup();
    return {
      githubApp: this.configured()
        ? { configured: true, source: s.github && s.github.appId === process.env.GITHUB_APP_ID ? "자동 설정" : ".env", slug: process.env.GITHUB_APP_SLUG ?? null, owner: s.github?.owner ?? null }
        : { configured: false },
      authMode: this.cfg.mode,
      teamServer: this.cfg.teamServer,
      webhook: process.env.WEBHOOK_PROXY_URL ? "중계(.env)" : process.env.CP_RELAY_URL ? "중계(자동)" : isLocal(this.cfg.apiPublicUrl) ? "없음" : "직접",
    };
  }

  @Post("github/start")
  async start(@Body() body: unknown) {
    if (this.configured()) throw new DomainError("conflict", "이미 GitHub App이 설정되어 있습니다");
    const b = z
      .object({
        code: z.string().min(4).max(40),
        adminLogin: z.string().trim().regex(/^[A-Za-z0-9-]{1,39}$/, "내 GitHub 아이디를 넣어 주세요 (팀장으로 등록됩니다)"),
        owner: z.string().trim().regex(/^[A-Za-z0-9-]{1,39}$/, "조직 이름 형식이 아닙니다").optional().or(z.literal("")),
        /** 첫 프로젝트의 키·이름. 비우면 PRJ · 첫 프로젝트 */
        projectKey: ProjectKey.optional().or(z.literal("")),
        projectName: z.string().trim().max(60, "프로젝트 이름은 60자까지입니다").optional(),
      })
      .safeParse(body ?? {});
    if (!b.success) throw new DomainError("invalid", b.error.issues[0]?.message ?? "처음 설정 코드가 필요합니다");
    checkCode(b.data.code);
    const api = this.cfg.apiPublicUrl;
    // 웹훅: 공개 주소면 바로, 이 PC·사내망 주소면 중계 채널을 만들어 그리로
    let hookUrl = `${api}/github/webhook`;
    let webhookProxyUrl: string | undefined;
    if (isLocal(api)) {
      webhookProxyUrl = process.env.WEBHOOK_PROXY_URL || (await this.deps.newRelayChannel());
      hookUrl = webhookProxyUrl;
    }
    const state = randomBytes(16).toString("hex");
    for (const [k, v] of states) if (Date.now() - v.at > STATE_TTL) states.delete(k);
    const firstProject = b.data.projectKey || b.data.projectName ? { key: b.data.projectKey || undefined, name: b.data.projectName || undefined } : undefined;
    states.set(state, { at: Date.now(), webhookProxyUrl, owner: b.data.owner || null, adminLogin: b.data.adminLogin, firstProject });
    const manifest = {
      name: `Baton ${randomBytes(3).toString("hex")}`,
      url: this.cfg.webOrigins[0] ?? api,
      description: "Baton: 티켓·제출·배포를 GitHub 저장소와 이어 줍니다",
      hook_attributes: { url: hookUrl, active: true },
      redirect_url: `${api}/setup/github/done`,
      // 첫 주소는 설치를 마친 뒤 돌아올 곳, 둘째는 로그인 (같은 App으로 로그인하므로 OAuth App이 따로 필요 없다)
      callback_urls: [`${api}/github/setup`, `${api}/auth/github/callback`],
      setup_url: `${api}/github/setup`,
      setup_on_update: true,
      public: false,
      default_permissions: {
        metadata: "read",
        contents: "write",
        administration: "write",
        pull_requests: "write",
        // 이미 쓰던 이슈를 티켓으로 가져온다
        issues: "read",
        deployments: "write",
        actions: "read",
        secrets: "write",
        actions_variables: "write",
        environments: "write",
        // DB 파이프라인 원클릭 설치: 워크플로 파일을 PR로 넣는다
        workflows: "write",
      },
      default_events: ["pull_request", "push", "deployment_protection_rule"],
    };
    const action = b.data.owner
      ? `${this.deps.githubWeb}/organizations/${b.data.owner}/settings/apps/new?state=${state}`
      : `${this.deps.githubWeb}/settings/apps/new?state=${state}`;
    return { action, manifest: JSON.stringify(manifest), webhook: webhookProxyUrl ? "중계 채널" : "직접" };
  }

  /** GitHub이 App을 만든 뒤 돌려보내는 곳 */
  @Get("github/done")
  async done(@Query() q: Record<string, string>, @Res() reply: FastifyReply) {
    const web = this.cfg.webOrigins[0] ?? "http://localhost:5173";
    const back = (p: Record<string, string>) => reply.status(302).header("location", `${web}/?${new URLSearchParams(p)}`).send();
    const st = q.state ? states.get(q.state) : undefined;
    if (!st || Date.now() - st.at > STATE_TTL) return back({ setup_error: "설정 요청이 만료되었거나 올바르지 않습니다. 처음부터 다시 해 주세요" });
    states.delete(q.state!);
    if (this.configured()) return back({ setup_error: "이미 GitHub App이 설정되어 있습니다" });
    if (!q.code || !/^[A-Za-z0-9_-]{4,100}$/.test(q.code)) return back({ setup_error: "GitHub이 코드를 주지 않았습니다" });
    let j: { id: number; slug: string; client_id: string; client_secret: string; webhook_secret: string; pem: string; html_url: string; owner?: { login?: string } };
    try {
      const r = await fetch(`${this.deps.githubApi}/app-manifests/${q.code}/conversions`, { method: "POST", headers: { accept: "application/vnd.github+json" } });
      if (!r.ok) throw new Error(`GitHub 응답 ${r.status}`);
      j = (await r.json()) as typeof j;
    } catch (e) {
      return back({ setup_error: `App 정보를 받지 못했습니다: ${(e as Error).message}` });
    }
    await saveGithubApp(
      {
        appId: String(j.id),
        slug: j.slug,
        clientId: j.client_id,
        owner: j.owner?.login ?? st.owner ?? "",
        htmlUrl: j.html_url,
        clientSecret: j.client_secret,
        privateKey: j.pem,
        webhookSecret: j.webhook_secret,
      },
      { webhookProxyUrl: st.webhookProxyUrl, adminLogin: st.adminLogin, firstProject: st.firstProject },
    );
    this.deps.restart();
    return back({ setup: "github_app", slug: j.slug });
  }
}
