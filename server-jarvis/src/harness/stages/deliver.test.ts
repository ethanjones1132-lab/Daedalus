import { expect, test } from "bun:test";
import { createLedger, type WorkLedger } from "../work-ledger";
import { addRecord, toStageLedger } from "./ledger";
import { filterSummaryClaims, renderStageReport, reportMatchesLedger } from "./deliver";
import type { Criterion, RecordDraft, StageDecision } from "./types";

const HASH = "3fa1c9d27b4e5f6081927364a5b6c7d8e9f0011223344556677889900aabbccd";
const OLD_HASH = "abcdef01122334455667788990011223344556677889900aabbccddeeff0123";

function baseLedger(): WorkLedger {
  return createLedger({ workId: "work-1", sessionId: "session-1", objective: "Ship the exporter", workspace: "C:/repo" });
}

function commandCriterion(id: string, commandId: string, text: string): Criterion {
  return { id, text, method: { kind: "command", commandId }, source: "derived" };
}

function judgedCriterion(id: string, text: string): Criterion {
  return { id, text, method: { kind: "judged_at_review" }, source: "derived" };
}

function draft(overrides: Partial<RecordDraft> = {}): RecordDraft {
  return {
    kind: "command",
    checkId: "check-1",
    label: "check-1",
    contentHash: HASH,
    outcome: "pass",
    exitCode: 0,
    durationMs: 12,
    errors: [],
    errorsOmitted: 0,
    tail: "ok",
    ...overrides,
  };
}

function decision(summary: string, howToUse: string): StageDecision {
  return { move: "review", reason: "ready", causeRef: "", question: "", ownerOnly: "none", summary, howToUse };
}

function doneLedger(): WorkLedger {
  const criteria = [
    commandCriterion("c1", "check-1", "parser round-trips a nested document"),
    judgedCriterion("c2", "style guide respected"),
    commandCriterion("c3", "check-2", "cli exits zero on empty input"),
  ];
  let staged = toStageLedger(baseLedger(), { criteria, commands: [] });
  staged = addRecord(staged, draft({ checkId: "check-1", label: "check-1" })).ledger;
  staged = addRecord(staged, draft({ checkId: "check-2", label: "check-2" })).ledger;
  return staged;
}

function doneReport(): string {
  return renderStageReport({
    ledger: doneLedger(),
    currentHash: HASH,
    outcome: "done",
    cause: null,
    decision: decision("Parser rebuilt; criteria c1 and c3 pass on the current files.", "Run bun run check to reproduce."),
    changedFiles: ["src/parser.ts", "src/cli.ts"],
    reviewFlags: ["scope-creep", "missing-edge-tests"],
  });
}

test("a done report for passed, judged and passed criteria matches the layout exactly", () => {
  expect(doneReport()).toBe([
    "Parser rebuilt; criteria c1 and c3 pass on the current files.",
    "Outcome: done",
    "How to use: Run bun run check to reproduce.",
    "Criteria:",
    `- c1 passed — X1 \`check-1\` (content ${HASH.slice(0, 8)})`,
    "- c2 judged at review — style guide respected",
    `- c3 passed — X2 \`check-2\` (content ${HASH.slice(0, 8)})`,
    "Review flags: scope-creep; missing-edge-tests",
    "Changed: src/parser.ts, src/cli.ts",
  ].join("\n"));
});

test("a partial report lists open criteria under Left with the cause on the Outcome line", () => {
  const criteria = [
    commandCriterion("c1", "check-1", "parser round-trips a nested document"),
    commandCriterion("c2", "check-2", "exporter handles unicode output"),
    commandCriterion("c3", "check-3", "empty export is rejected"),
    commandCriterion("c4", "check-4", "incremental export keeps headers"),
  ];
  let staged = toStageLedger(baseLedger(), { criteria, commands: [] });
  staged = addRecord(staged, draft({ checkId: "check-1", label: "check-1" })).ledger;
  staged = addRecord(staged, draft({
    checkId: "check-2",
    label: "check-2",
    outcome: "fail",
    exitCode: 1,
    tail: "boom",
    errors: [{ file: "src/export.ts", line: 42, column: null, message: "unicode escape failed" }],
  })).ledger;
  staged = addRecord(staged, draft({ checkId: "check-4", label: "check-4", contentHash: OLD_HASH })).ledger;

  const report = renderStageReport({
    ledger: staged,
    currentHash: HASH,
    outcome: "partial",
    cause: "c2",
    decision: decision("Export pipeline partially delivered; c1 passes.", "Fix the exporter, then rerun check-2."),
    changedFiles: ["src/export.ts"],
    reviewFlags: [],
  });

  expect(report).toBe([
    "Export pipeline partially delivered; c1 passes.",
    "Outcome: partial — c2",
    "How to use: Fix the exporter, then rerun check-2.",
    "Criteria:",
    `- c1 passed — X1 \`check-1\` (content ${HASH.slice(0, 8)})`,
    "- c2 open — X2 fail at src/export.ts:42",
    "- c3 open — no run on the current files",
    "- c4 open — no run on the current files",
    "Changed: src/export.ts",
    "Left: c2 exporter handles unicode output; c3 empty export is rejected; c4 incremental export keeps headers",
  ].join("\n"));
});

