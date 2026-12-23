/**
 * baton: Baton 명령줄 도구.
 *   baton login [--api URL] [--as 아이디(개발 모드)]   로그인 (GitHub 모드: 기본 브라우저). --api 가 없으면 지난 서버 → 4310 → 4000
 *   baton logout | whoami
 *   baton tickets [--all] [--json]                     내 티켓 (--all: 프로젝트 전체)
 *   baton show <KEY> [--json]                          티켓 상세
 *   baton sync <KEY> [--json]                          draft 브랜치를 내 PC로 가져오기·최신으로
 *   baton changes <KEY> [--json]                       제출할 바뀐 파일
 *   baton submit <KEY> -m "설명" [--json]              제출
 *   baton context <KEY>                                AI 에이전트에게 줄 티켓 맥락(마크다운)
 *   baton path <KEY>                                   작업 폴더 경로
 *   baton start <KEY> [--no-claude]                    동기화 후 작업 폴더에서 Claude Code 시작
 *   baton clean [--dry-run]                            완료·취소된 내 티켓의 작업 폴더 정리
 *   baton kit [폴더]                                  공통 Claude Code 키트 넣기 - kit.ts
 *   baton db …                                         DB 사본 (마스킹 덤프·복원·스냅샷·드리프트) - db.ts
 */
import { spawn } from "node:child_process";
import { dbCommand, DB_FLAGS, DB_HELP } from "./db.js";
import { KIT_HELP, kitCommand } from "./kit.js";
import { existsSync } from "node:fs";
import { hostname, homedir } from "node:os";
import { join } from "node:path";
import {
  ApiError,
  collectChanges,
  CpClient,
  CredentialStore,
  desktopLogin,
  STATUS_LABEL,
  SyncBlocked,
  syncWorkspace,
  ticketContext,
  ticketDir,
  removeTicketWorkspace,
  writeContextFile,
  currentBranch,
  withLegacyEnv,
} from "@cp/agent";

export interface Io {
  out: (s: string) => void;
  err: (s: string) => void;
  env: NodeJS.ProcessEnv;
  /** 브라우저 열기 (테스트에서 바꿔 끼운다) */
  open?: (url: string) => Promise<void>;
  store?: CredentialStore;
  /** 클립보드에 넣기 (테스트에서 바꿔 끼운다) */
  copy?: (text: string) => Promise<boolean>;
  /** 대화형 프로그램 실행 (start) */
  exec?: (cmd: string, args: string[], cwd: string) => Promise<number>;
}

function parse(argv: string[]) {
  const args: string[] = [];
  const flags: Record<string, string | true> = {};
  for (let i = 0; i < argv.length; i++) {
    const a = argv[i]!;
    if (a === "-m") flags.m = argv[++i] ?? "";
    else if (a.startsWith("--")) {
      const [k, v] = a.slice(2).split("=", 2);
      if (v !== undefined) flags[k!] = v;
      else if (["api", "as", "name", "days", "only", "host", ...DB_FLAGS].includes(k!) && argv[i + 1] && !argv[i + 1]!.startsWith("-")) flags[k!] = argv[++i]!;
      else flags[k!] = true;
    } else args.push(a);
  }
  return { cmd: args[0], args: args.slice(1), flags };
}

/** 작업 폴더. 이름을 바꾸기 전의 문서\Control Plane 만 있으면 그것을 계속 쓴다 (데스크톱 앱과 같은 규칙) */
export const workspaceRoot = (env: NodeJS.ProcessEnv) => {
  if (env.CP_WORKSPACE_DIR) return env.CP_WORKSPACE_DIR;
  const next = join(homedir(), "Documents", "Baton");
  const old = join(homedir(), "Documents", "Control Plane");
  return !existsSync(next) && existsSync(old) ? old : next;
};

