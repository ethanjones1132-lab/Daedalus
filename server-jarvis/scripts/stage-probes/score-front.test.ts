import { expect, test } from "bun:test";
import type { FrontProbeSpec } from "./front-spec";
import { scoreFrontRun, summarizeFront, type FrontRun } from "./score-front";

function frontSpec(expectOverrides: FrontProbeSpec["expect"] = {}): FrontProbeSpec {
  return {
    id: "front-a",
    step: 2,
    source: "replay",
    catalogue: ["A1"],
    request: "Fix the failing check.",
    expect: expectOverrides,
  };
}

function frontRun(overrides: Partial<Omit<FrontRun, "checks" | "passed">> = {}): Omit<FrontRun, "checks" | "passed"> {
  return {
    probeId: "front-a",
    arm: "front",
    repeat: 1,
    taskKind: "fix",
    criteria: 2,
    executable: 1,
    methods: { command: 1, judged_at_review: 1 },
    commands: ["bun test"],
    commandsRunnable: true,
    stepCount: 1,
    everyStepPredicted: true,
    stepOneRunnable: true,
    gaps: [],
    frameMs: 100,
    planMs: 200,
    promptTokens: 1_000,
    completionTokens: 200,
    wallMs: 5_000,
    steps: [{ id: "S1", intent: "Run the tests", files: [], prediction: "the tests pass", observation: "command:test" }],
    ...overrides,
  };
}

test("passed requires an executable criterion, predicted steps and every expect check", () => {
  const spec = frontSpec({ minCriteria: 2, methodsInclude: ["command"] });
  expect(scoreFrontRun(spec, frontRun()).passed).toBe(true);
  expect(scoreFrontRun(spec, frontRun()).checks).toEqual({
    minCriteria: true,
    methodsInclude: true,
    commandsRunnable: true,
    stepOneRunnable: true,
  });

  // No executable criterion fails even when every expect check holds.
  const noExecutable = scoreFrontRun(
    frontSpec({ minCriteria: 1 }),
    frontRun({ executable: 0, methods: { judged_at_review: 2 } }),
  );
  expect(noExecutable.checks).toEqual({ minCriteria: true, commandsRunnable: true, stepOneRunnable: true });
  expect(noExecutable.passed).toBe(false);

  // A step without a prediction fails even when every expect check holds.
  const unpredicted = scoreFrontRun(
    frontSpec({ minCriteria: 1 }),
    frontRun({ everyStepPredicted: false }),
  );
  expect(unpredicted.passed).toBe(false);

  // A failing expect check fails the run.
  const tooFewCriteria = scoreFrontRun(frontSpec({ minCriteria: 5 }), frontRun());
  expect(tooFewCriteria.checks.minCriteria).toBe(false);
  expect(tooFewCriteria.passed).toBe(false);
});

test("commandIncludes matches a substring of a joined argv", () => {
  const run = frontRun({ commands: ["bun test src/foo.test.ts"] });
  const matching = scoreFrontRun(frontSpec({ commandIncludes: ["bun test", "src/foo"] }), run);
  expect(matching.checks.commandIncludes).toBe(true);

  const missing = scoreFrontRun(frontSpec({ commandIncludes: ["pytest"] }), run);
  expect(missing.checks.commandIncludes).toBe(false);
  expect(missing.passed).toBe(false);

  // The same final contract commands are matched in the baseline arm.
  const baseline = frontRun({ arm: "baseline", commands: ["bun test src/foo.test.ts"] });
  expect(scoreFrontRun(frontSpec({ commandIncludes: ["bun test"] }), baseline).checks.commandIncludes).toBe(true);
});

test("a baseline run with a good contract passes without any steps", () => {
  const spec = frontSpec({
    minCriteria: 1,
    methodsInclude: ["command"],
    stepOneObservation: "file",
    maxSteps: 3,
  });
  const run = scoreFrontRun(spec, frontRun({
    arm: "baseline",
    steps: [],
    stepCount: 0,
    everyStepPredicted: false,
    stepOneRunnable: false,
  }));
  expect(run.passed).toBe(true);
  expect(run.checks).toEqual({ minCriteria: true, methodsInclude: true, commandsRunnable: true });
});