test("a stopped report keeps the Left line and the cause", () => {
  const staged = toStageLedger(baseLedger(), {
    criteria: [commandCriterion("c1", "check-1", "parser round-trips a nested document")],
    commands: [],
  });
  const report = renderStageReport({
    ledger: staged,
    currentHash: HASH,
    outcome: "stopped",
    cause: "owner revoked permission",
    decision: decision("Stopped before any criterion was exercised.", ""),
    changedFiles: [],
    reviewFlags: [],
  });
  expect(report).toBe([
    "Stopped before any criterion was exercised.",
    "Outcome: stopped — owner revoked permission",
    "Criteria:",
    "- c1 open — no run on the current files",
    "Left: c1 parser round-trips a nested document",
  ].join("\n"));
});

test("a report without a decision or criteria omits the empty lines", () => {
  const staged = toStageLedger(baseLedger(), { criteria: [], commands: [] });
  const report = renderStageReport({
    ledger: staged,
    currentHash: HASH,
    outcome: "done",
    cause: null,
    decision: null,
    changedFiles: [],
    reviewFlags: [],
  });
  expect(report).toBe("Outcome: done");
});

test("filterSummaryClaims drops a blanket success claim while any criterion is open", () => {
  const staged = toStageLedger(baseLedger(), {
    criteria: [commandCriterion("c1", "check-1", "parser round-trips")],
    commands: [],
  });
  expect(filterSummaryClaims("All tests pass and the CLI works.", staged, HASH))
    .toEqual({ kept: "", dropped: ["All tests pass and the CLI works."] });

  const passing = addRecord(staged, draft({ checkId: "check-1" })).ledger;
  expect(filterSummaryClaims("All tests pass and the CLI works.", passing, HASH))
    .toEqual({ kept: "All tests pass and the CLI works.", dropped: [] });
});

test("filterSummaryClaims drops fully-works claims while any criterion is open", () => {
  const staged = toStageLedger(baseLedger(), {
    criteria: [commandCriterion("c1", "check-1", "parser round-trips")],
    commands: [],
  });
  expect(filterSummaryClaims("The CLI fully works.", staged, HASH))
    .toEqual({ kept: "", dropped: ["The CLI fully works."] });
});

test("filterSummaryClaims keeps sentences naming passed criteria and drops those naming open ones", () => {
  const criteria = [
    commandCriterion("c1", "check-1", "parser round-trips"),
    commandCriterion("c2", "check-2", "exporter handles unicode"),
  ];
  let staged = toStageLedger(baseLedger(), { criteria, commands: [] });
  staged = addRecord(staged, draft({ checkId: "check-1" })).ledger;

  expect(filterSummaryClaims("Criterion c1 passes on the current files.", staged, HASH))
    .toEqual({ kept: "Criterion c1 passes on the current files.", dropped: [] });
  expect(filterSummaryClaims("Criterion c2 passes on the current files.", staged, HASH))
    .toEqual({ kept: "", dropped: ["Criterion c2 passes on the current files."] });
  expect(filterSummaryClaims("The parser works. The exporter still fails c2.", staged, HASH))
    .toEqual({ kept: "The parser works.", dropped: ["The exporter still fails c2."] });
});

test("filterSummaryClaims handles an empty summary", () => {
  const staged = toStageLedger(baseLedger(), { criteria: [], commands: [] });
  expect(filterSummaryClaims("", staged, HASH)).toEqual({ kept: "", dropped: [] });
});

test("not_judged and contested criteria render as open with no run until Task 13", () => {
  const criteria: Criterion[] = [
    { ...judgedCriterion("j1", "style guide respected"), source: "frame" },
    { id: "F1", text: "cli example", method: { kind: "example", exampleId: "ex-1" }, source: "frame", contested: "disputed" },
  ];
  const ledger: WorkLedger = { ...toStageLedger(baseLedger(), { criteria, commands: [] }), tier: "S" };
  const report = renderStageReport({
    ledger,
    currentHash: HASH,
    outcome: "partial",
    cause: "j1",
    decision: decision("Work stopped before review.", ""),
    changedFiles: [],
    reviewFlags: [],
  });

  expect(report).toContain("- j1 open — no run on the current files");
  expect(report).toContain("- F1 open — no run on the current files");
  expect(reportMatchesLedger(report, ledger, HASH)).toEqual([]);
});

test("reportMatchesLedger accepts a correct report and names doctored criterion lines", () => {
  expect(reportMatchesLedger(doneReport(), doneLedger(), HASH)).toEqual([]);

  const doctored = doneReport()
    .replace("- c2 judged at review — style guide respected", `- c2 passed — X2 \`check-2\` (content ${HASH.slice(0, 8)})`);
  const mismatches = reportMatchesLedger(doctored, doneLedger(), HASH);
  expect(mismatches).toHaveLength(1);
  expect(mismatches[0]).toContain("c2");
});

test("reportMatchesLedger reports a missing criterion line as a count mismatch", () => {
  const criteria = [
    commandCriterion("c1", "check-1", "parser round-trips a nested document"),
    commandCriterion("c2", "check-2", "exporter handles unicode output"),
  ];
  const staged = toStageLedger(baseLedger(), { criteria, commands: [] });
  const report = renderStageReport({
    ledger: staged,
    currentHash: HASH,
    outcome: "partial",
    cause: "c2",
    decision: decision("Partial delivery; c1 passes.", "Rerun check-2 after the fix."),
    changedFiles: [],
    reviewFlags: [],
  });
  const trimmed = report.replace("\n- c2 open — no run on the current files", "");
  expect(reportMatchesLedger(trimmed, staged, HASH)).toEqual(["expected 2 criteria lines, found 1"]);
});
