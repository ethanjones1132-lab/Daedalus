import { expect, test } from "bun:test";
import { createHash } from "node:crypto";
import {
  formatWorkMetrics,
  recordRunCodeCall,
  workMetrics,
  applyMakerReport,
  boundaryLabel,
  createLedger,
  ledgerProgress,
  observeFile,
  recordBlocker,
  recordCheck,
  recordFailedAttempt,
  recordRead,
  recordWrite,
  renderStateCard,
  setGaps,
  setModelNext,
  setPlan,
  setRefusal,
  setRequirements,
  setSuggestion,
} from "./work-ledger";
import type { LedgerRequirement, WorkLedger } from "./work-ledger";

function frozen<T>(value: T): T {
  if (value && typeof value === "object" && !Object.isFrozen(value)) {
    for (const child of Object.values(value as Record<string, unknown>)) frozen(child);
    Object.freeze(value);
  }
  return value;
}

function makeLedger(): WorkLedger {
  return createLedger({ workId: "work-1", sessionId: "session-1", objective: "Ship the parser", workspace: "C:/repo" });
}

function sha256(text: string): string {
  return createHash("sha256").update(text, "utf8").digest("hex");
}

function budget() {
  return { segmentsLeft: 4, segmentMsLeft: 180_000, sessionMsLeft: 720_000, attachmentsLeft: 2 };
}

const audienceCaps = [["maker", 10_000], ["selector", 6_000], ["review", 6_000]] as const;

test("creates a version 2 ledger and labels its current boundary", () => {
  const ledger = makeLedger();
  expect(ledger).toEqual({
    version: 2,
    workId: "work-1",
    sessionId: "session-1",
    objective: "Ship the parser",
    workspace: "C:/repo",
    requirements: [],
    deliverables: [],
    plan: null,
    suggestion: null,
    gaps: [],
    refusal: null,
    files: [],
    failedAttempts: [],
    checks: [],
    blockers: [],
    lastReport: null,
    nextAction: null,
    ambiguousClaims: 0,
    segment: 0,
    attachment: 1,
    round: 1,
    usage: { requests: 0, toolCalls: 0, promptTokens: null, completionTokens: null, reads: 0, rereads: 0, writes: 0, checkRuns: 0, runCodeCalls: 0 },
  });
  expect(boundaryLabel(ledger)).toBe("s1·a1·r1");
});

test("recordWrite invalidates seen ranges at the old hash", () => {
  const oldText = "function before() {}";
  const newText = "function after() {}";
  const observed = observeFile(frozen(makeLedger()), { path: "src/parser.ts", text: oldText });
  const read = recordRead(frozen(observed), {
    path: "src/parser.ts", sha256: sha256(oldText), from: 1, to: 1,
  });
  const rewritten = recordWrite(frozen(read), { path: "src/parser.ts", text: newText });

  expect(rewritten.files[0]?.seen).toEqual([]);
  expect(rewritten.files[0]?.sha256).toBe(sha256(newText));
  expect(rewritten.files[0]?.writtenHashes).toEqual([sha256(newText)]);
  expect(rewritten.files[0]?.written).toBe(true);
  expect(read.files[0]?.seen).toHaveLength(1);
});

test("an identical-content write preserves the current read", () => {
  const path = "src/parser.ts";
  const text = Array(40).fill("// parser").join("\n");
  const observed = observeFile(frozen(makeLedger()), { path, text });
  const read = recordRead(frozen(observed), { path, sha256: sha256(text), from: 1, to: 40 });
  const written = recordWrite(frozen(read), { path, text });

  expect(written.files[0]?.seen).toEqual(read.files[0]?.seen);
  expect(renderStateCard(frozen(written), { audience: "maker", budget: budget() }))
    .toContain("You last saw lines 1-40 at this version");
});

test("observeFile with a new hash and no write marks changedOutside", () => {
  const first = "function first() {}";
  const second = "function second() {}";
  const observed = observeFile(frozen(makeLedger()), { path: "src/parser.ts", text: first });
  const read = recordRead(frozen(observed), {
    path: "src/parser.ts", sha256: sha256(first), from: 1, to: 1,
  });
  const changed = observeFile(frozen(read), { path: "src/parser.ts", text: second });

  expect(changed.files[0]?.changedOutside).toBe(true);
  expect(changed.files[0]?.seen).toEqual([]);
  expect(changed.files[0]?.sha256).toBe(sha256(second));
});

