import { expect, test } from "bun:test";
import { TIER_BUDGET, TIER_XS_ENABLED, classifyTier, countBehaviours, impliedCap, impliedMenu } from "./tier";

test("countBehaviours", () => {
  expect(countBehaviours("Count words in text files, count lines in text files and also summarize large file totals. Also export totals to csv.")).toBe(4);
  expect(countBehaviours("short one. a longer piece with words here.")).toBe(1);
  expect(countBehaviours("")).toBe(0);
});

test("a fix with a located failing baseline is XS", () => {
  const result = classifyTier({
    kind: "fix",
    fileCount: 3,
    request: "Repair the scoring total in the cart",
    baselineFailedLocated: true,
  });
  expect(TIER_XS_ENABLED).toBe(true);
  expect(result.tier).toBe("XS");
  expect(result.reasons).toEqual(["fix with located failing baseline"]);
});

test("a fix with a located failing baseline is S when TIER_XS_ENABLED is false", () => {
  const result = classifyTier({
    kind: "fix",
    fileCount: 3,
    request: "Repair the scoring total in the cart",
    baselineFailedLocated: true,
    xsEnabled: false,
  });
  expect(result.tier).toBe("S");
  expect(result.reasons.length).toBeGreaterThan(0);
});

test("a fix without a located failing baseline is S", () => {
  const result = classifyTier({
    kind: "fix",
    fileCount: 3,
    request: "Repair the scoring total in the cart",
    baselineFailedLocated: false,
  });
  expect(result.tier).toBe("S");
});

test("README or separate modules in an empty folder is L", () => {
  expect(classifyTier({
    kind: "build",
    fileCount: 0,
    request: "Count words in input files and write a readme file.",
    baselineFailedLocated: false,
  }).tier).toBe("L");
  expect(classifyTier({
    kind: "build",
    fileCount: 0,
    request: "Count words in input files split across separate modules.",
    baselineFailedLocated: false,
  }).tier).toBe("L");
});

test("more than eight behaviours in an empty folder is L", () => {
  const request = "one two three, four five six, seven eight nine, ten eleven twelve, thirteen fourteen fifteen, sixteen seventeen eighteen, nineteen twenty twentyone, twentytwo twentythree twentyfour and twentyfive twentysix twentyseven.";
  expect(countBehaviours(request)).toBe(9);
  expect(classifyTier({
    kind: "build",
    fileCount: 0,
    request,
    baselineFailedLocated: false,
  }).tier).toBe("L");
});

test("two behaviours in an empty folder is S", () => {
  const result = classifyTier({
    kind: "build",
    fileCount: 0,
    request: "Count words in input files. Also count lines in input files.",
    baselineFailedLocated: false,
  });
  expect(result.tier).toBe("S");
  expect(result.reasons.length).toBeGreaterThan(0);
});

test("a change with five behaviours is M", () => {
  const request = "one two three, four five six, seven eight nine, ten eleven twelve and thirteen fourteen fifteen.";
  expect(countBehaviours(request)).toBe(5);
  expect(classifyTier({
    kind: "change",
    fileCount: 3,
    request,
    baselineFailedLocated: false,
  }).tier).toBe("M");
});

test("a change with four or fewer behaviours is S", () => {
  const request = "one two three, four five six, seven eight nine and ten eleven twelve.";
  expect(countBehaviours(request)).toBe(4);
  expect(classifyTier({
    kind: "change",
    fileCount: 3,
    request,
    baselineFailedLocated: false,
  }).tier).toBe("S");
});

test("other kinds fall through to M", () => {
  expect(classifyTier({
    kind: "review",
    fileCount: 3,
    request: "Inspect the parser in detail please",
    baselineFailedLocated: false,
  }).tier).toBe("M");
});

test("TIER_BUDGET matches the specified table", () => {
  expect(TIER_BUDGET).toEqual({
    XS: { frameMaxTokens: 0, planMaxTokens: 0, examples: 0, namedTests: 0, judged: 0, constraints: 0, impliedBuild: 0, extras: 0, planSteps: 0 },
    S: { frameMaxTokens: 1600, planMaxTokens: 0, examples: 4, namedTests: 3, judged: 3, constraints: 3, impliedBuild: 2, extras: 0, planSteps: 0 },
    M: { frameMaxTokens: 2400, planMaxTokens: 1300, examples: 6, namedTests: 4, judged: 4, constraints: 3, impliedBuild: 4, extras: 3, planSteps: 6 },
    L: { frameMaxTokens: 3000, planMaxTokens: 1700, examples: 8, namedTests: 4, judged: 5, constraints: 3, impliedBuild: 6, extras: 4, planSteps: 8 },
  });
});

test("impliedCap is 0 for fix, at most 1 for change", () => {
  expect(impliedCap("fix", "L")).toBe(0);
  expect(impliedCap("change", "L")).toBe(1);
  expect(impliedCap("change", "S")).toBe(1);
  expect(impliedCap("change", "XS")).toBe(0);
  expect(impliedCap("build", "L")).toBe(6);
  expect(impliedCap("build", "M")).toBe(4);
  expect(impliedCap("review", "L")).toBe(0);
  expect(impliedCap("answer", "L")).toBe(0);
});

test("impliedMenu lists implied criteria by kind", () => {
  expect(impliedMenu("build")).toEqual([
    "first_run",
    "empty_input",
    "bad_input",
    "error_message",
    "help",
    "persistence",
    "install_and_import",
    "phone_width",
    "restart",
  ]);
  expect(impliedMenu("change")).toEqual(["existing_behaviour", "empty_input", "bad_input"]);
  expect(impliedMenu("fix")).toEqual(["existing_behaviour"]);
  expect(impliedMenu("review")).toEqual([]);
  expect(impliedMenu("answer")).toEqual([]);
});
