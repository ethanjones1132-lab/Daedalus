import type { WorkLedger } from "../work-ledger";
import { criterionStatus, openCriteria } from "./ledger";
import type { Criterion, ExperimentRecord, JudgedVerdict, StageDecision } from "./types";

export interface StageReportInput {
  ledger: WorkLedger;
  currentHash: string;
  outcome: "done" | "partial" | "stopped";
  cause: string | null;
  decision: StageDecision | null;
  changedFiles: string[];
  reviewFlags: string[];
}

/** Matches a blanket success sentence; only active while some criterion is still open. */
const BLANKET_SUCCESS = /\b(all|every(thing)?)\b[^.]*\b(pass(es|ing)?|work(s|ing)?|done|complete)\b|\bfully (works?|working|complete)\b/i;

function oneLine(value: string): string {
  return value.replace(/[\r\n\t]+/g, " ").replace(/\s+/g, " ").trim();
}

function escapeRegExp(value: string): string {
  return value.replace(/[.*+?^${}()|[\]\\]/g, "\\$&");
}

function hash8(contentHash: string): string {
  return contentHash.slice(0, 8);
}

function splitSentences(text: string): string[] {
  return text.split(/(?<=[.!?])\s+/).map((sentence) => sentence.trim()).filter((sentence) => sentence.length > 0);
}

/** Newest verdict the app verified against the current files, mirroring `criterionStatus`. */
function newestVerifiedVerdict(ledger: WorkLedger, criterionId: string, currentHash: string): JudgedVerdict | undefined {
  return [...(ledger.verdicts ?? [])].reverse()
    .find((candidate) => candidate.criterionId === criterionId && candidate.contentHash === currentHash && candidate.verified);
}

/** First located error of a record, as `file:line`. */
function errorLocation(record: ExperimentRecord): string | null {
  const located = record.errors.find((error) => error.file !== null && error.line !== null);
  return located ? `${located.file}:${located.line}` : null;
}

/**
 * The app writes the report from the ledger's records; the model only contributes the
 * summary (filtered) and how-to-use. Any summary sentence claiming more than the
 * records show is dropped.
 */
export function filterSummaryClaims(summary: string, ledger: WorkLedger, currentHash: string): { kept: string; dropped: string[] } {
  const open = openCriteria(ledger, currentHash);
  const blockedIds = new Set(open.map((criterion) => criterion.id));
  const tiered = ledger.tier !== undefined;
  if (tiered) {
    // `openCriteria` excludes unjudged/disputed items, but a summary must not
    // claim them by name or in blanket terms either (R2: tiered ledgers only).
    for (const criterion of ledger.criteria ?? []) {
      const { status } = criterionStatus(ledger, criterion, currentHash);
      if (status === "not_judged" || status === "contested") blockedIds.add(criterion.id);
    }
  }
  const blanketBlocked = tiered ? blockedIds.size > 0 : open.length > 0;
  const blockedMatchers = [...blockedIds].map((id) => new RegExp(`\\b${escapeRegExp(id)}\\b`));
  const kept: string[] = [];
  const dropped: string[] = [];
  for (const sentence of splitSentences(oneLine(summary))) {
    const namesBlockedId = blockedMatchers.some((matcher) => matcher.test(sentence));
    if (namesBlockedId || (blanketBlocked && BLANKET_SUCCESS.test(sentence))) dropped.push(sentence);
    else kept.push(sentence);
  }
  return { kept: kept.join(" "), dropped };
}

