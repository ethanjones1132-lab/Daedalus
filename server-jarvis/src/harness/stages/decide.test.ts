import { expect, test } from "bun:test";
import { createLedger, type WorkLedger } from "../work-ledger";
import { evaluateMove, normalizeCauseRef, resolveCauseRef, segmentNewlyPassing, stageProgress, type MoveContext } from "./decide";
import { addRecord, recordDecision, toStageLedger } from "./ledger";
import type { Criterion, DecisionEntry, RecordDraft, StageDecision } from "./types";

function baseLedger(): WorkLedger {
  return createLedger({ workId: "work-1", sessionId: "session-1", objective: "Ship the parser", workspace: "C:/repo" });
}

function commandCriterion(id: string, commandId: string, text = `${id} passes`): Criterion {
  return { id, text, method: { kind: "command", commandId }, source: "derived" };
}

function draft(overrides: Partial<RecordDraft> = {}): RecordDraft {
  return {
    kind: "command",
    checkId: "check-1",
    label: "check-1",
    contentHash: "h1",
    outcome: "pass",
    exitCode: 0,
    durationMs: 10,
    errors: [],
    errorsOmitted: 0,
    tail: "ok",
    ...overrides,
  };
}

function decision(overrides: Partial<StageDecision> = {}): StageDecision {
  return {
    move: "review",
    reason: "the work is ready",
    causeRef: "",
    question: "",
    ownerOnly: "none",
    summary: "summary",
    howToUse: "run the CLI",
    ...overrides,
  };
}

function entry(overrides: Partial<Omit<DecisionEntry, "boundary">> = {}): Omit<DecisionEntry, "boundary"> {
  return {
    move: "review",
    reason: "ready",
    causeRef: "",
    question: "",
    ownerOnly: "none",
    summary: "summary",
    howToUse: "run the CLI",
    accepted: true,
    refusal: null,
    recordCount: 0,
    passingCount: 0,
    ...overrides,
  };
}

function staged(criteria: Criterion[]): WorkLedger {
  return toStageLedger(baseLedger(), { criteria, commands: [] });
}

function context(ledger: WorkLedger, gaps: string[] = []): MoveContext {
  return { ledger, currentHash: "h1", gaps };
}

const PARTIAL_CAUSE_PASSES_REFUSAL =
  "That cause passes on the current files. If every criterion has a passing run, choose review; otherwise name the failing or open criterion, a failing record, or a gap.";

test("review is accepted when every criterion passes on the current hash (Trial 5 replay)", () => {
  const criteria = [commandCriterion("c1", "check-1"), commandCriterion("c2", "check-2")];
  let ledger = staged(criteria);
  ledger = addRecord(ledger, draft({ checkId: "check-1", contentHash: "h1" })).ledger;
  ledger = addRecord(ledger, draft({ checkId: "check-2", contentHash: "h1" })).ledger;
  ledger = { ...ledger, lastReport: "Done: wrote the parser\nOpen D6: none" };

  expect(evaluateMove(decision({ move: "review" }), context(ledger))).toEqual({ accept: true, move: "review" });
});

test("review refusal names the failing record and its location (Held-out A)", () => {
  const criteria = [commandCriterion("c1", "check-1"), commandCriterion("C-unittest", "unittest", "Unit tests pass")];
  let ledger = staged(criteria);
  ledger = addRecord(ledger, draft({ checkId: "check-1", contentHash: "h1" })).ledger;
  ledger = addRecord(ledger, draft({
    checkId: "unittest",
    label: "unittest",
    contentHash: "h1",
    outcome: "fail",
    exitCode: 1,
    errors: [{ file: "tally/__init__.py", line: 3, column: null, message: "ImportError: cannot import name 'reconcile'" }],
  })).ledger;

  expect(evaluateMove(decision({ move: "review" }), context(ledger))).toEqual({
    accept: false,
    refusal: "Not ready for review. Open: C-unittest (Unit tests pass; last run X2 fail at tally/__init__.py:3)",
  });
});

test("a pass on an old hash does not satisfy review (stale pass)", () => {
  const criteria = [commandCriterion("c1", "check-1", "Contract command passes")];
  let ledger = staged(criteria);
  ledger = addRecord(ledger, draft({ checkId: "check-1", contentHash: "h0" })).ledger;

  expect(evaluateMove(decision({ move: "review" }), context(ledger))).toEqual({
    accept: false,
    refusal: "Not ready for review. Open: c1 (Contract command passes; no run on the current files)",
  });
});

