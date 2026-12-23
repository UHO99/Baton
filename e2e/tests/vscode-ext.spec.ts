/**
 * VS Code 확장 실행 확인 (VS Code 없이). 빌드된 확장 번들을 가짜 vscode 모듈로 불러와
 * 활성화 → 명령 등록 → (개발 모드) 로그인 → "내 티켓" 트리 → 전체 보기 전환을 실제 API 서버로 확인한다.
 */
import { createRequire } from "node:module";
import Module from "node:module";
import { dirname, join, resolve } from "node:path";
import { fileURLToPath } from "node:url";
import { expect, test } from "@playwright/test";

const here = dirname(fileURLToPath(import.meta.url));
const extDir = join(resolve(here, "..", ".."), "apps", "vscode");
const API = "http://localhost:4100";

type Item = { label: string; description?: string; contextValue?: string };

function fakeVscode(answers: { input?: string }) {
  const commands = new Map<string, (...a: unknown[]) => unknown>();
  const secrets = new Map<string, string>();
  const messages: string[] = [];
  let provider: { getChildren: (n?: unknown) => Promise<unknown[]>; getTreeItem: (n: unknown) => Item } | undefined;
  class EventEmitter {
    event = () => ({ dispose() {} });
    fire() {}
  }
  class TreeItem {
    description?: string;
    tooltip?: string;
    contextValue?: string;
    iconPath?: unknown;
    constructor(
      public label: string,
      public collapsibleState: number,
    ) {}
  }
  const vscode = {
    EventEmitter,
    TreeItem,
    ThemeIcon: class {
      constructor(public id: string) {}
    },
    TreeItemCollapsibleState: { None: 0, Collapsed: 1, Expanded: 2 },
    ProgressLocation: { Notification: 15 },
    Uri: { parse: (s: string) => ({ s }), file: (s: string) => ({ s }) },
    window: {
      registerTreeDataProvider: (_id: string, p: typeof provider) => ((provider = p), { dispose() {} }),
      showInputBox: async () => answers.input,
      showInformationMessage: async (m: string) => void messages.push(m),
      showWarningMessage: async (m: string) => void messages.push(m),
      showErrorMessage: async (m: string) => void messages.push(`ERROR ${m}`),
      setStatusBarMessage: () => ({ dispose() {} }),
      withProgress: (_o: unknown, fn: () => Promise<unknown>) => fn(),
    },
    workspace: { getConfiguration: () => ({ get: (k: string, d: unknown) => (k === "apiUrl" ? API : d), inspect: (k: string) => (k === "apiUrl" ? { globalValue: API } : undefined) }) },
    commands: {
      registerCommand: (id: string, fn: (...a: unknown[]) => unknown) => (commands.set(id, fn), { dispose() {} }),
      executeCommand: async () => {},
    },
    env: { machineId: "test-machine-0001", openExternal: async () => true, clipboard: { writeText: async () => {} } },
  };
  const ctx = {
    subscriptions: [] as unknown[],
    secrets: {
      get: async (k: string) => secrets.get(k),
      store: async (k: string, v: string) => void secrets.set(k, v),
      delete: async (k: string) => void secrets.delete(k),
    },
  };
  return { vscode, ctx, commands, secrets, messages, provider: () => provider! };
}

test("VS Code 확장: 활성화 → 로그인(개발 모드) → 내 티켓 트리 → 전체 보기", async () => {
  const fake = fakeVscode({ input: "demo-lead" });
  const orig = (Module as unknown as { _load: (r: string, ...a: unknown[]) => unknown })._load;
  (Module as unknown as { _load: typeof orig })._load = function (request: string, ...rest: unknown[]) {
    return request === "vscode" ? fake.vscode : orig.call(this, request, ...rest);
  };
  try {
    const ext = createRequire(join(extDir, "package.json"))("./dist/extension.js") as { activate: (c: unknown) => void };
    ext.activate(fake.ctx);

    // package.json에 선언한 명령이 모두 등록된다
    const pkg = createRequire(join(extDir, "package.json"))("./package.json") as { contributes: { commands: { command: string }[] } };
    expect([...fake.commands.keys()].sort()).toEqual(pkg.contributes.commands.map((c) => c.command).sort());

    // 로그인 전: 트리는 비어 있다 (환영 화면이 로그인 버튼을 보여 준다)
    expect(await fake.provider().getChildren()).toEqual([]);

    await fake.commands.get("baton.login")!();
    expect(fake.messages.at(-1)).toContain("(@demo-lead) 로 로그인했습니다");
    expect([...fake.secrets.values()][0]).toMatch(/^cpat_/); // 토큰은 SecretStorage에

    const groups = await fake.provider().getChildren();
    const labels = groups.map((g) => fake.provider().getTreeItem(g).label);
    expect(labels.length).toBeGreaterThan(0);
    // 웹 페르소나 테스트에서 팀장이 자기에게 맡긴 "결제 화면 개편"(진행 중)이 보인다
    const inProgress = groups[labels.findIndex((l) => l.startsWith("진행 중"))]!;
    const items = (await fake.provider().getChildren(inProgress)).map((n) => fake.provider().getTreeItem(n));
    expect(items.map((i) => i.label)).toContainEqual(expect.stringContaining("결제 화면 개편"));
    expect(items[0]!.contextValue).toContain("ticket mine");

    // 전체 보기로 바꾸면 다른 사람 티켓도 보인다
    fake.commands.get("baton.toggleAll")!();
    const all = await fake.provider().getChildren();
    const count = (gs: unknown[]) => gs.reduce<number>((n, g) => n + Number(/\((\d+)\)$/.exec(fake.provider().getTreeItem(g).label)![1]), 0);
    expect(count(all)).toBeGreaterThan(count(groups));

    // 로그아웃하면 서버 토큰도 폐기된다
    const token = [...fake.secrets.values()][0]!;
    await fake.commands.get("baton.logout")!();
    expect(fake.secrets.size).toBe(0);
    expect((await fetch(`${API}/me`, { headers: { authorization: `Bearer ${token}` } })).status).toBe(401);
  } finally {
    (Module as unknown as { _load: typeof orig })._load = orig;
  }
});