test("the state card shows only reads of the current file version", () => {
  const path = "src/parser.ts";
  const textA = "// A";
  const textB = "// B";
  const textC = "// C";
  const card = (ledger: WorkLedger) => renderStateCard(frozen(ledger), { audience: "maker", budget: budget() });
  const observed = observeFile(frozen(makeLedger()), { path, text: textA });
  const readA = recordRead(frozen(observed), { path, sha256: sha256(textA), from: 1, to: 1 });
  const changed = observeFile(frozen(readA), { path, text: textB });
  expect(card(changed)).not.toContain("You last saw");

  const written = recordWrite(frozen(changed), { path, text: textC });
  expect(written.files[0]?.seen).toEqual([]);
  expect(card(written)).not.toContain("You last saw");

  const delayedReadA = recordRead(frozen(written), { path, sha256: sha256(textA), from: 1, to: 1 });
  expect(card(delayedReadA)).not.toContain("You last saw");
  const readC = recordRead(frozen(delayedReadA), { path, sha256: sha256(textC), from: 1, to: 1 });
  expect(card(readC).match(/You last saw lines 1-1 at this version/g)).toHaveLength(1);
});

test("a changed hash retains only reads that already match the new version", () => {
  const path = "src/parser.ts";
  const observed = observeFile(frozen(makeLedger()), { path, text: "// A" });
  const readA = recordRead(frozen(observed), { path, sha256: sha256("// A"), from: 1, to: 1 });
  const readB = recordRead(frozen(readA), { path, sha256: sha256("// B"), from: 1, to: 1 });
  const readC = recordRead(frozen(readB), { path, sha256: sha256("// C"), from: 1, to: 1 });

  expect(observeFile(frozen(readC), { path, text: "// B" }).files[0]?.seen.map((range) => range.sha256))
    .toEqual([sha256("// B")]);
  expect(recordWrite(frozen(readC), { path, text: "// B" }).files[0]?.seen.map((range) => range.sha256))
    .toEqual([sha256("// B")]);
});

test("counts editor lines including a final unterminated line", () => {
  let ledger = observeFile(frozen(makeLedger()), { path: "empty.txt", text: "" });
  ledger = observeFile(frozen(ledger), { path: "plain.txt", text: "first\nsecond" });
  ledger = observeFile(frozen(ledger), { path: "terminated.txt", text: "one\n" });
  ledger = observeFile(frozen(ledger), { path: "windows.txt", text: "one\r\ntwo" });

  expect(ledger.files.map(({ lines }) => lines)).toEqual([0, 2, 1, 2]);
});

test("recordFailedAttempt deduplicates by tool, path and reason and counts", () => {
  let ledger = makeLedger();
  ledger = { ...ledger, segment: 2, attachment: 3, round: 4 };
  const first = recordFailedAttempt(frozen(ledger), {
    tool: "bun", path: "src/parser.ts", reason: "permission denied",
  });
  const second = recordFailedAttempt(frozen(first), {
    tool: "bun", path: "src/parser.ts", reason: "permission denied",
  });
  const distinct = recordFailedAttempt(frozen(second), {
    tool: "bun", path: null, reason: "permission denied",
  });

  expect(distinct.failedAttempts).toEqual([
    { tool: "bun", path: "src/parser.ts", reason: "permission denied", count: 2, boundary: "s2·a3·r4" },
    { tool: "bun", path: null, reason: "permission denied", count: 1, boundary: "s2·a3·r4" },
  ]);
  expect(first.failedAttempts[0]?.count).toBe(1);
});

test("applyMakerReport merges by deliverable id and never reopens a done item from a later partial report", () => {
  const initial = frozen({
    ...makeLedger(),
    deliverables: [
      { id: "D1", text: "existing completed item", status: "done" as const },
      { id: "D2", text: "still open", status: "open" as const },
    ],
  });
  const updated = applyMakerReport(frozen(initial), "Open D1: partial rework noted\nDone D2: tests are green\nOpen D3: document the API");

  expect(updated.deliverables).toEqual([
    { id: "D1", text: "partial rework noted", status: "done" },
    { id: "D2", text: "tests are green", status: "done" },
    { id: "D3", text: "document the API", status: "open" },
  ]);
  expect(initial.deliverables[0]?.text).toBe("existing completed item");
});

