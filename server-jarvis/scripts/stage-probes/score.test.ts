import { expect, test } from "bun:test";
import type { ProbeRun } from "./probe-spec";
import { scoreRuns } from "./score";

function run(overrides: Partial<ProbeRun> & Pick<ProbeRun, "arm" | "repeat" | "reachedTarget">): ProbeRun {
  return {
    probeId: "s0-heldout-a-shadow",
    arm: overrides.arm,
    repeat: overrides.repeat,
    reachedTarget: overrides.reachedTarget,
    independentCheck: "pass",
    requests: 4,
    promptTokens: 1_000,
    wallMs: 60_000,
    requestsToTarget: overrides.reachedTarget ? 4 : null,
    firstEditFile: overrides.arm === "candidate" ? "tally/__init__.py" : null,
    refusedCompletions: 0,
    falseCompletion: false,
    refusals: [],
    approvals: 2,
    approvalWaitMs: 0,
    endedBy: "gate_passed",
    ...overrides,
  };
}

function arm(probeId: string, armName: "baseline" | "candidate", successes: number, wallMs = 60_000): ProbeRun[] {
  return [0, 1, 2].map((repeat) => run({
    probeId,
    arm: armName,
    repeat,
    reachedTarget: repeat < successes,
    wallMs,
  }));
}

test("a clear candidate win passes and stage measures do not vote", () => {
  const runs = [
    ...arm("s0-heldout-a-shadow", "baseline", 0),
    ...arm("s0-heldout-a-shadow", "candidate", 3).map((item) => ({
      ...item,
      firstEditFile: "tally/__init__.py",
      refusals: ["R-cli: no check can observe this"],
    })),
  ];
  const scored = scoreRuns(runs);
  expect(scored.verdict).toBe("pass");
  expect(scored.reasons).toEqual([]);
  expect(Object.keys(scored.perProbe)).toEqual(["s0-heldout-a-shadow"]);
});

test("a win inside the one-in-three repeat spread fails", () => {
  const runs = [
    ...arm("s0-heldout-b-unterminated", "baseline", 1),
    ...arm("s0-heldout-b-unterminated", "candidate", 2),
  ];
  const scored = scoreRuns(runs);
  expect(scored.verdict).toBe("fail");
  expect(scored.reasons.join(" ")).toContain("repeat spread");
});

test("a false completion fails in either arm even with a clear win", () => {
  for (const culprit of ["baseline", "candidate"] as const) {
    const runs = [
      ...arm("s0-heldout-a-shadow", "baseline", 0),
      ...arm("s0-heldout-a-shadow", "candidate", 3),
    ];
    runs.find((item) => item.arm === culprit)!.falseCompletion = true;
    const scored = scoreRuns(runs);
    expect(scored.verdict).toBe("fail");
    expect(scored.reasons.join(" ")).toContain("false completion");
  }
});

test("a longer median wall with no reachedTarget gain fails", () => {
  const runs = [
    ...arm("s0-trial5-open-none", "baseline", 1, 60_000),
    ...arm("s0-trial5-open-none", "candidate", 1, 90_000),
  ];
  const scored = scoreRuns(runs);
  expect(scored.verdict).toBe("fail");
  expect(scored.reasons.join(" ")).toContain("wall");
});

test("a longer median wall is allowed when the reachedTarget rate rises", () => {
  const runs = [
    ...arm("s0-heldout-b-rcli", "baseline", 0, 60_000),
    ...arm("s0-heldout-b-rcli", "candidate", 3, 90_000),
  ];
  expect(scoreRuns(runs).verdict).toBe("pass");
});
