/** The reviewer's bounded evidence card for tiered (front-stage) ledgers.
 *
 * The review sees the contract and the app-derived evidence, not model prose.
 * R3: an outline is derived from file contents, so a path with a secret-looking
 * segment never contributes its name or outline to this prompt.
 */

import type { LedgerFile, WorkLedger } from "../work-ledger";
import { criterionStatus, type CriterionStatus } from "./ledger";
import type { Criterion, ExperimentRecord, Tier } from "./types";
import { isSecretLikeBasename } from "./vetting";

const DEFAULT_MAX_CHARS = 6_000;
const LATEST_RECORDS = 6;
const QUESTION = "Is this expected result what the request asks for?";
const MINIMAL_LIMIT = "- keep the change minimal: only what the request needs, no extra guards, comments or refactors";

function oneLine(value: string): string {
  return value.replace(/[\r\n\t]+/g, " ").replace(/\s+/g, " ").trim();
}

function hash8(value: string): string {
  return value.slice(0, 8);
}

function ellipsize(value: string, limit: number): string {
  if (limit <= 0) return "";
  return value.length <= limit ? value : `${value.slice(0, limit - 1)}…`;
}

/** R3 applies to every path segment, not just the leaf name. */
function hasSecretSegment(path: string): boolean {
  return String(path).split(/[\\/]/).some((segment) => isSecretLikeBasename(segment));
}

function methodLabel(method: Criterion["method"]): string {
  switch (method.kind) {
    case "command": return `command:${method.commandId}`;
    case "named_test": return `named_test:${method.commandId}`;
    case "example": return `example:${method.exampleId}`;
    case "file_present": return `file_present:${method.path}`;
    case "unchanged": return `unchanged:${method.path}`;
    default: return method.kind;
  }
}

function evidenceText(status: CriterionStatus, record: ExperimentRecord | null, currentHash: string): string {
  if (record) return `${record.id} \`${oneLine(record.label)}\` (content ${hash8(record.contentHash)})`;
  if (status === "passed") return `content ${hash8(currentHash)}`;
  return "no run on the current files";
}

/** A row keeps its identity even when its description is reduced to nothing. */
interface CardLine {
  core: string;
  detail: string;
}

interface CardSection {
  header: string;
  lines: CardLine[];
  /** Higher values are dropped first. 0 keeps every row (the questions). */
  trim: number;
}

function criterionLine(ledger: WorkLedger, criterion: Criterion, currentHash: string): CardLine {
  const { status, record } = criterionStatus(ledger, criterion, currentHash);
  return {
    core: `- ${criterion.id} · ${methodLabel(criterion.method)} · ${status}`,
    // The requested behaviour is part of the evidence the reviewer must see.
    detail: `${oneLine(criterion.text)} · ${evidenceText(status, record, currentHash)}`,
  };
}

function questionLine(ledger: WorkLedger, criterion: Criterion, currentHash: string): CardLine | null {
  const { status } = criterionStatus(ledger, criterion, currentHash);
  const text = oneLine(criterion.text);
  if (status === "contested") {
    return {
      core: `- ${criterion.id}`,
      detail: `${text} — disputed: ${oneLine(criterion.contested ?? "no reason given")} · ${QUESTION}`,
    };
  }
  if (status === "not_judged") {
    // The criterion text is the question the reviewer must answer. Only a
    // contested example gets the ruling's generic contest prompt.
    return { core: `- ${criterion.id}`, detail: `${text} — not judged on the current files` };
  }
  return null;
}

function changedFileLine(file: LedgerFile): CardLine | null {
  // R3: never emit a path with a secret-looking segment or its derived outline.
  if (hasSecretSegment(file.path)) return null;
  const outline = Array.isArray(file.outline) ? file.outline : [];
  return {
    core: `- ${oneLine(file.path)}`,
    detail: outline.length === 0 ? "no outline" : outline.map((entry) => `${oneLine(entry.label)} L${entry.from}-${entry.to}`).join(" · "),
  };
}

function latestRecordLine(record: ExperimentRecord): CardLine {
  return {
    core: `- ${record.id} ${record.outcome}`,
    detail: `${oneLine(record.label)} · criteria: ${record.criterionIds.join(", ") || "none"} · content ${hash8(record.contentHash)}`,
  };
}

function renderLine(line: CardLine, detailCap: number): string {
  const detail = ellipsize(line.detail, detailCap);
  return line.core && detail ? `${line.core} · ${detail}` : line.core || detail;
}

/**
 * Sections render in insertion order. Reduction order: changed files, then
 * other optional evidence, then verbose descriptions/evidence/request, and
 * only then non-question rows. Question rows are never removed.
 */
