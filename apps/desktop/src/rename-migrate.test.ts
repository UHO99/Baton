import { existsSync, mkdirSync, mkdtempSync, readFileSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { describe, expect, it } from "vitest";
import { migrateUserData, workspaceDir } from "./rename-migrate";

describe("이름 바꾼 뒤 데이터 폴더 옮기기", () => {
  it("예전 Control Plane 폴더를 Baton 으로 복사하고(잠금 파일 빼고), 예전 폴더는 남긴다", () => {
    const root = mkdtempSync(join(tmpdir(), "cp-mig-"));
    const old = join(root, "Control Plane");
    mkdirSync(join(old, "team-server", "pg"), { recursive: true });
    writeFileSync(join(old, "server.json"), '{"kind":"remote"}');
    writeFileSync(join(old, "team-server", "pg", "PG_VERSION"), "16");
    writeFileSync(join(old, "lockfile"), "");
    const next = join(root, "Baton");
    expect(migrateUserData(root, next)).toBe("copied");
    expect(readFileSync(join(next, "server.json"), "utf8")).toBe('{"kind":"remote"}');
    expect(existsSync(join(next, "team-server", "pg", "PG_VERSION"))).toBe(true);
    expect(existsSync(join(next, "lockfile"))).toBe(false);
    expect(existsSync(join(old, "server.json"))).toBe(true);
    // 두 번째 실행: 한 번 옮겼으니 덮지 않는다
    writeFileSync(join(next, "server.json"), '{"kind":"local"}');
    expect(migrateUserData(root, next)).toBe("none");
    expect(readFileSync(join(next, "server.json"), "utf8")).toBe('{"kind":"local"}');
  });

  it("Chromium 이 먼저 만든 빈 폴더(잠금 파일만)면 옮기고, 이미 쓴 폴더면 건드리지 않는다", () => {
    const root = mkdtempSync(join(tmpdir(), "cp-mig-"));
    mkdirSync(join(root, "Control Plane", "Local Storage"), { recursive: true });
    writeFileSync(join(root, "Control Plane", "server.json"), "old");
    writeFileSync(join(root, "Control Plane", "lockfile"), "old-lock");
    const fresh = join(root, "Baton");
    mkdirSync(fresh);
    writeFileSync(join(fresh, "lockfile"), "new-lock");
    expect(migrateUserData(root, fresh)).toBe("copied");
    expect(readFileSync(join(fresh, "server.json"), "utf8")).toBe("old");
    expect(readFileSync(join(fresh, "lockfile"), "utf8")).toBe("new-lock");
    const used = join(root, "Used");
    mkdirSync(join(used, "Local Storage"), { recursive: true });
    expect(migrateUserData(root, used)).toBe("none");
    expect(existsSync(join(used, "server.json"))).toBe(false);
  });

  it("예전 폴더가 없으면 아무것도 하지 않는다", () => {
    const root = mkdtempSync(join(tmpdir(), "cp-mig-"));
    expect(migrateUserData(root, join(root, "Baton"))).toBe("none");
    expect(existsSync(join(root, "Baton"))).toBe(false);
  });

  it("작업 폴더: 예전 문서\\Control Plane 만 있으면 그것을, 아니면 문서\\Baton", () => {
    const docs = mkdtempSync(join(tmpdir(), "cp-docs-"));
    expect(workspaceDir(docs)).toBe(join(docs, "Baton"));
    mkdirSync(join(docs, "Control Plane"));
    expect(workspaceDir(docs)).toBe(join(docs, "Control Plane"));
    mkdirSync(join(docs, "Baton"));
    expect(workspaceDir(docs)).toBe(join(docs, "Baton"));
  });
});
