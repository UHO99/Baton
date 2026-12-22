import { mkdtempSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { afterAll, describe, expect, it } from "vitest";
import { initialChoice, loadChoice, loadFailMessage, normalizeOrigin, resolveServer, saveChoice } from "./server-config";

const tmp = mkdtempSync(join(tmpdir(), "cp-server-"));
afterAll(() => rmSync(tmp, { recursive: true, force: true }));

/** 가짜 fetch: 주소별 응답 */
const fake =
  (routes: Record<string, { status?: number; body?: unknown } | "down">) =>
  async (url: string) => {
    const r = routes[url];
    if (!r || r === "down") throw new Error("ECONNREFUSED");
    return { ok: (r.status ?? 200) < 400, status: r.status ?? 200, json: async () => r.body };
  };

describe("서버 주소", () => {
  it("넣은 주소를 출처로 맞춘다 (http:// 없으면 붙이고, 끝 / 와 경로는 뺀다)", () => {
    expect(normalizeOrigin(" 192.168.0.10:4310/ ")).toBe("http://192.168.0.10:4310");
    expect(normalizeOrigin("https://cp-api.example.com/api/")).toBe("https://cp-api.example.com");
    expect(normalizeOrigin("localhost:4000")).toBe("http://localhost:4000");
    expect(normalizeOrigin("ftp://x")).toBeNull();
    expect(normalizeOrigin("javascript:alert(1)")).toBeNull();
    expect(normalizeOrigin("http://user:pw@host")).toBeNull();
    expect(normalizeOrigin("")).toBeNull();
    // 한글·공백 섞인 글은 주소가 아니다 (xn--… 로 바뀌어 DNS 를 찾지 않게)
    expect(normalizeOrigin("팀장PC")).toBeNull();
    expect(normalizeOrigin("아무거나:4320")).toBeNull();
    expect(normalizeOrigin("my pc")).toBeNull();
    expect(normalizeOrigin("TEAM-LEAD-PC:4320")).toBe("http://team-lead-pc:4320");
    expect(normalizeOrigin("[::1]:4320")).toBe("http://[::1]:4320");
  });

  it("처음 붙을 서버: 환경 변수 > 저장한 것 > 개발 실행은 이 PC > 설치한 앱은 묻기", () => {
    const remote = { kind: "remote" as const, api: "http://10.0.0.5:4310", web: "http://10.0.0.5:5173" };
    expect(initialChoice({ packaged: false, env: { CP_API_URL: "http://a:1" }, saved: remote })).toEqual({ kind: "remote", api: "http://a:1", web: "http://localhost:5173" });
    expect(initialChoice({ packaged: false, env: {}, saved: remote })).toEqual(remote);
    expect(initialChoice({ packaged: false, env: {}, saved: null })).toEqual({ kind: "local" });
    expect(initialChoice({ packaged: false, env: { CP_NO_SERVERS: "1" }, saved: { kind: "local" } })).toEqual({ kind: "remote", api: "http://localhost:4000", web: "http://localhost:5173" });
    expect(initialChoice({ packaged: true, env: {}, saved: null })).toBeNull();
    // 설치한 앱은 서버를 켤 수 없다: 예전에 local 을 골랐어도 다시 묻는다
    expect(initialChoice({ packaged: true, env: {}, saved: { kind: "local" } })).toBeNull();
    expect(initialChoice({ packaged: true, env: {}, saved: remote })).toEqual(remote);
  });

  it("저장하고 다시 읽는다. 깨진 파일은 없는 것으로 본다", async () => {
    const f = join(tmp, "a", "server.json");
    expect(await loadChoice(f)).toBeNull();
    await saveChoice(f, { kind: "remote", api: "http://h:4310", web: "http://h:5173" });
    expect(await loadChoice(f)).toEqual({ kind: "remote", api: "http://h:4310", web: "http://h:5173" });
    writeFileSync(f, "{ 깨짐");
    expect(await loadChoice(f)).toBeNull();
    writeFileSync(f, JSON.stringify({ kind: "remote", api: "javascript:x", web: "http://h" }));
    expect(await loadChoice(f)).toBeNull();
  });

  it("API 주소만 넣으면 서버가 알려 준 웹 주소를 쓰고, 웹 주소를 넣으면 그것을 쓴다", async () => {
    const f = fake({ "http://h:4310/auth/config": { body: { mode: "github", webUrl: "https://cp.example.com" } } });
    expect(await resolveServer({ api: "h:4310" }, f)).toEqual({ ok: true, api: "http://h:4310", web: "https://cp.example.com" });
    expect(await resolveServer({ api: "h:4310", web: "http://h:8080/" }, f)).toEqual({ ok: true, api: "http://h:4310", web: "http://h:8080" });
  });

  it("못 붙거나 Control Plane API 가 아니면 이유를 알려 준다", async () => {
    const f = fake({
      "http://down:1/auth/config": "down",
      "http://web:5173/auth/config": { status: 404 },
      "http://other/auth/config": { body: { hello: 1 } },
      "http://old:4310/auth/config": { body: { mode: "dev" } },
    });
    expect(await resolveServer({ api: "" }, f)).toMatchObject({ ok: false, message: expect.stringContaining("http://") });
    expect(await resolveServer({ api: "down:1" }, f)).toMatchObject({ ok: false, message: expect.stringContaining("연결할 수 없습니다") });
    expect(await resolveServer({ api: "web:5173" }, f)).toMatchObject({ ok: false, message: expect.stringContaining("API 주소를 넣었는지") });
    expect(await resolveServer({ api: "other:80" }, f)).toMatchObject({ ok: false, message: expect.stringContaining("Control Plane API 가 아닙니다") });
    // 웹 주소를 알려 주지 않는 예전 서버: 웹 주소를 넣으라고 한다
    expect(await resolveServer({ api: "old:4310" }, f)).toMatchObject({ ok: false, message: expect.stringContaining("웹 화면 주소도") });
    expect(await resolveServer({ api: "old:4310", web: "old:5173" }, f)).toMatchObject({ ok: true, web: "http://old:5173" });
  });
});

describe("loadFailMessage", () => {
  it("Chromium 오류 이름 대신 알아들을 말로, 모르는 오류도 이름을 드러내지 않는다", () => {
    expect(loadFailMessage("http://192.168.0.10:4320", "ERR_CONNECTION_REFUSED")).toBe(
      "http://192.168.0.10:4320 에 연결하지 못했습니다: 서버가 꺼져 있습니다. 서버 PC 가 켜져 있는지 확인하세요. 서버가 다시 켜지면 저절로 다시 붙습니다.",
    );
    expect(loadFailMessage("http://team-pc:4320", "ERR_NAME_NOT_RESOLVED")).toContain("PC 이름을 찾지 못했습니다");
    expect(loadFailMessage("http://x:1", "ERR_SOMETHING_NEW")).not.toContain("ERR_");
  });
});
