/** 프레임워크에 의존하지 않는 도메인 오류. HTTP 코드는 filters에서 매핑한다. */
export class DomainError extends Error {
  constructor(
    readonly code: "forbidden" | "not_found" | "conflict" | "invalid" | "unauthorized",
    message: string,
    readonly details?: unknown,
  ) {
    super(message);
  }
}

export const forbidden = (m: string) => new DomainError("forbidden", m);
export const notFound = (m: string) => new DomainError("not_found", m);
export const conflict = (m: string, details?: unknown) => new DomainError("conflict", m, details);
export const invalid = (m: string, details?: unknown) => new DomainError("invalid", m, details);

const UUID_RE = /^[0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12}$/i;

/** 경로의 ID가 UUID 형식이 아니면 DB까지 가지 않고 404로 답한다. (DB 형변환 오류로 500이 나는 것을 막음) */
export function assertId(id: string, what: string): void {
  if (!UUID_RE.test(id)) throw notFound(`${what}이(가) 없습니다`);
}
