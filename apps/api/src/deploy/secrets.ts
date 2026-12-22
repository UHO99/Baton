/**
 * 비밀값(배포 플랫폼 토큰 등) 봉투 암호화.
 * 값마다 새 데이터 키(32바이트)로 AES-256-GCM 암호화하고, 데이터 키는 마스터 키로 다시 암호화해 함께 저장한다.
 * 마스터 키: CP_MASTER_KEY(base64 32바이트). 없으면 데이터 폴더(CP_DATA_DIR, 기본 .data)의 master.key를 처음 한 번 만들어 쓴다 (권한 0600).
 * 운영에서는 KMS로 바꾸면 되도록 seal/open 두 함수만 바깥에 보인다.
 */
import { createCipheriv, createDecipheriv, randomBytes } from "node:crypto";
import { chmodSync, existsSync, mkdirSync, readFileSync, writeFileSync } from "node:fs";
import { dirname, resolve } from "node:path";
import { dataPath } from "../infra/data-dir.js";

let cached: Buffer | undefined;

export function masterKey(env: NodeJS.ProcessEnv = process.env): Buffer {
  if (cached) return cached;
  if (env.CP_MASTER_KEY) {
    const k = Buffer.from(env.CP_MASTER_KEY, "base64");
    if (k.length !== 32) throw new Error("CP_MASTER_KEY는 base64로 된 32바이트여야 합니다");
    return (cached = k);
  }
  const file = env.CP_MASTER_KEY_FILE ? resolve(env.CP_MASTER_KEY_FILE) : dataPath("master.key", env);
  if (!existsSync(file)) {
    mkdirSync(dirname(file), { recursive: true });
    writeFileSync(file, randomBytes(32).toString("base64"), { mode: 0o600 });
    try {
      chmodSync(file, 0o600);
    } catch {
      /* Windows */
    }
  }
  const k = Buffer.from(readFileSync(file, "utf8").trim(), "base64");
  if (k.length !== 32) throw new Error(`마스터 키 파일이 올바르지 않습니다: ${file}`);
  return (cached = k);
}

/** 테스트용: 다른 마스터 키로 바꿔 끼운다 */
export function setMasterKeyForTest(k: Buffer | undefined) {
  cached = k;
}

function gcm(key: Buffer, data: Buffer) {
  const iv = randomBytes(12);
  const c = createCipheriv("aes-256-gcm", key, iv);
  const body = Buffer.concat([c.update(data), c.final()]);
  return Buffer.concat([iv, c.getAuthTag(), body]);
}

function ungcm(key: Buffer, blob: Buffer) {
  const d = createDecipheriv("aes-256-gcm", key, blob.subarray(0, 12));
  d.setAuthTag(blob.subarray(12, 28));
  return Buffer.concat([d.update(blob.subarray(28)), d.final()]);
}

/** 평문 → "v1.<암호화된 데이터 키>.<암호문>" */
export function seal(plain: string): string {
  const dek = randomBytes(32);
  const wrapped = gcm(masterKey(), dek);
  const body = gcm(dek, Buffer.from(plain, "utf8"));
  return `v1.${wrapped.toString("base64url")}.${body.toString("base64url")}`;
}

export function open(sealed: string): string {
  const [v, w, b] = sealed.split(".");
  if (v !== "v1" || !w || !b) throw new Error("알 수 없는 암호문 형식입니다");
  const dek = ungcm(masterKey(), Buffer.from(w, "base64url"));
  return ungcm(dek, Buffer.from(b, "base64url")).toString("utf8");
}