test("review refusal lists at most six open criteria", () => {
  const criteria = Array.from({ length: 8 }, (_, index) => commandCriterion(`c${index + 1}`, `check-${index + 1}`));
  const verdict = evaluateMove(decision({ move: "review" }), context(staged(criteria)));
  expect(verdict.accept).toBe(false);
  if (verdict.accept) throw new Error("expected refusal");
  expect(verdict.refusal.match(/no run on the current files/g)).toHaveLength(6);
  expect(verdict.refusal).toContain("c6 (");
  expect(verdict.refusal).not.toContain("c7 (");
});

test("a repeated refused move with no new record is forced to deliver_partial (repeat breaker)", () => {
  const criteria = [commandCriterion("c1", "check-1")];
  const refusal = "Not ready for review. Open: c1 (c1 passes; no run on the current files)";
  let ledger = staged(criteria);
  ledger = addRecord(ledger, draft({ checkId: "check-1", contentHash: "h0" })).ledger;
  ledger = recordDecision(ledger, entry({ move: "review", accepted: false, refusal, recordCount: 1 }));

  expect(evaluateMove(decision({ move: "review" }), context(ledger))).toEqual({
    accept: false,
    refusal,
    forced: "deliver_partial",
    cause: refusal,
  });
});

test("a new record clears the repeat breaker", () => {
  const criteria = [commandCriterion("c1", "check-1")];
  let ledger = staged(criteria);
  ledger = addRecord(ledger, draft({ checkId: "check-1", contentHash: "h1", outcome: "pass" })).ledger;
  ledger = recordDecision(ledger, entry({
    move: "review",
    accepted: false,
    refusal: "Not ready for review. Open: c1 (c1 passes; no run on the current files)",
    recordCount: 0,
  }));

  expect(evaluateMove(decision({ move: "review" }), context(ledger))).toEqual({ accept: true, move: "review" });
});

test("two accepted replans with one unchanged passing count force deliver_partial (replan limit)", () => {
  let ledger = staged([commandCriterion("c1", "check-1")]);
  ledger = recordDecision(ledger, entry({ move: "replan", accepted: true, passingCount: 0 }));
  ledger = recordDecision(ledger, entry({ move: "replan", accepted: true, passingCount: 0 }));

  expect(evaluateMove(decision({ move: "replan" }), context(ledger))).toEqual({
    accept: false,
    refusal: "two replans without a newly passing criterion",
    forced: "deliver_partial",
    cause: "two replans without a newly passing criterion",
  });
});

test("replan is accepted when the passing count has moved", () => {
  let ledger = staged([commandCriterion("c1", "check-1")]);
  ledger = recordDecision(ledger, entry({ move: "replan", accepted: true, passingCount: 0 }));
  ledger = recordDecision(ledger, entry({ move: "replan", accepted: true, passingCount: 0 }));
  ledger = addRecord(ledger, draft({ checkId: "check-1", contentHash: "h1", outcome: "pass" })).ledger;

  expect(evaluateMove(decision({ move: "replan" }), context(ledger))).toEqual({ accept: true, move: "replan" });
});

test("ask for the owner with ownerOnly none is refused", () => {
  let ledger = staged([commandCriterion("c1", "check-1")]);
  ledger = addRecord(ledger, draft({ checkId: "check-1", contentHash: "h1" })).ledger;

  expect(evaluateMove(decision({ move: "ask", ownerOnly: "none", question: "May I install pandas?", causeRef: "X1" }), context(ledger))).toEqual({
    accept: false,
    refusal: "Ask only for a permission, credential or fact only the owner can give; otherwise choose deliver_partial with a cause.",
  });
});

test("ask for a credential with a valid cause is accepted", () => {
  let ledger = staged([commandCriterion("c1", "check-1")]);
  ledger = addRecord(ledger, draft({ checkId: "check-1", contentHash: "h1" })).ledger;

  expect(evaluateMove(decision({ move: "ask", ownerOnly: "credential", question: "What is the staging API key?", causeRef: "X1" }), context(ledger))).toEqual({
    accept: true,
    move: "ask",
  });
});

test("ask without a question is refused", () => {
  let ledger = staged([commandCriterion("c1", "check-1")]);
  ledger = addRecord(ledger, draft({ checkId: "check-1", contentHash: "h1" })).ledger;

  expect(evaluateMove(decision({ move: "ask", ownerOnly: "fact", question: "   ", causeRef: "X1" }), context(ledger))).toEqual({
    accept: false,
    refusal: "Ask only for a permission, credential or fact only the owner can give; otherwise choose deliver_partial with a cause.",
  });
});