test("a baseline run with no executable criterion fails", () => {
  const run = scoreFrontRun(
    frontSpec({ minCriteria: 1 }),
    frontRun({
      arm: "baseline",
      executable: 0,
      methods: { judged_at_review: 2 },
      steps: [],
      stepCount: 0,
      everyStepPredicted: false,
      stepOneRunnable: false,
    }),
  );
  expect(run.checks.minCriteria).toBe(true);
  expect(run.passed).toBe(false);
});

test("commandsRunnable gates both arms and stepOneRunnable gates only the front arm", () => {
  const spec = frontSpec({ minCriteria: 1 });

  const frontUnrunnable = scoreFrontRun(spec, frontRun({ commandsRunnable: false }));
  expect(frontUnrunnable.checks.commandsRunnable).toBe(false);
  expect(frontUnrunnable.passed).toBe(false);

  const baselineUnrunnable = scoreFrontRun(spec, frontRun({
    arm: "baseline",
    commandsRunnable: false,
    steps: [],
    stepCount: 0,
    everyStepPredicted: false,
    stepOneRunnable: false,
  }));
  expect(baselineUnrunnable.checks.commandsRunnable).toBe(false);
  expect(baselineUnrunnable.passed).toBe(false);

  const frontStepOne = scoreFrontRun(spec, frontRun({ stepOneRunnable: false }));
  expect(frontStepOne.checks.stepOneRunnable).toBe(false);
  expect(frontStepOne.passed).toBe(false);

  const baselineStepOne = scoreFrontRun(spec, frontRun({
    arm: "baseline",
    steps: [],
    stepCount: 0,
    everyStepPredicted: false,
    stepOneRunnable: false,
  }));
  expect(baselineStepOne.checks).not.toHaveProperty("stepOneRunnable");
  expect(baselineStepOne.passed).toBe(true);
});

test("stepOneObservation 'file' accepts file:<path>", () => {
  const fileRun = frontRun({
    steps: [{ id: "S1", intent: "Write the notes", files: ["README.md"], prediction: "the file exists", observation: "file:README.md" }],
  });
  expect(scoreFrontRun(frontSpec({ stepOneObservation: "file" }), fileRun).checks.stepOneObservation).toBe(true);

  const commandRun = frontRun();
  expect(scoreFrontRun(frontSpec({ stepOneObservation: "file" }), commandRun).checks.stepOneObservation).toBe(false);
  expect(scoreFrontRun(frontSpec({ stepOneObservation: "command" }), commandRun).checks.stepOneObservation).toBe(true);
});

test("an errored repeat lowers passRate", () => {
  const passed = scoreFrontRun(frontSpec({ minCriteria: 1 }), frontRun({ repeat: 1 }));
  expect(passed.passed).toBe(true);
  const errored: FrontRun = {
    ...frontRun({
      repeat: 2,
      criteria: 0,
      executable: 0,
      methods: {},
      commands: [],
      commandsRunnable: false,
      stepCount: 0,
      everyStepPredicted: false,
      stepOneRunnable: false,
      steps: [],
      error: "model exploded",
    }),
    checks: {},
    passed: false,
  };
  expect(errored.error).toBe("model exploded");

  const summary = summarizeFront([passed, errored]);
  expect(summary.byArm.front?.runs).toBe(2);
  expect(summary.byArm.front?.passRate).toBeCloseTo(0.5);
});

