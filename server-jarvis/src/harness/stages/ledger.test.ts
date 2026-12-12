import { expect, test } from "bun:test";
import { mkdirSync, mkdtempSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { loadLedger, saveLedger } from "../selector-checkpoints";
import { cloneLedger, createLedger, recordRead, type WorkLedger } from "../work-ledger";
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
import type {
  AcceptExample,
  CallExample,
  CliExample,
  Criterion,
  DecisionEntry,
  ExperimentRecord,
  FactSheet,
  JudgedVerdict,
  PlanStep,
  RecordDraft,
} from "./types";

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

test("facts, steps and extras survive a ledger clone and a checkpoint save and load", () => {
  const dir = mkdtempSync(join(tmpdir(), "jarvis-stage-front-fields-"));
  const dbPath = join(dir, "state.db");
  const facts: FactSheet = {
    contentHash: "hash-1",
    files: [{ path: "src/a.ts", bytes: 42, sha8: "abcd1234", outline: ["export const a = 1"] }],
    filesOmitted: 2,
    toolchain: [
      { tool: "bun", available: true, version: "1.3.12" },
      { tool: "cargo", available: false, version: null },
    ],
    commandChecks: [{ commandId: "test", runnable: true, reason: null }],
  };
  const steps: PlanStep[] = [{
    id: "S1",
    intent: "Create the parser entry point",
    files: ["src/a.ts"],
    prediction: "src/a.ts exists and exports the parser",
    observation: "command:test",
  }];
  const extras = ["Add usage docs"];
  const ledger: WorkLedger = { ...baseLedger(), version: 3, engine: "stage", facts, steps, extras };

  const clone = cloneLedger(ledger);
  expect(clone.facts).toEqual(facts);
  expect(clone.steps).toEqual(steps);
  expect(clone.extras).toEqual(extras);

  saveLedger(ledger, dbPath);
  const loaded = loadLedger(ledger.workId, dbPath);
  expect(loaded?.facts).toEqual(facts);
  expect(loaded?.steps).toEqual(steps);
  expect(loaded?.extras).toEqual(extras);

  clone.steps![0]!.files.push("src/mutated.ts");
  expect(ledger.steps![0]!.files).toEqual(["src/a.ts"]);
  expect(steps[0]!.files).toEqual(["src/a.ts"]);
});

test("a version-2 ledger loads with the new fields undefined", () => {
  const dir = mkdtempSync(join(tmpdir(), "jarvis-stage-front-v2-"));
  const dbPath = join(dir, "state.db");
  const legacy = baseLedger();
  expect(legacy.version).toBe(2);
  saveLedger(legacy, dbPath);
  const loaded = loadLedger(legacy.workId, dbPath);
  expect(loaded?.version).toBe(2);
  expect(loaded?.facts).toBeUndefined();
  expect(loaded?.steps).toBeUndefined();
  expect(loaded?.extras).toBeUndefined();
});

test("tier, examples, verdicts, plannedFiles, greenAtStart, sizeHint and entry survive clone and checkpoint round trip", () => {
  const dir = mkdtempSync(join(tmpdir(), "jarvis-stage-front-fields-"));
  const dbPath = join(dir, "state.db");
  const cliExample: CliExample = {
    id: "ex-cli",
    kind: "cli",
    runtime: "bun",
    entry: "src/cli.ts",
    args: ["--check"],
    stdin: "",
    exit: "zero",
    stdoutHas: ["ok"],
    stderrHas: [],
  };
  const callExample: CallExample = {
    id: "ex-call",
    kind: "call",
    runtime: "bun",
    module: "src/mod.ts",
    exportName: "parse",
    argsJson: "[]",
    outcome: "throws",
    valueJson: "null",
    messageHas: "bad input",
  };
  const examples: AcceptExample[] = [cliExample, callExample];
  const verdicts: JudgedVerdict[] = [{
    criterionId: "c1",
    verdict: "yes",
    file: "src/mod.ts",
    line: 12,
    quote: "returns the parsed value",
    verified: true,
    contentHash: "h1",
  }];
  const plannedFiles: WorkLedger["plannedFiles"] = [
    { path: "src/cli.ts", role: "entry" },
    { path: "src/mod.test.ts", role: "test" },
  ];
  const greenAtStart = ["check-1"];
  const expectedCli = { ...cliExample, args: [...cliExample.args] };
  const ledger: WorkLedger = {
    ...baseLedger(),
    version: 3,
    engine: "stage",
    tier: "S",
    examples,
    verdicts,
    plannedFiles,
    greenAtStart,
    sizeHint: "minimal",
    entry: { runtime: "bun", path: "src/cli.ts" },
  };

  const clone = cloneLedger(ledger);
  expect(clone.tier).toBe("S");
  expect(clone.examples).toEqual(examples);
  expect(clone.verdicts).toEqual(verdicts);
  expect(clone.plannedFiles).toEqual(plannedFiles);
  expect(clone.greenAtStart).toEqual(greenAtStart);
  expect(clone.sizeHint).toBe("minimal");
  expect(clone.entry).toEqual({ runtime: "bun", path: "src/cli.ts" });

  saveLedger(ledger, dbPath);
  const loaded = loadLedger(ledger.workId, dbPath);
  expect(loaded?.tier).toBe("S");
  expect(loaded?.examples).toEqual(examples);
  expect(loaded?.verdicts).toEqual(verdicts);
  expect(loaded?.plannedFiles).toEqual(plannedFiles);
  expect(loaded?.greenAtStart).toEqual(greenAtStart);
  expect(loaded?.sizeHint).toBe("minimal");
  expect(loaded?.entry).toEqual({ runtime: "bun", path: "src/cli.ts" });

  const mutated = clone.examples![0]!;
  if (mutated.kind === "cli") mutated.args.push("--mutated");
  expect(cliExample).toEqual(expectedCli);
  expect(ledger.examples![0]).toEqual(expectedCli);
  expect(examples[0]).toEqual(expectedCli);
});

test("a ledger without the new fields loads with them undefined", () => {
  const dir = mkdtempSync(join(tmpdir(), "jarvis-stage-front-absent-"));
  const dbPath = join(dir, "state.db");
  const legacy = baseLedger();
  saveLedger(legacy, dbPath);
  const loaded = loadLedger(legacy.workId, dbPath);
  expect(loaded?.tier).toBeUndefined();
  expect(loaded?.examples).toBeUndefined();
  expect(loaded?.verdicts).toBeUndefined();
  expect(loaded?.plannedFiles).toBeUndefined();
  expect(loaded?.greenAtStart).toBeUndefined();
  expect(loaded?.sizeHint).toBeUndefined();
  expect(loaded?.entry).toBeUndefined();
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