test("a cause written out as the whole record line resolves to its record id (stuck partial)", () => {
  let ledger = staged([commandCriterion("R-cargo_test", "cargo_test")]);
  ledger = addRecord(ledger, draft({ checkId: "cargo_test", contentHash: "h1", outcome: "error" })).ledger;
  const ctx = context(ledger);
  expect(normalizeCauseRef("X1 · cargo_test · error · exit — · 0.0s · content 5d7a5871 tail: \"Command not found: cargo\"", ctx)).toBe("X1");
  expect(normalizeCauseRef("run_check X1 · browser · pass", ctx)).toBe("X1");
  expect(normalizeCauseRef("R-cargo_test", ctx)).toBe("R-cargo_test");
  expect(normalizeCauseRef("the toolchain is missing", ctx)).toBe("the toolchain is missing");
  expect(normalizeCauseRef("  ", ctx)).toBe("");
  const move = decision({ move: "deliver_partial", causeRef: normalizeCauseRef("X1 · cargo_test · error", ctx) });
  expect(evaluateMove(move, ctx)).toEqual({ accept: true, move: "deliver_partial" });
});

test("deliver_partial accepts a record id, a criterion id or a gap as its cause", () => {
  let ledger = staged([commandCriterion("c1", "check-1"), commandCriterion("c2", "check-2")]);
  // The record must be failing: a pass on the current files is no longer a valid partial cause.
  ledger = addRecord(ledger, draft({ checkId: "check-1", contentHash: "h1", outcome: "fail", exitCode: 1 })).ledger;
  const ctx = context(ledger, ["missing-cli"]);

  for (const causeRef of ["X1", "c2", "missing-cli"]) {
    expect(evaluateMove(decision({ move: "deliver_partial", causeRef }), ctx)).toEqual({ accept: true, move: "deliver_partial" });
  }
});

test("deliver_partial refuses a passing criterion as its cause", () => {
  let ledger = staged([commandCriterion("c1", "check-1")]);
  ledger = addRecord(ledger, draft({ checkId: "check-1", contentHash: "h1", outcome: "pass" })).ledger;

  expect(evaluateMove(decision({ move: "deliver_partial", causeRef: "c1" }), context(ledger))).toEqual({
    accept: false,
    refusal: PARTIAL_CAUSE_PASSES_REFUSAL,
  });
});

test("deliver_partial refuses a pass record on the current hash as its cause", () => {
  let ledger = staged([commandCriterion("c1", "check-1")]);
  ledger = addRecord(ledger, draft({ checkId: "check-1", contentHash: "h1", outcome: "pass" })).ledger;

  expect(evaluateMove(decision({ move: "deliver_partial", causeRef: "X1" }), context(ledger))).toEqual({
    accept: false,
    refusal: PARTIAL_CAUSE_PASSES_REFUSAL,
  });
});

test("deliver_partial accepts a failing criterion as its cause", () => {
  let ledger = staged([commandCriterion("c1", "check-1")]);
  ledger = addRecord(ledger, draft({ checkId: "check-1", contentHash: "h1", outcome: "fail", exitCode: 1 })).ledger;

  expect(evaluateMove(decision({ move: "deliver_partial", causeRef: "c1" }), context(ledger))).toEqual({
    accept: true,
    move: "deliver_partial",
  });
});

test("deliver_partial accepts a gap as its cause", () => {
  const ledger = staged([commandCriterion("c1", "check-1")]);

  expect(evaluateMove(decision({ move: "deliver_partial", causeRef: "missing-cli" }), context(ledger, ["missing-cli"]))).toEqual({
    accept: true,
    move: "deliver_partial",
  });
});

test("deliver_partial accepts a pass record on an older hash as its cause", () => {
  let ledger = staged([commandCriterion("c1", "check-1")]);
  ledger = addRecord(ledger, draft({ checkId: "check-1", contentHash: "h0", outcome: "pass" })).ledger;

  expect(evaluateMove(decision({ move: "deliver_partial", causeRef: "X1" }), context(ledger))).toEqual({
    accept: true,
    move: "deliver_partial",
  });
});

