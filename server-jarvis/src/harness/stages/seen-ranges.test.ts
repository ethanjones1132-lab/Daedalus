import { expect, test } from "bun:test";
import { seenRangesCover } from "./seen-ranges";

test("seen pages combine across an adjacent boundary but not across a gap", () => {
  const pages = [
    { from: 1, to: 100, sha256: "current" },
    { from: 101, to: 200, sha256: "current" },
  ];
  expect(seenRangesCover(pages, 95, 105, "current")).toBe(true);
  expect(seenRangesCover([pages[0]!, { from: 102, to: 200, sha256: "current" }], 95, 105, "current")).toBe(false);
});
