import { describe, expect, it } from "vitest";
import { contextValue, groupTickets, submissionsDocument, type TicketRow } from "./model";

const t = (key: string, status: string, extra: Partial<TicketRow> = {}): TicketRow => ({
  id: key,
  key,
  title: `제목 ${key}`,
  description: "",
  status,
  priority: "medium",
  topics: [],
  assigneeId: null,
  parentId: null,
  branch: null,
  prUrl: null,
  prNumber: null,
  projectId: "p",
  projectKey: "PRJ",
  mine: false,
  ...extra,
});

describe("티켓 트리", () => {
  it("지금 손댈 상태가 위로, 같은 상태 안에서는 번호순(PRJ-2 < PRJ-10)", () => {
    const g = groupTickets([t("PRJ-10", "assigned"), t("PRJ-2", "assigned"), t("PRJ-3", "in_progress"), t("PRJ-4", "done")]);
    expect(g.map((x) => x.label)).toEqual(["진행 중", "할당됨", "완료"]);
    expect(g[1]!.tickets.map((x) => x.key)).toEqual(["PRJ-2", "PRJ-10"]);
  });
  it("완료·취소 숨기기", () => {
    expect(groupTickets([t("PRJ-1", "done"), t("PRJ-2", "review")], { hideClosed: true }).map((x) => x.status)).toEqual(["review"]);
  });
  it("메뉴 조건: 내 티켓이고 브랜치가 있어야 제출 버튼이 보인다", () => {
    expect(contextValue(t("PRJ-1", "assigned", { mine: true, branch: "draft/PRJ-1-me" }))).toBe("ticket mine withBranch");
    expect(contextValue(t("PRJ-1", "assigned"))).toBe("ticket");
  });
});

describe("제출 diff 문서", () => {
  it("제출마다 머리줄과 파일 diff, 바이너리는 한 줄로", () => {
    const doc = submissionsDocument({ key: "PRJ-1", title: "결제" }, [
      {
        id: "s",
        number: 1,
        authorId: "u",
        message: "시안",
        status: "accepted",
        reviewNote: null,
        commitSha: "abcdef1234",
        baseSha: "x",
        files: [
          { path: "a.md", action: "modify", additions: 1, deletions: 1, binary: false, patch: "Index: a.md\n===\n--- a/a.md\n+++ b/a.md\n@@ -1 +1 @@\n-x\n+y\n" },
          { path: "logo.png", action: "add", additions: 0, deletions: 0, binary: true, patch: "" },
        ],
      },
    ], () => "기획자");
    expect(doc).toContain("#1 시안 · 수락됨 · 기획자 · 파일 2개 (+1 -1)");
    expect(doc).toContain("# 커밋 abcdef1");
    expect(doc).toContain("--- a/a.md\n+++ b/a.md\n@@ -1 +1 @@\n-x\n+y");
    expect(doc).not.toContain("Index:");
    expect(doc).toContain("# logo.png: 바이너리 파일 (add)");
  });
});