test("deliver_partial with an unknown cause is refused and lists the valid references", () => {
  let ledger = staged([commandCriterion("c1", "check-1"), commandCriterion("c2", "check-2")]);
  ledger = addRecord(ledger, draft({ checkId: "check-1", contentHash: "h1" })).ledger;

  expect(evaluateMove(decision({ move: "deliver_partial", causeRef: "not-a-ref" }), context(ledger, ["missing-cli"]))).toEqual({
    accept: false,
    refusal: "Deliver partial only with a cause naming a record id, criterion id or gap. Valid: X1, c1, c2, missing-cli.",
  });
});

test("next_step and fix are always accepted", () => {
  const ctx = context(staged([commandCriterion("c1", "check-1")]));
  expect(evaluateMove(decision({ move: "next_step" }), ctx)).toEqual({ accept: true, move: "next_step" });
  expect(evaluateMove(decision({ move: "fix" }), ctx)).toEqual({ accept: true, move: "fix" });
});

test("resolveCauseRef matches only existing record ids, criterion ids and gaps", () => {
  let ledger = staged([commandCriterion("c1", "check-1")]);
  ledger = addRecord(ledger, draft({ checkId: "check-1", contentHash: "h1" })).ledger;
  const ctx = context(ledger, ["missing-cli"]);

  expect(resolveCauseRef("X1", ctx)).toBe(true);
  expect(resolveCauseRef("c1", ctx)).toBe(true);
  expect(resolveCauseRef("missing-cli", ctx)).toBe(true);
  expect(resolveCauseRef("X2", ctx)).toBe(false);
  expect(resolveCauseRef("", ctx)).toBe(false);
  expect(resolveCauseRef("missing-cli-2", ctx)).toBe(false);
});

test("stageProgress reports only criteria that became passed", () => {
  let before = staged([commandCriterion("c1", "check-1"), commandCriterion("c2", "check-2")]);
  before = addRecord(before, draft({ checkId: "check-1", contentHash: "h1" })).ledger;
  const after = addRecord(before, draft({ checkId: "check-2", contentHash: "h1" })).ledger;

  expect(stageProgress({ ledger: before, hash: "h1" }, { ledger: after, hash: "h1" })).toEqual({ newlyPassing: ["c2"] });
  expect(stageProgress({ ledger: before, hash: "h1" }, { ledger: before, hash: "h1" })).toEqual({ newlyPassing: [] });
});

test("a pass that already held at the segment start is not new progress after an edit", () => {
  let before = staged([commandCriterion("c1", "check-1")]);
  before = addRecord(before, draft({ checkId: "check-1", contentHash: "start" })).ledger;
  const after = addRecord(before, draft({ checkId: "check-1", contentHash: "end" })).ledger;

  expect(segmentNewlyPassing(before, after, { start: "start", end: "end" })).toEqual([]);
  expect(segmentNewlyPassing(before, after, { start: "end", end: "end" })).toEqual(["c1"]);
});

test("review refusal lists not_judged items as will be judged at review, never as open", () => {
  const criteria: Criterion[] = [
    commandCriterion("c1", "check-1", "parser passes"),
    { id: "j1", text: "style respected", method: { kind: "judged_at_review" }, source: "frame" },
  ];
  const ledger: WorkLedger = { ...staged(criteria), tier: "S" };

  expect(evaluateMove(decision({ move: "review" }), context(ledger))).toEqual({
    accept: false,
    refusal: "Not ready for review. Open: c1 (parser passes; no run on the current files); will be judged at review: j1 (style respected)",
  });
});

test("review is accepted when only not_judged or contested criteria remain under a tier", () => {
  const criteria: Criterion[] = [
    commandCriterion("c1", "check-1"),
    { id: "j1", text: "style respected", method: { kind: "judged_at_review" }, source: "frame" },
    { id: "F1", text: "cli example", method: { kind: "example", exampleId: "ex-1" }, source: "frame", contested: "disputed" },
  ];
  let ledger: WorkLedger = { ...staged(criteria), tier: "S" };
  ledger = addRecord(ledger, draft({ checkId: "check-1", contentHash: "h1" })).ledger;

  expect(evaluateMove(decision({ move: "review" }), context(ledger))).toEqual({ accept: true, move: "review" });
});

test("stageProgress ignores a pass on an old hash", () => {
  const before = staged([commandCriterion("c1", "check-1")]);
  const after = addRecord(before, draft({ checkId: "check-1", contentHash: "h0" })).ledger;

  expect(stageProgress({ ledger: before, hash: "h1" }, { ledger: after, hash: "h1" })).toEqual({ newlyPassing: [] });
});