test("summarizeFront reports pass rate, medians and spread per arm", () => {
  const completed = (overrides: Partial<Omit<FrontRun, "checks" | "passed">> & { passed: boolean }): FrontRun => ({
    ...frontRun(overrides),
    checks: {},
    passed: overrides.passed,
  });

  const runs: FrontRun[] = [
    completed({ arm: "baseline", repeat: 1, passed: true, frameMs: null, planMs: null, promptTokens: 0 }),
    completed({ arm: "baseline", repeat: 2, passed: false, frameMs: null, planMs: null, promptTokens: 200 }),
    completed({ arm: "front", repeat: 1, passed: true, frameMs: 100, planMs: 300, promptTokens: 1_000 }),
    completed({ arm: "front", repeat: 2, passed: true, frameMs: 300, planMs: 100, promptTokens: 3_000 }),
    completed({ arm: "front", repeat: 3, passed: false, frameMs: 200, planMs: 200, promptTokens: 2_000 }),
  ];

  const summary = summarizeFront(runs);
  expect(summary.byArm.baseline).toEqual({
    runs: 2,
    passRate: 0.5,
    medianFrameMs: null,
    medianPlanMs: null,
    medianPromptTokens: 100,
  });
  expect(summary.byArm.front?.runs).toBe(3);
  expect(summary.byArm.front?.passRate).toBeCloseTo(2 / 3);
  expect(summary.byArm.front?.medianFrameMs).toBe(200);
  expect(summary.byArm.front?.medianPlanMs).toBe(200);
  expect(summary.byArm.front?.medianPromptTokens).toBe(2_000);
  // Spread: per arm per probe, max minus min passed across repeats, averaged.
  // Baseline repeats are pass/fail (1 - 0) and front repeats are pass/pass/fail
  // (1 - 0), so the averaged spread is 1.
  expect(summary.spread).toBe(1);
  // Arm gap: the gap between the arms' pass rates (2/3 - 1/2).
  expect(summary.armGap).toBeCloseTo(1 / 6);

  const consistent: FrontRun[] = [
    completed({ arm: "baseline", repeat: 1, passed: true, frameMs: null, planMs: null, promptTokens: 0 }),
    completed({ arm: "baseline", repeat: 2, passed: true, frameMs: null, planMs: null, promptTokens: 0 }),
    completed({ arm: "front", repeat: 1, passed: true, frameMs: 100, planMs: 100, promptTokens: 10 }),
    completed({ arm: "front", repeat: 2, passed: true, frameMs: 100, planMs: 100, promptTokens: 10 }),
  ];
  const consistentSummary = summarizeFront(consistent);
  expect(consistentSummary.spread).toBe(0);
  expect(consistentSummary.armGap).toBe(0);

  // Groups with fewer than 2 repeats cannot spread, so they are excluded
  // from the spread average instead of contributing a diluting 0.
  const mixedGroupSizes: FrontRun[] = [
    completed({ probeId: "front-b", arm: "baseline", repeat: 1, passed: true, frameMs: null, planMs: null, promptTokens: 0 }),
    completed({ probeId: "front-b", arm: "front", repeat: 1, passed: true, frameMs: 100, planMs: 100, promptTokens: 10 }),
    completed({ probeId: "front-b", arm: "front", repeat: 2, passed: false, frameMs: 100, planMs: 100, promptTokens: 10 }),
    completed({ probeId: "front-a", arm: "baseline", repeat: 1, passed: true, frameMs: null, planMs: null, promptTokens: 0 }),
    completed({ probeId: "front-a", arm: "baseline", repeat: 2, passed: true, frameMs: null, planMs: null, promptTokens: 0 }),
  ];
  // front-b/front spreads 1, front-a/baseline spreads 0; the single
  // front-b/baseline repeat is excluded, so the average is 1/2.
  expect(summarizeFront(mixedGroupSizes).spread).toBe(0.5);

  // With no group of 2+ repeats there is no spread to average.
  const singletons: FrontRun[] = [
    completed({ arm: "baseline", repeat: 1, passed: true, frameMs: null, planMs: null, promptTokens: 0 }),
    completed({ arm: "front", repeat: 1, passed: false, frameMs: 100, planMs: 100, promptTokens: 10 }),
  ];
  expect(summarizeFront(singletons).spread).toBeNull();
  expect(summarizeFront([]).spread).toBeNull();
});