test("applyMakerReport with quickFixes ignores a 'none' Open line", () => {
  const report = "Open D6: none — no requested behavior remains unimplemented";
  const updated = applyMakerReport(frozen(makeLedger()), report, { quickFixes: true });
  expect(updated.deliverables).toEqual([]);
  expect(updated.lastReport).toBe(report);
  expect(applyMakerReport(frozen(makeLedger()), report).deliverables).toEqual([
    { id: "D6", text: "none — no requested behavior remains unimplemented", status: "open" },
  ]);
});

test("ledgerProgress recognizes a new written hash, a verified requirement and a new pass", () => {
  const beforeWrite = frozen(observeFile(frozen(makeLedger()), { path: "src/a.ts", text: "const a = 1;" }));
  const afterWrite = frozen(recordWrite(beforeWrite, { path: "src/a.ts", text: "const a = 2;" }));
  expect(ledgerProgress(beforeWrite, afterWrite).progressed).toBe(true);

  const requirement: LedgerRequirement = { id: "R1", text: "a is correct", state: "open", evidence: null };
  const beforeRequirement = frozen(setRequirements(frozen(makeLedger()), frozen([requirement])));
  const afterRequirement = frozen(setRequirements(beforeRequirement, frozen([{ ...requirement, state: "verified", evidence: "check passed" }])));
  expect(ledgerProgress(beforeRequirement, afterRequirement).progressed).toBe(true);

  const beforeCheck = frozen(recordCheck(frozen(makeLedger()), {
    id: "R1", outcome: "fail", excerpt: "old failure", fingerprint: "a",
  }));
  const afterCheck = frozen(recordCheck(beforeCheck, {
    id: "R1", outcome: "pass", excerpt: "", fingerprint: "b",
  }));
  expect(ledgerProgress(beforeCheck, afterCheck).progressed).toBe(true);
});

test("ledgerProgress is false for reads only, a rewrite back to an earlier hash and an unchanged failing check", () => {
  const textA = "const a = 1;";
  const textB = "const a = 2;";
  const observed = observeFile(frozen(makeLedger()), { path: "src/a.ts", text: textA });
  const readOnly = recordRead(frozen(observed), { path: "src/a.ts", sha256: sha256(textA), from: 1, to: 1 });
  expect(ledgerProgress(frozen(observed), frozen(readOnly))).toEqual({ progressed: false, reasons: [] });

  const wroteA = recordWrite(frozen(observed), { path: "src/a.ts", text: textA });
  const wroteB = recordWrite(frozen(wroteA), { path: "src/a.ts", text: textB });
  const rewroteA = recordWrite(frozen(wroteB), { path: "src/a.ts", text: textA });
  expect(rewroteA.files[0]?.writtenHashes).toEqual([sha256(textA), sha256(textB)]);
  expect(ledgerProgress(frozen(wroteB), frozen(rewroteA))).toEqual({ progressed: false, reasons: [] });

  const failing = recordCheck(frozen(makeLedger()), {
    id: "R1", outcome: "fail", excerpt: "still failing", fingerprint: "a",
  });
  const sameFailure = recordCheck(frozen(failing), {
    id: "R1", outcome: "fail", excerpt: "still failing", fingerprint: "b",
  });
  expect(ledgerProgress(frozen(failing), frozen(sameFailure))).toEqual({ progressed: false, reasons: [] });
});

