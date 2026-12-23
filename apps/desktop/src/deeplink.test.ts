import { describe, expect, it } from "vitest";
import { deepLinkFromArgv, linkInArgv, parseDeepLink, projectUrl } from "./deeplink";

const ID = "e3e31920-e3cc-4266-bf68-5b724273fbde";

describe("초대 링크 (baton://)", () => {
  it("프로젝트 열기만 받는다", () => {
    expect(parseDeepLink(`baton://open?project=${ID}`)).toEqual({ project: ID });
    expect(parseDeepLink(`baton:///open?project=${ID}`)).toEqual({ project: ID });
    expect(parseDeepLink(`baton://delete?project=${ID}`)).toBeNull();
    expect(parseDeepLink("baton://open?project=../../etc")).toBeNull();
    expect(parseDeepLink(`https://evil.example/open?project=${ID}`)).toBeNull();
    expect(parseDeepLink("아무거나")).toBeNull();
  });
  it("서버 주소(api)를 함께 실을 수 있다. 이상한 주소는 버리고 프로젝트만 연다", () => {
    expect(parseDeepLink(`baton://open?project=${ID}&api=${encodeURIComponent("http://10.0.0.5:4310/")}`)).toEqual({ project: ID, api: "http://10.0.0.5:4310" });
    expect(parseDeepLink(`baton://open?project=${ID}&api=javascript:alert(1)`)).toEqual({ project: ID });
  });
  it("Windows 처럼 명령줄 인자로 온 링크를 찾는다", () => {
    expect(deepLinkFromArgv(["C:\\app\\Baton.exe", "--flag", `baton://open?project=${ID}`])).toEqual({ project: ID });
    expect(deepLinkFromArgv(["electron", "."])).toBeNull();
  });
  it("웹 화면 주소에 프로젝트를 붙인다", () => {
    expect(projectUrl("http://localhost:5173", ID)).toBe(`http://localhost:5173/?project=${ID}`);
  });
});

describe("예전 초대 링크 (controlplane://)", () => {
  it("이름을 바꾸기 전에 보낸 링크도 같은 규칙으로 연다", () => {
    expect(parseDeepLink(`controlplane://open?project=${ID}`)).toEqual({ project: ID });
    expect(parseDeepLink(`controlplane://delete?project=${ID}`)).toBeNull();
    expect(deepLinkFromArgv(["C:\\app\\Baton.exe", `controlplane://open?project=${ID}`])).toEqual({ project: ID });
    expect(linkInArgv(["x", "controlplane://open"])).toBe("controlplane://open");
    expect(linkInArgv(["x", "baton://open"])).toBe("baton://open");
    expect(linkInArgv(["x", "https://example.com"])).toBeUndefined();
  });
});
