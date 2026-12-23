/**
 * Baton VS Code 확장.
 * - 사이드바 "내 티켓": 상태별로 묶어 보여 주고, 항목 버튼으로 동기화·제출·Claude로 작업 시작
 * - 로그인: GitHub 모드는 기본 브라우저 + 루프백(데스크톱 앱·CLI와 같은 방식), 개발 모드는 아이디 입력
 * - 토큰: VS Code SecretStorage (OS 자격 증명 저장소)
 * 동기화·제출 로직은 데스크톱 앱·CLI와 같은 @cp/agent를 쓴다.
 */
import { existsSync } from "node:fs";
import { homedir } from "node:os";
import { join } from "node:path";
import * as vscode from "vscode";
import {
  ApiError,
  collectChanges,
  CpClient,
  desktopLogin,
  type Project,
  SyncBlocked,
  syncWorkspace,
  ticketContext,
  ticketDir,
  writeContextFile,
  currentBranch,
} from "@cp/agent";
import { contextValue, groupTickets, submissionsDocument, type TicketRow, ticketTooltip } from "./model";

const SECRET = "baton.token";

type Node = { kind: "group"; label: string; tickets: TicketRow[] } | { kind: "ticket"; t: TicketRow };

/** 설정 값. 새 이름(baton.*)에 없으면 이름을 바꾸기 전의 controlPlane.* 값을 쓴다 */
function setting(key: string, fallback: string): string {
  const pick = (section: string) => {
    const i = vscode.workspace.getConfiguration(section).inspect<string>(key);
    return i?.workspaceFolderValue ?? i?.workspaceValue ?? i?.globalValue;
  };
  return pick("baton") ?? pick("controlPlane") ?? fallback;
}
/** 문서\Baton. 예전 문서\Control Plane 만 있으면 그것을 (데스크톱 앱·CLI 와 같은 규칙) */
function defaultRoot() {
  const next = join(homedir(), "Documents", "Baton");
  const old = join(homedir(), "Documents", "Control Plane");
  return !existsSync(next) && existsSync(old) ? old : next;
}

class TicketsProvider implements vscode.TreeDataProvider<Node> {
  private emitter = new vscode.EventEmitter<Node | undefined>();
  readonly onDidChangeTreeData = this.emitter.event;
  showAll = false;
  rows: TicketRow[] = [];
  projects: Project[] = [];
  me?: { id: string; login: string; name: string };

  constructor(private readonly ext: Extension) {}

  refresh() {
    this.emitter.fire(undefined);
  }

  getTreeItem(n: Node): vscode.TreeItem {
    if (n.kind === "group") {
      const item = new vscode.TreeItem(`${n.label} (${n.tickets.length})`, vscode.TreeItemCollapsibleState.Expanded);
      item.contextValue = "group";
      return item;
    }
    const t = n.t;
    const item = new vscode.TreeItem(`${t.key} ${t.title}`, vscode.TreeItemCollapsibleState.None);
    item.description = t.branch ? t.branch.replace(/^draft\//, "") : "브랜치 없음";
    item.tooltip = ticketTooltip(t);
    item.contextValue = contextValue(t);
    item.iconPath = new vscode.ThemeIcon(t.branch ? "git-branch" : "circle-outline");
    return item;
  }

  async getChildren(n?: Node): Promise<Node[]> {
    if (n?.kind === "group") return n.tickets.map((t) => ({ kind: "ticket", t }));
    if (n) return [];
    const client = await this.ext.client(false);
    if (!client) return [];
    try {
      const me = await client.me();
      this.me = me.user;
      this.projects = me.projects;
      const rows: TicketRow[] = [];
      for (const p of me.projects) {
        const q: Record<string, string> = this.showAll ? {} : { assigneeId: me.user.id };
        for (const t of await client.tickets(p.id, q)) {
          rows.push({ ...t, projectId: p.id, projectKey: p.key, mine: t.assigneeId === me.user.id });
        }
      }
      this.rows = rows;
      return groupTickets(rows, { hideClosed: !this.showAll }).map((g) => ({ kind: "group", label: g.label, tickets: g.tickets }));
    } catch (e) {
      await this.ext.handleError(e);
      return [];
    }
  }
}

class Extension {
  tree!: TicketsProvider;
  constructor(private readonly ctx: vscode.ExtensionContext) {}

  get apiUrl() {
    return setting("apiUrl", "http://localhost:4310").replace(/\/$/, "");
  }
  get root() {
    return setting("workspaceDir", "") || defaultRoot();
  }

  async client(ask = true): Promise<CpClient | null> {
    const token = await this.ctx.secrets.get(SECRET);
    await vscode.commands.executeCommand("setContext", "baton.loggedIn", !!token);
    if (token) return new CpClient(this.apiUrl, token);
    if (ask) void vscode.window.showWarningMessage("Baton에 로그인하세요.", "로그인").then((a) => a && this.login());
    return null;
  }