test("renderStateCard maker audience matches the golden card", () => {
  let ledger = makeLedger();
  ledger = { ...ledger, segment: 2, attachment: 1, round: 3 };
  ledger = setRequirements(frozen(ledger), frozen([
    { id: "R1", text: "The parser accepts valid input", state: "verified", evidence: "unit suite" },
    { id: "R2", text: "The parser rejects invalid input", state: "open", evidence: "pending" },
    { id: "R3", text: "Errors include a useful message", state: "unverified", evidence: null },
  ]));
  const oldText = "function parse() {}";
  const currentText = "function parse() { return true; }";
  ledger = observeFile(frozen(ledger), { path: "src/parse.ts", text: oldText });
  ledger = recordRead(frozen(ledger), { path: "src/parse.ts", sha256: sha256(oldText), from: 1, to: 1 });
  ledger = observeFile(frozen(ledger), { path: "src/parse.ts", text: currentText });
  ledger = recordRead(frozen(ledger), { path: "src/parse.ts", sha256: sha256(currentText), from: 1, to: 1 });
  ledger = recordFailedAttempt(frozen(ledger), { tool: "bun", path: "src/parse.ts", reason: "typecheck failed" });
  ledger = recordCheck(frozen(ledger), { id: "R2", outcome: "fail", excerpt: "type mismatch", fingerprint: "fp-2" });
  ledger = recordBlocker(frozen(ledger), { kind: "approval_denied", detail: "Needs approval" });
  ledger = applyMakerReport(frozen(ledger), "typecheck still needs repair");
  ledger = setModelNext(frozen(ledger), "Fix the type mismatch");

  const card = renderStateCard(frozen(ledger), { audience: "maker", budget: budget() });
  expect(card).toBe(`Objective: Ship the parser
Requirements:
  R1 The parser accepts valid input . PASS (unit suite)
  R2 The parser rejects invalid input . FAIL (type mismatch)
  R3 Errors include a useful message . UNVERIFIED
Files you have worked on (current version):
  src/parse.ts  1 lines  faa1171e  outline: function parse L1-1
    You last saw lines 1-1 at this version (s2·a1·r3).
    Changed outside this run since you read it.
Tried and failed: bun src/parse.ts (typecheck failed, 1x)
Checks: R2 fail type mismatch
Blocked by: approval_denied: Needs approval
Last report (yours, s2·a1·r3): "typecheck still needs repair"
Next (yours): Fix the type mismatch
Budget: segment 2 · 4 segments left · 3 min left in segment · 12 min left in session · 2 attachments left`);
});

test("renderStateCard uses singular grammar for one remaining segment", () => {
  const card = renderStateCard(makeLedger(), {
    audience: "selector",
    budget: { ...budget(), segmentsLeft: 1 },
  });
  expect(card).toContain("1 segment left");
});

test("renderStateCard stays under cap for 500 files and long reports", () => {
  let ledger = makeLedger();
  ledger = setRequirements(frozen(ledger), frozen([
    { id: "R-open", text: "Keep this unresolved requirement visible", state: "blocked", evidence: "approval pending" },
  ]));
  ledger = applyMakerReport(frozen(ledger), "report ".repeat(220));
  ledger = setModelNext(frozen(ledger), "Keep the newest next step visible");
  for (let index = 0; index < 10; index += 1) {
    ledger = recordCheck(frozen(ledger), { id: `green-${index}`, outcome: "pass", excerpt: "ok", fingerprint: `g-${index}` });
  }
  ledger = recordCheck(frozen(ledger), { id: "latest-check", outcome: "fail", excerpt: "LATEST FAILURE", fingerprint: "bad" });
  for (let index = 0; index < 18; index += 1) {
    ledger = recordFailedAttempt(frozen(ledger), { tool: `tool-${index}`, path: `old/${index}.ts`, reason: `old reason ${index}` });
  }
  ledger = recordFailedAttempt(frozen(ledger), { tool: "last-tool", path: "src/latest.ts", reason: "LATEST FAILED ATTEMPT" });
  for (let index = 0; index < 500; index += 1) {
    ledger = observeFile(frozen(ledger), {
      path: `src/${String(index).padStart(4, "0")}-${"component".repeat(3)}.txt`,
      text: `file ${index}`,
    });
  }
  ledger = observeFile(frozen(ledger), { path: "src/anchor.ts", text: "function anchor() {}" });
  ledger = recordRead(frozen(ledger), { path: "src/anchor.ts", sha256: sha256("function anchor() {}"), from: 1, to: 1 });
  const immutable = frozen(ledger);
  const options = { budget: { segmentsLeft: 0, segmentMsLeft: 59_000, sessionMsLeft: 0, attachmentsLeft: 0 } };

  const maker = renderStateCard(immutable, { ...options, audience: "maker" });
  const selector = renderStateCard(immutable, { ...options, audience: "selector" });
  const review = renderStateCard(immutable, { ...options, audience: "review" });
  expect(maker.length).toBeLessThanOrEqual(10_000);
  expect(selector.length).toBeLessThanOrEqual(6_000);
  expect(review.length).toBeLessThanOrEqual(6_000);
  for (const card of [maker, selector, review]) {
    expect(card).toContain("R-open Keep this unresolved requirement visible . BLOCKED (approval pending)");
    expect(card).toContain("LATEST FAILURE");
    expect(card).toContain("LATEST FAILED ATTEMPT");
    expect(card).toContain("Next (yours): Keep the newest next step visible");
    expect(card).toContain("Budget: segment 1 · 0 segments left · 0 min left in segment · 0 min left in session · 0 attachments left");
    expect(card).toMatch(/\n  and \d+ more\n/);
    expect(card).not.toContain("old reason");
  }
  expect(maker).toContain("collapsed");
  expect(maker).toContain("green-9 pass ok");
  expect(maker).not.toContain("green-0");
  expect(maker).not.toContain("outline:");
  expect(selector).not.toContain("outline:");
  expect(selector).not.toContain("You last saw");
  expect(review).not.toContain("outline:");
  expect(review).not.toContain("You last saw");
  expect(selector.split("\n").filter((line) => line.includes("src/anchor.ts"))).toHaveLength(1);
});

