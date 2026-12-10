import { expect, test } from "bun:test";
import { createLedger, type WorkLedger } from "../work-ledger";
import { addRecord } from "./ledger";
import type { AttachmentEvidence } from "../selector-loop";
import { QUALITY_CORE } from "./quality";
import { runStageLoop, type StageLoopInput } from "./loop";
import type { Criterion, StageDecision, StageName } from "./types";

const criterion: Criterion = { id: "c1", text: "feature works", method: { kind: "command", commandId: "check" }, source: "derived" };

function decision(move: StageDecision["move"], overrides: Partial<StageDecision> = {}): StageDecision {
  return { move, reason: "test", causeRef: "c1", question: "", ownerOnly: "none", summary: "Ready", howToUse: "Run it", ...overrides };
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
} = {}) {
  let ledger: WorkLedger = { ...createLedger({ workId: "work", sessionId: "session", objective: "Build it", workspace: "" }),
    version: 3, engine: "stage", criteria: options.noCriteria ? [] : [criterion], commands: [], records: [], decisions: [],
    replans: options.replans ?? 0, reviewSendBacks: options.reviewSendBacks ?? 0 };
  let now = 0;
  const briefs: string[] = [];
  const harnesses: string[] = [];
  const traces: StageName[] = [];
  let decisionIndex = 0;
  const input: StageLoopInput = {
    request: "Build it", signal: new AbortController().signal, deadlineAt: options.deadlineAt ?? 600_000, now: () => now,
    ledger: () => ledger, onState: (update) => { ledger = update(ledger); },
    contentHash: async () => options.hash ?? "hash", gaps: [], planAtStart: options.planAtStart ?? false,
    qualityCore: options.qualityCore ?? false,
    runAttachment: async (harnessId, brief) => {
      briefs.push(brief);
      harnesses.push(harnessId);
      now += 60_000;
      const decision = options.decisions?.[decisionIndex++];
      return { run_id: `run-${decisionIndex}`, stop_reason: "passed", rounds: 1, narrative: "Plan narrative", decision } as AttachmentEvidence;
    },
    review: options.review ?? (async () => ({ action: "deliver" })),
    trace: (stage) => { traces.push(stage); },
  };
  return { input, briefs, harnesses, traces, getLedger: () => ledger };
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

test("quality core is included only when enabled", async () => {
  const enabled = setup({ qualityCore: true, decisions: [decision("deliver_partial")] });
  const disabled = setup({ qualityCore: false, decisions: [decision("deliver_partial")] });
  await runStageLoop(enabled.input);
  await runStageLoop(disabled.input);
  expect(enabled.briefs[0]).toContain(QUALITY_CORE);
  expect(disabled.briefs[0]).not.toContain(QUALITY_CORE);
});