function criterionLine(ledger: WorkLedger, criterion: Criterion, currentHash: string): string {
  const { status, record } = criterionStatus(ledger, criterion, currentHash);
  if (ledger.tier !== undefined) {
    // Tiered specifics only; everything else falls through to the common
    // passed/open lines below, so the two paths cannot drift (R2).
    if (criterion.contested !== undefined) {
      const verdict = newestVerifiedVerdict(ledger, criterion.id, currentHash);
      // A verified `no` upholds the contest: still disputed, never judged no.
      // Anything but a verified current `yes` leaves the contest in place.
      if (verdict?.verdict !== "yes") {
        return `- ${criterion.id} disputed — ${oneLine(criterion.contested) || "disputed"}`;
      }
    }
    if (status === "not_judged") return `- ${criterion.id} not judged — ${oneLine(criterion.text)}`;
    if (status === "contested") {
      return `- ${criterion.id} disputed — ${oneLine(criterion.contested ?? "disputed") || "disputed"}`;
    }
    if (criterion.method.kind === "judged_at_review") {
      const verdict = newestVerifiedVerdict(ledger, criterion.id, currentHash);
      if (verdict && (verdict.verdict === "yes" || verdict.verdict === "no")) {
        return `- ${criterion.id} judged ${verdict.verdict} — ${oneLine(verdict.file)}:${verdict.line}`;
      }
      return `- ${criterion.id} not judged — ${oneLine(criterion.text)}`;
    }
    if (criterion.method.kind === "unchanged" && status === "passed" && criterion.method.sha256 !== null) {
      return `- ${criterion.id} unchanged — ${oneLine(criterion.method.path)} (content ${hash8(criterion.method.sha256)})`;
    }
  }
  if (status === "passed") {
    const detail = record
      ? `${record.id} \`${record.label}\` (content ${hash8(record.contentHash)})`
      : `(content ${hash8(currentHash)})`;
    return `- ${criterion.id} passed — ${detail}`;
  }
  if (status === "judged_at_review") return `- ${criterion.id} judged at review — ${oneLine(criterion.text)}`;
  if (status === "not_judged" || status === "contested") return `- ${criterion.id} open — no run on the current files`;
  const run = record
    ? `${record.id} ${record.outcome}${errorLocation(record) ? ` at ${errorLocation(record)}` : ""}`
    : "no run on the current files";
  return `- ${criterion.id} open — ${run}`;
}

function outcomeLine(outcome: StageReportInput["outcome"], cause: string): string {
  return outcome === "done" || cause === "" ? `Outcome: ${outcome}` : `Outcome: ${outcome} — ${cause}`;
}

export function renderStageReport(input: StageReportInput): string {
  const { ledger, currentHash, outcome, decision } = input;
  const cause = input.cause === null ? "" : oneLine(input.cause);
  const lines: string[] = [];
  if (decision !== null) {
    const summary = filterSummaryClaims(decision.summary, ledger, currentHash).kept;
    if (summary) lines.push(summary);
  }
  lines.push(outcomeLine(outcome, cause));
  const howToUse = decision === null ? "" : oneLine(decision.howToUse);
  if (howToUse) lines.push(`How to use: ${howToUse}`);
  const criteria = ledger.criteria ?? [];
  if (criteria.length > 0) {
    lines.push("Criteria:");
    for (const criterion of criteria) lines.push(criterionLine(ledger, criterion, currentHash));
  }
  if (input.reviewFlags.length > 0) {
    lines.push(`Review flags: ${input.reviewFlags.map(oneLine).filter(Boolean).join("; ")}`);
  }
  if (input.changedFiles.length > 0) {
    lines.push(`Changed: ${input.changedFiles.map(oneLine).filter(Boolean).join(", ")}`);
  }
  if (outcome !== "done") {
    const left = openCriteria(ledger, currentHash)
      .map((criterion) => `${criterion.id} ${oneLine(criterion.text)}`);
    if (left.length > 0) lines.push(`Left: ${left.join("; ")}`);
  }
  return lines.join("\n");
}

/** Re-derives the criteria section from the ledger and names any line that disagrees with it. */
export function reportMatchesLedger(report: string, ledger: WorkLedger, currentHash: string): string[] {
  const expected = (ledger.criteria ?? []).map((criterion) => criterionLine(ledger, criterion, currentHash));
  const lines = report.split("\n");
  const headerIndex = lines.indexOf("Criteria:");
  if (headerIndex < 0) return expected.length > 0 ? ["missing Criteria section"] : [];
  const found: string[] = [];
  for (const line of lines.slice(headerIndex + 1)) {
    if (!line.startsWith("- ")) break;
    found.push(line);
  }
  const mismatches: string[] = [];
  if (found.length !== expected.length) {
    mismatches.push(`expected ${expected.length} criteria lines, found ${found.length}`);
  }
  for (let index = 0; index < Math.min(found.length, expected.length); index += 1) {
    const wanted = expected[index]!;
    if (found[index] !== wanted) {
      mismatches.push(`${wanted.split(" ")[1] ?? `#${index + 1}`}: expected \`${wanted}\`, found \`${found[index]}\``);
    }
  }
  return mismatches;
}