test("renderStateCard labels model text as the model's", () => {
  let ledger = applyMakerReport(frozen(makeLedger()), "Done D1: created the API");
  ledger = setModelNext(frozen(ledger), "Run the focused checks");
  const card = renderStateCard(frozen(ledger), { audience: "review", budget: budget() });

  expect(card).toContain("Last report (yours, s1·a1·r1): \"Done D1: created the API\"");
  expect(card).toContain("Next (yours): Run the focused checks");
});

test("the card lists reported done and open deliverables after requirements", () => {
  let ledger = setRequirements(frozen(makeLedger()), [
    { id: "R1", text: "Prove parsing", state: "open", evidence: null },
  ]);
  ledger = applyMakerReport(frozen(ledger), "Done D1: parser implemented\nOpen D2: exercise invalid input");

  for (const [audience] of audienceCaps) {
    const card = renderStateCard(frozen(ledger), { audience, budget: budget() });
    expect(card).toMatch(/R1 Prove parsing \. UNVERIFIED\nDeliverables:[^\n]*\n  Done D1: parser implemented\n  Open D2: exercise invalid input/);
  }
});

test("the card shows why completion was refused", () => {
  const ledger = frozen(setRefusal(frozen(makeLedger()), "The unit suite did not pass."));
  for (const [audience] of audienceCaps) {
    expect(renderStateCard(ledger, { audience, budget: budget() }))
      .toContain("Refused completion: The unit suite did not pass.");
  }
});

test("the card lists the workspace coverage gaps", () => {
  const ledger = frozen(setGaps(frozen(makeLedger()), ["src/app.ts", "no typecheck script"]));
  for (const [audience] of audienceCaps) {
    expect(renderStateCard(ledger, { audience, budget: budget() }))
      .toContain("Coverage gap: src/app.ts; no typecheck script");
  }
});

test("the card labels and bounds the plan", () => {
  const ledger = frozen(setPlan(frozen(makeLedger()), "Inspect the parser. " + "P".repeat(2_000)));
  for (const [audience] of audienceCaps) {
    const plan = renderStateCard(ledger, { audience, budget: budget() }).split("\n").find((line) => line.startsWith("Plan (yours):"));
    expect(plan).toStartWith("Plan (yours): Inspect the parser.");
    expect(plan!.length).toBeLessThanOrEqual(1_500);
    expect(plan).toEndWith("…");
  }
});

test("only the selector card shows the suggested next harness", () => {
  const ledger = frozen(setSuggestion(frozen(makeLedger()), { id: "retry", why: "repair the failing parser" }));
  for (const [audience] of audienceCaps) {
    const card = renderStateCard(ledger, { audience, budget: budget() });
    if (audience === "selector") expect(card).toContain("Suggested next (yours): retry — repair the failing parser");
    else expect(card).not.toContain("Suggested next");
  }
});

