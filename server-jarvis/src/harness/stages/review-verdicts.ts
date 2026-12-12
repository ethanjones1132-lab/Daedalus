/** Verified review answers for the front-stage review turn.
 *
 * The model proposes verdicts and defects against a question card; nothing it
 * says becomes evidence until the app re-reads the cited current file and finds
 * the quoted text near the cited line. Shape validation, integer ranges, R3 and
 * containment all live here so the loop can treat the result as data, not trust.
 */

import { closeSync, openSync, readSync, realpathSync, statSync } from "node:fs";
import path from "node:path";
import { outlineFile } from "../file-outline";
import type { WorkLedger } from "../work-ledger";
import { criterionStatus } from "./ledger";
import { parseStrictSchemaValue, worstCaseTokens } from "./schema-size";
import type { JudgedVerdict } from "./types";
import { isSecretLikeBasename, vetPath } from "./vetting";

const MAX_LINE = 100_000;
const LINE_WINDOW = 3;
const MAX_USER_CHARS = 14_000;
const MAX_OUTLINE_ENTRIES = 12;
const MAX_OUTLINE_LABEL = 100;
const DEFAULT_READ_BYTES = 1_000_000;

/** Ruling: the structured verdict reply needs 1600 tokens, not the brief's 900. */
export const REVIEW_MAX_TOKENS = 1_600;

function closedObject(properties: Record<string, object>): object {
  return {
    type: "object",
    additionalProperties: false,
    required: Object.keys(properties),
    properties,
  };
}

function stringSchema(maxLength: number): object {
  return { type: "string", maxLength };
}

function lineSchema(): object {
  // The shared strict parser checks the type but not minimum/maximum; local
  // validation in parseReviewReply enforces this range at run time.
  return { type: "integer", minimum: 1, maximum: MAX_LINE };
}

/** Strict reply shape. Array caps and string lengths bound the worst case. */
export const REVIEW_SCHEMA = closedObject({
  verdicts: {
    type: "array",
    maxItems: 8,
    items: closedObject({
      id: stringSchema(8),
      verdict: { type: "string", enum: ["yes", "no", "unclear"] },
      file: stringSchema(120),
      line: lineSchema(),
      quote: stringSchema(120),
    }),
  },
  defects: {
    type: "array",
    maxItems: 3,
    items: closedObject({
      file: stringSchema(120),
      line: lineSchema(),
      text: stringSchema(160),
    }),
  },
});

export interface ReviewVerdictDraft {
  id: string;
  verdict: "yes" | "no" | "unclear";
  file: string;
  line: number;
  quote: string;
}

export interface ReviewDefectDraft {
  file: string;
  line: number;
  text: string;
}

export interface ReviewReply {
  verdicts: ReviewVerdictDraft[];
  defects: ReviewDefectDraft[];
}

export interface VerifiedDefect extends ReviewDefectDraft {
  verified: boolean;
}

/** A bounded read that has already passed every R3, shape and containment check. */
export interface ReviewFileRead {
  /** The apparent path, as supplied; safe to display in a prompt. */
  path: string;
  /** The realpath inside the workspace root. */
  realPath: string;
  /** Complete lines from the start of the file, never a partial trailing line. */
  text: string;
  /** True when the file has bytes beyond `text`; the rest was never read. */
  truncated: boolean;
}

function validLine(value: number): boolean {
  return Number.isInteger(value) && value >= 1 && value <= MAX_LINE;
}

/**
 * Parse a whole structured reply. A string is JSON; an object is already
 * parsed. Any violation, including a truncated reply, yields `undefined`.
 * `parseStrictSchemaValue` does not enforce integer minimum/maximum, so the
 * line ranges are checked here as well.
 */
