/**
 * 마스킹 규칙. 같은 값은 같은 가짜 값이 되도록(조인·중복 확인이 깨지지 않게) 덤프마다 정하는 비밀 소금으로 HMAC을 쓴다.
 *
 * 전략:
 *   keep        그대로
 *   email       user_<해시8>@example.test
 *   phone       010-<해시4>-<해시4>
 *   name        사용자<해시6>
 *   hash        <해시16> (비밀번호 해시·토큰 등)
 *   null        NULL (NOT NULL 칸이면 hash로)
 *   fixed:<값>  모든 행을 이 값으로 (예: 사본에서 로그인되도록 알려진 비밀번호 해시)
 *   redact      글 속의 이메일·전화번호·카드번호·토큰 모양만 가린다
 *   auto        칸 이름과 종류로 위 중 하나를 고른다 (규칙이 없을 때)
 */
import { createHmac } from "node:crypto";

export type Strategy = "keep" | "email" | "phone" | "name" | "hash" | "null" | "redact" | "auto" | `fixed:${string}`;
/** "테이블.칸" 또는 "*.칸" → 전략 */
export type MaskRules = Record<string, Strategy>;

const TEXTUAL = /^(text|character varying|varchar|character|char|citext|json|jsonb|tinytext|mediumtext|longtext|clob|nvarchar|nchar|ntext|varying character|native character)/i;

export function isStrategy(s: string): s is Strategy {
  return ["keep", "email", "phone", "name", "hash", "null", "redact", "auto"].includes(s) || s.startsWith("fixed:");
}

/** 규칙이 없을 때 칸 이름·종류로 고른다 */
export function autoStrategy(column: string, type: string): Strategy {
  const c = column.toLowerCase();
  if (/e-?mail/.test(c)) return "email";
  if (/(phone|tel|mobile|휴대|전화)/.test(c)) return "phone";
  if (/(password|passwd|pwd|secret|token|api_?key|salt)/.test(c)) return "hash";
  if (/(^|_)(name|full_?name|first_?name|last_?name|nick_?name|realname)$|이름/.test(c)) return "name";
  if (/(birth|ssn|jumin|resident|주민|생년)/.test(c)) return "null";
  if (/(address|addr|주소)/.test(c)) return "fixed:(주소 가림)";
  if (TEXTUAL.test(type)) return "redact";
  return "keep";
}

export function pickStrategy(rules: MaskRules, table: string, column: string, type: string): Strategy {
  const r = rules[`${table}.${column}`] ?? rules[`*.${column}`] ?? rules[`${table}.*`] ?? "auto";
  return r === "auto" ? autoStrategy(column, type) : r;
}

const PATTERNS: [RegExp, (m: string, h: (s: string) => string) => string][] = [
  [/[A-Za-z0-9._%+-]+@[A-Za-z0-9.-]+\.[A-Za-z]{2,}/g, (m, h) => `user_${h(m).slice(0, 8)}@example.test`],
  [/\b01[016789][- .]?\d{3,4}[- .]?\d{4}\b/g, (m, h) => `010-${h(m).slice(0, 4)}-${h(m).slice(4, 8)}`],
  [/\b(?:\d{4}[- ]?){3}\d{4}\b/g, () => "****-****-****-****"],
  [/\b(?:sk|pk|ghp|gho|ghs|xox[abp]|cpat)_[A-Za-z0-9_-]{8,}\b/g, () => "[토큰 가림]"],
  [/\b\d{6}-?[1-4]\d{6}\b/g, () => "******-*******"],
];

export class Masker {
  constructor(private readonly salt: string) {}

  private h(v: string) {
    // 숫자만 뽑기 쉽도록 16진수에서 숫자로도 쓴다
    return createHmac("sha256", this.salt).update(v).digest("hex");
  }

  private digits(v: string, n: number) {
    return BigInt(`0x${this.h(v).slice(0, 12)}`).toString().padStart(n, "0").slice(-n);
  }

  /** 글자 그대로의 값 하나를 가린다. null은 그대로 둔다 */
  mask(strategy: Strategy, value: string | null, nullable: boolean): string | null {
    if (value === null) return null;
    switch (true) {
      case strategy === "keep":
        return value;
      case strategy === "email":
        return `user_${this.h(value).slice(0, 8)}@example.test`;
      case strategy === "phone":
        return `010-${this.digits(value + "a", 4)}-${this.digits(value + "b", 4)}`;
      case strategy === "name":
        return `사용자${this.h(value).slice(0, 6)}`;
      case strategy === "hash":
        return this.h(value).slice(0, 16);
      case strategy === "null":
        return nullable ? null : this.h(value).slice(0, 16);
      case strategy.startsWith("fixed:"):
        return strategy.slice("fixed:".length);
      case strategy === "redact": {
        let out = value;
        for (const [re, fn] of PATTERNS) out = out.replace(re, (m) => fn(m, (s) => this.h(s)));
        return out;
      }
      default:
        return value;
    }
  }
}
