import { afterEach, expect, test } from "bun:test";
import { mkdirSync, mkdtempSync, rmSync, symlinkSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { dirname, join } from "node:path";
import type { WorkLedger } from "../work-ledger";
import { criterionStatus } from "./ledger";
import {
  buildReviewVerdictPrompt,
  parseReviewReply,
  REVIEW_MAX_TOKENS,
  reviewWorstCaseTokens,
  REVIEW_SCHEMA,
  collectReviewFiles,
  readReviewFile,
  verifyVerdicts,
  type ReviewDefectDraft,
  type ReviewVerdictDraft,
} from "./review-verdicts";
import { worstCaseTokens } from "./schema-size";
import type { Criterion, ExperimentRecord } from "./types";

const roots: string[] = [];

/** Every file fixture is generated under a fresh temporary directory. */
function workspace(files: Record<string, string> = {}): string {
  const temp = mkdtempSync(join(tmpdir(), "jarvis-review-verdicts-"));
  roots.push(temp);
  for (const [relative, contents] of Object.entries(files)) {
    const target = join(temp, relative);
    mkdirSync(dirname(target), { recursive: true });
    writeFileSync(target, contents);
  }
  return temp;
}

afterEach(() => {
  while (roots.length > 0) {
    const root = roots.pop();
    if (root) rmSync(root, { recursive: true, force: true });
  }
});

function criterion(id: string, overrides: Partial<Criterion> = {}): Criterion {
  return {
    id,
    text: `Does ${id} hold?`,
    method: { kind: "judged_at_review" },
    source: "frame",
    ...overrides,
  };
}

function ledgerWith(criteria: Criterion[], records: ExperimentRecord[] = []): WorkLedger {
  return {
    version: 3,
    workId: "w1",
    sessionId: "s1",
    objective: "review the work",
    workspace: "",
    requirements: [],
    deliverables: [],
    files: [],
    failedAttempts: [],
    checks: [],
    blockers: [],
    ambiguousClaims: 0,
    segment: 0,
    attachment: 0,
    round: 0,
    usage: { requests: 0, toolCalls: 0, promptTokens: null, completionTokens: null },
    tier: "S",
    criteria,
    records,
  };
}

function passingRecord(criterionId: string, hash: string): ExperimentRecord {
  return {
    id: "X1",
    kind: "command",
    checkId: "c1",
    label: "c1",
    contentHash: hash,
    outcome: "pass",
    exitCode: 0,
    durationMs: 1,
    errors: [],
    errorsOmitted: 0,
    tail: "",
    boundary: "b1",
    criterionIds: [criterionId],
  };
}

function reply(
  verdicts: ReviewVerdictDraft[] = [],
  defects: ReviewDefectDraft[] = [],
): string {
  return JSON.stringify({ verdicts, defects });
}

test("REVIEW_SCHEMA worst case fits 1600 tokens", () => {
  expect(REVIEW_MAX_TOKENS).toBe(1600);
  const bound = worstCaseTokens(REVIEW_SCHEMA);
  expect(bound).toBeGreaterThan(900);
  expect(bound).toBeLessThanOrEqual(REVIEW_MAX_TOKENS);
  expect(reviewWorstCaseTokens()).toBe(bound);
});

test("the strict parser refuses a bad shape, a bad enum, overlong text and a truncated reply", () => {
  const good = { verdicts: [{ id: "F1", verdict: "yes", file: "src/a.ts", line: 2, quote: "beta" }], defects: [] };
  expect(parseReviewReply(JSON.stringify(good))).toEqual(good);
  expect(parseReviewReply(good)).toEqual(good);

  expect(parseReviewReply({ ...good, extra: 1 })).toBeUndefined();
  expect(parseReviewReply({ ...good, verdicts: [{ ...good.verdicts[0]!, verdict: "maybe" }] })).toBeUndefined();
  expect(parseReviewReply({ ...good, verdicts: [{ ...good.verdicts[0]!, quote: "x".repeat(121) }] })).toBeUndefined();
  expect(parseReviewReply({ ...good, defects: [{ file: "a.ts", line: 1, text: "x", note: "y" }] })).toBeUndefined();
  expect(parseReviewReply('{"verdicts":[')).toBeUndefined();
  expect(parseReviewReply('{"verdicts":[],"defects":[{"file":"a.ts","line":1}')).toBeUndefined();
});

test("integer line ranges are enforced locally even though the shared parser ignores minimum and maximum", () => {
  const base = { verdicts: [{ id: "F1", verdict: "no", file: "a.ts", line: 2, quote: "x" }], defects: [] };
  for (const line of [0, -1, 100_001, 1.5, Number.NaN]) {
    expect(parseReviewReply({ ...base, verdicts: [{ ...base.verdicts[0]!, line }] })).toBeUndefined();
  }
  expect(parseReviewReply({ ...base, verdicts: [{ ...base.verdicts[0]!, line: 100_000 }] })).toBeDefined();
  for (const line of [0, 100_001]) {
    expect(parseReviewReply({ ...base, defects: [{ file: "a.ts", line, text: "x" }] })).toBeUndefined();
  }

  const root = workspace({ "a.ts": "alpha\nbeta\ngamma\n" });
  const result = verifyVerdicts({
    raw: { verdicts: [{ id: "F1", verdict: "no", file: "a.ts", line: 0, quote: "beta" }], defects: [] },
    ledger: ledgerWith([criterion("F1")]),
    root,
    currentHash: "h1",
  });
  expect(result.verdicts).toEqual([]);
});

test("the prompt numbers lines, keeps changed files first and stays under 14000 characters", () => {
  const { system, user } = buildReviewVerdictPrompt({
    card: "Q1 · Does it work?\nQ2 · Is the title right?",
    files: [
      { path: "src/first.ts", text: "first line\nsecond line\n" },
      { path: "src/second.ts", text: "other line\n" },
    ],
  });
  expect(system).toContain("fresh reviewer");
  expect(system).toContain("every question");
  expect(system).toContain('"unclear"');
  expect(user).toContain("Q1 · Does it work?");
  expect(user).toContain("1| first line");
  expect(user).toContain("2| second line");
  expect(user.indexOf("src/first.ts")).toBeLessThan(user.indexOf("src/second.ts"));
  expect(user.length).toBeLessThanOrEqual(14_000);
  expect(user).not.toContain("[outline only");
});

test("files that do not fit show only their outline and the prompt stays under 14000 characters", () => {
  const huge = Array.from({ length: 600 }, (_, index) => `const value_${index} = "${"x".repeat(180)}";`).join("\n");
  const { user } = buildReviewVerdictPrompt({
    card: "Q1 · Answer from the files.",
    files: [
      { path: "huge.ts", text: huge },
      { path: "small.ts", text: "export const ready = true;\n" },
    ],
  });
  expect(user.length).toBeLessThanOrEqual(14_000);
  expect(user).toContain("--- huge.ts --- [outline only");
  expect(user).toContain("1| export const ready = true;");
  expect(user).not.toContain("const value_0 =");
});

test("secret-looking files never enter the prompt", () => {
  const { user } = buildReviewVerdictPrompt({
    card: "Q1 · Answer.",
    files: [
      { path: ".env.local", text: "API_KEY=do-not-leak" },
      { path: "config/api.token.txt", text: "TOKEN_VALUE=do-not-leak" },
      { path: "src/app.ts", text: "const ok = true;\n" },
    ],
  });
  expect(user).not.toContain("do-not-leak");
  expect(user).not.toContain(".env.local");
  expect(user).not.toContain("api.token.txt");
  expect(user).toContain("1| const ok = true;");
});

test("a quote that is not at the cited line is unverified, even when it is in the file", () => {
  const root = workspace({ "src/app.ts": Array.from({ length: 10 }, (_, i) => `line ${i + 1}`).join("\n") });
  const ledger = ledgerWith([criterion("F1")]);
  const result = verifyVerdicts({
    raw: reply([{ id: "F1", verdict: "no", file: "src/app.ts", line: 2, quote: "line 9" }]),
    ledger,
    root,
    currentHash: "h1",
  });
  expect(result.verdicts).toHaveLength(1);
  expect(result.verdicts[0]).toEqual({
    criterionId: "F1",
    verdict: "no",
    file: "src/app.ts",
    line: 2,
    quote: "line 9",
    verified: false,
    contentHash: "h1",
  });

  const near = verifyVerdicts({
    raw: reply([{ id: "F1", verdict: "no", file: "src/app.ts", line: 2, quote: "line  5" }]),
    ledger,
    root,
    currentHash: "h1",
  });
  expect(near.verdicts[0]?.verified).toBe(true);
  const outside = verifyVerdicts({
    raw: reply([{ id: "F1", verdict: "no", file: "src/app.ts", line: 2, quote: "line 6" }]),
    ledger,
    root,
    currentHash: "h1",
  });
  expect(outside.verdicts[0]?.verified).toBe(false);
});

test("a blank quote is unverified", () => {
  const root = workspace({ "a.ts": "alpha\nbeta\ngamma\n" });
  for (const quote of ["   ", "...", "…", "\n\t"]) {
    const result = verifyVerdicts({
      raw: reply([{ id: "F1", verdict: "yes", file: "a.ts", line: 2, quote }]),
      ledger: ledgerWith([criterion("F1")]),
      root,
      currentHash: "h1",
    });
    expect(result.verdicts[0]?.verified).toBe(false);
  }
});

test("a verdict for an unknown or already-settled id is ignored and a contested id is eligible", () => {
  const root = workspace({ "a.ts": "alpha\nbeta\ngamma\n" });
  const judged = criterion("F1");
  const passed = criterion("F2", { source: "derived", method: { kind: "command", commandId: "c1" } });
  const contested = criterion("F3", {
    source: "derived",
    method: { kind: "example", exampleId: "E1" },
    contested: "example looks wrong",
  });
  const ledger = ledgerWith([judged, passed, contested], [passingRecord("F2", "h1")]);
  const result = verifyVerdicts({
    raw: reply([
      { id: "Z9", verdict: "no", file: "a.ts", line: 1, quote: "alpha" },
      { id: "F2", verdict: "no", file: "a.ts", line: 1, quote: "alpha" },
      { id: "F3", verdict: "yes", file: "a.ts", line: 2, quote: "beta" },
    ]),
    ledger,
    root,
    currentHash: "h1",
  });
  expect(result.verdicts.map((verdict) => verdict.criterionId)).toEqual(["F3"]);
  expect(result.verdicts[0]?.verified).toBe(true);
});

test("a verified yes passes the criterion only at the current hash", () => {
  const root = workspace({ "a.ts": "alpha\nbeta\ngamma\n" });
  const judged = criterion("F1");
  const ledger = ledgerWith([judged]);
  const result = verifyVerdicts({
    raw: reply([{ id: "F1", verdict: "yes", file: "a.ts", line: 2, quote: "beta" }]),
    ledger,
    root,
    currentHash: "h1",
  });
  expect(result.verdicts[0]?.verified).toBe(true);
  const withVerdict: WorkLedger = { ...ledger, verdicts: result.verdicts };
  expect(criterionStatus(withVerdict, judged, "h1").status).toBe("passed");
  expect(criterionStatus(withVerdict, judged, "h0").status).toBe("not_judged");
});

test("defects use text as the cited text under the same near-line check", () => {
  const root = workspace({ "a.ts": Array.from({ length: 10 }, (_, i) => `line ${i + 1}`).join("\n") });
  const result = verifyVerdicts({
    raw: reply([], [
      { file: "a.ts", line: 2, text: "line 5" },
      { file: "a.ts", line: 2, text: "line 9" },
      { file: "a.ts", line: 2, text: "   " },
    ]),
    ledger: ledgerWith([]),
    root,
    currentHash: "h1",
  });
  expect(result.defects.map((defect) => defect.verified)).toEqual([true, false, false]);
  expect(result.defects[0]).toEqual({ file: "a.ts", line: 2, text: "line 5", verified: true });
});

test("citations refuse secret-looking paths, resolved secret segments and escapes from the root", () => {
  const root = workspace({
    ".env.local": "API_KEY=secretvalue\n",
    "visible.txt": "nothing secret here\n",
    "hidden-secret/payload.txt": "RESOLVED_SECRET_PAYLOAD\n",
  });
  const outside = mkdtempSync(join(tmpdir(), "jarvis-review-outside-"));
  roots.push(outside);
  writeFileSync(join(outside, "outside.txt"), "OUTSIDE_TEXT\n");
  const linkType = process.platform === "win32" ? "junction" : "dir";
  symlinkSync(join(root, "hidden-secret"), join(root, "alias"), linkType);
  symlinkSync(outside, join(root, "outside-link"), linkType);

  const ledger = ledgerWith([criterion("F1"), criterion("F2"), criterion("F3")]);
  const result = verifyVerdicts({
    raw: reply([
      { id: "F1", verdict: "no", file: ".env.local", line: 1, quote: "API_KEY=secretvalue" },
      { id: "F2", verdict: "no", file: "alias/payload.txt", line: 1, quote: "RESOLVED_SECRET_PAYLOAD" },
      { id: "F3", verdict: "no", file: "outside-link/outside.txt", line: 1, quote: "OUTSIDE_TEXT" },
    ], []),
    ledger,
    root,
    currentHash: "h1",
  });
  expect(result.verdicts.map((verdict) => verdict.verified)).toEqual([false, false, false]);

  const benign = verifyVerdicts({
    raw: reply([{ id: "F1", verdict: "yes", file: "visible.txt", line: 1, quote: "nothing   secret here" }]),
    ledger,
    root,
    currentHash: "h1",
  });
  expect(benign.verdicts[0]?.verified).toBe(true);

  const segment = verifyVerdicts({
    raw: reply([{
      id: "F4", verdict: "no", file: "config/secrets/app.ts", line: 1, quote: "SEGMENT_SECRET",
    }]),
    ledger: ledgerWith([criterion("F4")]),
    root,
    currentHash: "h1",
  });
  expect(segment.verdicts[0]?.verified).toBe(false);
});

test("a cited line past EOF is not verified even when the window touches the last line", () => {
  const root = workspace({ "a.ts": "line 1\nline 2\nline 3\nline 4\nline 5\n" });
  const ledger = ledgerWith([criterion("F1"), criterion("F2")]);
  const result = verifyVerdicts({
    raw: reply([
      { id: "F1", verdict: "no", file: "a.ts", line: 6, quote: "line 5" },
      { id: "F2", verdict: "yes", file: "a.ts", line: 5, quote: "line 5" },
    ]),
    ledger,
    root,
    currentHash: "h1",
  });
  expect(result.verdicts.map((verdict) => [verdict.criterionId, verdict.verified])).toEqual([
    ["F1", false],
    ["F2", true],
  ]);
});

test("prompt construction filters secret-looking apparent path segments", () => {
  const { user } = buildReviewVerdictPrompt({
    card: "Q1 · Answer.",
    files: [
      { path: "config/secrets/app.ts", text: "SEGMENT_SECRET_SHOULD_NOT_APPEAR\n" },
      { path: ".env-backup/settings/app.ts", text: "DOTENV_SEGMENT_SHOULD_NOT_APPEAR\n" },
      { path: "src/app.ts", text: "const ok = true;\n" },
    ],
  });
  expect(user).not.toContain("SEGMENT_SECRET_SHOULD_NOT_APPEAR");
  expect(user).not.toContain("DOTENV_SEGMENT_SHOULD_NOT_APPEAR");
  expect(user).not.toContain("config/secrets/app.ts");
  expect(user).not.toContain(".env-backup");
  expect(user).toContain("1| const ok = true;");
});

test("readReviewFile is a bounded, contained, secret-filtered read for later Selector integration", () => {
  const lines = Array.from({ length: 100 }, (_, index) => `L${index} - ${"x".repeat(20)}`);
  const root = workspace({
    "big.txt": `${lines.join("\n")}\n`,
    "config/secrets/app.ts": "SEGMENT_SECRET\n",
    ".env.local": "API_KEY=secretvalue\n",
    "folder/inside.txt": "inside\n",
  });
  const outside = mkdtempSync(join(tmpdir(), "jarvis-review-outside-"));
  roots.push(outside);
  writeFileSync(join(outside, "outside.txt"), "OUTSIDE_TEXT\n");
  symlinkSync(outside, join(root, "outside-link"), process.platform === "win32" ? "junction" : "dir");

  const small = readReviewFile(root, "folder/inside.txt");
  expect(small?.path).toBe("folder/inside.txt");
  expect(small?.realPath).toContain("inside.txt");
  expect(small?.text).toBe("inside\n");
  expect(small?.truncated).toBe(false);

  const bounded = readReviewFile(root, "big.txt", { maxBytes: 60 });
  expect(bounded?.truncated).toBe(true);
  expect(bounded?.text).toContain("L0 - ");
  expect(bounded?.text).toContain("L1 - ");
  expect(bounded?.text).not.toContain("L2 - ");
  expect(bounded?.text.split("\n")).toEqual([lines[0], lines[1]]);

  expect(readReviewFile(root, "config/secrets/app.ts")).toBeUndefined();
  expect(readReviewFile(root, ".env.local")).toBeUndefined();
  expect(readReviewFile(root, "outside-link/outside.txt")).toBeUndefined();
  expect(readReviewFile(root, "folder")).toBeUndefined();
});

test("conflicting duplicate answers for one criterion are not stored", () => {
  const root = workspace({ "a.ts": "alpha\nbeta\ngamma\n" });
  const first = criterion("F1");
  const second = criterion("F2");
  const ledger = ledgerWith([first, second]);
  const result = verifyVerdicts({
    raw: reply([
      { id: "F1", verdict: "yes", file: "a.ts", line: 1, quote: "alpha" },
      { id: "F1", verdict: "no", file: "a.ts", line: 1, quote: "alpha" },
      { id: "F2", verdict: "yes", file: "a.ts", line: 2, quote: "beta" },
    ]),
    ledger,
    root,
    currentHash: "h1",
  });
  // Chosen rule: a self-contradicting reply gives no evidence for that id, so
  // neither duplicate can settle the criterion at the current hash.
  expect(result.verdicts.map((verdict) => verdict.criterionId)).toEqual(["F2"]);
  const withVerdict: WorkLedger = { ...ledger, verdicts: result.verdicts };
  expect(criterionStatus(withVerdict, first, "h1").status).toBe("not_judged");
  expect(criterionStatus(withVerdict, second, "h1").status).toBe("passed");
});

test("collectReviewFiles counts real UTF-8 bytes and clips each read to the remaining budget", () => {
  const root = workspace({
    "a.txt": Array.from({ length: 20 }, () => `${"é".repeat(10)}\n`).join(""),
    "b.txt": `${"x".repeat(60)}\n`,
  });
  const files = collectReviewFiles(root, ["a.txt", "b.txt"], { maxBytes: 250, perFileBytes: 32_000 });
  expect(files).toHaveLength(2);
  // 11 whole lines fit in 250 bytes; the partial 12th line (and the trailing
  // newline of the 11th) are dropped, leaving 230 bytes of complete content.
  expect(Buffer.byteLength(files[0]!.text, "utf8")).toBe(230);
  expect(files[0]!.truncated).toBe(true);
  // Only the 20 remaining bytes could be read for the second file.
  expect(Buffer.byteLength(files[1]!.text, "utf8")).toBeLessThanOrEqual(20);
  expect(files[1]!.truncated).toBe(true);
  expect(files.reduce((sum, file) => sum + Buffer.byteLength(file.text, "utf8"), 0)).toBeLessThanOrEqual(250);
});
