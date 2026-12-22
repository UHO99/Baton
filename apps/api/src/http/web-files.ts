/**
 * 빌드된 웹 화면(apps/web/dist)을 API 와 같은 주소에서 내보낸다 (팀 서버).
 * 웹은 경로 라우팅이 없어(?project= 만 씀) "/" 와 "/assets/*", 아이콘만 내보내면 된다. 그 밖의 경로는 API 가 받는다.
 * CP_WEB_DIR 이 없으면 아무것도 하지 않는다 (개발은 Vite 가 내보냄).
 */
import { existsSync, readFileSync, statSync } from "node:fs";
import { extname, resolve, sep } from "node:path";
import type { FastifyInstance } from "fastify";

const TYPES: Record<string, string> = {
  ".html": "text/html; charset=utf-8",
  ".js": "text/javascript; charset=utf-8",
  ".css": "text/css; charset=utf-8",
  ".json": "application/json; charset=utf-8",
  ".svg": "image/svg+xml",
  ".png": "image/png",
  ".ico": "image/x-icon",
  ".woff2": "font/woff2",
  ".woff": "font/woff",
  ".webmanifest": "application/manifest+json",
  ".map": "application/json; charset=utf-8",
};
const ICONS = ["/favicon.png", "/apple-touch-icon.png"];

/** 처음 설정 전에도 열어 둘 웹 파일 경로인지 */
export function isWebFile(path: string): boolean {
  return !!process.env.CP_WEB_DIR && (path === "/" || path === "/index.html" || ICONS.includes(path) || path.startsWith("/assets/"));
}

/** root 안의 파일만 (.. 로 밖을 읽지 못하게). 없으면 null */
export function webFile(root: string, urlPath: string): string | null {
  let rel: string;
  try {
    rel = decodeURIComponent(urlPath.split("?")[0]!);
  } catch {
    return null;
  }
  if (rel.includes("\0")) return null;
  const base = resolve(root);
  const full = resolve(base, `.${rel}`);
  if (!full.startsWith(base + sep)) return null;
  if (!existsSync(full) || !statSync(full).isFile()) return null;
  return full;
}

export function installWebFiles(fastify: FastifyInstance, root = process.env.CP_WEB_DIR) {
  if (!root) return;
  const send = (path: string, cache: string) => (_req: unknown, reply: import("fastify").FastifyReply) => {
    const f = webFile(root, path);
    if (!f) return reply.status(404).send({ error: "not_found", message: "없음" });
    return reply
      .header("content-type", TYPES[extname(f)] ?? "application/octet-stream")
      .header("cache-control", cache)
      .header("x-content-type-options", "nosniff")
      .send(readFileSync(f));
  };
  // index.html 은 새 판이 바로 보이게 캐시하지 않는다. assets 는 이름에 해시가 있어 오래 둔다
  fastify.get("/", send("/index.html", "no-cache"));
  fastify.get("/index.html", send("/index.html", "no-cache"));
  for (const i of ICONS) fastify.get(i, send(i, "public, max-age=86400"));
  fastify.get("/assets/*", (req, reply) => send(req.url, "public, max-age=31536000, immutable")(req, reply));
}