function boundedSections(sections: CardSection[], limit: number): string {
  const counts = sections.map((section) => section.lines.length);
  const visible = sections.map((section) => section.lines.length > 0);
  const maxDetail = Math.max(0, ...sections.flatMap((section) => section.lines.map((line) => line.detail.length)));
  const compose = (detailCap: number): string => {
    const parts: string[] = [];
    for (let index = 0; index < sections.length; index += 1) {
      if (!visible[index]) continue;
      const section = sections[index]!;
      const count = counts[index]!;
      if (count === 0) continue;
      parts.push([section.header, ...section.lines.slice(0, count).map((line) => renderLine(line, detailCap))].join("\n"));
    }
    return parts.join("\n\n");
  };

  const dropRow = (allowedTrims: readonly number[]): boolean => {
    let target = -1;
    let highest = -1;
    for (let index = 0; index < sections.length; index += 1) {
      if (!allowedTrims.includes(sections[index]!.trim)) continue;
      if (!visible[index] || counts[index]! <= 0) continue;
      if (sections[index]!.trim > highest) {
        highest = sections[index]!.trim;
        target = index;
      }
    }
    if (target < 0) return false;
    counts[target] = counts[target]! - 1;
    if (counts[target] === 0) visible[target] = false;
    return true;
  };

  /** Largest per-detail cap that fits, or null when even bare cores do not fit. */
  const fittingCap = (current: number): number | null => {
    if (compose(current).length <= limit) return current;
    if (compose(0).length > limit) return null;
    let low = 0;
    let high = current;
    while (low < high) {
      const middle = Math.ceil((low + high) / 2);
      if (compose(middle).length <= limit) low = middle;
      else high = middle - 1;
    }
    return low;
  };

  let detailCap = maxDetail;
  let text = compose(detailCap);
  while (text.length > limit) {
    if (dropRow([5])) { // changed files first
      text = compose(detailCap);
      continue;
    }
    if (dropRow([4])) { // then other optional evidence
      text = compose(detailCap);
      continue;
    }
    const cap = fittingCap(detailCap);
    if (cap !== null && cap < detailCap) {
      detailCap = cap;
      text = compose(detailCap);
      continue;
    }
    if (dropRow([3, 2, 1])) { // request, limits, then criteria rows; never questions
      detailCap = maxDetail;
      text = compose(detailCap);
      continue;
    }
    break;
  }
  return text.length > limit ? text.slice(0, limit) : text;
}

export interface StageReviewCardInput {
  ledger: WorkLedger;
  currentHash: string;
  request: string;
  maxChars?: number;
}

/**
 * Build the review card for a tiered ledger. Callers keep the legacy
 * `stateCard("review")` for ledgers without a tier (R2).
 */
export function renderStageReviewCard(input: StageReviewCardInput): string {
  const limit = typeof input.maxChars === "number" && Number.isFinite(input.maxChars)
    ? Math.max(0, Math.floor(input.maxChars))
    : DEFAULT_MAX_CHARS;
  const ledger = input.ledger;
  const criteria = Array.isArray(ledger.criteria) ? ledger.criteria : [];
  const records = Array.isArray(ledger.records) ? ledger.records : [];

  const limits: CardLine[] = [];
  for (const criterion of criteria) {
    if (criterion.method.kind === "unchanged") {
      limits.push({ core: `- do not change ${oneLine(criterion.method.path)}`, detail: "" });
    }
  }
  if (ledger.sizeHint === "minimal") limits.push({ core: MINIMAL_LIMIT, detail: "" });
  if (limits.length === 0) limits.push({ core: "- none", detail: "" });

  const questions: CardLine[] = [];
  for (const criterion of criteria) {
    const line = questionLine(ledger, criterion, input.currentHash);
    if (line !== null) questions.push(line);
  }
  if (questions.length === 0) questions.push({ core: "- none", detail: "" });

  const changed: CardLine[] = [];
  for (const file of ledger.files ?? []) {
    if (!file.written) continue;
    const line = changedFileLine(file);
    if (line !== null) changed.push(line);
  }
  if (changed.length === 0) changed.push({ core: "- none", detail: "" });

  const latest = records.slice(-LATEST_RECORDS).map(latestRecordLine);
  if (latest.length === 0) latest.push({ core: "- none", detail: "" });

  const sections: CardSection[] = [
    {
      header: "Request:",
      lines: [{ core: "", detail: oneLine(input.request) }],
      trim: 3,
    },
    { header: "Limits:", lines: limits, trim: 2 },
    {
      header: "Criteria (id · method · status · evidence):",
      lines: criteria.length > 0 ? criteria.map((criterion) => criterionLine(ledger, criterion, input.currentHash)) : [{ core: "- none", detail: "" }],
      trim: 1,
    },
    { header: "Questions for you (answer each):", lines: questions, trim: 0 },
    { header: "Changed files:", lines: changed, trim: 5 },
    { header: "Latest records:", lines: latest, trim: 4 },
  ];
  return boundedSections(sections, limit);
}

export interface RequirementStateContext {
  /** R2: only a tiered ledger takes the new rule; without one, today's expression is kept. */
  tier?: Tier;
  succeeded?: boolean;
}

/**
 * Extracted requirement state. A `passed` status (a passing runtime record or
 * a verified verdict) is verified, never a mere session success; unjudged,
 * contested and cannot-run-here items stay open.
 */
export function requirementState(
  status: CriterionStatus | undefined,
  cannotRunHere: boolean,
  context: RequirementStateContext = {},
): "verified" | "blocked" | "open" {
  if (cannotRunHere) return "open";
  if (status === "passed") return "verified";
  if (status === "failed") return "blocked";
  if (context.tier === undefined && context.succeeded === true && status === "judged_at_review") return "verified";
  return "open";
}