export function parseReviewReply(raw: unknown): ReviewReply | undefined {
  let value = raw;
  if (typeof value === "string") {
    try {
      value = JSON.parse(value);
    } catch {
      return undefined;
    }
  }
  const parsed = parseStrictSchemaValue(value, REVIEW_SCHEMA) as ReviewReply | undefined;
  if (parsed === undefined) return undefined;
  for (const verdict of parsed.verdicts) {
    if (!validLine(verdict.line)) return undefined;
  }
  for (const defect of parsed.defects) {
    if (!validLine(defect.line)) return undefined;
  }
  return parsed;
}

function normalizeCitation(value: string): string {
  return value.replace(/\s+/g, " ").trim();
}

/** A blank or ellipsis-only quote is not evidence. */
function isBlankCitation(value: string): boolean {
  const normalized = normalizeCitation(value);
  return normalized === "" || /^(?:\.{3}|…)+$/.test(normalized);
}

/** R3 applies to every apparent segment, not only the file's basename. */
function hasSecretSegment(apparentPath: string): boolean {
  return apparentPath.split(/[\\/]/).some(isSecretLikeBasename);
}

function sourceLines(text: string): string[] {
  const lines = text.split(/\r?\n/);
  if (lines.length > 0 && lines[lines.length - 1] === "") lines.pop();
  return lines;
}

/**
 * Read a workspace file for review. Every check happens before any content is
 * read: path shape and apparent R3, realpath containment, resolved R3, then a
 * regular-file check. The read itself is capped (default 1 MB); on truncation
 * the partial last line is dropped so the returned lines keep their original
 * 1-based numbers and no unseen or half-seen text can be quoted as evidence.
 * Later Selector integration should call this instead of reading files itself.
 */
export function readReviewFile(
  root: string,
  apparentPath: string,
  options?: { maxBytes?: number },
): ReviewFileRead | undefined {
  if (vetPath(apparentPath) !== null || hasSecretSegment(apparentPath)) return undefined;

  let realRoot: string;
  let target: string;
  try {
    realRoot = realpathSync(root);
    target = realpathSync(path.resolve(realRoot, apparentPath));
  } catch {
    return undefined;
  }
  const relative = path.relative(realRoot, target);
  if (!relative || relative === ".." || relative.startsWith(`..${path.sep}`) || path.isAbsolute(relative)) return undefined;
  // Check the resolved path as well: a junction must not turn a benign-looking
  // citation into a secret file or directory inside the workspace.
  if (relative.split(/[\\/]/).some(isSecretLikeBasename)) return undefined;
  if (isSecretLikeBasename(path.basename(target))) return undefined;
  try {
    if (!statSync(target).isFile()) return undefined;
  } catch {
    return undefined;
  }

  const limit = Math.max(1, Math.floor(options?.maxBytes ?? DEFAULT_READ_BYTES));
  const buffer = Buffer.alloc(limit + 1);
  let descriptor: number | undefined;
  let read = 0;
  try {
    descriptor = openSync(target, "r");
    while (read < buffer.length) {
      const count = readSync(descriptor, buffer, read, buffer.length - read, read);
      if (count === 0) break;
      read += count;
    }
  } catch {
    return undefined;
  } finally {
    if (descriptor !== undefined) {
      try {
        closeSync(descriptor);
      } catch {
        // Nothing left to close.
      }
    }
  }

  const truncated = read === buffer.length;
  let text = buffer.subarray(0, Math.min(read, limit)).toString("utf8");
  if (truncated) {
    const lastBreak = text.lastIndexOf("\n");
    text = lastBreak >= 0 ? text.slice(0, lastBreak) : "";
  }
  return { path: apparentPath, realPath: target, text, truncated };
}

/**
 * Collect bounded prompt inputs from a list of workspace-relative paths.
 * The aggregate budget counts real UTF-8 bytes, and each read is capped by the
 * bytes actually left so the final file cannot overshoot the budget by a whole
 * excerpt. `readReviewFile` applies R3 and containment to every path.
 */
