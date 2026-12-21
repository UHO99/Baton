import { describe, expect, it } from "vitest";
import { deepLinkFromArgv, parseDeepLink, projectUrl } from "./deeplink";

const ID = "e3e31920-e3cc-4266-bf68-5b724273fbde";

describe("초대 링크 (controlplane://)", () => {
  it("프로젝트 열기만 받는다", () => {
    expect(parseDeepLink(`controlplane://open?project=${ID}`)).toEqual({ project: ID });
    expect(parseDeepLink(`controlplane:///open?project=${ID}`)).toEqual({ project: ID });
    expect(parseDeepLink(`controlplane://delete?project=${ID}`)).toBeNull();
    expect(parseDeepLink("controlplane://open?project=../../etc")).toBeNull();
    expect(parseDeepLink(`https://evil.example/open?project=${ID}`)).toBeNull();
    expect(parseDeepLink("아무거나")).toBeNull();
  });
  it("Windows 처럼 명령줄 인자로 온 링크를 찾는다", () => {
    expect(deepLinkFromArgv(["C:\\app\\Control Plane.exe", "--flag", `controlplane://open?project=${ID}`])).toEqual({ project: ID });
    expect(deepLinkFromArgv(["electron", "."])).toBeNull();
  });
  it("웹 화면 주소에 프로젝트를 붙인다", () => {
    expect(projectUrl("http://localhost:5173", ID)).toBe(`http://localhost:5173/?project=${ID}`);
  });
});
