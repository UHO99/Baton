// 테스트용 가짜 "herdr" 모듈: exec는 실제로 실행한다
import { execFile } from "node:child_process";
import { readFile } from "node:fs/promises";
export const state = { home: "" };
export const spaces = () => [];
export const appHome = () => state.home;
export const readTextFile = (p) => readFile(p, "utf8").catch(() => null);
export const exec = (cmd, args, opt = {}) =>
  new Promise((ok) => execFile(cmd, args, { timeout: opt.timeout ?? 30000, cwd: opt.cwd }, (e, stdout, stderr) =>
    ok({ code: e ? (typeof e.code === "number" ? e.code : 1) : 0, stdout: String(stdout), stderr: String(stderr) })));
