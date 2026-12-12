import { expect, test } from "bun:test";
import { createLedger, type LedgerFile, type WorkLedger } from "../work-ledger";
import { classifyTaskKind, isFeatureRequest, meaningfulFileCount, upgradedTaskKind } from "./task-kind";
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

function baseLedger(objective = "Ship the parser"): WorkLedger {
  return createLedger({ workId: "work-1", sessionId: "session-1", objective, workspace: "C:/repo" });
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
  expect(classify({ message: "Get the tests passing", fileCount: 2, seededFailingCheck: true })).toBe("fix");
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

test("requests describing something actually broken are fixes", () => {
  const messages = [
    "Fix the failing test in the parser",
    "The app crashes when I click save",
    "There is a bug in the cart total",
    "I get an error when saving the form",
    "It throws an error on empty input",
    "The build is broken",
    "Fix the wrong total on the invoice",
  ];
  for (const message of messages) {
    expect(classify({ message, fileCount: 3 })).toBe("fix");
  }
});

test("feature requests are changes even when they name errors or bugs", () => {
  const messages = [
    "Add error handling to the upload form",
    "Make the error messages clearer",
    "Add a bug report form",
    "Show an error page for 404s",
    "Please add a pause screen",
    "Can you implement dark mode",
    "Update the cart total to include tax",
  ];
  for (const message of messages) {
    expect(classify({ message, fileCount: 3 })).toBe("change");
  }
});

test("a feature opener that also says fix is a fix", () => {
  expect(classify({ message: "Add error handling and fix the upload crash", fileCount: 3 })).toBe("fix");
});

test("a feature opener overrides a seeded failing check, a non-opener does not", () => {
  expect(classify({ message: "Add tax to the cart total", fileCount: 3, seededFailingCheck: true })).toBe("change");
  expect(classify({ message: "Make the tests pass", fileCount: 2, seededFailingCheck: true })).toBe("fix");
  expect(classify({ message: "Update the report layout", fileCount: 3, seededFailingCheck: true })).toBe("fix");
});

test("an empty workspace build mentioning errors is still a build", () => {
  expect(classify({ message: "Build a snake game with error handling", fileCount: 0 })).toBe("build");
});

test("feature requests are recognised after politeness and as whole words", () => {
  expect(isFeatureRequest("Please add a pause screen")).toBe(true);
  expect(isFeatureRequest("Can you implement dark mode")).toBe(true);
  expect(isFeatureRequest("Let's add a pause screen")).toBe(true);
  expect(isFeatureRequest("Wire up the cart")).toBe(true);
  expect(isFeatureRequest("Address the error handling")).toBe(false);
  expect(isFeatureRequest("Update the cart total to include tax")).toBe(false);
});

test("meaningfulFileCount ignores scaffold files", () => {
  expect(meaningfulFileCount([".gitignore", "README.md"])).toBe(0);
  expect(meaningfulFileCount(["src/app.ts", "README.md"])).toBe(1);
  expect(meaningfulFileCount([".github/ci.yml", "LICENSE", "notes.txt"])).toBe(1);
  expect(meaningfulFileCount(["docs/readme.rst"])).toBe(0);
  expect(meaningfulFileCount([])).toBe(0);
});

test("upgrade: change becomes fix when the first record fails before any write", () => {
  const ledger: WorkLedger = { ...baseLedger(), taskKind: "change", records: [record({ outcome: "fail" })], files: [file()] };

  expect(upgradedTaskKind(ledger)).toBe("fix");
});

test("upgrade: timeout, error, browser and feature objectives stay change", () => {
  const timeout: WorkLedger = { ...baseLedger(), taskKind: "change", records: [record({ outcome: "timeout" })], files: [file()] };
  const error: WorkLedger = { ...baseLedger(), taskKind: "change", records: [record({ outcome: "error" })], files: [file()] };
  const browser: WorkLedger = { ...baseLedger(), taskKind: "change", records: [record({ kind: "browser", outcome: "fail" })], files: [file()] };
  const feature: WorkLedger = {
    ...baseLedger("Add a pause screen"), taskKind: "change", records: [record({ outcome: "fail" })], files: [file()],
  };
  const update: WorkLedger = {
    ...baseLedger("Update the cart total"), taskKind: "change", records: [record({ outcome: "fail" })], files: [file()],
  };

  expect(upgradedTaskKind(timeout)).toBeUndefined();
  expect(upgradedTaskKind(error)).toBeUndefined();
  expect(upgradedTaskKind(browser)).toBeUndefined();
  expect(upgradedTaskKind(feature)).toBeUndefined();
  expect(upgradedTaskKind(update)).toBe("fix");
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

test("defect reports that open with a verb the feature list used to catch are fixes", () => {
  for (const message of ["Build fails when I run it", "Show me why the export crashes", "Let me know why login crashes", "error: undefined is not a function when I click", "I'm getting a 500 error", "I get an error when saving the form"]) {
    expect(classify({ message, fileCount: 3 })).toBe("fix");
  }
});

test("feature requests that mention errors are changes", () => {
  for (const message of ["Handle errors when input is bad", "Update the form to show errors when input is bad", "Add a toast that shows an error message", "Update the API to return an error object for bad input", "Throw an error if the name is empty", "Show an error page for 404s"]) {
    expect(classify({ message, fileCount: 3 })).toBe("change");
  }
});

test("error-behaviour requests with an object-taking opener are changes", () => {
  const messages = [
    "Return an error when the user is not found",
    "Show an error message when the password is wrong",
    "Validate the email so wrong addresses are rejected",
    "Display a toast when the upload fails",
    "Handle the case where the request fails",
    "Throw an error when the config is missing",
    "Log the error and continue when parsing fails",
  ];
  for (const message of messages) {
    expect(classify({ message, fileCount: 3 })).toBe("change");
  }
});

test("plain defect reports are fixes", () => {
  const messages = [
    "Tests fail on Windows",
    "Login doesn't work",
    "The export is not working",
    "I can't log in",
    "The pagination is off by one",
    "The tests failed after the merge",
    "It errors out on empty input",
    "Show me why it crashes",
    "Handle the crash on save and fix the null check",
  ];
  for (const message of messages) {
    expect(classify({ message, fileCount: 3 })).toBe("fix");
  }
});

test("isFeatureRequest: build needs an object, odd spacing and apostrophes are handled", () => {
  expect(isFeatureRequest("Build a settings page")).toBe(true);
  expect(isFeatureRequest("Build fails when I run it")).toBe(false);
  expect(isFeatureRequest("Can  you   add a pause screen")).toBe(true);
  expect(isFeatureRequest("I\u2018d like you to add a menu")).toBe(true);
  expect(isFeatureRequest("")).toBe(false);
});