async function copyToClipboard(text: string): Promise<boolean> {
  const [cmd, args] = process.platform === "win32" ? ["clip", []] : process.platform === "darwin" ? ["pbcopy", []] : ["xclip", ["-selection", "clipboard"]];
  return new Promise((resolve) => {
    try {
      const p = spawn(cmd, args as string[], { stdio: ["pipe", "ignore", "ignore"] });
      p.on("error", () => resolve(false));
      p.on("close", (code) => resolve(code === 0));
      p.stdin.end(text);
    } catch {
      resolve(false);
    }
  });
}

async function openBrowser(url: string): Promise<void> {
  const [cmd, args] =
    process.platform === "win32"
      ? ["rundll32", ["url.dll,FileProtocolHandler", url]]
      : process.platform === "darwin"
        ? ["open", [url]]
        : ["xdg-open", [url]];
  spawn(cmd, args, { stdio: "ignore", detached: true }).unref();
}

/** --api 를 안 주었을 때 찾아볼 서버: start-desktop(내장 DB) 4310, pnpm dev 4000 */
export const DEFAULT_APIS = ["http://localhost:4310", "http://localhost:4000"];

/** 차례로 /auth/config 를 불러 처음 응답한 Baton 서버를 고른다 */
export async function findApi(candidates: string[], timeoutMs = 3000): Promise<{ url: string; mode: "dev" | "github" }> {
  const tried: string[] = [];
  for (const c of candidates) {
    const url = c.replace(/\/+$/, "");
    if (tried.includes(url)) continue;
    tried.push(url);
    try {
      const r = await fetch(`${url}/auth/config`, { signal: AbortSignal.timeout(timeoutMs) });
      const j = (await r.json()) as { mode?: string };
      if (r.ok && (j.mode === "dev" || j.mode === "github")) return { url, mode: j.mode };
    } catch {
      /* 다음 주소 */
    }
  }
  throw new ApiError(0, `서버(${tried.join(", ")})에 연결할 수 없습니다. --api <서버 주소> 로 알려 주세요`);
}

const HELP = `사용법: baton <명령> [옵션]

  login [--api URL] [--as 아이디]   로그인 (개발 모드에서는 --as 로 사용자 지정)
                                   --api 가 없으면 지난 서버, localhost:4310(start-desktop), localhost:4000(pnpm dev) 순으로 찾음
  logout | whoami
  tickets [--all] [--json]          내 티켓 목록 (--all: 프로젝트 전체)
  show <KEY>                        티켓 상세 (예: baton show PRJ-12)
  sync <KEY>                        draft 브랜치를 내 PC로 가져오기·최신으로 맞추기
  changes <KEY>                     제출할 바뀐 파일
  status <KEY>                      main보다 뒤처졌는지, 겹치는 파일·같은 파일을 고치는 다른 티켓
  catchup <KEY>                     main의 새 변경을 draft 브랜치에 합치기 (이후 sync로 받기)
  submit <KEY> -m "설명"            제출 (개발자·팀장이 검토 후 커밋)
  context <KEY>                     AI 에이전트에게 줄 티켓 맥락
  path <KEY>                        작업 폴더 경로
  start <KEY> [--no-claude] [--json] 동기화 후 작업 폴더에서 Claude Code 시작 (--no-claude: 폴더·맥락 파일만)
  clean [--dry-run]                 완료·취소된 내 티켓의 작업 폴더 정리 (제출 안 한 변경이 있으면 남김)
  token create --name 이름 [--days 90]  CI용 새 API 토큰 (클립보드로, --print 면 화면에)
${KIT_HELP}

${DB_HELP}

공통: --json (기계가 읽는 출력)`;

