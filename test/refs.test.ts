import { describe, expect, it } from "vitest";
import { extractIssueRefs } from "../src/refs.ts";
import { fixture, OTHER_REPO, REPO } from "./helpers.ts";

const numbers = (text: string | null) => extractIssueRefs(text, REPO).map((r) => r.number);

describe("extractIssueRefs", () => {
  it("finds the closing keyword in a real PR body", () => {
    const pr = fixture<{ title: string; body: string }>("pr-1210");
    expect(extractIssueRefs(`${pr.title}\n${pr.body}`, REPO)).toEqual([{ repo: REPO, number: 1202, closing: true }]);
  });

  it("handles bare refs, closing keywords, qualified refs and URLs", () => {
    const text = [
      "Fixes #12, closes #13",
      "See acme/widgets#14 and https://github.com/acme/widgets/issues/15",
      "(#16)",
    ].join("\n");
    expect(numbers(text)).toEqual([12, 13, 14, 15, 16]);
  });

  it("ignores other repos, anchors, entities and code", () => {
    const text = [
      "other/repo#20 https://github.com/other/repo/issues/21",
      "page.html#22 color: &#23; abc#24",
      "`#25`",
      "```\n#26\n```",
      "<!-- #27 -->",
    ].join("\n");
    expect(numbers(text)).toEqual([]);
  });

  it("deduplicates and tolerates empty input", () => {
    expect(numbers("#3 #3 fixes #3")).toEqual([3]);
    expect(numbers(null)).toEqual([]);
  });

  it("resolves references to other configured repositories", () => {
    const text = "Fixes #4, ACME/Gadgets#5, https://github.com/acme/gadgets/issues/6 and other/repo#7";
    expect(extractIssueRefs(text, REPO, [REPO, OTHER_REPO])).toEqual([
      { repo: OTHER_REPO, number: 5, closing: false },
      { repo: OTHER_REPO, number: 6, closing: false },
      { repo: REPO, number: 4, closing: true },
    ]);
  });

  it("tells the references after a closing keyword, in any of its forms", () => {
    const closing = (text: string) => extractIssueRefs(text, REPO, [REPO, OTHER_REPO]).filter((r) => r.closing).map((r) => `${r.repo}#${r.number}`);
    expect(closing("close #1 closes #2 closed #3 fix #4 fixes #5 fixed #6 resolve #7 resolves #8 resolved #9")).toEqual(
      [1, 2, 3, 4, 5, 6, 7, 8, 9].map((n) => `${REPO}#${n}`),
    );
    expect(closing("Fixes: acme/gadgets#10\nRESOLVES https://github.com/acme/widgets/issues/11")).toEqual([`${OTHER_REPO}#10`, `${REPO}#11`]);
    // Mentioned only, or a closing word too far or glued to another word: not closing.
    expect(closing("see #12, follows #13, prefixes #14, fixes the bug in #15, fixes#16")).toEqual([]);
    // Mentioned, then closed: closing.
    expect(closing("about #17. Fixes #17")).toEqual([`${REPO}#17`]);
    expect(closing("Fixes #18. About #18")).toEqual([`${REPO}#18`]);
  });
});
