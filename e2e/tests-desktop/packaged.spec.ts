/**
 * 설치용으로 묶은 앱(apps/desktop/release/win-unpacked) 점검. 먼저 `pnpm --filter @cp/desktop package --dir`.
 * 묶은 앱이 없으면 건너뛴다.
 * - 처음 실행: 서버를 켤 수 없으므로 서버 주소 화면이 뜨고, 연결하면 웹 화면이 열린다
 * - 묶은 main.js 에서 node-pty(네이티브)·기획서 스킬 파일·아이콘을 찾는다
 */
import { existsSync, mkdtempSync, readFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { dirname, join, resolve } from "node:path";
import { fileURLToPath } from "node:url";
import { _electron as electron, expect, test } from "@playwright/test";

const here = dirname(fileURLToPath(import.meta.url));
const exe = join(resolve(here, "..", ".."), "apps", "desktop", "release", "win-unpacked", "Baton.exe");
const SHOTS = process.env.SHOT_DIR;

test.skip(!existsSync(exe), "묶은 앱이 없습니다 (pnpm --filter @cp/desktop package --dir)");

test("묶은 앱: 처음 실행하면 서버 주소를 묻고, 연결하면 웹 화면이 열린다. 네이티브 모듈·스킬 파일도 찾는다", async () => {
  const serverFile = join(mkdtempSync(join(tmpdir(), "cp-packaged-")), "server.json");
  const env = { ...process.env, CP_SERVER_FILE: serverFile, CP_NO_PROTOCOL: "1", CP_NO_MIGRATE: "1" } as Record<string, string>;
  delete env.CP_API_URL;
  delete env.CP_WEB_URL;
  // 설치한 앱과 설정 폴더를 나누어 쓴다 (묶은 앱은 한 번에 하나만 뜨므로, 같은 폴더면 설치한 앱이 켜져 있을 때 바로 꺼진다)
  const app = await electron.launch({ executablePath: exe, args: [`--user-data-dir=${mkdtempSync(join(tmpdir(), "cp-packaged-ud-"))}`], env });
  try {
    expect(await app.evaluate(({ app }) => app.isPackaged)).toBe(true);
    const page = await app.firstWindow();
    await expect(page.getByRole("heading", { name: "서버 주소" })).toBeVisible();
    // 설치한 앱은 이 PC에서 서버를 켤 수 없고, 처음이라 취소할 곳도 없다
    await expect(page.getByRole("button", { name: "이 PC에서 서버 켜기 (개발)" })).toBeHidden();
    await expect(page.getByRole("button", { name: "취소" })).toBeHidden();
    if (SHOTS) await page.screenshot({ path: join(SHOTS, "packaged-first-run.png") });
    await page.getByLabel("서버(API) 주소").fill("localhost:4100");
    await page.getByRole("button", { name: "연결" }).click();
    await page.waitForURL(/localhost:5174/);
    expect(JSON.parse(readFileSync(serverFile, "utf8"))).toEqual({ kind: "remote", api: "http://localhost:4100", web: "http://localhost:5174" });
    expect(await page.evaluate(() => window.cp!.server!.info())).toMatchObject({ kind: "remote", canLocal: false });

    // 묶은 main 에서 네이티브 모듈과 함께 넣은 파일을 찾는다
    const probe = await app.evaluate(async ({ app }) => {
      // process.mainModule 은 Playwright 가 끼운 시작 파일이라, 앱의 main.js 를 기준으로 찾는다
      const Module = process.mainModule!.constructor as unknown as { createRequire(p: string): NodeRequire };
      const req = Module.createRequire(`${app.getAppPath()}/main.js`);
      const fs = req("node:fs") as typeof import("node:fs");
      const path = req("node:path") as typeof import("node:path");
      const pty = req("node-pty") as { spawn: (f: string, a: string[], o: object) => { onData(cb: (d: string) => void): void; onExit(cb: () => void): void } };
      const out = await new Promise<string>((res) => {
        let s = "";
        const p = pty.spawn("cmd.exe", ["/c", "echo pty-ok"], { cols: 80, rows: 10 });
        p.onData((d) => (s += d));
        p.onExit(() => res(s));
        setTimeout(() => res(s), 10_000);
      });
      return {
        pty: out.includes("pty-ok"),
        skill: fs.existsSync(path.join(process.resourcesPath, "skills", "ticket-template", "SKILL.md")),
        icon: fs.existsSync(path.join(app.getAppPath(), "assets", "icon.ico")),
        // 도우미: 사용 안내서·로컬 패널 화면·xterm·패널 preload
        guide: fs.existsSync(path.join(process.resourcesPath, "guide", "guide.md")),
        panel: ["assistant/index.html", "assistant/panel.js", "assistant/vendor/xterm.js", "assistant/vendor/addon-fit.js", "assistant/vendor/addon-web-links.js", "assistant-preload.js"].every((f) =>
          fs.existsSync(path.join(app.getAppPath(), f)),
        ),
      };
    });
    expect(probe).toEqual({ pty: true, skill: true, icon: true, guide: true, panel: true });

    // 도우미 패널이 실제로 뜨고, 터미널에서 명령이 돈다
    await page.getByRole("button", { name: "도우미 열기" }).click();
    await expect.poll(() => app.windows().some((w) => w.url().endsWith("/assistant/index.html")), { timeout: 15_000 }).toBe(true);
    const panel = app.windows().find((w) => w.url().endsWith("/assistant/index.html"))!;
    await panel.getByRole("tab", { name: "터미널" }).click();
    await panel.locator(".xterm").click();
    await panel.keyboard.type("echo packed-%USERNAME:~0,0%panel\r");
    await expect.poll(async () => (await panel.locator(".xterm-rows").innerText()).replace(/\r?\n/g, ""), { timeout: 15_000 }).toContain("packed-panel");
    if (SHOTS) await panel.screenshot({ path: join(SHOTS, "packaged-assistant.png") });
    if (SHOTS) await page.screenshot({ path: join(SHOTS, "packaged-connected.png") });
  } finally {
    await app.close();
  }
});