test("truncation protects open deliverables, the refusal and the latest failure excerpt", () => {
  let ledger = setRequirements(frozen(makeLedger()), Array.from({ length: 12 }, (_, index) => ({
    id: `R${index + 1}`, text: "R".repeat(1_000), state: "open", evidence: null,
  })));
  ledger = applyMakerReport(frozen(ledger), [
    "Done D1: a completed change",
    ...Array.from({ length: 14 }, (_, index) => `Open D${index + 2}: pending ${index + 1} ${"D".repeat(360)}`),
  ].join("\n"));
  const diagnostic = "Expected a closing bracket. " + "X".repeat(156) + " diagnostic end";
  ledger = recordCheck(frozen(ledger), { id: "parser", outcome: "fail", excerpt: diagnostic, fingerprint: null });
  ledger = setRefusal(frozen(ledger), "Parsing must be verified first.");

  for (const [audience, cap] of audienceCaps) {
    const card = renderStateCard(frozen(ledger), { audience, budget: budget() });
    expect(card.length).toBeLessThanOrEqual(cap);
    expect(card).toContain("[state card truncated]");
    expect(card.match(/^  Open D\d+: /gm)).toHaveLength(12);
    expect(card).toContain("…and 2 more open deliverables (D14, D15)");
    expect(card).toContain("Refused completion: Parsing must be verified first.");
    expect(card).toContain(`Checks: parser fail ${diagnostic}`);
  }
});

test("the maker drops optional handoff sections before dropping untouched outlines", () => {
  let ledger = observeFile(frozen(makeLedger()), { path: "src/parser.ts", text: "function parse() {}" });
  ledger = { ...ledger, plan: "P".repeat(1_500), gaps: ["G".repeat(10_000)] };

  const card = renderStateCard(frozen(ledger), { audience: "maker", budget: budget() });

  expect(card).not.toContain("Coverage gap:");
  expect(card).not.toContain("Plan (yours):");
  expect(card).toContain("outline: function parse");
});

test("renderStateCard bounds unresolved requirements, blockers and the escaped report", () => {
  let ledger = setRequirements(frozen(makeLedger()), Array.from({ length: 60 }, (_, index) => ({
    id: `R${index + 1}`, text: "R".repeat(200), state: "open", evidence: null,
  })));
  for (let index = 1; index <= 20; index += 1) {
    ledger = recordBlocker(frozen(ledger), { kind: "tool_unavailable", detail: `blocker-${index}` });
  }
  ledger = applyMakerReport(frozen(ledger), '"'.repeat(5_000));
  ledger = setModelNext(frozen(ledger), "Fix the latest failure");
  ledger = recordCheck(frozen(ledger), { id: "latest", outcome: "fail", excerpt: "latest failure", fingerprint: null });

  for (const [audience, cap] of audienceCaps) {
    const card = renderStateCard(frozen(ledger), { audience, budget: budget() });
    const lines = card.split("\n");
    expect(card.length).toBeLessThanOrEqual(cap);
    expect(lines.at(-1)?.startsWith("Budget:")).toBe(true);
    expect(lines.filter((line) => /^  R\d+ /.test(line))).toHaveLength(12);
    const overflow = lines.find((line) => line.includes("more open requirements"));
    expect(overflow?.trim()).toMatch(/^…and 48 more open requirements \(R13, R14, .*\)$/);
    expect(overflow!.length).toBeLessThanOrEqual(200);
    expect(lines.filter((line) => line.includes("tool_unavailable: blocker-")).map((line) => line.split("blocker-")[1]))
      .toEqual(["16", "17", "18", "19", "20"]);
    const report = lines.find((line) => line.startsWith("Last report"))!.split(': "')[1]!.slice(0, -1);
    expect(report.length).toBeLessThanOrEqual(800);
    expect(report).toEndWith("…");
    expect(card).toContain("Next (yours): Fix the latest failure");
    expect(card).toContain("Checks: latest fail latest failure");
  }
});

test("renderStateCard hard truncation preserves the open summary, failure, next step and final budget", () => {
  let ledger = setRequirements(frozen(makeLedger()), Array.from({ length: 13 }, (_, index) => ({
    id: `R${index + 1}`, text: "R".repeat(1_000), state: "unverified", evidence: null,
  })));
  ledger = recordCheck(frozen(ledger), { id: "latest", outcome: "fail", excerpt: "latest failure", fingerprint: null });
  ledger = setModelNext(frozen(ledger), "Fix the latest failure");

  for (const [audience, cap] of audienceCaps) {
    const card = renderStateCard(frozen(ledger), { audience, budget: budget() });
    const lines = card.split("\n");
    expect(card.length).toBeLessThanOrEqual(cap);
    expect(lines.at(-2)).toBe("[state card truncated]");
    expect(lines.at(-1)?.startsWith("Budget:")).toBe(true);
    expect(card).toContain("…and 1 more open requirements (R13)");
    expect(card).toContain("Next (yours): Fix the latest failure");
    expect(card).toContain("Checks: latest fail latest failure");
  }
});

