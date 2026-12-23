import { mkdtempSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { describe, expect, it } from "vitest";
import { CredentialStore, withLegacyEnv } from "@cp/agent";
import { createServer } from "node:http";
import type { AddressInfo } from "node:net";
import { DEFAULT_APIS, findApi, main } from "./cli";

function io() {
  const out: string[] = [];
  const err: string[] = [];
  const store = new CredentialStore(mkdtempSync(join(tmpdir(), "cp-cli-unit-")), "file");
  return { out, err, io: { out: (s: string) => out.push(s), err: (s: string) => err.push(s), env: {}, store } };
}

describe("baton 명령 해석", () => {
  it("도움말과 모르는 명령", async () => {
    const a = io();
    expect(await main(["help"], a.io)).toBe(0);
    expect(a.out[0]).toContain("baton <명령>");
    const b = io();
    expect(await main(["fly"], b.io)).toBe(2);
    expect(b.err[0]).toContain("알 수 없는 명령: fly");
  });

  it("로그인 전에는 종료 코드 3과 로그인 안내", async () => {
    const a = io();
    expect(await main(["tickets"], a.io)).toBe(3);
    expect(a.err[0]).toContain("baton login");
  });

  it("--json이면 오류도 JSON으로 낸다 (herdr 플러그인·스크립트용)", async () => {
    const a = io();
    await main(["whoami", "--json"], a.io);
    expect(JSON.parse(a.out[0]!)).toEqual({ error: expect.stringContaining("로그인이 필요합니다") });
  });

  it("--api 가 없으면 지난 서버 → 4310(start-desktop) → 4000(pnpm dev) 순으로 처음 응답한 서버를 쓴다", async () => {
    expect(DEFAULT_APIS).toEqual(["http://localhost:4310", "http://localhost:4000"]);
    const srv = createServer((req, res) => {
      res.setHeader("content-type", "application/json");
      res.end(req.url === "/auth/config" ? JSON.stringify({ mode: "dev" }) : "{}");
    });
    await new Promise<void>((r) => srv.listen(0, "127.0.0.1", r));
    const live = `http://127.0.0.1:${(srv.address() as AddressInfo).port}`;
    try {
      expect(await findApi(["http://127.0.0.1:9", `${live}/`])).toEqual({ url: live, mode: "dev" });
      await expect(findApi(["http://127.0.0.1:9", "http://127.0.0.1:9/"])).rejects.toThrow("서버(http://127.0.0.1:9)에 연결할 수 없습니다. --api");
    } finally {
      srv.close();
    }
  });

  it("서버에 연결할 수 없으면 주소와 함께 알려 준다", async () => {
    const a = io();
    expect(await main(["login", "--api", "http://127.0.0.1:9"], a.io)).toBe(1);
    expect(a.err[0]).toContain("http://127.0.0.1:9");
  });
});

describe("토큰 저장소 (파일 방식)", () => {
  it("저장·불러오기·지우기, 그리고 BATON_TOKEN 환경변수가 우선한다", async () => {
    const dir = mkdtempSync(join(tmpdir(), "cp-cred-"));
    const store = new CredentialStore(dir, "file");
    await store.save({ apiUrl: "http://x", token: "cpat_abc" });
    expect(await store.load({})).toEqual({ apiUrl: "http://x", token: "cpat_abc" });
    expect(await store.load({ BATON_TOKEN: "cpat_env", BATON_API_URL: "http://y" })).toEqual({ apiUrl: "http://y", token: "cpat_env" });
    await store.clear();
    expect(await store.load({})).toBeNull();
  });
});

describe("baton db", () => {
  it("사본은 이 PC의 DB에만 넣고, 접속 주소의 비밀번호는 화면에 내지 않는다", async () => {
    const a = io();
    expect(await main(["db", "restore", "--to", "postgres://app:Secret123@db.example.com:5432/app", "x.sql"], a.io)).toBe(1);
    expect(a.err[0]).toContain("db.example.com:5432/app");
    expect(a.err[0]).toContain("--force");
    expect(a.err.join("\n")).not.toContain("Secret123");
  });
  it("빠진 옵션과 모르는 하위 명령을 알려 준다", async () => {
    const a = io();
    expect(await main(["db", "dump", "--out", "x.sql"], a.io)).toBe(1);
    expect(a.err[0]).toContain("--from");
    const b = io();
    expect(await main(["db", "fly"], b.io)).toBe(1);
    expect(b.err[0]).toContain("dump·restore·copy·snapshot·drift");
  });
});

describe("예전 환경변수 (CPLANE_*)", () => {
  it("BATON_* 이 없으면 CPLANE_* 값을 쓰고, 둘 다 있으면 BATON_* 이 이긴다", () => {
    const e = withLegacyEnv({ CPLANE_TOKEN: "old", CPLANE_API_URL: "http://a", BATON_API_URL: "http://b" });
    expect(e.BATON_TOKEN).toBe("old");
    expect(e.BATON_API_URL).toBe("http://b");
  });

  it("CI 에 예전 이름(CPLANE_TOKEN)만 넣어 둔 저장소에서도 로그인 정보를 읽는다", async () => {
    const store = new CredentialStore(mkdtempSync(join(tmpdir(), "cp-legacy-")), "file");
    expect(await store.load({ CPLANE_TOKEN: "t0k", CPLANE_API_URL: "http://ci:4310" })).toEqual({ apiUrl: "http://ci:4310", token: "t0k" });
  });
});