  async handleError(e: unknown) {
    if (e instanceof ApiError && e.status === 401) {
      await this.ctx.secrets.delete(SECRET);
      await vscode.commands.executeCommand("setContext", "baton.loggedIn", false);
      void vscode.window.showWarningMessage("로그인이 만료되었습니다. 다시 로그인하세요.", "로그인").then((a) => a && this.login());
      return;
    }
    void vscode.window.showErrorMessage(e instanceof Error ? e.message : String(e));
  }

  async login() {
    try {
      const cfg = (await (await fetch(`${this.apiUrl}/auth/config`)).json()) as { mode: "dev" | "github" };
      let token: string;
      if (cfg.mode === "dev") {
        const login = await vscode.window.showInputBox({ prompt: "개발 모드 서버입니다. 사용할 아이디 (예: demo-planner)" });
        if (!login) return;
        const r = await fetch(`${this.apiUrl}/auth/dev/token`, {
          method: "POST",
          headers: { "content-type": "application/json" },
          body: JSON.stringify({ login, name: "VS Code" }),
        });
        const j = (await r.json()) as { token?: string; message?: string };
        if (!j.token) throw new Error(j.message ?? "토큰을 받지 못했습니다");
        token = j.token;
      } else {
        token = (
          await vscode.window.withProgress(
            { location: vscode.ProgressLocation.Notification, title: "브라우저에서 GitHub 로그인을 마치세요…", cancellable: false },
            () =>
              desktopLogin({
                apiUrl: this.apiUrl,
                kind: "cli",
                tokenName: `VS Code on ${vscode.env.machineId.slice(0, 8)}`,
                open: async (url) => void (await vscode.env.openExternal(vscode.Uri.parse(url))),
              }),
          )
        ).token;
      }
      await this.ctx.secrets.store(SECRET, token);
      const me = await new CpClient(this.apiUrl, token).me();
      void vscode.window.showInformationMessage(`${me.user.name} (@${me.user.login}) 로 로그인했습니다.`);
      await vscode.commands.executeCommand("setContext", "baton.loggedIn", true);
      this.tree.refresh();
    } catch (e) {
      await this.handleError(e);
    }
  }

  async logout() {
    const c = await this.client(false);
    if (c) await c.logout().catch(() => {});
    await this.ctx.secrets.delete(SECRET);
    await vscode.commands.executeCommand("setContext", "baton.loggedIn", false);
    this.tree.refresh();
  }

  /** 티켓의 저장소 이름 (작업 폴더 위치 계산) */
  private async repo(c: CpClient, t: TicketRow) {
    // GitHub, 없으면 GitLab, Azure DevOps, Bitbucket 순서
    const { link } = await c.repo(t.projectId);
    if (!link) throw new Error("프로젝트에 연결된 저장소가 없습니다");
    if (!t.branch) throw new Error(`${t.key}에는 아직 draft 브랜치가 없습니다 (웹 화면에서 만드세요)`);
    return { fullName: link.fullName, branch: t.branch };
  }

  async sync(t: TicketRow, quiet = false) {
    const c = await this.client();
    if (!c) return;
    const { branch } = await this.repo(c, t);
    const tok = await c.readToken(t.projectId);
    const r = await vscode.window.withProgress({ location: vscode.ProgressLocation.Notification, title: `${t.key} 동기화 중…` }, () =>
      syncWorkspace({ root: this.root, fullName: tok.fullName, cloneUrl: tok.cloneUrl, branch, token: tok.token ?? undefined, username: tok.username }).catch((e: Error) => {
        // 토큰 없이 받는 저장소(Azure DevOps·Bitbucket)는 로그인 안내를 붙인다
        throw !tok.token && tok.note ? new Error(`${e.message} ${tok.note}`) : e;
      }),
    );
    if (!quiet) {
      const label = { clone: "처음 받았습니다", updated: "새 커밋을 받았습니다", unchanged: "이미 최신입니다" }[r.action];
      void vscode.window.showInformationMessage(`${t.key}: ${label} (${r.head.slice(0, 7)})${r.notice ? ` · ${r.notice}` : ""}`, "작업 폴더 열기").then(
        (a) => a && vscode.commands.executeCommand("vscode.openFolder", vscode.Uri.file(r.dir), { forceNewWindow: true }),
      );
    }
    return r;
  }

