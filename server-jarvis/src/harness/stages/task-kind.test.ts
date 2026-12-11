import { expect, test } from "bun:test";
import { createLedger, type LedgerFile, type WorkLedger } from "../work-ledger";
import { classifyTaskKind, upgradedTaskKind } from "./task-kind";
import type { ExperimentRecord } from "./types";

function classify(input: {
  message: string;
  fileCount: number;
  readOnly?: boolean;
  audit?: boolean;
  question?: boolean;
  seededFailingCheck?: boolean;
}) {
  return classifyTaskKind({
    message: input.message,
    fileCount: input.fileCount,
    readOnly: input.readOnly ?? false,
    audit: input.audit ?? false,
    question: input.question ?? false,
    seededFailingCheck: input.seededFailingCheck ?? false,
  });
}

function baseLedger(): WorkLedger {
  return createLedger({ workId: "work-1", sessionId: "session-1", objective: "Ship the parser", workspace: "C:/repo" });
}

function record(overrides: Partial<ExperimentRecord> = {}): ExperimentRecord {
  return {
    id: "record-1",
    kind: "command",
    checkId: "check-1",
    label: "check-1",
    contentHash: "h1",
    outcome: "fail",
    exitCode: 1,
    durationMs: 10,
    errors: [],
    errorsOmitted: 0,
    tail: "",
    boundary: "s1·a1·r1",
    criterionIds: [],
    ...overrides,
  };
}

function file(overrides: Partial<LedgerFile> = {}): LedgerFile {
  return {
    path: "index.html",
    lines: 0,
    sha256: "h1",
    outline: [],
    seen: [],
    written: false,
    changedOutside: false,
    writtenHashes: [],
    ...overrides,
  };
}

test("an empty workspace asking for a new game is a build", () => {
  expect(classify({ message: "Build a browser game called Night Shift", fileCount: 0 })).toBe("build");
});

test("a build request that mentions a defect word is still a build in an empty workspace", () => {
  expect(classify({ message: "Build a game and make sure nothing is broken", fileCount: 0 })).toBe("build");
});

test("a request naming a bug in an existing workspace is a fix", () => {
  expect(classify({ message: "Repair the known scoring bug", fileCount: 3 })).toBe("fix");
});

test("a seeded failing check makes a fix", () => {
  expect(classify({ message: "Make the tests pass", fileCount: 2, seededFailingCheck: true })).toBe("fix");
});

test("anything else on an existing workspace is a change", () => {
  expect(classify({ message: "Add a pause screen", fileCount: 4 })).toBe("change");
});

test("read-only and audit requests are review, questions are answer", () => {
  expect(classify({ message: "Inspect the parser", fileCount: 2, readOnly: true, question: false })).toBe("review");
  expect(classify({ message: "Audit the parser", fileCount: 2, audit: true })).toBe("review");
  expect(classify({ message: "Inspect the parser", fileCount: 2, readOnly: true, question: true })).toBe("answer");
});

test("errors in plural is not a defect word", () => {
  expect(classify({ message: "Show clear errors when input is bad", fileCount: 2 })).toBe("change");
});

test("upgrade: change becomes fix when the first record fails before any write", () => {
  const ledger: WorkLedger = { ...baseLedger(), taskKind: "change", records: [record({ outcome: "fail" })], files: [file()] };

  expect(upgradedTaskKind(ledger)).toBe("fix");
});

test("upgrade never fires after a write, or from build or fix", () => {
  const failing = [record({ outcome: "fail" })];
  const written: WorkLedger = {
    ...baseLedger(), taskKind: "change", records: failing, files: [file({ written: true })],
  };
  const build: WorkLedger = { ...baseLedger(), taskKind: "build", records: failing, files: [file()] };
  const fix: WorkLedger = { ...baseLedger(), taskKind: "fix", records: failing, files: [file()] };

  expect(upgradedTaskKind(written)).toBeUndefined();
  expect(upgradedTaskKind(build)).toBeUndefined();
  expect(upgradedTaskKind(fix)).toBeUndefined();
});
