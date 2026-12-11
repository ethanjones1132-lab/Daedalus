import { expect, test } from "bun:test";
import { mkdirSync, mkdtempSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { createLedger, recordRead, type LedgerFile, type WorkLedger } from "../work-ledger";
import {
  addRecord,
  criterionStatus,
  openCriteria,
  passingCount,
  recordDecision,
  remapSeenAfterEdit,
  setStage,
  toStageLedger,
} from "./ledger";
import type { Criterion, DecisionEntry, ExperimentRecord, RecordDraft, TaskKind } from "./types";

function baseLedger(workspace = "C:/repo"): WorkLedger {
  return createLedger({ workId: "work-1", sessionId: "session-1", objective: "Ship the parser", workspace });
}

function commandCriterion(id: string, commandId: string): Criterion {
  return { id, text: `${id} passes`, method: { kind: "command", commandId }, source: "derived" };
}

function draft(overrides: Partial<RecordDraft> = {}): RecordDraft {
  return {
    kind: "command",
    checkId: "check-1",
    label: "check-1",
    contentHash: "h1",
    outcome: "pass",
    exitCode: 0,
    durationMs: 12,
    errors: [],
    errorsOmitted: 0,
    tail: "ok",
    ...overrides,
  };
}

function ledgerWithKind(
  taskKind: TaskKind,
  files: LedgerFile[] = [],
  objective = "Update the cart total",
): WorkLedger {
  const base = createLedger({ workId: "work-1", sessionId: "session-1", objective, workspace: "C:/repo" });
  return { ...toStageLedger(base, { criteria: [], commands: [] }), taskKind, files };
}

const writtenFile: LedgerFile = {
  path: "src/a.ts", lines: 1, sha256: "h1", outline: [], seen: [], written: true, changedOutside: false, writtenHashes: [],
};

function decisionEntry(reason: string): Omit<DecisionEntry, "boundary"> {
  return {
    move: "fix",
    reason,
    causeRef: "X1",
    question: "",
    ownerOnly: "none",
    summary: "fix it",
    howToUse: "read the errors",
    accepted: true,
    refusal: null,
    recordCount: 1,
    passingCount: 0,
  };
}

test("toStageLedger upgrades the ledger and initializes stage state", () => {
  const original = baseLedger();
  const criteria = [commandCriterion("c1", "check-1")];
  const commands = [{ id: "check-1", argv: ["bun", "run", "check"], label: "check", timeoutMs: 1_000, family: "node" as const }];
  const staged = toStageLedger(original, { criteria, commands });

  expect(staged.version).toBe(3);
  expect(staged.engine).toBe("stage");
  expect(staged.criteria).toEqual(criteria);
  expect(staged.commands).toEqual(commands);
  expect(staged.records).toEqual([]);
  expect(staged.decisions).toEqual([]);
  expect(staged.replans).toBe(0);
  expect(staged.reviewSendBacks).toBe(0);
  expect(staged.workId).toBe("work-1");
  expect(original.version).toBe(2);
  expect(original.engine).toBeUndefined();
});

test("addRecord numbers records, stamps the boundary and links matching criteria", () => {
  const criteria: Criterion[] = [
    commandCriterion("c1", "check-1"),
    commandCriterion("c2", "check-2"),
    { id: "c3", text: "browser passes", method: { kind: "browser_probe" }, source: "derived" },
  ];
  const staged = toStageLedger(baseLedger(), { criteria, commands: [] });

  const command = addRecord(staged, draft({ checkId: "check-1" }));
  expect(command.record.id).toBe("X1");
  expect(command.record.boundary).toBe("s1·a1·r1");
  expect(command.record.criterionIds).toEqual(["c1"]);
  expect(command.ledger.records).toHaveLength(1);

  const browser = addRecord(command.ledger, draft({ kind: "browser", checkId: "browser" }));
  expect(browser.record.id).toBe("X2");
  expect(browser.record.criterionIds).toEqual(["c3"]);
  expect(browser.ledger.records).toHaveLength(2);
  expect(staged.records).toEqual([]);
});

test("addRecord keeps only the newest 60 records", () => {
  let staged = toStageLedger(baseLedger(), { criteria: [], commands: [] });
  let last: ExperimentRecord | undefined;
  for (let index = 1; index <= 65; index += 1) {
    const result = addRecord(staged, draft({ label: `run-${index}` }));
    staged = result.ledger;
    last = result.record;
  }
  expect(staged.records).toHaveLength(60);
  expect(staged.records?.[0]?.id).toBe("X6");
  expect(staged.records?.[59]?.id).toBe("X65");
  expect(last?.id).toBe("X65");
});

test("criterionStatus binds command evidence to the current content hash", () => {
  const criterion = commandCriterion("c1", "check-1");
  let staged = toStageLedger(baseLedger(), { criteria: [criterion], commands: [] });
  staged = addRecord(staged, draft({ contentHash: "h1", outcome: "pass" })).ledger;

  expect(criterionStatus(staged, criterion, "h1")).toEqual({ status: "passed", record: staged.records?.[0] });
  expect(criterionStatus(staged, criterion, "h2")).toEqual({ status: "open", record: null });

  const failed = addRecord(staged, draft({ contentHash: "h1", outcome: "fail", exitCode: 1, tail: "boom" })).ledger;
  expect(criterionStatus(failed, criterion, "h1").status).toBe("failed");
  expect(criterionStatus(failed, criterion, "h1").record?.id).toBe("X2");
});

test("criterionStatus treats judged criteria as judged and file_present as a workspace check", () => {
  const dir = mkdtempSync(join(tmpdir(), "jarvis-stage-files-"));
  const workspace = join(dir, "workspace");
  mkdirSync(workspace);
  writeFileSync(join(workspace, "present.txt"), "ok");
  writeFileSync(join(dir, "outside.txt"), "secret");
  const ledger = toStageLedger(baseLedger(workspace), { criteria: [], commands: [] });

  const judged: Criterion = { id: "j1", text: "judged later", method: { kind: "judged_at_review" }, source: "derived" };
  expect(criterionStatus(ledger, judged, "h1")).toEqual({ status: "judged_at_review", record: null });

  const present: Criterion = { id: "f1", text: "file present", method: { kind: "file_present", path: "present.txt" }, source: "derived" };
  expect(criterionStatus(ledger, present, "h1").status).toBe("passed");
  expect(criterionStatus(ledger, { ...present, id: "f2", method: { kind: "file_present", path: "absent.txt" } }, "h1").status).toBe("open");
  const escaping: Criterion = { ...present, id: "f3", method: { kind: "file_present", path: "../outside.txt" } };
  expect(criterionStatus(ledger, escaping, "h1").status).toBe("open");
  const absolute: Criterion = { ...present, id: "f4", method: { kind: "file_present", path: join(dir, "outside.txt") } };
  expect(criterionStatus(ledger, absolute, "h1").status).toBe("open");
});

test("openCriteria and passingCount exclude passed and judged criteria", () => {
  const criteria: Criterion[] = [
    commandCriterion("c1", "check-1"),
    commandCriterion("c2", "check-2"),
    { id: "j1", text: "judged later", method: { kind: "judged_at_review" }, source: "derived" },
    commandCriterion("c4", "check-4"),
  ];
  let staged = toStageLedger(baseLedger(), { criteria, commands: [] });
  staged = addRecord(staged, draft({ checkId: "check-1", outcome: "pass" })).ledger;
  staged = addRecord(staged, draft({ checkId: "check-2", outcome: "fail", exitCode: 1 })).ledger;

  expect(openCriteria(staged, "h1").map((criterion) => criterion.id)).toEqual(["c2", "c4"]);
  expect(passingCount(staged, "h1")).toBe(1);
  expect(openCriteria(staged, "h2").map((criterion) => criterion.id)).toEqual(["c1", "c2", "c4"]);
  expect(passingCount(staged, "h2")).toBe(0);
});

test("recordDecision keeps only the newest 40 decisions", () => {
  let staged = toStageLedger(baseLedger(), { criteria: [], commands: [] });
  for (let index = 1; index <= 45; index += 1) {
    staged = recordDecision(staged, decisionEntry(`decision-${index}`));
  }
  expect(staged.decisions).toHaveLength(40);
  expect(staged.decisions?.[0]?.reason).toBe("decision-6");
  expect(staged.decisions?.[39]?.reason).toBe("decision-45");
  expect(staged.decisions?.[39]?.boundary).toBe("s1·a1·r1");
  expect(staged.decisions?.[39]?.causeRef).toBe("X1");
});

test("setStage records the active stage without downgrading the ledger", () => {
  const staged = toStageLedger(baseLedger(), { criteria: [], commands: [] });
  const next = setStage(staged, "experiment");
  expect(next.stage).toBe("experiment");
  expect(next.version).toBe(3);
  expect(staged.stage).toBeUndefined();
});

test("remapSeenAfterEdit shifts unedited ranges, drops overlapping ranges and adds shown ranges", () => {
  const oldHash = "old";
  const newHash = "new";
  const otherHash = "other";
  let ledger = baseLedger();
  ledger = recordRead(ledger, { path: "src/a.ts", sha256: oldHash, from: 1, to: 40 });
  ledger = recordRead(ledger, { path: "src/a.ts", sha256: oldHash, from: 60, to: 100 });
  ledger = recordRead(ledger, { path: "src/a.ts", sha256: oldHash, from: 30, to: 55 });
  ledger = recordRead(ledger, { path: "src/a.ts", sha256: otherHash, from: 5, to: 9 });

  ledger = remapSeenAfterEdit(ledger, {
    path: "src/a.ts",
    oldSha256: oldHash,
    newSha256: newHash,
    edits: [{ from: 45, to: 50, newLineCount: 3 }],
    shown: [{ from: 43, to: 50 }],
  });

  const seen = ledger.files.find((file) => file.path === "src/a.ts")?.seen ?? [];
  const remapped = seen.filter((range) => range.sha256 === newHash)
    .map(({ from, to }) => [from, to])
    .sort((left, right) => left[0]! - right[0]!);
  expect(remapped).toEqual([[1, 40], [43, 50], [57, 97]]);
  expect(seen.some((range) => range.sha256 === oldHash)).toBe(false);
  expect(seen.filter((range) => range.sha256 === otherHash)).toEqual([
    { from: 5, to: 9, sha256: otherHash, boundary: "s1·a1·r1" },
  ]);
  expect(seen.filter((range) => range.sha256 === newHash).every((range) => range.boundary === "s1·a1·r1")).toBe(true);
});

test("addRecord upgrades change to fix on a failing first record before any write", () => {
  const ledger = ledgerWithKind("change");
  expect(addRecord(ledger, draft({ outcome: "fail", exitCode: 1 })).ledger.taskKind).toBe("fix");
});

test("addRecord keeps change on an error first record before any write", () => {
  const ledger = ledgerWithKind("change", [], "Update the cart total");
  expect(addRecord(ledger, draft({ outcome: "error", exitCode: null })).ledger.taskKind).toBe("change");
});

test("addRecord keeps change on a timeout first record", () => {
  const ledger = ledgerWithKind("change", [], "Update the cart total");
  expect(addRecord(ledger, draft({ outcome: "timeout", exitCode: null })).ledger.taskKind).toBe("change");
});

test("addRecord keeps change when the failing first record is a browser record", () => {
  const ledger = ledgerWithKind("change", [], "Update the cart total");
  expect(addRecord(ledger, draft({ kind: "browser", checkId: "browser", outcome: "fail", exitCode: 1 })).ledger.taskKind).toBe("change");
});

test("addRecord keeps change for a feature objective on a failing command record", () => {
  const ledger = ledgerWithKind("change", [], "Add a pause screen");
  expect(addRecord(ledger, draft({ outcome: "fail", exitCode: 1 })).ledger.taskKind).toBe("change");
});

test("addRecord upgrades a non-feature change objective to fix on a failing command record", () => {
  const ledger = ledgerWithKind("change", [], "Update the cart total");
  expect(addRecord(ledger, draft({ outcome: "fail", exitCode: 1 })).ledger.taskKind).toBe("fix");
});

test("addRecord never downgrades an upgraded fix and leaves change alone on a passing first record", () => {
  const first = addRecord(ledgerWithKind("change"), draft({ outcome: "fail", exitCode: 1 })).ledger;
  expect(first.taskKind).toBe("fix");
  const second = addRecord(first, draft({ outcome: "pass", exitCode: 0 })).ledger;
  expect(second.taskKind).toBe("fix");
  const passing = addRecord(ledgerWithKind("change"), draft({ outcome: "pass", exitCode: 0 })).ledger;
  expect(passing.taskKind).toBe("change");
});

test("addRecord keeps change when a file was written before the first failing record", () => {
  const ledger = ledgerWithKind("change", [writtenFile]);
  expect(addRecord(ledger, draft({ outcome: "fail", exitCode: 1 })).ledger.taskKind).toBe("change");
});

test("addRecord leaves build and fix task kinds unchanged on a failing first record", () => {
  expect(addRecord(ledgerWithKind("build"), draft({ outcome: "fail", exitCode: 1 })).ledger.taskKind).toBe("build");
  expect(addRecord(ledgerWithKind("fix"), draft({ outcome: "fail", exitCode: 1 })).ledger.taskKind).toBe("fix");
});