export function collectReviewFiles(
  root: string,
  paths: readonly string[],
  options?: { maxFiles?: number; maxBytes?: number; perFileBytes?: number },
): Array<{ path: string; text: string; truncated?: boolean }> {
  const maxFiles = options?.maxFiles ?? 12;
  const maxBytes = options?.maxBytes ?? 48_000;
  const perFileBytes = options?.perFileBytes ?? 32_000;
  const files: Array<{ path: string; text: string; truncated?: boolean }> = [];
  let collected = 0;
  for (const apparent of paths) {
    const remaining = maxBytes - collected;
    if (files.length >= maxFiles || remaining <= 0) break;
    const read = readReviewFile(root, apparent, { maxBytes: Math.min(perFileBytes, remaining) });
    if (read === undefined) continue;
    files.push({ path: read.path, text: read.text, ...(read.truncated ? { truncated: true } : {}) });
    collected += Buffer.byteLength(read.text, "utf8");
  }
  return files;
}

function numberedBlock(filePath: string, text: string): string {
  const lines = sourceLines(text);
  const body = lines.length === 0 ? "(empty)" : lines.map((line, index) => `${index + 1}| ${line}`).join("\n");
  return `--- ${filePath} ---\n${body}`;
}

function outlineBlock(filePath: string, text: string, truncated: boolean): string {
  const lines = sourceLines(text);
  const entries = outlineFile(filePath, text);
  const shown = entries.slice(0, MAX_OUTLINE_ENTRIES).map(
    (entry) => `- ${entry.label.slice(0, MAX_OUTLINE_LABEL)} (lines ${entry.from}-${entry.to})`,
  );
  if (shown.length === 0) shown.push(`- (no outline; ${lines.length} lines)`);
  if (entries.length > MAX_OUTLINE_ENTRIES) shown.push(`- … ${entries.length - MAX_OUTLINE_ENTRIES} more`);
  const label = truncated
    ? `[outline only, truncated read, ${lines.length} lines seen]`
    : `[outline only, ${lines.length} lines]`;
  return `--- ${filePath} --- ${label}\n${shown.join("\n")}`;
}

/**
 * Build the review turn. The card comes first; files are rendered in the order
 * supplied (changed files first). A file whose full numbered text would break
 * the 14,000-character cap is downgraded to its outline so later files still
 * get full excerpts. Outlines are built only for files that do not fit. R3
 * files are never read into the prompt. A truncated read is never shown as a
 * complete excerpt.
 */
export function buildReviewVerdictPrompt(input: {
  card: string;
  files: Array<{ path: string; text: string; truncated?: boolean }>;
}): { system: string; user: string } {
  const system = [
    "You are a fresh reviewer; you have not seen the work being reviewed.",
    "Answer every question in the review card using only the supplied current file contents.",
    "For each answer, give the file, the exact line number and a quote of the exact line that shows it.",
    'Answer "unclear" when the supplied files do not show the answer; never guess.',
    "Report each distinct defect with its file, line and the exact text that shows it.",
  ].join("\n");

  const prefix = `Review card:\n${input.card}\n\nFiles (current contents, line-numbered; cite file and line):`;
  if (prefix.length > MAX_USER_CHARS) return { system, user: prefix.slice(0, MAX_USER_CHARS) };

  const sections: string[] = [];
  for (const file of input.files) {
    if (vetPath(file.path) !== null || hasSecretSegment(file.path)) continue;
    const fits = (block: string): boolean =>
      `${prefix}\n\n${[...sections, block].join("\n\n")}`.length <= MAX_USER_CHARS;

    // Do not build an outline for a block that fits in full.
    const full = numberedBlock(file.path, file.text);
    if (file.truncated !== true && fits(full)) {
      sections.push(full);
      continue;
    }
    const outline = outlineBlock(file.path, file.text, file.truncated === true);
    if (fits(outline)) {
      sections.push(outline);
    } else {
      const marker = `--- ${file.path} --- [omitted: over budget]`;
      if (!fits(marker)) break;
      sections.push(marker);
    }
  }
  const user = sections.length === 0 ? prefix : `${prefix}\n\n${sections.join("\n\n")}`;
  return { system, user: user.slice(0, MAX_USER_CHARS) };
}

