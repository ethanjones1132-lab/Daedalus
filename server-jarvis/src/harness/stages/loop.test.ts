import { afterEach, expect, test } from "bun:test";
import { mkdirSync, mkdtempSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { dirname, join } from "node:path";
import { createLedger, type WorkLedger } from "../work-ledger";
import { addRecord } from "./ledger";
import type { AttachmentEvidence } from "../selector-loop";
import { STAGE_PAGES, TASK_PAGES, qualityFor } from "./quality";
import { runStageLoop, type StageLoopInput } from "./loop";
import { renderPlanCard } from "./plan";
import { renderFacts } from "./survey";
import type { Criterion, FactSheet, PlanStep, StageDecision, StageName, TaskKind } from "./types";

const criterion: Criterion = { id: "c1", text: "feature works", method: { kind: "command", commandId: "check" }, source: "derived" };
const judgedCriterion: Criterion = { id: "j1", text: "style guide respected", method: { kind: "judged_at_review" }, source: "frame" };

const reviewRoots: string[] = [];
function reviewWorkspace(files: Record<string, string>): string {
  const temp = mkdtempSync(join(tmpdir(), "jarvis-review-loop-"));
  reviewRoots.push(temp);
  for (const [relative, contents] of Object.entries(files)) {
    const target = join(temp, relative);
    mkdirSync(dirname(target), { recursive: true });
    writeFileSync(target, contents);
  }
  return temp;
}

afterEach(() => {
  while (reviewRoots.length > 0) {
    const root = reviewRoots.pop();
    if (root) rmSync(root, { recursive: true, force: true });
  }
});

const verdictReply = (verdict: "yes" | "no" | "unclear", id = "j1"): string => JSON.stringify({
  verdicts: [{ id, verdict, file: "src/app.ts", line: 2, quote: "beta" }], defects: [],
});

function decision(move: StageDecision["move"], overrides: Partial<StageDecision> = {}): StageDecision {
  return { move, reason: "test", causeRef: "c1", question: "", ownerOnly: "none", summary: "Ready", howToUse: "Run it", ...overrides };
}

function failFirstCheck(onState: StageLoopInput["onState"]): void {
  onState((ledger) => addRecord(ledger, {
    kind: "command", checkId: "check", label: "check", contentHash: "hash", outcome: "fail", exitCode: 1,
    durationMs: 1, errors: [], errorsOmitted: 0, tail: "failing",
  }).ledger);
}

function addExampleRecord(onState: StageLoopInput["onState"], exampleId: string, outcome: "pass" | "fail"): void {
  onState((ledger) => addRecord(ledger, {
    kind: "example", checkId: exampleId, label: exampleId, contentHash: "hash",
    outcome, exitCode: outcome === "pass" ? 0 : 1,
    durationMs: 1, errors: [], errorsOmitted: 0, tail: outcome === "pass" ? "passing" : "failing",
  }).ledger);
}

function markFileWritten(onState: StageLoopInput["onState"]): void {
  onState((ledger) => ({
    ...ledger,
    files: [{ path: "src/a.ts", lines: 1, sha256: "h1", outline: [], seen: [], written: true, changedOutside: false, writtenHashes: [] }],
  }));
}

function setup(options: {
  decisions?: Array<StageDecision | undefined>;
  review?: StageLoopInput["review"];
  planAtStart?: boolean;
  qualityCore?: boolean;
  noCriteria?: boolean;
  reviewSendBacks?: number;
  replans?: number;
  deadlineAt?: number;
  hash?: string;
  hashes?: string[];
  taskKind?: TaskKind;
  tier?: WorkLedger["tier"];
  criteria?: Criterion[];
  greenAtStart?: string[];
  sizeHint?: WorkLedger["sizeHint"];
  facts?: FactSheet;
  steps?: PlanStep[];
  extras?: string[];
  replan?: StageLoopInput["replan"];
  onAttachment?: (index: number, onState: StageLoopInput["onState"]) => void;
  workspace?: string;
  reviewVerdicts?: boolean;
  askReviewVerdicts?: StageLoopInput["askReviewVerdicts"];
} = {}) {
  let ledger: WorkLedger = { ...createLedger({ workId: "work", sessionId: "session", objective: "Update the cart total", workspace: options.workspace ?? "" }),
    version: 3, engine: "stage", criteria: options.criteria ?? (options.noCriteria ? [] : [criterion]), commands: [], records: [], decisions: [],
    taskKind: options.taskKind,
    ...(options.tier ? { tier: options.tier } : {}),
    ...(options.greenAtStart ? { greenAtStart: options.greenAtStart } : {}),
    ...(options.sizeHint ? { sizeHint: options.sizeHint } : {}),
    ...(options.facts ? { facts: options.facts } : {}),
    ...(options.steps ? { steps: options.steps } : {}),
    ...(options.extras ? { extras: options.extras } : {}),
    replans: options.replans ?? 0, reviewSendBacks: options.reviewSendBacks ?? 0 };
  let now = 0;
  const briefs: string[] = [];
  const harnesses: string[] = [];
  const traces: StageName[] = [];
  const traceRows: Array<{ stage: StageName; refs: string[]; output: unknown }> = [];
  let decisionIndex = 0;
  let hashCallCount = 0;
  const onState: StageLoopInput["onState"] = (update) => { ledger = update(ledger); };
  const input: StageLoopInput = {
    request: "Build it", signal: new AbortController().signal, deadlineAt: options.deadlineAt ?? 600_000, now: () => now,
    ledger: () => ledger, onState,
    contentHash: async () => {
      hashCallCount += 1;
      return options.hashes
        ? options.hashes[Math.min(hashCallCount - 1, options.hashes.length - 1)]!
        : options.hash ?? "hash";
    }, gaps: [], planAtStart: options.planAtStart ?? false,
    qualityCore: options.qualityCore ?? false,
    runAttachment: async (harnessId, brief) => {
      briefs.push(brief);
      harnesses.push(harnessId);
      now += 60_000;
      options.onAttachment?.(briefs.length - 1, onState);
      const decision = options.decisions?.[decisionIndex++];
      return { run_id: `run-${decisionIndex}`, stop_reason: "passed", rounds: 1, narrative: "Plan narrative", decision } as AttachmentEvidence;
    },
    ...(options.replan ? { replan: options.replan } : {}),
    ...(options.reviewVerdicts ? { reviewVerdicts: true } : {}),
    ...(options.askReviewVerdicts ? { askReviewVerdicts: options.askReviewVerdicts } : {}),
    review: options.review ?? (async () => ({ action: "deliver" })),
    trace: (stage, refs, output) => { traces.push(stage); traceRows.push({ stage, refs, output }); },
  };
  return { input, briefs, harnesses, traces, traceRows, getLedger: () => ledger, hashCalls: () => hashCallCount };
}

test("review followed by segment-review deliver returns final success", async () => {
  const ctx = setup({ noCriteria: true, decisions: [decision("review")] });
  const result = await runStageLoop(ctx.input);
  expect(result).toMatchObject({ kind: "done", subtype: "success", final: true, completionGate: { ok: true } });
  expect(result.text).toContain("Outcome: done");
  expect(ctx.traces).toEqual(["build", "decide", "review", "deliver"]);
});

test("repeated refused reviews with no new record deliver partial with the refusal", async () => {
  const ctx = setup({ decisions: [decision("review"), decision("review")] });
  const result = await runStageLoop(ctx.input);
  expect(result).toMatchObject({ subtype: "partial", final: true });
  expect(result.text).toContain("Not ready for review.");
  expect(ctx.traces.filter((stage) => stage === "decide")).toHaveLength(2);
  expect(ctx.traces.at(-1)).toBe("deliver");
});

test("a refused ask is included at the start of the next attachment brief", async () => {
  const ctx = setup({ decisions: [decision("ask"), decision("deliver_partial")] });
  await runStageLoop(ctx.input);
  expect(ctx.briefs[1]).toStartWith("Your last move was refused:");
});

test("a second review send-back delivers partial", async () => {
  let reviews = 0;
  const ctx = setup({ noCriteria: true, decisions: [decision("review"), decision("review")], review: async () => {
    reviews += 1;
    return { action: "continue", next: `Try ${reviews}` };
  } });
  const result = await runStageLoop(ctx.input);
  expect(result).toMatchObject({ subtype: "partial", final: true });
  expect(result.text).toContain("review sent the work back twice");
});

test("a send-back counter persisted from an earlier segment forces partial on this segment's first send-back", async () => {
  const ctx = setup({ noCriteria: true, reviewSendBacks: 1, decisions: [decision("review")],
    review: async () => ({ action: "continue", next: "Try again" }) });
  const result = await runStageLoop(ctx.input);
  expect(result).toMatchObject({ subtype: "partial", final: true });
  expect(result.text).toContain("Outcome: partial — review sent the work back twice");
  expect(ctx.getLedger().reviewSendBacks).toBe(2);
});

test("an accepted replan increments the persisted session counter", async () => {
  const ctx = setup({ replans: 1, decisions: [decision("replan"), decision("deliver_partial")] });
  await runStageLoop(ctx.input);
  expect(ctx.getLedger().replans).toBe(2);
  expect(ctx.harnesses.filter((id) => id === "planner")).toHaveLength(1);
});

test("a past entry deadline renders existing passing evidence at its content hash", async () => {
  const ctx = setup({ deadlineAt: -1, hash: "H" });
  ctx.input.onState((ledger) => addRecord(ledger, {
    kind: "command", checkId: "check", label: "check", contentHash: "H", outcome: "pass", exitCode: 0,
    durationMs: 1, errors: [], errorsOmitted: 0, tail: "passed",
  }).ledger);
  const result = await runStageLoop(ctx.input);
  expect(result.final).toBe(false);
  expect(result.text).toContain("- c1 passed — X1 `check` (content H)");
});

test("planAtStart runs exactly one planner attachment", async () => {
  const ctx = setup({ planAtStart: true, decisions: [undefined, decision("deliver_partial")] });
  await runStageLoop(ctx.input);
  expect(ctx.harnesses.filter((id) => id === "planner")).toHaveLength(1);
  expect(ctx.getLedger().plan).toBe("Plan narrative");
});

test("an accepted ask reports the question once, as the outcome cause", async () => {
  const ctx = setup({ decisions: [decision("ask", { ownerOnly: "fact", question: "Which port should the server use?" })] });
  const result = await runStageLoop(ctx.input);
  expect(result.text).toContain("Outcome: partial — Which port should the server use?");
  expect(result.text.split("\n").filter((line) => line.startsWith("Left:"))).toEqual(["Left: c1 feature works"]);
});

test("a review send-back is reported and does not block a later deliver", async () => {
  let reviews = 0;
  const ctx = setup({ noCriteria: true, decisions: [decision("review"), decision("review")], review: async () => {
    reviews += 1;
    return reviews === 1 ? { action: "continue", next: "The click test only checks the button exists" } : { action: "deliver" };
  } });
  const result = await runStageLoop(ctx.input);
  expect(result.subtype).toBe("success");
  expect(result.text).toContain("Review flags: The click test only checks the button exists");
});

test("the worker brief carries the build, decide and deliver pages and the session's task page", async () => {
  const ctx = setup({ qualityCore: true, taskKind: "fix", decisions: [decision("deliver_partial")] });
  await runStageLoop(ctx.input);
  expect(ctx.briefs[0]).toContain(STAGE_PAGES.build);
  expect(ctx.briefs[0]).toContain(STAGE_PAGES.decide);
  expect(ctx.briefs[0]).toContain(STAGE_PAGES.deliver);
  expect(ctx.briefs[0]).toContain(TASK_PAGES.fix);
  expect(ctx.briefs[0]).not.toContain(TASK_PAGES.build);
});

test("a replan brief carries the plan page", async () => {
  const ctx = setup({ qualityCore: true, taskKind: "change",
    decisions: [decision("replan"), undefined, decision("deliver_partial")] });
  await runStageLoop(ctx.input);
  const plannerBrief = ctx.briefs[ctx.harnesses.indexOf("planner")];
  expect(plannerBrief).toContain(STAGE_PAGES.plan);
  const planTrace = ctx.traceRows.find((row) => row.stage === "plan");
  expect(planTrace?.output).toMatchObject({ quality: qualityFor("planner", "change").pages });
});

test("the review gets the review page as standards", async () => {
  let standards: string | undefined;
  const ctx = setup({ qualityCore: true, taskKind: "fix", noCriteria: true, decisions: [decision("review")],
    review: async (_card, received) => { standards = received; return { action: "deliver" }; } });
  await runStageLoop(ctx.input);
  expect(standards).toBe(qualityFor("review", "fix").text);
  const reviewTrace = ctx.traceRows.find((row) => row.stage === "review");
  expect(reviewTrace?.output).toMatchObject({ quality: qualityFor("review", "fix").pages });
});

test("no page in the planner brief at start when qualityCore is off", async () => {
  const ctx = setup({ planAtStart: true, qualityCore: false, taskKind: "fix", decisions: [undefined, decision("deliver_partial")] });
  await runStageLoop(ctx.input);
  expect(ctx.harnesses.filter((id) => id === "planner")).toHaveLength(1);
  const plannerBrief = ctx.briefs[ctx.harnesses.indexOf("planner")];
  expect(plannerBrief).toBeDefined();
  for (const page of [...Object.values(STAGE_PAGES), ...Object.values(TASK_PAGES)]) {
    expect(plannerBrief).not.toContain(page);
  }
});

test("no page anywhere when qualityCore is off", async () => {
  let standards: string | undefined;
  const ctx = setup({ qualityCore: false, taskKind: "fix", noCriteria: true, decisions: [decision("review")],
    review: async (_card, received) => { standards = received; return { action: "deliver" }; } });
  await runStageLoop(ctx.input);
  for (const page of [...Object.values(STAGE_PAGES), ...Object.values(TASK_PAGES)]) {
    for (const brief of ctx.briefs) expect(brief).not.toContain(page);
  }
  expect(standards).toBe("");
  const buildTrace = ctx.traceRows.find((row) => row.stage === "build");
  expect(buildTrace?.output).toMatchObject({ quality: [] });
  const reviewTrace = ctx.traceRows.find((row) => row.stage === "review");
  expect(reviewTrace?.output).toMatchObject({ quality: [] });
});

test("a failing first record does not change the session task kind, which is fixed at session start", async () => {
  const ctx = setup({ qualityCore: true, taskKind: "change",
    decisions: [decision("next_step"), decision("deliver_partial")],
    onAttachment: (index, onState) => {
      if (index !== 0) return;
      markFileWritten(onState);
      failFirstCheck(onState);
    } });
  await runStageLoop(ctx.input);
  expect(ctx.briefs[1]).toContain(TASK_PAGES.change);
  expect(ctx.briefs[1]).not.toContain(TASK_PAGES.fix);
  expect(ctx.getLedger().taskKind).toBe("change");
  const upgrades = ctx.traceRows.filter((row) => row.stage === "decide"
    && typeof row.output === "object" && row.output !== null && "taskKind" in row.output);
  expect(upgrades).toHaveLength(0);
});

test("trace rows record the pages sent", async () => {
  const ctx = setup({ qualityCore: true, taskKind: "fix", decisions: [decision("deliver_partial")] });
  await runStageLoop(ctx.input);
  const buildTrace = ctx.traceRows.find((row) => row.stage === "build");
  expect(buildTrace?.output).toMatchObject({ quality: qualityFor("worker", "fix").pages });
});

test("a start note heads the first worker brief only", async () => {
  const run = setup({ decisions: [decision("next_step"), decision("review")] });
  run.input.startNote = "Baseline check (the app ran it before you started):\nX1 unittest fail";
  await runStageLoop(run.input);
  expect(run.briefs.length).toBeGreaterThanOrEqual(2);
  expect(run.briefs[0]!.startsWith("Baseline check (the app ran it before you started):")).toBe(true);
  expect(run.briefs[1]!).not.toContain("Baseline check (the app ran it before you started)");
});

test("with a planner first, the start note still reaches the first worker brief", async () => {
  const run = setup({ planAtStart: true, decisions: [undefined, decision("review")] });
  run.input.startNote = "Baseline check (the app ran it before you started):\nX1 unittest fail";
  await runStageLoop(run.input);
  const worker = run.harnesses.indexOf("worker");
  expect(run.briefs[worker]!).toContain("Baseline check (the app ran it before you started)");
  expect(run.briefs[0]!).not.toContain("Baseline check (the app ran it before you started)");
});

const frontFacts: FactSheet = {
  contentHash: "hash",
  files: [{ path: "src/a.ts", bytes: 42, sha8: "abcd1234", outline: ["export const a = 1"] }],
  filesOmitted: 0,
  toolchain: [{ tool: "bun", available: true, version: "1.3.2" }, { tool: "cargo", available: false, version: null }],
  commandChecks: [{ commandId: "cargo_test", runnable: false, reason: "cargo was not found on this machine" }],
};
// Legacy v1 steps as persisted before Plan v2 (Task 12 owns the v2 trace).
const frontSteps: PlanStep[] = [
  { id: "S1", intent: "create the parser", files: ["src/a.ts"], prediction: "the parser module exists", observation: "file:src/parser.ts" },
  { id: "S2", intent: "wire the flag", files: ["src/a.ts"], prediction: "the flag parses", observation: "command:check" },
] as unknown as PlanStep[];

test("the worker brief carries the plan card and fact line when the ledger has steps and facts, and is unchanged when it has neither", async () => {
  const withFront = setup({ decisions: [decision("deliver_partial")], facts: frontFacts, steps: frontSteps, extras: ["add usage docs"] });
  await runStageLoop(withFront.input);
  const brief = withFront.briefs[0]!;
  const factsText = renderFacts(frontFacts, "hash", 400);
  const planCard = renderPlanCard(withFront.getLedger(), "hash");
  expect(factsText).toContain("Toolchain:");
  expect(planCard).toContain("Plan (tracked by the app): step 1 of 2 is current.");
  expect(brief).toContain(factsText);
  expect(brief).toContain(planCard);
  expect(brief).toContain("S1 · create the parser");
  expect(brief).toContain("Expect: the parser module exists");
  // Facts then plan card sit after the contract block and before the state card.
  const contract = brief.indexOf("Criteria (id · method · text):");
  const factsAt = brief.indexOf(factsText);
  const planAt = brief.indexOf(planCard);
  const requestAt = brief.indexOf("Request: Build it");
  expect(contract).toBeGreaterThanOrEqual(0);
  expect(factsAt).toBeGreaterThan(contract);
  expect(planAt).toBeGreaterThan(factsAt);
  expect(requestAt).toBeGreaterThan(planAt);

  const plain = setup({ decisions: [decision("deliver_partial")] });
  await runStageLoop(plain.input);
  expect(plain.briefs[0]).not.toContain("Workspace facts");
  expect(plain.briefs[0]).not.toContain("Plan (tracked by the app)");
  // Removing the injected facts + plan sections restores today's brief byte for byte.
  expect(brief.replace(`${factsText}\n\n${planCard}\n\n`, "")).toBe(plain.briefs[0]);
});

test("a step that becomes done is traced once with its prediction", async () => {
  const steps: PlanStep[] = [
    { id: "S1", intent: "run the check", files: ["src/a.ts"], prediction: "the check passes", observation: "command:check" },
  ] as unknown as PlanStep[];
  const ctx = setup({
    steps,
    decisions: [decision("next_step"), decision("review")],
    onAttachment: (index, onState) => {
      if (index !== 0) return;
      onState((ledger) => addRecord(ledger, {
        kind: "command", checkId: "check", label: "check", contentHash: "hash", outcome: "pass", exitCode: 0,
        durationMs: 1, errors: [], errorsOmitted: 0, tail: "passing",
      }).ledger);
    },
  });
  await runStageLoop(ctx.input);
  const planRows = ctx.traceRows.filter((row) => row.stage === "plan");
  expect(planRows).toHaveLength(1);
  expect(planRows[0]!.refs).toEqual(["S1"]);
  expect(planRows[0]!.output).toEqual({
    stepId: "S1", prediction: "the check passes", observation: "command:check", observed: "pass",
  });
});

test("a replan that keeps an identical done step does not re-announce it", async () => {
  const steps: PlanStep[] = [
    { id: "S1", intent: "run the check", files: ["src/a.ts"], prediction: "the check passes", observation: "command:check" },
  ] as unknown as PlanStep[];
  const replannedSteps: PlanStep[] = [
    steps[0]!,
    { id: "S2", intent: "write the docs", files: ["src/a.ts"], prediction: "the docs exist", observation: "file:src/missing.ts" },
  ] as unknown as PlanStep[];
  const ctx = setup({
    steps,
    decisions: [decision("replan", { reason: "plan changed" }), decision("review")],
    onAttachment: (index, onState) => {
      if (index !== 0) return;
      onState((ledger) => addRecord(ledger, {
        kind: "command", checkId: "check", label: "check", contentHash: "hash", outcome: "pass", exitCode: 0,
        durationMs: 1, errors: [], errorsOmitted: 0, tail: "passing",
      }).ledger);
    },
  });
  ctx.input.replan = async () => {
    ctx.input.onState((ledger) => ({ ...ledger, steps: replannedSteps }));
  };
  await runStageLoop(ctx.input);
  const planRows = ctx.traceRows.filter((row) => row.stage === "plan");
  expect(planRows).toHaveLength(1);
  expect(planRows[0]!.refs).toEqual(["S1"]);
  expect(planRows[0]!.output).toEqual({
    stepId: "S1", prediction: "the check passes", observation: "command:check", observed: "pass",
  });
});

test("the replan move calls input.replan and sends no planner attachment when it is provided; without it the planner attachment still runs", async () => {
  const reasons: string[] = [];
  const withReplan = setup({
    decisions: [decision("replan", { reason: "typecheck still fails" }), decision("deliver_partial")],
    replan: async (reason) => { reasons.push(reason); },
  });
  await runStageLoop(withReplan.input);
  expect(reasons).toEqual(["typecheck still fails"]);
  expect(withReplan.harnesses.filter((id) => id === "planner")).toHaveLength(0);
  expect(withReplan.getLedger().replans).toBe(1);

  const without = setup({ decisions: [decision("replan", { reason: "typecheck still fails" }), decision("deliver_partial")] });
  await runStageLoop(without.input);
  expect(without.harnesses.filter((id) => id === "planner")).toHaveLength(1);
});

test("extras are absent while any required item is red and appear once all pass", async () => {
  const ctx = setup({
    tier: "M", taskKind: "build", extras: ["add usage docs", "add --json output"],
    criteria: [{ id: "F1", text: "the cli sums numbers", method: { kind: "example", exampleId: "ex-1" }, source: "derived" }],
    decisions: [decision("next_step"), decision("deliver_partial")],
    onAttachment: (index, onState) => { if (index === 0) addExampleRecord(onState, "ex-1", "pass"); },
  });
  await runStageLoop(ctx.input);
  expect(ctx.briefs[0]).not.toContain("All required items pass. Optional extras");
  expect(ctx.briefs[0]).not.toContain("add usage docs");
  expect(ctx.briefs[1]).toContain("All required items pass. Optional extras, only if each keeps every item green: add usage docs; add --json output");
  // The extras line sits after the contract and before the request.
  const extrasAt = ctx.briefs[1]!.indexOf("All required items pass.");
  expect(extrasAt).toBeGreaterThan(ctx.briefs[1]!.indexOf("Criteria (id"));
  expect(extrasAt).toBeLessThan(ctx.briefs[1]!.indexOf("Request: Build it"));
});

test("extras never appear for change or fix kinds", async () => {
  for (const taskKind of ["change", "fix"] as const) {
    const ctx = setup({
      tier: "M", taskKind, extras: ["add usage docs"],
      criteria: [{ id: "F1", text: "the cli sums numbers", method: { kind: "example", exampleId: "ex-1" }, source: "derived" }],
      decisions: [decision("deliver_partial")],
    });
    addExampleRecord(ctx.input.onState, "ex-1", "pass");
    await runStageLoop(ctx.input);
    expect(ctx.briefs[0]).not.toContain("All required items pass. Optional extras");
    expect(ctx.briefs[0]).not.toContain("add usage docs");
  }
});

test("constraints come before the contract and carry the minimal line", async () => {
  const ctx = setup({
    tier: "M", taskKind: "change", sizeHint: "minimal",
    criteria: [
      { id: "F1", text: "the cli sums numbers", method: { kind: "example", exampleId: "ex-1" }, source: "derived" },
      { id: "U1", text: "the parser stays as is", method: { kind: "unchanged", path: "src/keep.ts", sha256: "abc" }, source: "derived" },
      { id: "U2", text: "the docs stay as is", method: { kind: "unchanged", path: "src/other.ts", sha256: null }, source: "derived" },
    ],
    decisions: [decision("deliver_partial")],
  });
  await runStageLoop(ctx.input);
  const brief = ctx.briefs[0]!;
  expect(brief).toContain([
    "Limits set by the request:",
    "- do not change src/keep.ts",
    "- do not change src/other.ts",
    "- keep the change minimal: only what the request needs, no extra guards, comments or refactors",
  ].join("\n"));
  const limitsAt = brief.indexOf("Limits set by the request:");
  expect(limitsAt).toBeGreaterThan(brief.indexOf("do not invent commands"));
  expect(limitsAt).toBeLessThan(brief.indexOf("Criteria (id"));

  const unconstrained = setup({
    tier: "M", taskKind: "change",
    criteria: [{ id: "F1", text: "the cli sums numbers", method: { kind: "example", exampleId: "ex-1" }, source: "derived" }],
    decisions: [decision("deliver_partial")],
  });
  await runStageLoop(unconstrained.input);
  expect(unconstrained.briefs[0]).not.toContain("Limits set by the request:");
});

test("live status shows red, judged and already-passing", async () => {
  const ctx = setup({
    tier: "M", taskKind: "build", greenAtStart: ["F2"],
    criteria: [
      { id: "F3", text: "the cli sums numbers", method: { kind: "example", exampleId: "ex-3" }, source: "derived" },
      { id: "F7", text: "the output reads clearly", method: { kind: "judged_at_review" }, source: "derived" },
      { id: "F2", text: "the flag already works", method: { kind: "example", exampleId: "ex-2" }, source: "derived", origin: { quote: "works as requested" } },
      { id: "F9", text: "the suite passes", method: { kind: "command", commandId: "check-9" }, source: "derived" },
    ],
    decisions: [decision("next_step"), decision("deliver_partial")],
    onAttachment: (index, onState) => { if (index === 0) addExampleRecord(onState, "ex-2", "fail"); },
  });
  addExampleRecord(ctx.input.onState, "ex-2", "pass");
  ctx.input.onState((ledger) => addRecord(ledger, {
    kind: "command", checkId: "check-9", label: "check-9", contentHash: "hash", outcome: "pass", exitCode: 0,
    durationMs: 1, errors: [], errorsOmitted: 0, tail: "passing",
  }).ledger);
  await runStageLoop(ctx.input);
  expect(ctx.briefs[0]).toContain("F3 · example · red · the cli sums numbers");
  expect(ctx.briefs[0]).toContain("F9 · command:check-9 · green · the suite passes");
  expect(ctx.briefs[0]).toContain("F7 · judged · the reviewer will ask: the output reads clearly");
  expect(ctx.briefs[0]).toContain("F2 · example · already passing at the start · the flag already works");
  // A current regression is red again; the at-start label must not mask it.
  expect(ctx.briefs[1]).toContain("F2 · example · red · the flag already works");
  expect(ctx.briefs[1]).not.toContain("already passing at the start");
});

test("a ledger without the new fields gives today's brief", async () => {
  const ctx = setup({ decisions: [decision("deliver_partial")] });
  await runStageLoop(ctx.input);
  expect(ctx.briefs[0]).toBe(`Run checks yourself with \`run_check\` whenever a step should be testable.
Fix located errors at their file and line.
Read only the lines you need with \`read_file\` offset and limit, then change them with \`edit_lines\`, using the \`sha8\` from the read footer.
Create new files with \`write_file\`; never re-read a file you just wrote or edited, because the result shows the new lines and \`sha8\`.
Finish with exactly one move.
Use \`review\` only when every criterion has a passing run on the current files.
When stuck, use \`deliver_partial\` with a cause (record id, criterion id or gap).
Use \`ask\` only for a permission, credential or fact only the owner can give.
Criteria: id · method · text. Methods: command (\`run_check\`), browser_probe, file_present, judged_at_review.
Contract commands: use the supplied command IDs and argv exactly as listed in the state card; do not invent commands.

Criteria (id · method · text):
c1 · command:check · feature works
Contract commands: none

Objective: Update the cart total
Budget: segment 1 · 1 segment left · 10 min left in segment · 10 min left in session · 4 attachments left

Request: Build it`);
});

test("a done step is traced once with held", async () => {
  const ctx = setup({
    tier: "M", taskKind: "build",
    criteria: [{ id: "F3", text: "the cli sums numbers", method: { kind: "example", exampleId: "ex-3" }, source: "derived" }],
    steps: [{ id: "S1", intent: "make the cli sum", files: ["src/cli.ts"], closes: ["F3"], redAtStart: ["F3"] }],
    decisions: [decision("next_step"), decision("deliver_partial")],
    onAttachment: (index, onState) => { if (index === 0) addExampleRecord(onState, "ex-3", "pass"); },
  });
  await runStageLoop(ctx.input);
  const planRows = ctx.traceRows.filter((row) => row.stage === "plan");
  expect(planRows).toHaveLength(1);
  expect(planRows[0]!.refs).toEqual(["S1"]);
  expect(planRows[0]!.output).toEqual({ stepId: "S1", closes: ["F3"], redAtStart: ["F3"], held: true });

  const alreadyGreen = setup({
    tier: "M", taskKind: "build",
    criteria: [{ id: "F2", text: "the flag already works", method: { kind: "example", exampleId: "ex-2" }, source: "derived" }],
    steps: [{ id: "S1", intent: "keep the flag working", files: ["src/cli.ts"], closes: ["F2"], redAtStart: [] }],
    decisions: [decision("deliver_partial")],
  });
  addExampleRecord(alreadyGreen.input.onState, "ex-2", "pass");
  await runStageLoop(alreadyGreen.input);
  const greenRows = alreadyGreen.traceRows.filter((row) => row.stage === "plan");
  expect(greenRows).toHaveLength(1);
  expect(greenRows[0]!.output).toEqual({ stepId: "S1", closes: ["F2"], redAtStart: [], held: false });
});

test("loop review passes the stage card at the current hash when tiered criteria exist", async () => {
  let received = "";
  const ctx = setup({
    tier: "S", decisions: [decision("review")],
    onAttachment: (index, onState) => {
      if (index !== 0) return;
      onState((ledger) => addRecord(ledger, {
        kind: "command", checkId: "check", label: "check", contentHash: "hash", outcome: "pass",
        exitCode: 0, durationMs: 1, errors: [], errorsOmitted: 0, tail: "passing",
      }).ledger);
    },
    review: async (card) => { received = card; return { action: "deliver" }; },
  });
  const result = await runStageLoop(ctx.input);
  expect(result.subtype).toBe("success");
  expect(received).toContain("Request:\nBuild it");
  expect(received).toContain("Criteria (id · method · status · evidence):");
  expect(received).toContain("- c1 · command:check · passed · feature works · X1 `check` (content hash)");
  expect(received).toContain("Questions for you (answer each):");
  expect(received).toContain("Latest records:");
  expect(received).not.toContain("Objective: Update the cart total");
});

test("the tiered review card uses the post-worker hash that passed evaluateMove", async () => {
  let received = "";
  const ctx = setup({
    tier: "S", hashes: ["hash-start", "hash-current", "hash-fresh"], decisions: [decision("review")],
    onAttachment: (index, onState) => {
      if (index !== 0) return;
      onState((ledger) => addRecord(ledger, {
        kind: "command", checkId: "check", label: "check", contentHash: "hash-current", outcome: "pass",
        exitCode: 0, durationMs: 1, errors: [], errorsOmitted: 0, tail: "passing",
      }).ledger);
    },
    review: async (card) => { received = card; return { action: "deliver" }; },
  });
  await runStageLoop(ctx.input);
  expect(received).toContain("(content hash-cur)");
  expect(received).not.toContain("hash-fresh");
  expect(ctx.hashCalls()).toBe(2);
});

test("loop review keeps today's state card when there is no tier", async () => {
  let received = "";
  const ctx = setup({
    decisions: [decision("review")],
    onAttachment: (index, onState) => {
      if (index !== 0) return;
      onState((ledger) => addRecord(ledger, {
        kind: "command", checkId: "check", label: "check", contentHash: "hash", outcome: "pass",
        exitCode: 0, durationMs: 1, errors: [], errorsOmitted: 0, tail: "passing",
      }).ledger);
    },
    review: async (card) => { received = card; return { action: "deliver" }; },
  });
  await runStageLoop(ctx.input);
  expect(received).toContain("Objective: Update the cart total");
  expect(received).toContain("Budget:");
  expect(received).not.toContain("Criteria (id · method · status · evidence):");
  expect(received).not.toContain("Questions for you (answer each):");
});

test("a tiered ledger with no criteria keeps today's review card", async () => {
  let received = "";
  const ctx = setup({
    tier: "S", noCriteria: true, decisions: [decision("review")],
    review: async (card) => { received = card; return { action: "deliver" }; },
  });
  await runStageLoop(ctx.input);
  expect(received).toContain("Objective: Update the cart total");
  expect(received).not.toContain("Questions for you (answer each):");
});

test("a tiered worker brief uses one hash for contract, extras and plan", async () => {
  const hashAtAttach: number[] = [];
  let hashCalls: () => number = () => 0;
  const ctx = setup({
    tier: "M", taskKind: "build", hashes: ["hash-1", "hash-2"], extras: ["add usage docs"],
    criteria: [{ id: "F1", text: "the cli sums numbers", method: { kind: "example", exampleId: "ex-1" }, source: "derived" }],
    steps: [{ id: "S1", intent: "make the cli sum", files: ["src/cli.ts"], closes: ["F1"], redAtStart: ["F1"] }],
    decisions: [decision("deliver_partial")],
    onAttachment: (index) => { if (index === 0) hashAtAttach.push(hashCalls()); },
  });
  hashCalls = ctx.hashCalls;
  // Passing only at the first sampled hash: every brief section must use it.
  ctx.input.onState((ledger) => addRecord(ledger, {
    kind: "example", checkId: "ex-1", label: "ex-1", contentHash: "hash-1", outcome: "pass", exitCode: 0,
    durationMs: 1, errors: [], errorsOmitted: 0, tail: "passing",
  }).ledger);
  await runStageLoop(ctx.input);
  // Exactly one hash sampled before the first brief is built, plan included.
  expect(hashAtAttach).toEqual([1]);
  const brief = ctx.briefs[0]!;
  expect(brief).toContain("Criteria (id · method · status · text):");
  expect(brief).toContain("F1 · example · green · the cli sums numbers");
  expect(brief).toContain("All required items pass. Optional extras, only if each keeps every item green: add usage docs");
  const planRows = ctx.traceRows.filter((row) => row.stage === "plan");
  expect(planRows).toHaveLength(1);
  expect(planRows[0]!.output).toEqual({ stepId: "S1", closes: ["F1"], redAtStart: ["F1"], held: true });
});

test("a verified no sends back once, and a second verified no delivers partial with the evidence", async () => {
  const root = reviewWorkspace({ "src/app.ts": "alpha\nbeta\ngamma\n" });
  let asks = 0;
  const ctx = setup({
    workspace: root, tier: "S", criteria: [judgedCriterion], reviewVerdicts: true,
    hashes: ["h1", "h1", "h1", "h1", "h1", "h2", "h2", "h2", "h2", "h2"],
    decisions: [decision("review"), decision("review")],
    askReviewVerdicts: async () => { asks += 1; return { raw: verdictReply("no"), truncated: false }; },
  });
  const result = await runStageLoop(ctx.input);
  expect(asks).toBe(2);
  expect(result.subtype).toBe("partial");
  expect(result.text).toContain("Review flags: Review: j1 no at src/app.ts:2");
  expect(result.text).toContain("Outcome: partial — review confirmed a verified problem");
  expect(ctx.getLedger().reviewSendBacks).toBe(1);
  expect(ctx.getLedger().verdicts?.map((verdict) => verdict.contentHash)).toEqual(["h1", "h2"]);
  expect(ctx.traceRows.filter((row) => row.stage === "review")).toHaveLength(2);
});

test("a verified yes at the reviewed hash passes the judged criterion and delivers", async () => {
  const root = reviewWorkspace({ "src/app.ts": "alpha\nbeta\ngamma\n" });
  const ctx = setup({
    workspace: root, tier: "S", criteria: [judgedCriterion], reviewVerdicts: true,
    decisions: [decision("review")],
    askReviewVerdicts: async () => ({ raw: verdictReply("yes"), truncated: false }),
  });
  const result = await runStageLoop(ctx.input);
  expect(result).toMatchObject({ subtype: "success", completionGate: { ok: true } });
  expect(result.text).toContain("- j1 judged yes — src/app.ts:2");
  expect(result.text).not.toContain("Review flags");
});

test("a clipped structured reply persists no evidence and never sends back", async () => {
  const root = reviewWorkspace({ "src/app.ts": "alpha\nbeta\ngamma\n" });
  const ctx = setup({
    workspace: root, tier: "S", criteria: [judgedCriterion], reviewVerdicts: true,
    decisions: [decision("review")],
    askReviewVerdicts: async () => ({ raw: verdictReply("no"), truncated: true }),
  });
  const result = await runStageLoop(ctx.input);
  expect(result.subtype).toBe("partial");
  expect(result.text).toContain("Outcome: partial — review reply was clipped");
  expect(ctx.getLedger().verdicts ?? []).toHaveLength(0);
  expect(ctx.getLedger().reviewSendBacks ?? 0).toBe(0);
});

test("content changing while the structured verdict is outstanding discards its evidence", async () => {
  const root = reviewWorkspace({ "src/app.ts": "alpha\nbeta\ngamma\n" });
  const ctx = setup({
    workspace: root, tier: "S", criteria: [judgedCriterion], reviewVerdicts: true,
    hashes: ["h1", "h1", "h1", "h2"],
    decisions: [decision("review")],
    askReviewVerdicts: async () => {
      writeFileSync(join(root, "src", "app.ts"), "alpha\nchanged\ngamma\n");
      return { raw: verdictReply("yes"), truncated: false };
    },
  });
  const result = await runStageLoop(ctx.input);
  expect(result.subtype).toBe("partial");
  expect(result.text).toContain("Outcome: partial — workspace changed during the review");
  expect(ctx.getLedger().verdicts ?? []).toHaveLength(0);
  expect(ctx.getLedger().reviewSendBacks ?? 0).toBe(0);
});

test("a workspace change between the gate and the pre-ask hash sends no structured request", async () => {
  const root = reviewWorkspace({ "src/app.ts": "alpha\nbeta\ngamma\n" });
  let asks = 0;
  const ctx = setup({
    workspace: root, tier: "S", criteria: [judgedCriterion], reviewVerdicts: true,
    hashes: ["h1", "h1", "h2"],
    decisions: [decision("review")],
    askReviewVerdicts: async () => {
      asks += 1;
      return { raw: verdictReply("yes"), truncated: false };
    },
  });
  const result = await runStageLoop(ctx.input);
  expect(asks).toBe(0);
  expect(result.subtype).toBe("partial");
  expect(result.text).toContain("Outcome: partial — workspace changed before the review");
  expect(result.text).not.toContain("Outcome: done");
  expect(ctx.getLedger().verdicts ?? []).toHaveLength(0);
  expect(ctx.getLedger().reviewSendBacks ?? 0).toBe(0);
});

test("a missing structured reply has an honest cause distinct from clipping", async () => {
  const root = reviewWorkspace({ "src/app.ts": "alpha\nbeta\ngamma\n" });
  for (const asked of [undefined, { raw: "   ", truncated: false }]) {
    const ctx = setup({
      workspace: root, tier: "S", criteria: [judgedCriterion], reviewVerdicts: true,
      decisions: [decision("review")],
      askReviewVerdicts: async () => asked,
    });
    const result = await runStageLoop(ctx.input);
    expect(result.subtype).toBe("partial");
    expect(result.text).toContain("Outcome: partial — review returned no reply");
    expect(result.text).not.toContain("review reply was clipped");
    expect(ctx.getLedger().verdicts ?? []).toHaveLength(0);
  }
  const clipped = setup({
    workspace: root, tier: "S", criteria: [judgedCriterion], reviewVerdicts: true,
    decisions: [decision("review")],
    askReviewVerdicts: async () => ({ raw: verdictReply("no"), truncated: true }),
  });
  const result = await runStageLoop(clipped.input);
  expect(result.text).toContain("Outcome: partial — review reply was clipped");
});

test("a resumed send-back counter makes a first structured negative deliver partial once", async () => {
  const root = reviewWorkspace({ "src/app.ts": "alpha\nbeta\ngamma\n" });
  const ctx = setup({
    workspace: root, tier: "S", criteria: [judgedCriterion], reviewVerdicts: true, reviewSendBacks: 1,
    decisions: [decision("review")],
    askReviewVerdicts: async () => ({ raw: verdictReply("no"), truncated: false }),
  });
  const result = await runStageLoop(ctx.input);
  expect(result.subtype).toBe("partial");
  expect(ctx.getLedger().reviewSendBacks).toBe(1);
  expect(ctx.getLedger().verdicts).toHaveLength(1);
  expect(result.text).toContain("Review flags: Review: j1 no at src/app.ts:2");
  expect(ctx.traceRows.filter((row) => row.stage === "review")).toHaveLength(1);
});

test("an upheld example contest stays disputed when a second review confirms the no", async () => {
  const root = reviewWorkspace({ "src/app.ts": "alpha\nbeta\ngamma\n" });
  const contested: Criterion = { ...judgedCriterion, id: "F1", source: "derived",
    method: { kind: "example", exampleId: "E1" }, contested: "example looks wrong" };
  const ctx = setup({
    workspace: root, tier: "S", criteria: [contested], reviewVerdicts: true,
    decisions: [decision("review"), decision("review")],
    askReviewVerdicts: async () => ({ raw: verdictReply("no", "F1"), truncated: false }),
  });
  const result = await runStageLoop(ctx.input);
  expect(result).toMatchObject({ subtype: "success", completionGate: { ok: true } });
  expect(result.text).toContain("- F1 disputed — example looks wrong");
  expect(result.text).toContain("Review flags: Review: F1 no at src/app.ts:2");
  expect(ctx.getLedger().reviewSendBacks).toBe(1);
  expect(ctx.getLedger().verdicts).toHaveLength(2);
});

test("without the flag or a tier the ordinary segment review is still used", async () => {
  const root = reviewWorkspace({ "src/app.ts": "alpha\nbeta\ngamma\n" });
  for (const options of [
    { workspace: root, tier: "S" as const, criteria: [judgedCriterion], reviewVerdicts: false },
    { workspace: root, criteria: [judgedCriterion], reviewVerdicts: true },
  ]) {
    let asked = 0;
    let reviewed = 0;
    const ctx = setup({ ...options, decisions: [decision("review")],
      askReviewVerdicts: async () => {
        asked += 1;
        return { raw: verdictReply("no"), truncated: false };
      },
      review: async () => { reviewed += 1; return { action: "deliver" }; },
    });
    await runStageLoop(ctx.input);
    expect(reviewed).toBe(1);
    expect(asked).toBe(0);
    expect(ctx.getLedger().verdicts ?? []).toHaveLength(0);
  }
});