test("renderStateCard caps objective, report, evidence and failure excerpts", () => {
  let ledger = { ...makeLedger(), objective: "O".repeat(700) };
  ledger = setRequirements(frozen(ledger), frozen([{ id: "R1", text: "Check this", state: "verified", evidence: "E".repeat(200) }]));
  ledger = recordCheck(frozen(ledger), { id: "R2", outcome: "fail", excerpt: "F".repeat(250), fingerprint: "fp" });
  ledger = applyMakerReport(frozen(ledger), "R".repeat(900));
  const card = renderStateCard(frozen(ledger), { audience: "maker", budget: budget() });

  expect(card).toContain(`Objective: ${"O".repeat(599)}…`);
  expect(card).toContain(`PASS (${"E".repeat(159)}…)`);
  expect(card).toContain(`R2 fail ${"F".repeat(199)}…`);
  expect(card).toContain(`Last report (yours, s1·a1·r1): "${"R".repeat(799)}…"`);
});

test("rereads count only same-hash overlapping ranges read again at a different boundary", () => {
  let ledger = makeLedger();
  ledger = recordRead(ledger, { path: "game.js", sha256: "h1", from: 1, to: 80 });
  // Same round, same range: a conversation-local repeat, not a cross-boundary reread.
  ledger = recordRead(ledger, { path: "game.js", sha256: "h1", from: 1, to: 80 });
  expect(workMetrics(ledger)).toMatchObject({ reads: 2, rereads: 0 });
  ledger = { ...ledger, round: ledger.round + 1 };
  ledger = recordRead(ledger, { path: "game.js", sha256: "h1", from: 60, to: 120 }); // overlaps 1-80
  ledger = recordRead(ledger, { path: "game.js", sha256: "h1", from: 200, to: 260 }); // no overlap
  ledger = recordRead(ledger, { path: "game.js", sha256: "h2", from: 1, to: 80 }); // different hash
  ledger = recordRead(ledger, { path: "other.js", sha256: "h1", from: 1, to: 80 }); // different path
  expect(workMetrics(ledger)).toMatchObject({ reads: 6, rereads: 1 });
});

test("writes count only hash-changing writes, and checks and run_code calls are counted", () => {
  let ledger = makeLedger();
  ledger = recordWrite(ledger, { path: "a.txt", text: "one" });
  ledger = recordWrite(ledger, { path: "a.txt", text: "one" }); // identical content
  ledger = recordWrite(ledger, { path: "a.txt", text: "two" });
  ledger = recordCheck(ledger, { id: "browser_entry", outcome: "pass", excerpt: "", fingerprint: null });
  ledger = recordCheck(ledger, { id: "browser_interaction", outcome: "fail", excerpt: "x", fingerprint: null });
  ledger = recordRunCodeCall(recordRunCodeCall(ledger));
  ledger = { ...ledger, usage: { ...ledger.usage, requests: 3, toolCalls: 7 } };
  expect(workMetrics(ledger)).toEqual({ reads: 0, rereads: 0, writes: 2, checkRuns: 2, runCodeCalls: 2, toolCallsPerRequest: 2.33 });
  expect(formatWorkMetrics(workMetrics(ledger))).toBe("Metrics: reads 0 (rereads 0) · writes 2 · checks 2 · run_code 2 · tools/request 2.33");
});

test("ledgers saved before the counters existed read them as zero", () => {
  const ledger = makeLedger();
  const legacy = { ...ledger, usage: { requests: 0, toolCalls: 0, promptTokens: null, completionTokens: null } };
  expect(workMetrics(legacy)).toEqual({ reads: 0, rereads: 0, writes: 0, checkRuns: 0, runCodeCalls: 0, toolCallsPerRequest: 0 });
  expect(workMetrics(recordRead(legacy, { path: "a", sha256: "h", from: 1, to: 2 })).reads).toBe(1);
});
