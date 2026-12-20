import { createCipheriv, createDecipheriv, randomBytes } from "node:crypto";
import { mkdir, readFile, writeFile } from "node:fs/promises";
import { dirname } from "node:path";

/**
 * 키 관리 인터페이스. 개발은 LocalKeyManager, 운영은 AWS KMS / GCP Cloud KMS 구현으로 교체한다.
 * 봉투 암호화: 값마다 데이터 키를 새로 만들고, 데이터 키만 마스터 키로 감싼다.
 */
export interface KeyManager {
  readonly provider: string;
  wrapKey(dataKey: Buffer): Promise<Buffer>;
  unwrapKey(wrapped: Buffer): Promise<Buffer>;
}

export interface EncryptedValue {
  v: 1;
  provider: string;
  wrappedKey: string;
  iv: string;
  tag: string;
  data: string;
}

function aesGcmEncrypt(key: Buffer, plain: Buffer) {
  const iv = randomBytes(12);
  const c = createCipheriv("aes-256-gcm", key, iv);
  const data = Buffer.concat([c.update(plain), c.final()]);
  return { iv, data, tag: c.getAuthTag() };
}

function aesGcmDecrypt(key: Buffer, iv: Buffer, data: Buffer, tag: Buffer) {
  const d = createDecipheriv("aes-256-gcm", key, iv);
  d.setAuthTag(tag);
  return Buffer.concat([d.update(data), d.final()]);
}

/** 개발·테스트 전용. 실제 고객 시크릿을 받기 전에 반드시 KMS 구현으로 바꾼다. */
export class LocalKeyManager implements KeyManager {
  readonly provider = "local";
  private constructor(private readonly master: Buffer) {}

  static fromKey(master: Buffer): LocalKeyManager {
    if (master.length !== 32) throw new Error("마스터 키는 32바이트여야 합니다");
    return new LocalKeyManager(master);
  }

  /** 파일이 없으면 새 키를 만들어 저장한다. */
  static async fromFile(path: string): Promise<LocalKeyManager> {
    try {
      return LocalKeyManager.fromKey(Buffer.from((await readFile(path, "utf8")).trim(), "base64"));
    } catch (e) {
      if ((e as NodeJS.ErrnoException).code !== "ENOENT") throw e;
      const key = randomBytes(32);
      await mkdir(dirname(path), { recursive: true });
      await writeFile(path, key.toString("base64"), { mode: 0o600 });
      return LocalKeyManager.fromKey(key);
    }
  }

  async wrapKey(dataKey: Buffer): Promise<Buffer> {
    const { iv, data, tag } = aesGcmEncrypt(this.master, dataKey);
    return Buffer.concat([iv, tag, data]);
  }

  async unwrapKey(wrapped: Buffer): Promise<Buffer> {
    return aesGcmDecrypt(this.master, wrapped.subarray(0, 12), wrapped.subarray(28), wrapped.subarray(12, 28));
  }
}

export async function encryptSecret(km: KeyManager, plain: string): Promise<EncryptedValue> {
  const dataKey = randomBytes(32);
  const { iv, data, tag } = aesGcmEncrypt(dataKey, Buffer.from(plain, "utf8"));
  const wrappedKey = await km.wrapKey(dataKey);
  dataKey.fill(0);
  return {
    v: 1,
    provider: km.provider,
    wrappedKey: wrappedKey.toString("base64"),
    iv: iv.toString("base64"),
    tag: tag.toString("base64"),
    data: data.toString("base64"),
  };
}

export async function decryptSecret(km: KeyManager, value: EncryptedValue): Promise<string> {
  if (value.provider !== km.provider) {
    throw new Error(`다른 키 관리자(${value.provider})로 암호화된 값입니다`);
  }
  const dataKey = await km.unwrapKey(Buffer.from(value.wrappedKey, "base64"));
  try {
    return aesGcmDecrypt(
      dataKey,
      Buffer.from(value.iv, "base64"),
      Buffer.from(value.data, "base64"),
      Buffer.from(value.tag, "base64"),
    ).toString("utf8");
  } finally {
    dataKey.fill(0);
  }
}
