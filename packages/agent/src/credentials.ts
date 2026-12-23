/**
 * API 토큰 저장소 (CLI·herdr 플러그인용). VS Code 확장은 VS Code의 SecretStorage를 쓴다.
 * - Windows: DPAPI(현재 사용자 범위)로 암호화해 파일에 둔다. (PowerShell, 추가 설치 없음)
 * - macOS: 키체인 (security 명령)
 * - Linux: Secret Service (secret-tool)가 있으면 그것을, 없으면 권한 600 파일에 두고 경고한다.
 * - 환경변수 BATON_TOKEN이 있으면 그것을 쓴다. (CI 등)
 * 토큰은 명령줄 인자로 넘기지 않는다(다른 프로그램이 볼 수 있음). 표준 입력이나 환경변수로 넘긴다.
 */
import { execFile } from "node:child_process";
import { existsSync } from "node:fs";
import { chmod, mkdir, readFile, rm, writeFile } from "node:fs/promises";
import { homedir } from "node:os";
import { dirname, join } from "node:path";

/** OS 키체인 항목 이름. 이름을 바꾸기 전에 저장한 로그인을 그대로 읽도록 예전 값을 둔다 */
const SERVICE = "control-plane-cli";

export interface StoredLogin {
  apiUrl: string;
  token: string;
}

/**
 * 이름을 Baton 으로 바꾸기 전의 환경변수(CPLANE_*)도 받는다: BATON_* 이 없으면 CPLANE_* 값을 쓴다.
 * 이미 넣어 둔 CI 변수(CPLANE_TOKEN 등)와 예전 스크립트가 그대로 돈다.
 */
export function withLegacyEnv(env: NodeJS.ProcessEnv): NodeJS.ProcessEnv {
  const out: NodeJS.ProcessEnv = { ...env };
  for (const [k, v] of Object.entries(env)) {
    if (!k.startsWith("CPLANE_") || v === undefined) continue;
    const next = `BATON_${k.slice("CPLANE_".length)}`;
    if (out[next] === undefined) out[next] = v;
  }
  return out;
}

export function configDir(env = process.env): string {
  env = withLegacyEnv(env);
  if (env.BATON_CONFIG_DIR) return env.BATON_CONFIG_DIR;
  const base = process.platform === "win32" ? (env.APPDATA ?? join(homedir(), "AppData", "Roaming")) : (env.XDG_CONFIG_HOME ?? join(homedir(), ".config"));
  // 예전 폴더(control-plane)에 로그인이 있고 새 폴더가 아직 없으면 예전 것을 계속 쓴다 (다시 로그인하지 않게)
  const next = join(base, "baton");
  const old = join(base, "control-plane");
  return !existsSync(next) && existsSync(old) ? old : next;
}

function run(cmd: string, args: string[], input?: string, env?: NodeJS.ProcessEnv): Promise<string> {
  return new Promise((ok, fail) => {
    const p = execFile(cmd, args, { windowsHide: true, timeout: 15_000, env: { ...process.env, ...env } }, (err, out) =>
      err ? fail(err) : ok(out.trim()),
    );
    if (input !== undefined) p.stdin?.end(input);
  });
}

async function has(cmd: string): Promise<boolean> {
  return run(process.platform === "win32" ? "where" : "which", [cmd]).then(
    () => true,
    () => false,
  );
}

export type Backend = "dpapi" | "keychain" | "secret-service" | "file";

export class CredentialStore {
  constructor(
    private readonly dir = configDir(),
    private readonly backendOverride?: Backend,
  ) {}

  private get metaFile() {
    return join(this.dir, "login.json");
  }

  async backend(): Promise<Backend> {
    if (this.backendOverride) return this.backendOverride;
    if (process.platform === "win32") return "dpapi";
    if (process.platform === "darwin") return "keychain";
    return (await has("secret-tool")) ? "secret-service" : "file";
  }