/**
 * Verify a citation against the real workspace, using the already-checked
 * bounded read. R3 is applied to the apparent path first, then again to the
 * resolved path. The cited 1-based line itself must exist, and the quote must
 * appear within [line-3, line+3] after whitespace normalization.
 */
function citationMatches(root: string, file: string, line: number, citation: string): boolean {
  if (isBlankCitation(citation)) return false;
  const read = readReviewFile(root, file);
  if (read === undefined) return false;
  const lines = sourceLines(read.text);
  // A window that merely touches the last line is not evidence for a cited
  // line past EOF; the cited line itself has to be in the current file.
  if (line < 1 || line > lines.length) return false;

  const needle = normalizeCitation(citation);
  if (needle === "") return false;
  const start = Math.max(0, line - 1 - LINE_WINDOW);
  const end = Math.min(lines.length, line + LINE_WINDOW);
  return normalizeCitation(lines.slice(start, end).join("\n")).includes(needle);
}

/**
 * Turn a structured reply into evidence. Unknown or already-settled ids are
 * ignored; an eligible id with a bad citation is kept as `verified: false`.
 * A reply that answers one criterion twice is self-contradictory: neither
 * answer is stored, so the criterion cannot be settled twice by that reply.
 * Defects use `text` as the cited text under the same check.
 */
export function verifyVerdicts(input: {
  raw: unknown;
  ledger: WorkLedger;
  root: string;
  currentHash: string;
}): { verdicts: JudgedVerdict[]; defects: VerifiedDefect[] } {
  const reply = parseReviewReply(input.raw);
  if (reply === undefined) return { verdicts: [], defects: [] };

  const eligible = new Set<string>();
  for (const criterion of input.ledger.criteria ?? []) {
    const { status } = criterionStatus(input.ledger, criterion, input.currentHash);
    if (status === "not_judged" || status === "contested") eligible.add(criterion.id);
  }
  const answerCount = new Map<string, number>();
  for (const item of reply.verdicts) answerCount.set(item.id, (answerCount.get(item.id) ?? 0) + 1);

  const verdicts: JudgedVerdict[] = [];
  for (const item of reply.verdicts) {
    if (!eligible.has(item.id) || (answerCount.get(item.id) ?? 0) > 1) continue;
    verdicts.push({
      criterionId: item.id,
      verdict: item.verdict,
      file: item.file,
      line: item.line,
      quote: item.quote,
      verified: citationMatches(input.root, item.file, item.line, item.quote),
      contentHash: input.currentHash,
    });
  }

  const defects = reply.defects.map((item) => ({
    ...item,
    verified: citationMatches(input.root, item.file, item.line, item.text),
  }));
  return { verdicts, defects };
}

/** One-line send-back note built only from verified negative evidence. */
export function reviewEvidenceNote(input: {
  verdicts: JudgedVerdict[];
  defects: VerifiedDefect[];
}): string {
  const oneLine = (value: string): string => value.replace(/[\r\n\t]+/g, " ").replace(/\s+/g, " ").trim();
  const parts: string[] = [];
  for (const verdict of input.verdicts) {
    if (verdict.verified && verdict.verdict === "no") {
      parts.push(`${verdict.criterionId} no at ${oneLine(verdict.file)}:${verdict.line}`);
    }
  }
  for (const defect of input.defects) {
    if (defect.verified) parts.push(`defect ${oneLine(defect.file)}:${defect.line} ${oneLine(defect.text)}`);
  }
  return parts.length === 0 ? "" : `Review: ${parts.join("; ")}`.slice(0, 500);
}

/** Exposed for callers that want to check the reply budget before a request. */
export function reviewWorstCaseTokens(): number {
  return worstCaseTokens(REVIEW_SCHEMA);
}