export async function main(argv: string[], io: Io = { out: console.log, err: console.error, env: process.env }): Promise<number> {
  io = { ...io, env: withLegacyEnv(io.env) };
  const { cmd, args, flags } = parse(argv);
  const store = io.store ?? new CredentialStore();
  const json = flags.json === true;
  const print = (human: string, data: unknown) => io.out(json ? JSON.stringify(data, null, 2) : human);

  const session = async () => {
    const login = await store.load(io.env);
    if (!login) throw new ApiError(401, "로그인이 필요합니다: baton login --api <서버 주소>");
    return new CpClient(login.apiUrl, login.token);
  };
  const keyArg = () => {
    const k = args[0];
    if (!k) throw new ApiError(400, `티켓 키가 필요합니다. 예: baton ${cmd} PRJ-12`);
    return k;
  };
  /** 티켓·저장소 확인 (동기화·제출·경로 공통) */
  const target = async (c: CpClient) => {
    const found = await c.findTicket(keyArg());
    if (!found.ticket.branch) throw new ApiError(400, `${found.ticket.key}에는 아직 draft 브랜치가 없습니다 (웹 화면의 티켓 상세에서 만드세요)`);
    const gh = await c.repo(found.project.id);
    if (!gh.link) throw new ApiError(400, "프로젝트에 연결된 저장소(GitHub·GitLab)가 없습니다");
    return { ...found, fullName: gh.link.fullName, branch: found.ticket.branch };
  };

  try {
    switch (cmd) {
      case undefined:
      case "help":
      case "--help":
        io.out(HELP);
        return 0;

      case "login": {
        const given = flags.api ?? io.env.BATON_API_URL;
        const last = given ? undefined : await store.load(io.env).catch(() => null);
        const { url: apiUrl, mode } = await findApi(given ? [String(given)] : [...(last?.apiUrl ? [last.apiUrl] : []), ...DEFAULT_APIS]);
        let token: string;
        if (mode === "dev") {
          if (typeof flags.as !== "string") throw new ApiError(400, "개발 모드 서버입니다. --as <아이디> 로 사용자를 지정하세요 (예: --as demo-planner)");
          const r = await fetch(`${apiUrl}/auth/dev/token`, {
            method: "POST",
            headers: { "content-type": "application/json" },
            body: JSON.stringify({ login: flags.as, name: `baton on ${hostname()}` }),
          });
          const j = (await r.json()) as { token?: string; message?: string };
          if (!j.token) throw new ApiError(r.status, j.message ?? "토큰을 받지 못했습니다");
          token = j.token;
        } else {
          io.err("기본 브라우저에서 GitHub 로그인을 마치세요…");
          const qa = io.env.BATON_QA_LOGIN_AS; // 자동 테스트 전용: 브라우저 대신 리다이렉트를 따라간다
          const r = await desktopLogin({
            apiUrl,
            kind: "cli",
            tokenName: `baton on ${hostname()}`,
            open:
              io.open ??
              (qa ? async (url) => void (await fetch(`${url}&login=${encodeURIComponent(qa)}`)) : openBrowser),
          });
          token = r.token;
        }
        const saved = await store.save({ apiUrl, token });
        if (saved.warning) io.err(saved.warning);
        const me = await new CpClient(apiUrl, token).me();
        print(`${me.user.name} (@${me.user.login}) 로 로그인했습니다. 토큰 저장: ${saved.backend}`, { user: me.user, backend: saved.backend });
        return 0;
      }

      case "logout": {
        const login = await store.load(io.env);
        if (login) await new CpClient(login.apiUrl, login.token).logout().catch(() => {});
        await store.clear();
        print("로그아웃했습니다. (서버의 토큰도 폐기)", { ok: true });
        return 0;
      }

      case "whoami": {
        const me = await (await session()).me();
        print(
          `${me.user.name} (@${me.user.login})\n${me.projects.map((p) => `  ${p.key} ${p.name} · ${p.role}`).join("\n")}`,
          me,
        );
        return 0;
      }

      case "tickets": {
        const c = await session();
        const me = await c.me();
        const rows: { key: string; title: string; status: string; branch: string | null; project: string }[] = [];
        for (const p of me.projects) {
          const q: Record<string, string> = flags.all ? {} : { assigneeId: me.user.id };
          for (const t of await c.tickets(p.id, q)) rows.push({ key: t.key, title: t.title, status: t.status, branch: t.branch, project: p.key });
        }
        const order = ["in_progress", "review", "assigned", "backlog", "on_hold", "done", "cancelled"];
        rows.sort((a, b) => order.indexOf(a.status) - order.indexOf(b.status) || a.key.localeCompare(b.key, undefined, { numeric: true }));
        print(
          rows.length
            ? rows.map((r) => `${r.key.padEnd(8)} ${(STATUS_LABEL[r.status] ?? r.status).padEnd(5)} ${r.title}${r.branch ? `  [${r.branch}]` : ""}`).join("\n")
            : flags.all
              ? "티켓이 없습니다."
              : "나에게 할당된 티켓이 없습니다. (프로젝트 전체: baton tickets --all)",
          rows,
        );
        return 0;
      }

      case "show": {
        const { ticket: t } = await (await session()).findTicket(keyArg());
        print(
          [
            `${t.key} ${t.title}`,
            `상태: ${STATUS_LABEL[t.status] ?? t.status}${t.branch ? ` · 브랜치: ${t.branch}` : ""}${t.prUrl ? ` · PR: ${t.prUrl}` : ""}`,
            t.description ? `\n${t.description}` : "",
            t.acceptanceCriteria.length ? `\n완료 조건:\n${t.acceptanceCriteria.map((x) => `  - ${x}`).join("\n")}` : "",
          ]
            .filter(Boolean)
            .join("\n"),
          t,
        );
        return 0;
      }

      case "context": {
        const c = await session();
        const tg = await target(c).catch(async () => ({ ...(await c.findTicket(keyArg())), fullName: undefined }));
        io.out(ticketContext(tg.ticket, { repo: tg.fullName, spec: tg.spec }));
        return 0;
      }

      case "path": {
        const tg = await target(await session());
        io.out(ticketDir(workspaceRoot(io.env), tg.fullName, tg.branch));
        return 0;
      }

      case "sync":
      case "start": {
        const c = await session();
        const tg = await target(c);
        const t = await c.readToken(tg.project.id);
        const syncIt = () =>
          syncWorkspace({ root: workspaceRoot(io.env), fullName: t.fullName, cloneUrl: t.cloneUrl, branch: tg.branch, token: t.token ?? undefined, username: t.username }).catch((e: Error) => {
            // 토큰 없이 받는 저장소(Azure DevOps·Bitbucket)는 로그인 안내를 붙인다
            if (!t.token && t.note && !(e instanceof SyncBlocked)) throw new Error(`${e.message}\n${t.note}`);
            throw e;
          });
        if (cmd === "sync") {
          const r = await syncIt();
          const label = { clone: "처음 받음", updated: "새 커밋을 받음", unchanged: "이미 최신" }[r.action];
          print(`${label} · ${r.branch} @ ${r.head.slice(0, 7)}\n작업 폴더: ${r.dir}${r.notice ? `\n${r.notice}` : ""}`, r);
          return 0;
        }
        // 작업 시작: 로컬 변경 보호로 동기화가 멈추면, 그 작업을 이어 가도록 지금 폴더에서 시작한다.
        let r: { dir: string };
        try {
          const s = await syncIt();
          io.err(`${{ clone: "처음 받음", updated: "새 커밋을 받음", unchanged: "이미 최신" }[s.action]} · 작업 폴더: ${s.dir}${s.notice ? `\n${s.notice}` : ""}`);
          r = s;
        } catch (e) {
          if (!(e instanceof SyncBlocked)) throw e;
          const dir = ticketDir(workspaceRoot(io.env), tg.fullName, tg.branch);
          if (!existsSync(dir)) throw e;
          // 폴더가 이 티켓의 브랜치가 아니면 거기서 시작하면 안 된다 (다른 티켓의 변경이 섞인다)
          if ((await currentBranch(dir)) !== tg.branch) throw e;
          io.err(`${e.message}\n→ 동기화하지 않고 지금 작업 폴더에서 이어서 시작합니다: ${dir}`);
          r = { dir };
        }
        if (!existsSync(join(r.dir, ".claude", "kit.json")))
          io.err("이 저장소에는 공통 키트(안전 훅·QA 스킬)가 없습니다. 넣으려면: baton kit (또는 팀장이 설정 → Claude 공통 키트에서 PR)");
        const ctxFile = writeContextFile(tg.ticket.key, ticketContext(tg.ticket, { repo: tg.fullName, dir: r.dir, spec: tg.spec }));
        if (flags["no-claude"]) {
          // 다른 도구(herdr 등)가 Claude를 직접 띄울 때: 작업 폴더와 맥락 파일만 알려 준다
          io.out(json ? JSON.stringify({ dir: r.dir, contextFile: ctxFile, ticket: tg.ticket.key }) : r.dir);
          return 0;
        }
        const exec =
          io.exec ??
          ((command: string, a: string[], cwd: string) =>
            new Promise<number>((ok) => {
              const p = spawn(command, a, { cwd, stdio: "inherit", shell: process.platform === "win32" });
              p.on("exit", (code) => ok(code ?? 0));
              p.on("error", () => {
                io.err("claude 명령을 찾을 수 없습니다. Claude Code를 설치하세요.");
                ok(127);
              });
            }));
        return exec("claude", ["--append-system-prompt-file", ctxFile], r.dir);
      }

      case "clean": {
        const c = await session();
        const me = await c.me();
        const done: { key: string; dir: string; removed: boolean; reason?: string }[] = [];
        for (const p of me.projects) {
          const gh = await c.repo(p.id).catch(() => null);
          if (!gh?.link) continue;
          for (const t of await c.tickets(p.id, { assigneeId: me.user.id })) {
            if (!t.branch || !["done", "cancelled"].includes(t.status)) continue;
            const dir = ticketDir(workspaceRoot(io.env), gh.link.fullName, t.branch);
            if (!existsSync(dir)) continue;
            if (flags["dry-run"]) done.push({ key: t.key, dir, removed: false, reason: "정리 대상" });
            else done.push({ key: t.key, ...(await removeTicketWorkspace({ root: workspaceRoot(io.env), fullName: gh.link.fullName, branch: t.branch })) });
          }
        }
        print(
          done.length
            ? done.map((d) => `${d.key.padEnd(8)} ${d.removed ? "지움" : `남김 (${d.reason})`}  ${d.dir}`).join("\n")
            : "정리할 작업 폴더가 없습니다 (완료·취소된 내 티켓 기준).",
          done,
        );
        return 0;
      }

      case "changes": {
        const tg = await target(await session());
        const r = await collectChanges({ root: workspaceRoot(io.env), fullName: tg.fullName, branch: tg.branch });
        const label = { add: "추가", modify: "수정", delete: "삭제" } as const;
        print(
          r.changes.length ? r.changes.map((x) => `${label[x.action]}  ${x.path}`).join("\n") : "바뀐 파일이 없습니다.",
          { baseSha: r.baseSha, changes: r.changes.map(({ path, action, bytes }) => ({ path, action, bytes })) },
        );
        return 0;
      }

      case "status": {
        const c = await session();
        const tg = await target(c);
        const s = await c.branchStatus(tg.project.id, tg.ticket.id);
        const list = (fs: string[]) => fs.slice(0, 8).join(", ") + (fs.length > 8 ? ` 외 ${fs.length - 8}개` : "");
        const lines = [
          s.behindBy ? `${s.defaultBranch}보다 ${s.behindBy}커밋 뒤처짐 · ${s.defaultBranch}에서 바뀐 파일: ${list(s.mainFiles)}` : `${s.defaultBranch}의 최신 변경이 들어 있습니다`,
          s.draftFiles.length ? `이 티켓이 고친 파일: ${list(s.draftFiles)}` : "",
          s.overlap.length ? `충돌 주의: ${s.defaultBranch}와 같은 파일을 고침 — ${list(s.overlap)}` : "",
          ...s.others.map((o) => `같은 파일을 고치는 다른 티켓: ${o.key} ${o.title} (${list(o.files)})`),
          s.behindBy && !s.overlap.length ? `→ baton catchup ${tg.ticket.key} 로 합칠 수 있습니다` : "",
        ];
        print(lines.filter(Boolean).join("\n"), s);
        return 0;
      }

      case "catchup": {
        const c = await session();
        const tg = await target(c);
        const r = await c.catchUp(tg.project.id, tg.ticket.id);
        print(
          r.result === "merged"
            ? `${tg.ticket.key}: main 변경을 draft에 합쳤습니다 (커밋 ${r.sha.slice(0, 7)}). baton sync ${tg.ticket.key} 로 내 PC에도 받으세요`
            : `${tg.ticket.key}: 이미 main의 최신 변경이 들어 있습니다`,
          r,
        );
        return 0;
      }

      case "submit": {
        const message = typeof flags.m === "string" ? flags.m.trim() : "";
        if (!message) throw new ApiError(400, '제출 설명이 필요합니다: baton submit PRJ-12 -m "무엇을 바꿨는지"');
        const c = await session();
        const tg = await target(c);
        const r = await collectChanges({ root: workspaceRoot(io.env), fullName: tg.fullName, branch: tg.branch });
        if (r.changes.length === 0) throw new ApiError(400, "바뀐 파일이 없습니다");
        const s = await c.submit(tg.project.id, tg.ticket.id, {
          baseSha: r.baseSha,
          message,
          changes: r.changes.map(({ path, action, contentBase64, mode }) => ({ path, action, contentBase64, mode })),
        });
        print(`${tg.ticket.key} 제출 #${s.number} (파일 ${s.files.length}개). 개발자·팀장이 검토하면 draft 브랜치에 커밋됩니다.`, s);
        return 0;
      }

      case "token": {
        if (args[0] !== "create") throw new ApiError(400, "사용법: baton token create --name ci-db [--days 90] [--print]");
        const name = typeof flags.name === "string" ? flags.name : "ci";
        const days = typeof flags.days === "string" ? Number(flags.days) : 90;
        const c = await session();
        const t = await c.call<{ token: string; expiresAt: string }>("POST", "/auth/tokens", { name, days });
        // 토큰은 기본으로 화면에 내지 않고 클립보드에 넣는다 (터미널 기록·화면 공유에 남지 않게)
        if (flags.print === true || json) {
          print(t.token, t);
        } else {
          const copied = await (io.copy ?? copyToClipboard)(t.token);
          io.out(
            copied
              ? `새 토큰 "${name}"을 클립보드에 복사했습니다 (${t.token.slice(0, 9)}…, ${new Date(t.expiresAt).toLocaleDateString()}까지). 바로 GitHub 비밀(BATON_TOKEN)에 붙여 넣으세요.`
              : `클립보드에 넣지 못했습니다. --print 로 다시 만들어 화면에서 복사하세요 (이번 토큰은 웹에서 폐기하세요).`,
          );
        }
        return 0;
      }

      case "kit":
        return kitCommand(args[0] ?? ".", flags, io.out, io.err);

      case "db":
        return await dbCommand(args, flags, { io, print, session });

      default:
        io.err(`알 수 없는 명령: ${cmd}\n\n${HELP}`);
        return 2;
    }
  } catch (e) {
    const msg = e instanceof ApiError || e instanceof SyncBlocked ? e.message : `오류: ${(e as Error).message}`;
    if (json) io.out(JSON.stringify({ error: msg }));
    else io.err(msg);
    return e instanceof ApiError && e.status === 401 ? 3 : 1;
  }
}
