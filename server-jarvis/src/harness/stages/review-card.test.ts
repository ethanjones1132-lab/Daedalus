import { expect, test } from "bun:test";
import { createLedger, type LedgerFile, type WorkLedger } from "../work-ledger";
import { addRecord, criterionStatus, toStageLedger } from "./ledger";
import { renderStageReviewCard, requirementState } from "./review-card";
import type { Criterion, RecordDraft } from "./types";

const HASH = "3fa1c9d27b4e5f6081927364a5b6c7d8e9f0011223344556677889900aabbccd";
const QUESTION = "Is this expected result what the request asks for?";

function baseLedger(): WorkLedger {
  return createLedger({ workId: "work-1", sessionId: "session-1", objective: "Ship the parser", workspace: "C:/repo" });
}

function draft(overrides: Partial<RecordDraft> = {}): RecordDraft {
  return {
    kind: "command",
    checkId: "check-1",
    label: "parser suite",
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

function writtenFile(path: string, label: string): LedgerFile {
  return {
    path,
    lines: 40,
    sha256: HASH,
    outline: [{ label, from: 1, to: 12 }],
    seen: [],
    written: true,
    changedOutside: false,
    writtenHashes: [],
  };
}

function stagedLedger(): WorkLedger {
  const criteria: Criterion[] = [
    { id: "F1", text: "parser round-trips a nested document", method: { kind: "command", commandId: "check-1" }, source: "derived" },
    { id: "F2", text: "style guide respected", method: { kind: "judged_at_review" }, source: "frame" },
    {
      id: "F3", text: "cli exits zero on empty input", method: { kind: "example", exampleId: "ex-1" },
      source: "frame", contested: "the captured output was empty",
    },
    { id: "F4", text: "a.txt is untouched", method: { kind: "unchanged", path: "a.txt", sha256: null }, source: "derived" },
  ];
  let ledger = toStageLedger(baseLedger(), { criteria, commands: [] });
  ledger = { ...ledger, tier: "S", sizeHint: "minimal" };
  ledger = addRecord(ledger, draft()).ledger;
  return ledger;
}

test("the review card lists every criterion with status and the judged questions", () => {
  const card = renderStageReviewCard({ ledger: stagedLedger(), currentHash: HASH, request: "Fix the parser" });
  const sections = [
    "Request:",
    "Limits:",
    "Criteria (id · method · status · evidence):",
    "Questions for you (answer each):",
    "Changed files:",
    "Latest records:",
  ];
  let previous = -1;
  for (const section of sections) {
    const at = card.indexOf(section);
    expect(at).toBeGreaterThan(previous);
    previous = at;
  }
  expect(card).toContain("Request:\nFix the parser");
  expect(card).toContain("- do not change a.txt");
  expect(card).toContain("- keep the change minimal: only what the request needs, no extra guards, comments or refactors");
  expect(card).toContain(`- F1 · command:check-1 · passed · parser round-trips a nested document · X1 \`parser suite\` (content ${HASH.slice(0, 8)})`);
  expect(card).toContain("- F2 · judged_at_review · not_judged · style guide respected · no run on the current files");
  expect(card).toContain("- F3 · example:ex-1 · contested · cli exits zero on empty input · no run on the current files");
  expect(card).toContain("- F4 · unchanged:a.txt · failed · a.txt is untouched · no run on the current files");
  expect(card).toContain("style guide respected");
  expect(card).toContain("cli exits zero on empty input");
  expect(card).toContain("- X1 pass · parser suite · criteria: F1");
});

test("a contested criterion shows the disputed reason and asks whether the result matches the request", () => {
  const card = renderStageReviewCard({ ledger: stagedLedger(), currentHash: HASH, request: "Fix the parser" });
  const question = card.split("\n").find((line) => line.includes("F3") && line.includes(QUESTION));
  expect(question).toBeDefined();
  expect(question).toContain("the captured output was empty");
  expect(question).toContain("cli exits zero on empty input");
  expect(question!.indexOf("the captured output was empty")).toBeLessThan(question!.indexOf(QUESTION));
});

test("an unjudged criterion carries its own question, not the contest prompt", () => {
  const card = renderStageReviewCard({ ledger: stagedLedger(), currentHash: HASH, request: "Fix the parser" });
  const line = card.split("\n").find((row) => row.includes("— not judged on the current files"));
  expect(line).toBeDefined();
  expect(line).toContain("- F2");
  expect(line).toContain("style guide respected");
  expect(line).not.toContain(QUESTION);
  expect(line).not.toContain("disputed");
});

test("the card stays within maxChars and keeps the questions section", () => {
  let ledger = stagedLedger();
  const files = ["src/a.ts", "src/b.ts", "src/c.ts", "src/d.ts"].map((path, index) =>
    writtenFile(path, `export function visible${index}() {}`));
  files.push(writtenFile("src/last.ts", "TAIL_OUTLINE_MARKER should be trimmed first"));
  ledger = { ...ledger, files };
  for (let index = 0; index < 12; index += 1) {
    ledger = addRecord(ledger, draft({ checkId: `unused-${index}`, label: `record ${index}` })).ledger;
  }

  const cap = 700;
  const card = renderStageReviewCard({ ledger, currentHash: HASH, request: "Fix the parser", maxChars: cap });
  expect(card.length).toBeLessThanOrEqual(cap);
  expect(card).toContain("Questions for you (answer each):");
  expect(card).toContain("style guide respected");
  expect(card).toContain("disputed:");
  expect(card).toContain("- F2");
  expect(card).toContain("- F3");
  expect(card).not.toContain("TAIL_OUTLINE_MARKER");
  const changedAt = card.indexOf("Changed files:");
  expect(changedAt === -1 || card.indexOf("Questions for you (answer each):") < changedAt).toBe(true);
});

test("secret-looking file paths never contribute their contents to the review prompt", () => {
  const ledger: WorkLedger = {
    ...stagedLedger(),
    files: [
      writtenFile("src/app.ts", "export function app() {}"),
      writtenFile("config/.env.local", "API_KEY=abc123secret"),
      writtenFile("secrets/token.txt", "TOKEN=deadbeef"),
      writtenFile("certs/server.pem", "PRIVATE KEY MARKER"),
      writtenFile("id_rsa.key", "KEY MATERIAL MARKER"),
      writtenFile("secrets/nested/app.ts", "NESTED_SECRET_MARKER"),
    ],
  };
  const card = renderStageReviewCard({ ledger, currentHash: HASH, request: "Fix the parser" });
  expect(card).toContain("export function app()");
  expect(card).not.toContain("API_KEY=abc123secret");
  expect(card).not.toContain("TOKEN=deadbeef");
  expect(card).not.toContain("PRIVATE KEY MARKER");
  expect(card).not.toContain("KEY MATERIAL MARKER");
  expect(card).not.toContain(".env.local");
  expect(card).not.toContain("token.txt");
  expect(card).not.toContain("server.pem");
  expect(card).not.toContain("id_rsa.key");
  expect(card).not.toContain("NESTED_SECRET_MARKER");
  expect(card).not.toContain("secrets/nested/app.ts");
});

test("requirementState separates a verdict from a disputed, unjudged or successful-but-unjudged item", () => {
  expect(requirementState("passed", false)).toBe("verified");
  expect(requirementState("failed", false)).toBe("blocked");
  for (const status of ["judged_at_review", "not_judged", "contested", "open", undefined] as const) {
    expect(requirementState(status, false)).toBe("open");
  }
  expect(requirementState("passed", true)).toBe("open");
  expect(requirementState("failed", true)).toBe("open");
  // A successful session does not verify a criterion nobody judged (R2: only
  // tiered ledgers take the new rule; without a tier today's expression stays).
  expect(requirementState("judged_at_review", false, { tier: "S", succeeded: true })).toBe("open");
  expect(requirementState("contested", false, { tier: "S", succeeded: true })).toBe("open");
  expect(requirementState("judged_at_review", false, { succeeded: true })).toBe("verified");
});

function stressLedger(): WorkLedger {
  const criteria: Criterion[] = [];
  for (let index = 1; index <= 5; index += 1) {
    criteria.push({
      id: `J${index}`,
      text: `criterion ${index} ${"long description ".repeat(8)} JUDGED_TEXT_${index}`,
      method: { kind: "judged_at_review" },
      source: "frame",
    });
  }
  criteria.push({
    id: "C1",
    text: `command criterion ${"verbose text ".repeat(8)} COMMAND_TEXT`,
    method: { kind: "command", commandId: "check-1" },
    source: "derived",
  });
  let ledger = toStageLedger(baseLedger(), { criteria, commands: [] });
  ledger = { ...ledger, tier: "S" };
  ledger = addRecord(ledger, draft({ label: `record label ${"verbose ".repeat(20)} RECORD_TAIL` })).ledger;
  return { ...ledger, files: [writtenFile("src/app.ts", `outline ${"word ".repeat(30)} OUTLINE_TAIL`)] };
}

function sectionOrder(card: string, sections: readonly string[]): void {
  const present = sections.map((section) => ({ section, at: card.indexOf(section) })).filter((item) => item.at >= 0);
  for (let index = 1; index < present.length; index += 1) {
    expect(present[index - 1]!.at).toBeLessThan(present[index]!.at);
  }
}

const ALL_SECTIONS = [
  "Request:",
  "Limits:",
  "Criteria (id · method · status · evidence):",
  "Questions for you (answer each):",
  "Changed files:",
  "Latest records:",
] as const;

test("a long request and long questions still leave every question ID inside a reasonable cap", () => {
  const request = `Fix the parser ${"very long request detail ".repeat(18)} REQUEST_TAIL`;
  const cap = 1_200;
  const card = renderStageReviewCard({ ledger: stressLedger(), currentHash: HASH, request, maxChars: cap });
  expect(card.length).toBeLessThanOrEqual(cap);
  expect(card).toContain("Questions for you (answer each):");
  for (let index = 1; index <= 5; index += 1) expect(card).toContain(`- J${index}`);
  expect(card).toContain("- C1 · command:check-1 · passed");
  expect(card).not.toContain("REQUEST_TAIL");
  sectionOrder(card, ALL_SECTIONS);
});

test("at a tiny cap the questions header and targets outlive long request and evidence", () => {
  const request = `Fix ${"long request ".repeat(30)} REQUEST_TAIL`;
  const cap = 110;
  const card = renderStageReviewCard({ ledger: stressLedger(), currentHash: HASH, request, maxChars: cap });
  expect(card.length).toBeLessThanOrEqual(cap);
  expect(card).toContain("Questions for you (answer each):");
  for (let index = 1; index <= 5; index += 1) expect(card).toContain(`- J${index}`);
  expect(card).not.toContain("REQUEST_TAIL");
  expect(card).not.toContain("RECORD_TAIL");
  expect(card).not.toContain("OUTLINE_TAIL");
  sectionOrder(card, ALL_SECTIONS);
});

test("a verified yes verdict is verified while an unresolved judged criterion stays open", () => {
  const criteria: Criterion[] = [
    { id: "J1", text: "verified behaviour", method: { kind: "judged_at_review" }, source: "frame" },
    { id: "J2", text: "unresolved behaviour", method: { kind: "judged_at_review" }, source: "frame" },
  ];
  let ledger: WorkLedger = { ...toStageLedger(baseLedger(), { criteria, commands: [] }), tier: "S" };
  ledger = { ...ledger, verdicts: [{
    criterionId: "J1", verdict: "yes", file: "src/a.ts", line: 1, quote: "ok", verified: true, contentHash: HASH,
  }] };
  const verified = criterionStatus(ledger, criteria[0]!, HASH).status;
  const unresolved = criterionStatus(ledger, criteria[1]!, HASH).status;
  expect(verified).toBe("passed");
  expect(unresolved).toBe("not_judged");
  expect(requirementState(verified, false, { tier: "S", succeeded: true })).toBe("verified");
  expect(requirementState(unresolved, false, { tier: "S", succeeded: true })).toBe("open");
  const card = renderStageReviewCard({ ledger, currentHash: HASH, request: "Fix the parser" });
  expect(card).toContain(`- J1 · judged_at_review · passed · verified behaviour · content ${HASH.slice(0, 8)}`);
  expect(card).toContain("- J2 · judged_at_review · not_judged · unresolved behaviour · no run on the current files");
});

test("a non-finite maxChars falls back to the 6,000 default", () => {
  let ledger = stagedLedger();
  for (let index = 0; index < 30; index += 1) {
    ledger = addRecord(ledger, draft({ checkId: `unused-${index}`, label: `record ${index}` })).ledger;
  }
  const card = renderStageReviewCard({ ledger, currentHash: HASH, request: "Fix the parser", maxChars: Number.NaN });
  expect(card.length).toBeLessThanOrEqual(6_000);
  expect(card).toContain("Questions for you (answer each):");
});