  async save(login: StoredLogin): Promise<{ backend: Backend; warning?: string }> {
    await mkdir(this.dir, { recursive: true });
    const backend = await this.backend();
    let secretFile: string | undefined;
    if (backend === "dpapi") {
      // 토큰은 환경변수로 PowerShell에 넘기고, DPAPI로 암호화한 문자열만 파일에 쓴다.
      const enc = await run(
        "powershell.exe",
        ["-NoProfile", "-NonInteractive", "-Command", "ConvertTo-SecureString $env:BATON_SECRET -AsPlainText -Force | ConvertFrom-SecureString"],
        undefined,
        { BATON_SECRET: login.token },
      );
      secretFile = join(this.dir, "token.dpapi");
      await writeFile(secretFile, enc);
    } else if (backend === "keychain") {
      // -U: 있으면 갱신. -w 값은 표준 입력 대신 인자로만 받으므로 짧게 노출된다(키체인 CLI 한계).
      await run("security", ["add-generic-password", "-U", "-s", SERVICE, "-a", login.apiUrl, "-w", login.token]);
    } else if (backend === "secret-service") {
      await run("secret-tool", ["store", "--label", "Baton CLI", "service", SERVICE, "api", login.apiUrl], login.token);
    } else {
      secretFile = join(this.dir, "token");
      await writeFile(secretFile, login.token, { mode: 0o600 });
      await chmod(secretFile, 0o600);
    }
    await writeFile(this.metaFile, JSON.stringify({ apiUrl: login.apiUrl, backend }, null, 2));
    return {
      backend,
      warning:
        backend === "file"
          ? `OS 자격 증명 저장소(secret-tool)를 찾지 못해 ${secretFile} 에 저장했습니다 (본인만 읽기 권한).`
          : undefined,
    };
  }

  async load(env = process.env): Promise<StoredLogin | null> {
    env = withLegacyEnv(env);
    if (env.BATON_TOKEN) return { apiUrl: env.BATON_API_URL ?? "http://localhost:4000", token: env.BATON_TOKEN };
    if (!existsSync(this.metaFile)) return null;
    const meta = JSON.parse(await readFile(this.metaFile, "utf8")) as { apiUrl: string; backend: Backend };
    let token: string;
    try {
      if (meta.backend === "dpapi") {
        const enc = await readFile(join(this.dir, "token.dpapi"), "utf8");
        token = await run(
          "powershell.exe",
          [
            "-NoProfile",
            "-NonInteractive",
            "-Command",
            "$s = ConvertTo-SecureString $env:BATON_ENC; [Runtime.InteropServices.Marshal]::PtrToStringBSTR([Runtime.InteropServices.Marshal]::SecureStringToBSTR($s))",
          ],
          undefined,
          { BATON_ENC: enc.trim() },
        );
      } else if (meta.backend === "keychain") {
        token = await run("security", ["find-generic-password", "-s", SERVICE, "-a", meta.apiUrl, "-w"]);
      } else if (meta.backend === "secret-service") {
        token = await run("secret-tool", ["lookup", "service", SERVICE, "api", meta.apiUrl]);
      } else {
        token = (await readFile(join(this.dir, "token"), "utf8")).trim();
      }
    } catch {
      return null;
    }
    return token ? { apiUrl: meta.apiUrl, token } : null;
  }

  async clear(): Promise<void> {
    if (!existsSync(this.metaFile)) return;
    const meta = JSON.parse(await readFile(this.metaFile, "utf8")) as { apiUrl: string; backend: Backend };
    if (meta.backend === "keychain") await run("security", ["delete-generic-password", "-s", SERVICE, "-a", meta.apiUrl]).catch(() => {});
    if (meta.backend === "secret-service") await run("secret-tool", ["clear", "service", SERVICE, "api", meta.apiUrl]).catch(() => {});
    for (const f of ["token", "token.dpapi", "login.json"]) await rm(join(this.dir, f), { force: true });
    void dirname;
  }
}