  async submit(t: TicketRow) {
    const c = await this.client();
    if (!c) return;
    const { fullName, branch } = await this.repo(c, t);
    const r = await collectChanges({ root: this.root, fullName, branch });
    if (r.changes.length === 0) return void vscode.window.showInformationMessage("작업 폴더에 바뀐 파일이 없습니다.");
    const label = { add: "추가", modify: "수정", delete: "삭제" } as const;
    const picked = await vscode.window.showQuickPick(
      r.changes.map((x) => ({ label: `${label[x.action]}  ${x.path}`, picked: true, change: x })),
      { canPickMany: true, title: `${t.key} 제출할 파일 (${r.changes.length}개)`, placeHolder: "빼고 싶은 파일은 체크를 끄세요" },
    );
    if (!picked?.length) return;
    const message = await vscode.window.showInputBox({ prompt: `${t.key} 제출 설명`, placeHolder: "무엇을 바꿨는지 한두 줄로", validateInput: (v) => (v.trim() ? null : "설명을 적어 주세요") });
    if (!message) return;
    const s = await c.submit(t.projectId, t.id, {
      baseSha: r.baseSha,
      message,
      changes: picked.map((p) => ({ path: p.change.path, action: p.change.action, contentBase64: p.change.contentBase64 })),
    });
    void vscode.window.showInformationMessage(`${t.key} 제출 #${s.number} (파일 ${s.files.length}개). 검토 후 draft 브랜치에 커밋됩니다.`);
    this.tree.refresh();
  }

  async submissions(t: TicketRow) {
    const c = await this.client();
    if (!c) return;
    const subs = await c.submissions(t.projectId, t.id);
    const members = this.tree.projects.find((p) => p.id === t.projectId)?.members ?? [];
    const doc = await vscode.workspace.openTextDocument({
      language: "diff",
      content: submissionsDocument(t, subs, (id) => members.find((m) => m.userId === id)?.name ?? "알 수 없음"),
    });
    await vscode.window.showTextDocument(doc, { preview: true });
  }

  /** 동기화(로컬 변경이 있으면 건너뜀) 후 작업 폴더에서 Claude Code를 터미널로 시작한다. */
  async startClaude(t: TicketRow) {
    const c = await this.client();
    if (!c) return;
    const { fullName } = await this.repo(c, t);
    let dir = ticketDir(this.root, fullName, t.branch!);
    try {
      dir = (await this.sync(t, true))!.dir;
    } catch (e) {
      if (!(e instanceof SyncBlocked)) throw e;
      if ((await currentBranch(dir)) !== t.branch) throw e;
      void vscode.window.showWarningMessage(`${e.message} → 동기화하지 않고 지금 작업 폴더에서 시작합니다.`);
    }
    const { ticket, spec } = await c.ticket(t.projectId, t.id);
    const file = writeContextFile(t.key, ticketContext(ticket, { repo: fullName, dir, spec }));
    const term = vscode.window.createTerminal({ name: `${t.key} · Claude`, cwd: dir });
    term.show();
    term.sendText(`claude --append-system-prompt-file "${file}"`);
  }
}

export function activate(ctx: vscode.ExtensionContext) {
  const ext = new Extension(ctx);
  ext.tree = new TicketsProvider(ext);
  ctx.subscriptions.push(vscode.window.registerTreeDataProvider("baton.tickets", ext.tree));
  const onTicket = (fn: (t: TicketRow) => Promise<unknown>) => async (n?: Node) => {
    if (n?.kind !== "ticket") return;
    try {
      await fn(n.t);
    } catch (e) {
      await ext.handleError(e);
    }
  };
  const reg = (id: string, fn: (...a: any[]) => unknown) => ctx.subscriptions.push(vscode.commands.registerCommand(id, fn));
  reg("baton.login", () => ext.login());
  reg("baton.logout", () => ext.logout());
  reg("baton.refresh", () => ext.tree.refresh());
  reg("baton.toggleAll", () => {
    ext.tree.showAll = !ext.tree.showAll;
    void vscode.window.setStatusBarMessage(ext.tree.showAll ? "프로젝트 전체 티켓" : "내 티켓", 2000);
    ext.tree.refresh();
  });
  reg("baton.sync", onTicket((t) => ext.sync(t)));
  reg("baton.submit", onTicket((t) => ext.submit(t)));
  reg("baton.submissions", onTicket((t) => ext.submissions(t)));
  reg("baton.startClaude", onTicket((t) => ext.startClaude(t)));
  reg(
    "baton.openFolder",
    onTicket(async (t) => {
      const c = await ext.client();
      if (!c) return;
      const { link } = await c.repo(t.projectId);
      if (!link) throw new Error("프로젝트에 연결된 저장소가 없습니다");
      if (!t.branch) throw new Error(`${t.key}에는 아직 draft 브랜치가 없습니다`);
      await vscode.commands.executeCommand("vscode.openFolder", vscode.Uri.file(ticketDir(ext.root, link.fullName, t.branch)), { forceNewWindow: true });
    }),
  );
  reg(
    "baton.copyContext",
    onTicket(async (t) => {
      const c = await ext.client();
      if (!c) return;
      const { ticket, spec } = await c.ticket(t.projectId, t.id);
      await vscode.env.clipboard.writeText(ticketContext(ticket, { spec }));
      void vscode.window.showInformationMessage(`${t.key} 맥락을 복사했습니다.`);
    }),
  );
  reg(
    "baton.openInBrowser",
    onTicket(async () => {
      const web = setting("webUrl", "http://localhost:5173");
      await vscode.env.openExternal(vscode.Uri.parse(web));
    }),
  );
  void ext.client(false);
}

export function deactivate() {}
