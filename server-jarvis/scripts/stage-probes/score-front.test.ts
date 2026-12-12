import { expect, test } from "bun:test";
import type { FrontProbeSpec } from "./front-spec";
import {
  deriveFrontMetrics,
  scoreFrontRun,
  summarizeFront,
  type FrontRun,
  type FrontTraceLike,
} from "./score-front";
import type { Criterion, PlanStep } from "../../src/harness/stages/types";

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

/** A pre-V2 step as persisted on old records: prediction/observation, no closes. */
function legacyStep(observation: string): PlanStep {
  return {
    id: "S1",
    intent: "Run the tests",
    files: [],
    prediction: "the tests pass",
    observation,
  } as unknown as PlanStep;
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
    steps: [legacyStep("command:test")],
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
  const fileRun = frontRun({ steps: [legacyStep("file:README.md")] });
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

function criterion(
  id: string,
  method: Criterion["method"],
  origin?: Criterion["origin"],
  source: Criterion["source"] = "frame",
): Criterion {
  return { id, text: `${id} text`, method, source, ...(origin ? { origin } : {}) };
}

const mixedCriteria: Criterion[] = [
  criterion("C1", { kind: "command", commandId: "test" }, undefined, "derived"),
  criterion("F1", { kind: "example", exampleId: "F1" }, { quote: "greets names" }),
  criterion("F2", { kind: "judged_at_review" }, { implied: "help" }),
  criterion("F3", { kind: "named_test", commandId: "named-1" }, { quote: "greets names" }),
  criterion("F4", { kind: "judged_at_review" }, { clause: "greets names" }),
  criterion("F5", { kind: "file_present", path: "README.md" }, { quote: "document it" }),
];

test("deriveFrontMetrics counts actual criteria, examples and extras", () => {
  const metrics = deriveFrontMetrics({
    tier: "M",
    taskKind: "build",
    criteria: mixedCriteria,
    examples: [
      { id: "F1", kind: "cli", runtime: "bun", entry: "main.ts", args: [], stdin: "", exit: "zero", stdoutHas: [], stderrHas: [] },
      { id: "F3", kind: "cli", runtime: "bun", entry: "main.ts", args: [], stdin: "", exit: "zero", stdoutHas: [], stderrHas: [] },
    ],
    extras: ["a", "b", "c"],
    greenAtStart: ["F1", "F1", "F2", "C1", "F5"],
  });
  expect(metrics.itemsByMethod).toEqual({
    command: 1, example: 1, judged_at_review: 2, named_test: 1, file_present: 1,
  });
  expect(metrics.judged).toBe(2);
  expect(metrics.implied).toBe(1);
  // The actual examples array wins over the single example criterion.
  expect(metrics.examples).toBe(2);
  expect(metrics.extras).toBe(3);
  // Build only: F1 (once, despite the duplicate id) and F5 are quote-origin
  // and green; F2 is implied and C1 has no origin.
  expect(metrics.greenAtStartQuoted).toBe(2);
  // No measured plan outcome was supplied, so none is claimed.
  expect(metrics.planAccepted).toBeUndefined();

  const notBuild = deriveFrontMetrics({
    tier: "M",
    taskKind: "fix",
    criteria: mixedCriteria,
    greenAtStart: ["F1", "F5"],
  });
  expect(notBuild.greenAtStartQuoted).toBe(0);
});

test("deriveFrontMetrics folds measured frame and plan trace facts", () => {
  const traces: FrontTraceLike[] = [
    {
      stage: "frame",
      output: {
        criteria: [criterion("F1", { kind: "example", exampleId: "F1" }, { quote: "greets names" })],
        examples: [{ id: "F1" }],
        problems: [
          "cliExamples[0]: \"nope\" is not words from the request",
          "Your reply was cut off at the token limit. Use fewer items.",
          "namedTests[2]: no such test",
        ],
        repaired: true,
        truncated: true,
        attempts: 2,
        droppedItems: 2,
      },
    },
    { stage: "plan", output: { steps: [], accepted: false, problems: ["no step turns a red item green"] } },
    { stage: "survey", output: {} },
  ];

  const fromTraces = deriveFrontMetrics({
    tier: "M",
    taskKind: "build",
    greenAtStart: ["F1"],
    traces,
    startCheckMs: 123,
  });
  expect(fromTraces).toMatchObject({
    tier: "M",
    // The frame trace's measured attempts/droppedItems, read directly.
    frameTurns: 2,
    truncated: true,
    problems: 3,
    droppedItems: 2,
    examples: 1,
    greenAtStartQuoted: 1,
    planAccepted: false,
    startCheckMs: 123,
  });
  expect(fromTraces.itemsByMethod).toEqual({ example: 1 });
  // No extras evidence was supplied, so none is claimed.
  expect(fromTraces.extras).toBeUndefined();

  // Explicit measured facts win over trace values, except truncation,
  // which is the OR of every measured flag (a wrapper false cannot
  // un-truncate a clipped frame reply).
  const explicit = deriveFrontMetrics({
    tier: "L",
    traces,
    frameTurns: 5,
    truncated: false,
    problems: 9,
    droppedItems: 7,
    planAccepted: true,
    startCheckMs: 5,
  });
  expect(explicit).toMatchObject({
    frameTurns: 5, truncated: true, problems: 9, droppedItems: 7, planAccepted: true, startCheckMs: 5,
  });

  // Tier XS traces record a skipped frame: measured zero turns, no plan.
  const xs = deriveFrontMetrics({
    tier: "XS",
    traces: [{ stage: "frame", output: { skipped: "tier XS", criteria: [], examples: [], problems: [], truncated: false, attempts: 0, droppedItems: 0 } }],
  });
  expect(xs.frameTurns).toBe(0);
  expect(xs.droppedItems).toBe(0);
  expect(xs.truncated).toBe(false);
  expect(xs.planAccepted).toBeNull();

  // No trace attempts and no wrapper count: no turn count is invented
  // from a repaired flag or trace counting.
  const noAttempts = deriveFrontMetrics({
    tier: "S",
    traces: [{ stage: "frame", output: { problems: ["a"], repaired: true } }],
  });
  expect(noAttempts.frameTurns).toBeUndefined();

  // Drops are never inferred from problem text: per-item-looking
  // problems without a measured droppedItems field claim nothing.
  const noDroppedField = deriveFrontMetrics({
    tier: "M",
    traces: [{
      stage: "frame",
      output: {
        problems: ["cliExamples[0]: \"nope\" is not words from the request", "namedTests[2]: no such test"],
        attempts: 1,
      },
    }],
  });
  expect(noDroppedField.problems).toBe(2);
  expect(noDroppedField.droppedItems).toBeUndefined();
});

test("deriveFrontMetrics ORs measured truncation across frame, plan and the wrapper", () => {
  const frame = (truncated: boolean): FrontTraceLike =>
    ({ stage: "frame", output: { truncated, attempts: 1 } });
  const plan = (truncated: boolean): FrontTraceLike =>
    ({ stage: "plan", output: { truncated, accepted: true } });

  // A plan-side flag (or the wrapper's any-truncation fact, for plan
  // traces without one) makes the run truncated even when Frame was not.
  expect(deriveFrontMetrics({ tier: "M", traces: [frame(false), plan(true)] }).truncated).toBe(true);
  expect(deriveFrontMetrics({ tier: "M", truncated: true, traces: [frame(false)] }).truncated).toBe(true);
  // Measured false everywhere is a measured false; no flags is no claim.
  expect(deriveFrontMetrics({ tier: "M", truncated: false, traces: [frame(false), plan(false)] }).truncated).toBe(false);
  expect(deriveFrontMetrics({ tier: "M", traces: [frame(false)] }).truncated).toBe(false);
  expect(deriveFrontMetrics({ tier: "M" }).truncated).toBeUndefined();
  // Startup time comes only from the caller's measured fact.
  expect(deriveFrontMetrics({ tier: "M", startCheckMs: 0 }).startCheckMs).toBe(0);
  expect(deriveFrontMetrics({ tier: "M" }).startCheckMs).toBeUndefined();
});

test("deriveFrontMetrics makes S, XS and baseline plan acceptance null", () => {
  const planTrace: FrontTraceLike[] = [{ stage: "plan", output: { accepted: true } }];
  expect(deriveFrontMetrics({ tier: "S", planAccepted: true, traces: planTrace }).planAccepted).toBeNull();
  expect(deriveFrontMetrics({ tier: "XS", planAccepted: true, traces: planTrace }).planAccepted).toBeNull();
  expect(deriveFrontMetrics({ arm: "baseline", tier: "L", planAccepted: true, traces: planTrace }).planAccepted).toBeNull();
  // Without any facts nothing is claimed: every metric is absent
  // (tier null = no classification supplied), never a fabricated zero.
  const empty = deriveFrontMetrics({});
  expect(empty.tier).toBeNull();
  for (const field of [
    "frameTurns", "truncated", "problems", "droppedItems", "itemsByMethod",
    "examples", "judged", "implied", "extras", "greenAtStartQuoted",
    "planAccepted", "startCheckMs",
  ] as const) {
    expect(empty[field]).toBeUndefined();
  }
});

test("scoreFrontRun fills counts from criteriaDetail but never invents a plan", () => {
  const v2Step: PlanStep = { id: "S1", intent: "greet", files: [], closes: ["F1"], redAtStart: ["F1"] };
  const scored = scoreFrontRun(frontSpec({ minCriteria: 1 }), frontRun({
    tier: "M",
    criteriaDetail: mixedCriteria,
    steps: [v2Step],
    stepOneRunnable: false,
  }));
  expect(scored.itemsByMethod).toEqual({
    command: 1, example: 1, judged_at_review: 2, named_test: 1, file_present: 1,
  });
  expect(scored.judged).toBe(2);
  expect(scored.implied).toBe(1);
  expect(scored.examples).toBe(1);
  expect(scored.stepOneRunnable).toBe(true);
  // Unmeasured by this caller: absent, not zero, and no plan is claimed
  // from steps alone.
  expect(scored.planAccepted).toBeUndefined();
  expect(scored.frameTurns).toBeUndefined();
  expect(scored.extras).toBeUndefined();
  expect(scored.greenAtStartQuoted).toBeUndefined();

  // Explicit measured metrics from the wiring pass win over derivations.
  const explicit = scoreFrontRun(frontSpec({ minCriteria: 1 }), frontRun({
    tier: "M",
    criteriaDetail: mixedCriteria,
    steps: [v2Step],
    itemsByMethod: { command: 99 },
    judged: 42,
    examples: 43,
    implied: 44,
    extras: 3,
    greenAtStartQuoted: 2,
    frameTurns: 4,
    problems: 5,
    droppedItems: 6,
    truncated: true,
    startCheckMs: 77,
    planAccepted: false,
  }));
  expect(explicit).toMatchObject({
    itemsByMethod: { command: 99 },
    judged: 42,
    examples: 43,
    implied: 44,
    extras: 3,
    greenAtStartQuoted: 2,
    frameTurns: 4,
    problems: 5,
    droppedItems: 6,
    truncated: true,
    startCheckMs: 77,
    planAccepted: false,
  });

  for (const run of [
    frontRun({ arm: "baseline", tier: "M", planAccepted: true, steps: [] }),
    frontRun({ tier: "S", planAccepted: true }),
    frontRun({ tier: "XS", planAccepted: true }),
  ]) {
    expect(scoreFrontRun(frontSpec({ minCriteria: 1 }), run).planAccepted).toBeNull();
  }
});

test("V2 step-one scoring uses actual closes and criterion methods", () => {
  const criteria: Criterion[] = [
    criterion("F1", { kind: "example", exampleId: "F1" }, { quote: "greets" }),
    criterion("F2", { kind: "judged_at_review" }, { quote: "greets" }),
    criterion("C1", { kind: "command", commandId: "test" }, undefined, "derived"),
    criterion("F3", { kind: "file_present", path: "README.md" }, { quote: "document" }),
  ];
  const v2Step = (closes: string[]): PlanStep[] =>
    [{ id: "S1", intent: "do it", files: [], closes, redAtStart: closes }];

  // Closing only a judged criterion is not runnable, whatever the caller flag said.
  const judgedOnly = scoreFrontRun(frontSpec({ minCriteria: 1 }), frontRun({
    criteriaDetail: criteria,
    steps: v2Step(["F2"]),
    stepOneRunnable: true,
  }));
  expect(judgedOnly.stepOneRunnable).toBe(false);
  expect(judgedOnly.checks.stepOneRunnable).toBe(false);
  expect(judgedOnly.passed).toBe(false);

  // Closing an executable criterion is runnable, whatever the caller flag said.
  const exampleCloses = scoreFrontRun(
    frontSpec({ minCriteria: 1, stepOneObservation: "command" }),
    frontRun({ criteriaDetail: criteria, steps: v2Step(["F1"]), stepOneRunnable: false }),
  );
  expect(exampleCloses.stepOneRunnable).toBe(true);
  expect(exampleCloses.checks.stepOneRunnable).toBe(true);
  // An example method is executable but is not a `command` observation.
  expect(exampleCloses.checks.stepOneObservation).toBe(false);

  const commandCloses = scoreFrontRun(
    frontSpec({ minCriteria: 1, stepOneObservation: "command" }),
    frontRun({ criteriaDetail: criteria, steps: v2Step(["C1"]) }),
  );
  expect(commandCloses.checks.stepOneObservation).toBe(true);

  const fileCloses = scoreFrontRun(
    frontSpec({ minCriteria: 1, stepOneObservation: "file" }),
    frontRun({ criteriaDetail: criteria, steps: v2Step(["F3"]) }),
  );
  expect(fileCloses.checks.stepOneObservation).toBe(true);

  // A stray legacy observation on a V2 step is ignored.
  const stray = { ...v2Step(["F2"])[0], observation: "command:test" } as unknown as PlanStep;
  const strayScored = scoreFrontRun(
    frontSpec({ minCriteria: 1, stepOneObservation: "command" }),
    frontRun({ criteriaDetail: criteria, steps: [stray], stepOneRunnable: true }),
  );
  expect(strayScored.stepOneRunnable).toBe(false);
  expect(strayScored.checks.stepOneObservation).toBe(false);
});

test("old observation-based records remain readable and score as before", () => {
  const spec = frontSpec({ minCriteria: 1, stepOneObservation: "command" });
  const oldInput = frontRun({ steps: [legacyStep("command:test")] });
  const scored = scoreFrontRun(spec, oldInput);
  expect(scored.passed).toBe(true);
  expect(scored.checks.stepOneObservation).toBe(true);
  // Nothing about the new metrics is claimed for a pre-wiring record:
  // without recorded criteria there is no fallback to its `methods` map.
  expect(scored.tier).toBeUndefined();
  expect(scored.planAccepted).toBeUndefined();
  expect(scored.itemsByMethod).toBeUndefined();
  expect(scored.judged).toBeUndefined();
  expect(scored.examples).toBeUndefined();
  expect(scored.implied).toBeUndefined();

  const oldRun: FrontRun = { ...oldInput, checks: {}, passed: true };
  expect(summarizeFront([oldRun]).byArm.front?.passRate).toBe(1);
});

test("tier S and XS runs plan nothing and pass on contract checks alone", () => {
  const spec = frontSpec({
    minCriteria: 1,
    methodsInclude: ["command"],
    stepOneObservation: "file",
    maxSteps: 3,
  });
  for (const tier of ["S", "XS"] as const) {
    const scored = scoreFrontRun(spec, frontRun({
      tier,
      steps: [],
      stepCount: 0,
      everyStepPredicted: false,
      stepOneRunnable: false,
      planAccepted: true,
    }));
    expect(scored.passed).toBe(true);
    // The baseline/v1 key set: no step-only keys for a non-planning tier.
    expect(scored.checks).toEqual({
      minCriteria: true,
      methodsInclude: true,
      commandsRunnable: true,
    });
    expect(scored.planAccepted).toBeNull();
  }

  // M/L still require step evidence, even with an otherwise good contract.
  const mRun = scoreFrontRun(spec, frontRun({
    tier: "M",
    steps: [],
    stepCount: 0,
    everyStepPredicted: false,
    stepOneRunnable: false,
  }));
  expect(mRun.passed).toBe(false);
  expect(mRun.checks.stepOneRunnable).toBe(false);
  expect(mRun.checks.stepOneObservation).toBe(false);
  expect(mRun.checks.maxSteps).toBe(true);
  expect(mRun.planAccepted).toBeUndefined();

  // Legacy front records with no tier recorded keep the v1 step keys and
  // the step-evidence requirement.
  const legacy = scoreFrontRun(spec, frontRun({
    steps: [],
    stepCount: 0,
    everyStepPredicted: false,
    stepOneRunnable: false,
  }));
  expect(legacy.passed).toBe(false);
  expect(legacy.checks).toHaveProperty("stepOneRunnable", false);
  expect(legacy.checks).toHaveProperty("stepOneObservation", false);
});
