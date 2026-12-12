import { expect, test } from "bun:test";
import { createLedger, type WorkLedger } from "../work-ledger";
import { addRecord } from "./ledger";
import type { AttachmentEvidence } from "../selector-loop";
import { STAGE_PAGES, TASK_PAGES, qualityFor } from "./quality";
import { runStageLoop, type StageLoopInput } from "./loop";
import { renderPlanCard } from "./plan";
import { renderFacts } from "./survey";
import type { Criterion, FactSheet, PlanStep, StageDecision, StageName, TaskKind } from "./types";

const criterion: Criterion = { id: "c1", text: "feature works", method: { kind: "command", commandId: "check" }, source: "derived" };

function decision(move: StageDecision["move"], overrides: Partial<StageDecision> = {}): StageDecision {
  return { move, reason: "test", causeRef: "c1", question: "", ownerOnly: "none", summary: "Ready", howToUse: "Run it", ...overrides };
}

function failFirstCheck(onState: StageLoopInput["onState"]): void {
  onState((ledger) => addRecord(ledger, {
    kind: "command", checkId: "check", label: "check", contentHash: "hash", outcome: "fail", exitCode: 1,
    durationMs: 1, errors: [], errorsOmitted: 0, tail: "failing",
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
  taskKind?: TaskKind;
  facts?: FactSheet;
  steps?: PlanStep[];
  extras?: string[];
  replan?: StageLoopInput["replan"];
  onAttachment?: (index: number, onState: StageLoopInput["onState"]) => void;
} = {}) {
  let ledger: WorkLedger = { ...createLedger({ workId: "work", sessionId: "session", objective: "Update the cart total", workspace: "" }),
    version: 3, engine: "stage", criteria: options.noCriteria ? [] : [criterion], commands: [], records: [], decisions: [],
    taskKind: options.taskKind,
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
  const onState: StageLoopInput["onState"] = (update) => { ledger = update(ledger); };
  const input: StageLoopInput = {
    request: "Build it", signal: new AbortController().signal, deadlineAt: options.deadlineAt ?? 600_000, now: () => now,
    ledger: () => ledger, onState,
    contentHash: async () => options.hash ?? "hash", gaps: [], planAtStart: options.planAtStart ?? false,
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
    review: options.review ?? (async () => ({ action: "deliver" })),
    trace: (stage, refs, output) => { traces.push(stage); traceRows.push({ stage, refs, output }); },
  };
  return { input, briefs, harnesses, traces, traceRows, getLedger: () => ledger };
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
