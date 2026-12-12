import { expect, test } from "bun:test";
import { mkdirSync, mkdtempSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { createLedger, type WorkLedger } from "../work-ledger";
import {
  buildPlanPromptV2,
  currentStep,
  parsePlanV2,
  planSchema,
  renderPlanCard,
  renderStepLine,
  runPlanV2,
  stepDone,
  validatePlanV2,
} from "./plan";
import type { FrontAsk, FrontTurn } from "./front";
import { worstCaseTokens } from "./schema-size";
import { TIER_BUDGET } from "./tier";
import type { Criterion, ExperimentRecord, PlanStep } from "./types";

function commandCriterion(id: string, commandId: string, text: string): Criterion {
  return { id, text, method: { kind: "command", commandId }, source: "derived" };
}

function browserCriterion(id: string, text: string): Criterion {
  return { id, text, method: { kind: "browser_probe" }, source: "derived" };
}

function exampleCriterion(id: string, text: string): Criterion {
  return { id, text, method: { kind: "example", exampleId: id }, source: "frame" };
}

function namedTestCriterion(id: string, text: string): Criterion {
  return { id, text, method: { kind: "named_test", commandId: "named_0" }, source: "frame" };
}

function judgedCriterion(id: string, text: string): Criterion {
  return { id, text, method: { kind: "judged_at_review" }, source: "derived" };
}

function record(overrides: Partial<ExperimentRecord> = {}): ExperimentRecord {
  return {
    id: "X1",
    kind: "command",
    checkId: "test",
    label: "test",
    contentHash: "h1",
    outcome: "pass",
    exitCode: 0,
    durationMs: 10,
    errors: [],
    errorsOmitted: 0,
    tail: "ok",
    boundary: "s1·a1·r1",
    criterionIds: [],
    ...overrides,
  };
}

function ledgerWith(overrides: Partial<WorkLedger> = {}): WorkLedger {
  const base = createLedger({
    workId: "work-1",
    sessionId: "session-1",
    objective: "ship the parser",
    workspace: "C:/repo",
  });
  return { ...base, version: 3, engine: "stage", records: [], ...overrides };
}

function step(id: string, overrides: Partial<PlanStep> = {}): PlanStep {
  return {
    id,
    intent: `intent ${id}`,
    files: ["src/a.ts"],
    closes: ["F1"],
    redAtStart: ["F1"],
    ...overrides,
  };
}

/** A persisted pre-v2 step (prediction/observation, no closes) as read back from disk. */
function legacyStep(id: string, overrides: Record<string, unknown> = {}): PlanStep {
  return {
    id,
    intent: `intent ${id}`,
    files: ["src/a.ts"],
    prediction: `prediction ${id}`,
    observation: "command:test",
    ...overrides,
  } as unknown as PlanStep;
}

test("stepDone follows legacy observation records at the current hash only (persisted v1 steps)", () => {
  const commandStep = legacyStep("S1", { observation: "command:test" });
  const olderPass = ledgerWith({
    records: [record({ id: "X1", contentHash: "h-old", outcome: "pass" })],
  });
  expect(stepDone(olderPass, commandStep, "h-new")).toBe(false);

  const failingNewer = ledgerWith({
    records: [
      record({ id: "X1", contentHash: "h-old", outcome: "pass" }),
      record({ id: "X2", contentHash: "h-new", outcome: "fail", exitCode: 1 }),
    ],
  });
  expect(stepDone(failingNewer, commandStep, "h-new")).toBe(false);

  const passingCurrent = ledgerWith({
    records: [
      record({ id: "X1", contentHash: "h-old", outcome: "pass" }),
      record({ id: "X2", contentHash: "h-new", outcome: "fail", exitCode: 1 }),
      record({ id: "X3", contentHash: "h-new", outcome: "pass" }),
    ],
  });
  expect(stepDone(passingCurrent, commandStep, "h-new")).toBe(true);
  // The same passing record does not finish the step at a different hash.
  expect(stepDone(passingCurrent, commandStep, "h-other")).toBe(false);

  const passThenFailCurrent = ledgerWith({
    records: [
      record({ id: "X1", contentHash: "h-new", outcome: "pass" }),
      record({ id: "X2", contentHash: "h-new", outcome: "fail", exitCode: 1 }),
    ],
  });
  expect(stepDone(passThenFailCurrent, commandStep, "h-new")).toBe(false);

  const browserStep = legacyStep("S2", { observation: "browser_probe" });
  const browserPass = ledgerWith({
    records: [record({ id: "X1", kind: "browser", checkId: "browser", contentHash: "h-new", outcome: "pass" })],
  });
  expect(stepDone(browserPass, browserStep, "h-new")).toBe(true);
  expect(stepDone(browserPass, browserStep, "h-old")).toBe(false);

  const dir = mkdtempSync(join(tmpdir(), "jarvis-plan-file-"));
  mkdirSync(dir, { recursive: true });
  writeFileSync(join(dir, "present.txt"), "ok");
  const fileLedger = ledgerWith({ workspace: dir });
  expect(stepDone(fileLedger, legacyStep("S3", { observation: "file:present.txt" }), "h-new")).toBe(true);
  expect(stepDone(fileLedger, legacyStep("S4", { observation: "file:absent.txt" }), "h-new")).toBe(false);
  expect(stepDone(fileLedger, legacyStep("S5", { observation: "review" }), "h-new")).toBe(false);
});

test("currentStep skips done and review steps and returns null when none are left (legacy persisted steps)", () => {
  const steps: PlanStep[] = [
    legacyStep("S1", { observation: "command:test" }),
    legacyStep("S2", { observation: "review" }),
    legacyStep("S3", { observation: "command:typecheck" }),
    legacyStep("S4", { observation: "command:test" }),
  ];
  const ledger = ledgerWith({
    steps,
    records: [record({ id: "X1", checkId: "test", contentHash: "h1", outcome: "pass" })],
  });

  const current = currentStep(ledger, "h1");
  expect(current?.step.id).toBe("S3");
  expect(current?.index).toBe(2);

  const allDone = ledgerWith({
    steps: [
      legacyStep("S1", { observation: "command:test" }),
      legacyStep("S2", { observation: "review" }),
    ],
    records: [record({ id: "X1", checkId: "test", contentHash: "h1", outcome: "pass" })],
  });
  expect(currentStep(allDone, "h1")).toBeNull();
  expect(currentStep(ledgerWith({ steps: [] }), "h1")).toBeNull();
  expect(currentStep(ledgerWith(), "h1")).toBeNull();
});

test("renderPlanCard shows the current step with expect and observe, the done list, review-judged steps and extras, stays within maxChars, and is empty with no steps (legacy persisted steps, no tier)", () => {
  const steps: PlanStep[] = [
    legacyStep("S1", {
      intent: "create the parser",
      files: ["src/parser.ts"],
      prediction: "the parser module exists",
      observation: "command:test",
    }),
    legacyStep("S2", {
      intent: "wire the CLI",
      files: ["src/cli.ts", "src/main.ts"],
      prediction: "the CLI prints help",
      observation: "command:typecheck",
    }),
    legacyStep("S3", {
      intent: "judge the output style",
      files: [],
      prediction: "the style looks right",
      observation: "review",
    }),
  ];
  const ledger = ledgerWith({
    steps,
    extras: ["add usage docs", "add benchmarks"],
    records: [record({ id: "X1", checkId: "test", contentHash: "h1", outcome: "pass" })],
  });

  const card = renderPlanCard(ledger, "h1");
  expect(card).toContain("Plan (tracked by the app): step 2 of 3 is current.");
  expect(card).toContain("S2 · wire the CLI · files: src/cli.ts, src/main.ts");
  expect(card).toContain("  Expect: the CLI prints help");
  expect(card).toContain("  Observe: command:typecheck");
  expect(card).toContain("Done: S1.");
  expect(card).toContain("Next: S2 wire the CLI");
  expect(card).toContain("Judged at review: S3 judge the output style");
  expect(card).toContain("Extras, after the required criteria pass: add usage docs; add benchmarks");
  expect(card.length).toBeLessThanOrEqual(900);

  const small = renderPlanCard(ledger, "h1", 120);
  expect(small.length).toBeLessThanOrEqual(120);

  const longLedger = ledgerWith({
    steps: [
      legacyStep("S1", { intent: "x".repeat(160), prediction: "y".repeat(200), observation: "command:test" }),
      legacyStep("S2", { intent: "z".repeat(160), prediction: "p".repeat(200), observation: "review" }),
    ],
    extras: ["e".repeat(120), "f".repeat(120), "g".repeat(120), "h".repeat(120), "i".repeat(120)],
  });
  expect(renderPlanCard(longLedger, "h1").length).toBeLessThanOrEqual(900);

  // Intents in the Next list are cut to 80 characters.
  const longNext = ledgerWith({
    steps: [
      legacyStep("S1", { observation: "command:test" }),
      legacyStep("S2", { intent: "short current", observation: "command:typecheck" }),
      legacyStep("S3", { intent: "L".repeat(100), observation: "file:src/later.txt" }),
    ],
    records: [record({ id: "X1", checkId: "test", contentHash: "h1", outcome: "pass" })],
  });
  const longNextCard = renderPlanCard(longNext, "h1");
  expect(longNextCard).toContain("L".repeat(80));
  expect(longNextCard).not.toContain("L".repeat(100));

  const allDone = ledgerWith({
    steps: [
      legacyStep("S1", { observation: "command:test" }),
      legacyStep("S2", { observation: "review", intent: "judge the result" }),
    ],
    records: [record({ id: "X1", checkId: "test", contentHash: "h1", outcome: "pass" })],
  });
  expect(renderPlanCard(allDone, "h1")).toContain(
    "All observable steps are done; choose review when every criterion has a passing run.",
  );

  expect(renderPlanCard(ledgerWith({ steps: [] }), "h1")).toBe("");
  expect(renderPlanCard(ledgerWith(), "h1")).toBe("");
});

test("stepDone has no criterionStatus fallback (legacy persisted steps)", () => {
  const commandLedger = ledgerWith({
    criteria: [commandCriterion("R1", "test", "tests pass")],
    records: [
      record({ id: "X1", checkId: "other", contentHash: "h1", outcome: "pass", criterionIds: ["R1"] }),
    ],
  });
  expect(stepDone(commandLedger, legacyStep("S1", { observation: "command:test" }), "h1")).toBe(false);

  const browserLedger = ledgerWith({
    criteria: [browserCriterion("R2", "the page renders")],
    records: [
      record({ id: "X1", kind: "command", checkId: "test", contentHash: "h1", outcome: "pass", criterionIds: ["R2"] }),
    ],
  });
  expect(stepDone(browserLedger, legacyStep("S2", { observation: "browser_probe" }), "h1")).toBe(false);
});

test("renderPlanCard and currentStep tolerate malformed persisted steps, strip newlines, and guard non-finite maxChars (legacy persisted steps)", () => {
  const malformedObject = {
    id: 42,
    intent: 123,
    files: "src/a.ts",
    prediction: null,
    observation: 9,
  } as unknown as PlanStep;
  const ledger = ledgerWith({
    steps: [
      null as unknown as PlanStep,
      "junk" as unknown as PlanStep,
      legacyStep("S1", {
        intent: "create\n\n  the   parser",
        files: ["src/parser.ts"],
        prediction: "it\nexists\nnow",
        observation: "command:test",
      }),
      malformedObject,
    ],
    extras: ["add\ndocs", 42 as unknown as string, "add benchmarks"],
    records: [],
  });

  const current = currentStep(ledger, "h1");
  expect(current?.step.id).toBe("S1");
  expect(current?.index).toBe(0);

  const card = renderPlanCard(ledger, "h1");
  expect(card).toContain("S1 · create the parser · files: src/parser.ts");
  expect(card).toContain("Expect: it exists now");
  expect(card).not.toContain("create\n");
  expect(card).not.toContain("add\ndocs");
  expect(card).toContain("Extras, after the required criteria pass: add docs; add benchmarks");

  const longLedger = ledgerWith({
    steps: [
      legacyStep("S1", { intent: "x".repeat(160), prediction: "y".repeat(200), observation: "command:test" }),
    ],
    extras: ["e".repeat(120), "f".repeat(120)],
  });
  expect(renderPlanCard(longLedger, "h1", Number.NaN).length).toBeLessThanOrEqual(900);
  expect(renderPlanCard(longLedger, "h1", Number.NaN)).toContain("S1");
  expect(renderPlanCard(longLedger, "h1", Number.POSITIVE_INFINITY).length).toBeLessThanOrEqual(900);
  expect(renderPlanCard(longLedger, "h1", Number.POSITIVE_INFINITY)).toContain("S1");

  expect(currentStep(ledgerWith({ steps: "junk" as unknown as PlanStep[] }), "h1")).toBeNull();
  expect(renderPlanCard(ledgerWith({ steps: "junk" as unknown as PlanStep[] }), "h1")).toBe("");
});
// --- Plan v2: steps close criteria, the app tracks red to green. ---

const v2Criteria: Criterion[] = [
  exampleCriterion("F1", "the CLI prints the flag"),
  commandCriterion("F2", "test", "the test suite passes"),
  judgedCriterion("F3", "the output reads clearly"),
  commandCriterion("F4", "typecheck", "the types check"),
];

function v2StepDraft(intent: string, closes: string[], files: string[] = ["src/a.ts"]) {
  return { intent, files, closes };
}

function scriptedAsk(entries: Array<{ raw: string; truncated?: boolean } | Error>) {
  const turns: FrontTurn[] = [];
  let index = 0;
  const ask: FrontAsk = async (turn) => {
    turns.push(turn);
    const entry = entries[index++];
    if (entry === undefined) throw new Error(`no scripted reply for ${turn.stage}`);
    if (entry instanceof Error) throw entry;
    return { raw: entry.raw, truncated: entry.truncated ?? false, promptTokens: 10, completionTokens: 20 };
  };
  return { ask, turns };
}

function planV2Reply(steps: Array<{ intent: string; files: string[]; closes: string[] }>): string {
  return JSON.stringify({ steps });
}

test("planSchema worst case fits planMaxTokens for M and L", () => {
  for (const tier of ["M", "L"] as const) {
    const schema = planSchema(tier) as Record<string, any>;
    expect(schema["additionalProperties"]).toBe(false);
    expect(schema["required"]).toEqual(["steps"]);
    const steps = schema["properties"]["steps"];
    expect(steps).toMatchObject({ type: "array", minItems: 1, maxItems: TIER_BUDGET[tier].planSteps });
    const items = steps["items"];
    expect(items["additionalProperties"]).toBe(false);
    expect(items["required"]).toEqual(["intent", "files", "closes"]);
    expect(items["properties"]["intent"]).toMatchObject({ type: "string", minLength: 1, maxLength: 160 });
    expect(items["properties"]["files"]).toMatchObject({
      type: "array", maxItems: 3, items: { type: "string", minLength: 1, maxLength: 80 },
    });
    expect(items["properties"]["closes"]).toMatchObject({
      type: "array", maxItems: 6, items: { type: "string", minLength: 1, maxLength: 8 },
    });
    expect(worstCaseTokens(planSchema(tier))).toBeLessThanOrEqual(TIER_BUDGET[tier].planMaxTokens);
  }
});

test("parsePlanV2 accepts a strict v2 reply and rejects extras, old-grammar fields and over-bound shapes", () => {
  const schema = planSchema("M");
  const valid = { steps: [v2StepDraft("build the parser", ["F1"], ["src/parser.ts"])] };
  expect(parsePlanV2(JSON.stringify(valid), schema)).toEqual(valid);
  expect(parsePlanV2("not json", schema)).toBeUndefined();
  expect(parsePlanV2(JSON.stringify({ ...valid, extras: [] }), schema)).toBeUndefined();
  expect(parsePlanV2(JSON.stringify({ steps: [] }), schema)).toBeUndefined();
  expect(parsePlanV2(JSON.stringify({
    steps: [{ ...v2StepDraft("x", ["F1"]), prediction: "it exists", observation: "command:test" }],
  }), schema)).toBeUndefined();
  expect(parsePlanV2(JSON.stringify({
    steps: [{ intent: "x", files: [] }],
  }), schema)).toBeUndefined();
  expect(parsePlanV2(JSON.stringify({
    steps: Array.from({ length: 7 }, () => v2StepDraft("x", ["F1"])),
  }), schema)).toBeUndefined();
  expect(parsePlanV2(JSON.stringify({
    steps: [v2StepDraft("x".repeat(161), ["F1"])],
  }), schema)).toBeUndefined();
  expect(parsePlanV2(JSON.stringify({
    steps: [v2StepDraft("x", ["F1"], ["a", "b", "c", "d"])],
  }), schema)).toBeUndefined();
  expect(parsePlanV2(JSON.stringify({
    steps: [v2StepDraft("x", ["F1"], ["f".repeat(81)])],
  }), schema)).toBeUndefined();
  expect(parsePlanV2(JSON.stringify({
    steps: [v2StepDraft("x", ["F1", "F2", "F3", "F4", "F5", "F6", "F7"])],
  }), schema)).toBeUndefined();
  expect(parsePlanV2(JSON.stringify({
    steps: [v2StepDraft("x", ["F12345678"])],
  }), schema)).toBeUndefined();
  expect(parsePlanV2(JSON.stringify({
    steps: [v2StepDraft("x", [3])],
  }), schema)).toBeUndefined();
});

test("buildPlanPromptV2 exercises every input field, lists criteria with red/green/judged status, and stays within 5000 characters", () => {
  const prompt = buildPlanPromptV2({
    request: "add a parser flag",
    kind: "build",
    criteria: v2Criteria,
    greenAtStart: ["F2"],
    digest: "Toolchain: bun 1.3.12\nFiles: src/a.ts (42 bytes)",
    statuses: "S1 done, S2 open",
    reason: "the types still fail",
    repair: ["S1: X9 is not a criterion"],
  });
  expect(prompt.system.toLowerCase()).toContain("turns listed red items green");
  expect(prompt.system.toLowerCase()).toContain("riskiest");
  expect(prompt.system.toLowerCase()).toContain("step 1 must turn at least one red item green");
  expect(prompt.system.toLowerCase()).toContain("never install");
  expect(prompt.system).toContain("only the listed ids");
  expect(prompt.user).toContain("add a parser flag");
  expect(prompt.user).toContain("build");
  expect(prompt.user).toContain("F1 · example · red · the CLI prints the flag");
  expect(prompt.user).toContain("F2 · command · green · the test suite passes");
  expect(prompt.user).toContain("F3 · judged_at_review · judged · the output reads clearly");
  expect(prompt.user).toContain("F4 · command · red · the types check");
  expect(prompt.user).toContain("Toolchain: bun 1.3.12");
  expect(prompt.user).toContain("S1 done, S2 open");
  expect(prompt.user).toContain("the types still fail");
  expect(prompt.user).toContain("X9 is not a criterion");
  expect(prompt.user.length).toBeLessThanOrEqual(5_000);

  const oversized = buildPlanPromptV2({
    request: "r".repeat(4_000),
    kind: "fix",
    criteria: Array.from({ length: 40 }, (_, i) => exampleCriterion(`F${i}`, `criterion ${i} ${"c".repeat(120)}`)),
    greenAtStart: [],
    digest: "d".repeat(6_000),
    statuses: "S1 done marker-status",
    reason: "marker-reason",
    repair: ["marker-repair-problem"],
  });
  expect(oversized.user.length).toBeLessThanOrEqual(5_000);
  expect(oversized.user).toContain("marker-status");
  expect(oversized.user).toContain("marker-reason");
  expect(oversized.user).toContain("marker-repair-problem");
});

test("buildPlanPromptV2 keeps every criterion id, method and status when descriptions overflow, reserving room for repair", () => {
  const methods = ["example", "command", "named_test", "browser_probe", "judged_at_review"] as const;
  const criteria: Criterion[] = Array.from({ length: 60 }, (_, index) => {
    const id = `F${index}`;
    const text = `criterion ${index} ${"long label ".repeat(24)}`;
    switch (methods[index % methods.length]) {
      case "example": return exampleCriterion(id, text);
      case "command": return commandCriterion(id, "test", text);
      case "named_test": return namedTestCriterion(id, text);
      case "browser_probe": return browserCriterion(id, text);
      case "judged_at_review": return judgedCriterion(id, text);
    }
  });
  const greenAtStart = ["F1", "F2"];
  const prompt = buildPlanPromptV2({
    request: "r".repeat(4_000),
    kind: "build",
    criteria,
    greenAtStart,
    digest: "d".repeat(6_000),
    statuses: "S1 open marker-status",
    reason: "marker-reason",
    repair: ["marker-repair-problem"],
  });
  expect(prompt.system.toLowerCase()).toContain("only executable");
  expect(prompt.system).toContain("can appear in `closes`");
  expect(prompt.user.length).toBeLessThanOrEqual(5_000);
  for (const criterion of criteria) {
    const status = greenAtStart.includes(criterion.id)
      ? "green"
      : criterion.method.kind === "judged_at_review" ? "judged" : "red";
    expect(prompt.user).toContain(`${criterion.id} · ${criterion.method.kind} · ${status} ·`);
  }
  expect(prompt.user).toContain("marker-repair-problem");
  expect(prompt.user).toContain("marker-reason");
  expect(prompt.user).toContain("marker-status");
});

test("a step closing only green items is removed", () => {
  const result = validatePlanV2({
    steps: [
      v2StepDraft("polish the suite wiring", ["F2"]),
      v2StepDraft("build the parser and the types", ["F1", "F4"]),
    ],
  }, { criteria: v2Criteria, greenAtStart: ["F2"] });
  expect(result.ok).toBe(true);
  if (!result.ok) return;
  expect(result.notes).toContain("S1: everything it closes already passes or cannot be run");
  expect(result.steps).toEqual([
    { id: "S1", intent: "build the parser and the types", files: ["src/a.ts"], closes: ["F1", "F4"], redAtStart: ["F1", "F4"] },
  ]);
});

test("a step closing only judged items is removed and survivors are renumbered with redAtStart from the app", () => {
  const result = validatePlanV2({
    steps: [
      v2StepDraft("polish the wording", ["F3"]),
      v2StepDraft("build the parser", ["F1", "F2", "F4"]),
    ],
  }, { criteria: v2Criteria, greenAtStart: ["F2"] });
  expect(result.ok).toBe(true);
  if (!result.ok) return;
  expect(result.notes).toContain("S1: everything it closes already passes or cannot be run");
  expect(result.steps).toEqual([
    { id: "S1", intent: "build the parser", files: ["src/a.ts"], closes: ["F1", "F2", "F4"], redAtStart: ["F1", "F4"] },
  ]);
});

test("an install step is removed with a note", () => {
  const result = validatePlanV2({
    steps: [
      v2StepDraft("install the toolchain and download deps", ["F1"]),
      v2StepDraft("build the parser and the types", ["F1", "F4"]),
    ],
  }, { criteria: v2Criteria, greenAtStart: ["F2"] });
  expect(result.ok).toBe(true);
  if (!result.ok) return;
  expect(result.notes.join("\n")).toContain("S1");
  expect(result.notes.join("\n").toLowerCase()).toContain("install");
  expect(result.steps).toEqual([
    { id: "S1", intent: "build the parser and the types", files: ["src/a.ts"], closes: ["F1", "F4"], redAtStart: ["F1", "F4"] },
  ]);
});

test("unknown ids and unclosed red items are problems", () => {
  const result = validatePlanV2({
    steps: [v2StepDraft("build the parser", ["F1", "X9"])],
  }, { criteria: v2Criteria, greenAtStart: [] });
  expect(result.ok).toBe(false);
  if (result.ok) return;
  expect(result.problems).toContain("S1: X9 is not a criterion");
  expect(result.problems).toContain("not closed by any step: F2, F4");
});

test("zero remaining steps is invalid", () => {
  const result = validatePlanV2({
    steps: [v2StepDraft("polish the suite wiring", ["F2"])],
  }, { criteria: v2Criteria, greenAtStart: ["F2"] });
  expect(result.ok).toBe(false);
  if (result.ok) return;
  expect(result.problems.join("\n")).toContain("no step turns a red item green");

  const empty = validatePlanV2({ steps: [] }, { criteria: v2Criteria, greenAtStart: [] });
  expect(empty.ok).toBe(false);
  if (!empty.ok) expect(empty.problems.join("\n")).toContain("no step turns a red item green");
});

test("validatePlanV2 never throws on malformed drafts, and a truncated reply is a problem even when the prefix parses", () => {
  const ctx = { criteria: v2Criteria, greenAtStart: [] as string[] };
  for (const draft of [undefined, null, "nope", 42, [], { steps: "nope" }, { steps: [null] }, { steps: [{ intent: 1, files: [], closes: [] }] }]) {
    let result: ReturnType<typeof validatePlanV2> | undefined;
    expect(() => {
      result = validatePlanV2(draft, ctx);
    }).not.toThrow();
    expect(result?.ok).toBe(false);
  }

  const truncated = validatePlanV2(
    { steps: [v2StepDraft("build everything", ["F1", "F2", "F4"])] },
    { ...ctx, truncated: true },
  );
  expect(truncated.ok).toBe(false);
  if (!truncated.ok) expect(truncated.problems.join("\n")).toContain("cut off");
});

test("stepDone needs every closes id passed at the current hash", () => {
  const criteria: Criterion[] = [
    exampleCriterion("F1", "the CLI prints the flag"),
    commandCriterion("F2", "test", "the test suite passes"),
    judgedCriterion("F3", "the output reads clearly"),
  ];
  const ledgerFor = (records: ExperimentRecord[]) => ledgerWith({ tier: "M", criteria, records });
  const twoStep = step("S1", { closes: ["F1", "F2"], redAtStart: ["F1", "F2"] });

  const onlyF1 = ledgerFor([
    record({ id: "X1", kind: "example", checkId: "F1", contentHash: "h1", outcome: "pass", criterionIds: ["F1"] }),
  ]);
  expect(stepDone(onlyF1, twoStep, "h1")).toBe(false);

  const both = ledgerFor([
    record({ id: "X1", kind: "example", checkId: "F1", contentHash: "h1", outcome: "pass", criterionIds: ["F1"] }),
    record({ id: "X2", contentHash: "h1", outcome: "pass", criterionIds: ["F2"] }),
  ]);
  expect(stepDone(both, twoStep, "h1")).toBe(true);
  // Evidence at an older hash is stale at the current hash.
  expect(stepDone(both, twoStep, "h2")).toBe(false);

  const failNewest = ledgerFor([
    record({ id: "X1", kind: "example", checkId: "F1", contentHash: "h1", outcome: "pass", criterionIds: ["F1"] }),
    record({ id: "X2", contentHash: "h1", outcome: "pass", criterionIds: ["F2"] }),
    record({ id: "X3", contentHash: "h1", outcome: "fail", exitCode: 1, criterionIds: ["F2"] }),
  ]);
  expect(stepDone(failNewest, twoStep, "h1")).toBe(false);

  // A judged id alongside a passed executable id does not block completion.
  const mixed = step("S2", { closes: ["F1", "F3"], redAtStart: ["F1", "F3"] });
  expect(stepDone(onlyF1, mixed, "h1")).toBe(true);

  // Ids not in the contract are not executable evidence.
  expect(stepDone(both, step("S3", { closes: ["X9"], redAtStart: [] }), "h1")).toBe(false);
});

test("a step whose closes are all judged is never done", () => {
  const criteria: Criterion[] = [
    judgedCriterion("F3", "the output reads clearly"),
  ];
  const ledger = ledgerWith({
    tier: "M",
    criteria,
    records: [record({ id: "X1", contentHash: "h1", outcome: "pass", criterionIds: ["F3"] })],
  });
  expect(stepDone(ledger, step("S1", { closes: ["F3"], redAtStart: ["F3"] }), "h1")).toBe(false);
});

test("currentStep returns the first step not done at the current hash (v2)", () => {
  const criteria: Criterion[] = [
    exampleCriterion("F1", "the CLI prints the flag"),
    commandCriterion("F2", "test", "the test suite passes"),
  ];
  const steps: PlanStep[] = [
    step("S1", { closes: ["F1"], redAtStart: ["F1"] }),
    step("S2", { closes: ["F2"], redAtStart: ["F2"] }),
  ];
  const ledger = ledgerWith({
    tier: "M",
    criteria,
    steps,
    records: [record({ id: "X1", kind: "example", checkId: "F1", contentHash: "h1", outcome: "pass", criterionIds: ["F1"] })],
  });
  expect(currentStep(ledger, "h1")?.step.id).toBe("S2");
  expect(currentStep(ledger, "h1")?.index).toBe(1);
  // At another hash the earlier evidence is stale, so S1 is current again.
  expect(currentStep(ledger, "h2")?.step.id).toBe("S1");

  const doneLedger = ledgerWith({
    tier: "M",
    criteria,
    steps,
    records: [
      record({ id: "X1", kind: "example", checkId: "F1", contentHash: "h1", outcome: "pass", criterionIds: ["F1"] }),
      record({ id: "X2", contentHash: "h1", outcome: "pass", criterionIds: ["F2"] }),
    ],
  });
  expect(currentStep(doneLedger, "h1")).toBeNull();
});

function v2Ledger(overrides: Partial<WorkLedger> = {}): WorkLedger {
  const criteria: Criterion[] = [
    exampleCriterion("F1", "the CLI prints the flag"),
    commandCriterion("F2", "test", "the test suite passes"),
    judgedCriterion("F3", "the output reads clearly"),
    commandCriterion("F4", "typecheck", "the types check"),
  ];
  const steps: PlanStep[] = [
    step("S1", { intent: "build the parser", files: ["src/parser.ts"], closes: ["F1"], redAtStart: ["F1"] }),
    step("S2", { intent: "wire the CLI", files: ["src/cli.ts", "src/main.ts"], closes: ["F2", "F3"], redAtStart: ["F2", "F3"] }),
    step("S3", { intent: "fix the types", files: ["src/types.ts"], closes: ["F4"], redAtStart: ["F4"] }),
  ];
  return ledgerWith({
    tier: "M",
    criteria,
    steps,
    extras: ["add usage docs"],
    records: [record({ id: "X1", kind: "example", checkId: "F1", contentHash: "h1", outcome: "pass", criterionIds: ["F1"] })],
    ...overrides,
  });
}

test("renderPlanCard has no extras line and stays within maxChars (v2)", () => {
  const card = renderPlanCard(v2Ledger(), "h1");
  expect(card).toContain("Plan (tracked by the app): step 2 of 3.");
  expect(card).toContain("S2 · wire the CLI · files: src/cli.ts, src/main.ts");
  expect(card).toContain("  Turns green: F2, F3 (still red: F2, F3)");
  expect(card).toContain("Done: S1.");
  expect(card).toContain("Next: S2 wire the CLI");
  expect(card).not.toContain("Extras");
  expect(card).not.toContain("add usage docs");
  expect(card.length).toBeLessThanOrEqual(900);
  expect(renderPlanCard(v2Ledger(), "h1", 120).length).toBeLessThanOrEqual(120);
  expect(renderPlanCard(v2Ledger(), "h1", Number.NaN).length).toBeLessThanOrEqual(900);

  const allDone = v2Ledger({
    records: [
      record({ id: "X1", kind: "example", checkId: "F1", contentHash: "h1", outcome: "pass", criterionIds: ["F1"] }),
      record({ id: "X2", contentHash: "h1", outcome: "pass", criterionIds: ["F2"] }),
      record({ id: "X3", contentHash: "h1", outcome: "pass", criterionIds: ["F4"] }),
    ],
  });
  const doneCard = renderPlanCard(allDone, "h1");
  expect(doneCard).toContain("Plan (tracked by the app): all steps done.");
  expect(doneCard).toContain("Done: S1, S2, S3.");
  expect(doneCard).not.toContain("Next:");

  expect(renderPlanCard(ledgerWith({ tier: "M", steps: [] }), "h1")).toBe("");
});

test("renderStepLine names the done step and the next", () => {
  expect(renderStepLine(v2Ledger(), "h1")).toBe(
    "Plan: S1 done (F1 green). Next: S2 · wire the CLI · closes F2, F3.",
  );
  expect(renderStepLine(ledgerWith({ tier: "M", steps: [] }), "h1")).toBe("");
  expect(renderStepLine(ledgerWith({ tier: "M" }), "h1")).toBe("");

  const noneDone = v2Ledger({ records: [] });
  expect(renderStepLine(noneDone, "h1")).toBe("Plan: Next: S1 · build the parser · closes F1.");

  const allDone = v2Ledger({
    records: [
      record({ id: "X1", kind: "example", checkId: "F1", contentHash: "h1", outcome: "pass", criterionIds: ["F1"] }),
      record({ id: "X2", contentHash: "h1", outcome: "pass", criterionIds: ["F2"] }),
      record({ id: "X3", contentHash: "h1", outcome: "pass", criterionIds: ["F4"] }),
    ],
  });
  expect(renderStepLine(allDone, "h1")).toBe("Plan: all steps done.");

  const longIntent = v2Ledger({
    steps: [step("S1", { intent: "y".repeat(120), closes: ["F1"], redAtStart: ["F1"] })],
    records: [],
  });
  expect(renderStepLine(longIntent, "h1")).toContain("y".repeat(80));
  expect(renderStepLine(longIntent, "h1")).not.toContain("y".repeat(120));
});

test("runPlanV2 repairs once with the problems and gives no steps after two failures", async () => {
  const criteria: Criterion[] = [
    exampleCriterion("F1", "the CLI prints the flag"),
    commandCriterion("F4", "typecheck", "the types check"),
  ];
  const baseArgs = {
    tier: "M" as const,
    request: "add a parser flag",
    kind: "build" as const,
    criteria,
    greenAtStart: [] as string[],
    digest: "Toolchain: bun 1.3.12",
  };

  const repaired = scriptedAsk([
    { raw: planV2Reply([{ intent: "build it", files: ["src/a.ts"], closes: ["X9"] }]) },
    {
      raw: planV2Reply([
        { intent: "build the parser", files: ["src/parser.ts"], closes: ["F1"] },
        { intent: "fix the types", files: ["src/types.ts"], closes: ["F4"] },
      ]),
    },
  ]);
  const repairedResult = await runPlanV2({ ...baseArgs, ask: repaired.ask });
  expect(repaired.turns).toHaveLength(2);
  expect(repaired.turns[0]!.stage).toBe("plan");
  expect(repaired.turns[0]!.schemaName).toBe("stage_plan");
  expect(repaired.turns[0]!.schema).toEqual(planSchema("M"));
  expect(repaired.turns[0]!.maxTokens).toBe(TIER_BUDGET.M.planMaxTokens);
  expect(repaired.turns[1]!.user).toContain("X9 is not a criterion");
  expect(repairedResult.steps.map((item) => item.id)).toEqual(["S1", "S2"]);
  expect(repairedResult.steps[0]).toEqual({
    id: "S1", intent: "build the parser", files: ["src/parser.ts"], closes: ["F1"], redAtStart: ["F1"],
  });
  expect(repairedResult.traces).toHaveLength(1);
  expect(repairedResult.traces[0]!.stage).toBe("plan");
  expect((repairedResult.traces[0]!.output as { accepted: boolean }).accepted).toBe(true);

  const twiceBad = scriptedAsk([
    { raw: planV2Reply([{ intent: "build it", files: ["src/a.ts"], closes: ["X9"] }]) },
    { raw: planV2Reply([{ intent: "build it again", files: ["src/a.ts"], closes: ["X8"] }]) },
  ]);
  const failed = await runPlanV2({ ...baseArgs, ask: twiceBad.ask });
  expect(failed.steps).toEqual([]);
  expect(twiceBad.turns).toHaveLength(2);
  expect((failed.traces[0]!.output as { accepted: boolean }).accepted).toBe(false);

  const thrown = scriptedAsk([new Error("model down")]);
  const thrownResult = await runPlanV2({ ...baseArgs, ask: thrown.ask });
  expect(thrownResult.steps).toEqual([]);
  expect(thrown.turns).toHaveLength(1);
});

test("runPlanV2 carries a truncated reply into the repair as a truncation problem", async () => {
  const criteria: Criterion[] = [exampleCriterion("F1", "the CLI prints the flag")];
  const valid = planV2Reply([{ intent: "build the parser", files: ["src/parser.ts"], closes: ["F1"] }]);
  const scripted = scriptedAsk([
    { raw: valid, truncated: true },
    { raw: valid, truncated: false },
  ]);
  const result = await runPlanV2({
    ask: scripted.ask,
    tier: "L",
    request: "add a parser flag",
    kind: "build",
    criteria,
    greenAtStart: [],
    digest: "Toolchain: bun 1.3.12",
  });
  expect(scripted.turns).toHaveLength(2);
  expect(scripted.turns[0]!.maxTokens).toBe(TIER_BUDGET.L.planMaxTokens);
  expect(scripted.turns[1]!.user).toContain("cut off");
  expect(result.steps).toEqual([
    { id: "S1", intent: "build the parser", files: ["src/parser.ts"], closes: ["F1"], redAtStart: ["F1"] },
  ]);

  const truncatedTwice = scriptedAsk([
    { raw: valid, truncated: true },
    { raw: valid, truncated: true },
  ]);
  const failed = await runPlanV2({
    ask: truncatedTwice.ask,
    tier: "L",
    request: "add a parser flag",
    kind: "build",
    criteria,
    greenAtStart: [],
    digest: "Toolchain: bun 1.3.12",
  });
  expect(failed.steps).toEqual([]);
});
