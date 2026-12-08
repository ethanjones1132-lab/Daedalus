import { createHash } from "node:crypto";
import { applyReport, type Deliverable } from "./selector-gate";
import type { ReceiptOutcome, RequirementState } from "./selector-contract";
import { outlineFile, type OutlineEntry } from "./file-outline";

export interface SeenRange {
  from: number;
  to: number;
  sha256: string;
  boundary: string;
}

export interface LedgerFile {
  path: string;
  lines: number;
  sha256: string;
  outline: OutlineEntry[];
  seen: SeenRange[];
  written: boolean;
  changedOutside: boolean;
  writtenHashes: string[];
}

export interface FailedAttempt {
  tool: string;
  path: string | null;
  reason: string;
  count: number;
  boundary: string;
}

export interface LedgerCheck {
  id: string;
  outcome: ReceiptOutcome;
  excerpt: string;
  fingerprint: string | null;
  boundary: string;
}

export interface LedgerRequirement {
  id: string;
  text: string;
  state: RequirementState;
  evidence: string | null;
}

export interface LedgerBlocker {
  kind: "approval_denied" | "tool_unavailable" | "backend_unavailable";
  detail: string;
  boundary: string;
}

export interface WorkLedger {
  version: 2;
  workId: string;
  sessionId: string;
  objective: string;
  workspace: string;
  requirements: LedgerRequirement[];
  deliverables: Deliverable[];
  files: LedgerFile[];
  failedAttempts: FailedAttempt[];
  checks: LedgerCheck[];
  blockers: LedgerBlocker[];
  lastReport: string | null;
  nextAction: string | null;
  ambiguousClaims: number;
  segment: number;
  attachment: number;
  round: number;
  usage: { requests: number; toolCalls: number; promptTokens: number | null; completionTokens: number | null };
}

export interface StateCardBudget {
  segmentsLeft: number;
  segmentMsLeft: number;
  sessionMsLeft: number;
  attachmentsLeft?: number;
}

const STATE_CARD_CAPS = { maker: 10_000, selector: 6_000, review: 6_000 } as const;

function cloneLedger(ledger: WorkLedger): WorkLedger {
  return {
    ...ledger,
    requirements: ledger.requirements.map((item) => ({ ...item })),
    deliverables: ledger.deliverables.map((item) => ({ ...item })),
    files: ledger.files.map((file) => ({
      ...file,
      outline: file.outline.map((entry) => ({ ...entry })),
      seen: file.seen.map((range) => ({ ...range })),
      writtenHashes: [...file.writtenHashes],
    })),
    failedAttempts: ledger.failedAttempts.map((attempt) => ({ ...attempt })),
    checks: ledger.checks.map((check) => ({ ...check })),
    blockers: ledger.blockers.map((blocker) => ({ ...blocker })),
    usage: { ...ledger.usage },
  };
}

function sha256(text: string): string {
  return createHash("sha256").update(text, "utf8").digest("hex");
}

function editorLineCount(text: string): number {
  if (!text) return 0;
  const terminators = text.match(/\r\n|\n|\r/g)?.length ?? 0;
  const endsWithTerminator = /(?:\r\n|\n|\r)$/.test(text);
  return terminators + (endsWithTerminator ? 0 : 1);
}

function emptyFile(path: string, hash = ""): LedgerFile {
  return { path, lines: 0, sha256: hash, outline: [], seen: [], written: false, changedOutside: false, writtenHashes: [] };
}

function findFile(ledger: WorkLedger, path: string): LedgerFile | undefined {
  return ledger.files.find((file) => file.path === path);
}

function ensureFile(ledger: WorkLedger, path: string, hash = ""): LedgerFile {
  let file = findFile(ledger, path);
  if (!file) {
    file = emptyFile(path, hash);
    ledger.files.push(file);
  }
  return file;
}

function oneLine(value: string): string {
  return value.replace(/[\r\n\t]+/g, " ").replace(/\s+/g, " ").trim();
}

function capped(value: string, limit: number): string {
  const text = oneLine(value);
  if (text.length <= limit) return text;
  return `${text.slice(0, Math.max(0, limit - 1))}…`;
}

function lineCountMinutes(milliseconds: number): number {
  return Math.max(0, Math.floor(milliseconds / 60_000));
}

export function createLedger(input: { workId: string; sessionId: string; objective: string; workspace: string }): WorkLedger {
  return {
    version: 2,
    workId: input.workId,
    sessionId: input.sessionId,
    objective: input.objective,
    workspace: input.workspace,
    requirements: [],
    deliverables: [],
    files: [],
    failedAttempts: [],
    checks: [],
    blockers: [],
    lastReport: null,
    nextAction: null,
    ambiguousClaims: 0,
    segment: 1,
    attachment: 1,
    round: 1,
    usage: { requests: 0, toolCalls: 0, promptTokens: null, completionTokens: null },
  };
}

export function boundaryLabel(ledger: WorkLedger): string {
  return `s${ledger.segment}·a${ledger.attachment}·r${ledger.round}`;
}

export function observeFile(ledger: WorkLedger, input: { path: string; text: string }): WorkLedger {
  const next = cloneLedger(ledger);
  const hash = sha256(input.text);
  const existing = findFile(next, input.path);
  const file = ensureFile(next, input.path, hash);
  const sawNewExternalVersion = Boolean(existing && existing.sha256 !== hash);
  file.lines = editorLineCount(input.text);
  file.sha256 = hash;
  file.outline = outlineFile(input.path, input.text);
  file.changedOutside = file.changedOutside || sawNewExternalVersion;
  return next;
}

export function recordRead(ledger: WorkLedger, input: { path: string; sha256: string; from: number; to: number }): WorkLedger {
  const next = cloneLedger(ledger);
  const file = ensureFile(next, input.path, input.sha256);
  const range = { from: input.from, to: input.to, sha256: input.sha256, boundary: boundaryLabel(ledger) };
  const duplicate = file.seen.findIndex((seen) => seen.from === range.from && seen.to === range.to && seen.sha256 === range.sha256);
  if (duplicate >= 0) file.seen[duplicate] = range;
  else file.seen.push(range);
  return next;
}

export function recordWrite(ledger: WorkLedger, input: { path: string; text: string }): WorkLedger {
  const next = cloneLedger(ledger);
  const hash = sha256(input.text);
  const prior = findFile(next, input.path);
  const file = ensureFile(next, input.path, hash);
  if (prior) file.seen = file.seen.filter((range) => range.sha256 !== prior.sha256);
  file.lines = editorLineCount(input.text);
  file.sha256 = hash;
  file.outline = outlineFile(input.path, input.text);
  file.written = true;
  file.changedOutside = false;
  if (!file.writtenHashes.includes(hash)) file.writtenHashes.push(hash);
  return next;
}

export function recordFailedAttempt(ledger: WorkLedger, input: { tool: string; path: string | null; reason: string }): WorkLedger {
  const next = cloneLedger(ledger);
  const existing = next.failedAttempts.find((attempt) => attempt.tool === input.tool
    && attempt.path === input.path && attempt.reason === input.reason);
  if (existing) existing.count += 1;
  else next.failedAttempts.push({ ...input, count: 1, boundary: boundaryLabel(ledger) });
  return next;
}

export function recordCheck(ledger: WorkLedger, check: Omit<LedgerCheck, "boundary">): WorkLedger {
  const next = cloneLedger(ledger);
  next.checks.push({ ...check, boundary: boundaryLabel(ledger) });
  return next;
}

export function recordBlocker(ledger: WorkLedger, blocker: Omit<LedgerBlocker, "boundary">): WorkLedger {
  const next = cloneLedger(ledger);
  next.blockers.push({ ...blocker, boundary: boundaryLabel(ledger) });
  return next;
}

export function applyMakerReport(ledger: WorkLedger, narrative: string | undefined): WorkLedger {
  const next = cloneLedger(ledger);
  const parsed = applyReport(ledger.deliverables, narrative);
  const priorById = new Map(ledger.deliverables.map((item) => [item.id.toUpperCase(), item]));
  next.deliverables = parsed.map((item) => ({
    ...item,
    status: priorById.get(item.id.toUpperCase())?.status === "done" ? "done" : item.status,
  }));
  if (narrative?.trim()) next.lastReport = narrative;
  return next;
}

export function setRequirements(ledger: WorkLedger, requirements: LedgerRequirement[]): WorkLedger {
  const next = cloneLedger(ledger);
  next.requirements = requirements.map((requirement) => ({ ...requirement }));
  return next;
}

export function setModelNext(ledger: WorkLedger, nextAction: string): WorkLedger {
  const next = cloneLedger(ledger);
  next.nextAction = nextAction;
  return next;
}

export function ledgerProgress(before: WorkLedger, after: WorkLedger): { progressed: boolean; reasons: string[] } {
  const reasons: string[] = [];
  const beforeRequirements = new Map(before.requirements.map((requirement) => [requirement.id, requirement]));
  for (const requirement of after.requirements) {
    if (requirement.state === "verified" && beforeRequirements.get(requirement.id)?.state !== "verified") {
      reasons.push(`requirement verified: ${requirement.id}`);
    }
  }

  const beforeFiles = new Map(before.files.map((file) => [file.path, file]));
  for (const file of after.files) {
    const priorHashes = new Set(beforeFiles.get(file.path)?.writtenHashes ?? []);
    if (file.writtenHashes.some((hash) => !priorHashes.has(hash))) reasons.push(`new written hash: ${file.path}`);
  }

  const latest = (checks: LedgerCheck[]) => {
    const byId = new Map<string, LedgerCheck>();
    for (const check of checks) byId.set(check.id, check);
    return byId;
  };
  const priorChecks = latest(before.checks);
  for (const [id, check] of latest(after.checks)) {
    if (check.outcome === "pass" && priorChecks.get(id)?.outcome !== "pass") reasons.push(`check passed: ${id}`);
  }
  return { progressed: reasons.length > 0, reasons };
}

function latestCheckFor(ledger: WorkLedger, id: string): LedgerCheck | undefined {
  for (let index = ledger.checks.length - 1; index >= 0; index -= 1) {
    if (ledger.checks[index]?.id.toLowerCase() === id.toLowerCase()) return ledger.checks[index];
  }
  return undefined;
}

function requirementLine(ledger: WorkLedger, requirement: LedgerRequirement): string {
  const check = latestCheckFor(ledger, requirement.id);
  const evidence = requirement.evidence === null ? "" : ` (${capped(requirement.evidence, 160)})`;
  if (requirement.state === "verified") {
    return `  ${oneLine(requirement.id)} ${oneLine(requirement.text)} . PASS${evidence}`;
  }
  if (requirement.state === "blocked") return `  ${oneLine(requirement.id)} ${oneLine(requirement.text)} . BLOCKED${evidence}`;
  if (check?.outcome === "fail") {
    const excerpt = capped(check.excerpt, 200);
    return `  ${oneLine(requirement.id)} ${oneLine(requirement.text)} . FAIL${excerpt ? ` (${excerpt})` : ""}`;
  }
  return `  ${oneLine(requirement.id)} ${oneLine(requirement.text)} . UNVERIFIED${evidence}`;
}

function fileLines(file: LedgerFile, audience: "maker" | "selector" | "review", keepUntouchedOutlines: boolean): string[] {
  const lines: string[] = [];
  const includeOutline = audience === "maker" && (keepUntouchedOutlines || file.written);
  const outline = includeOutline && file.outline.length > 0
    ? `  outline: ${file.outline.map(({ label, from, to }) => `${oneLine(label)} L${from}-${to}`).join(" · ")}`
    : "";
  lines.push(`  ${oneLine(file.path)}  ${file.lines} lines  ${file.sha256.slice(0, 8)}${outline}`);
  if (audience === "maker") {
    for (const seen of file.seen) {
      const changed = file.changedOutside ? "   | Changed outside this run since you read it." : "";
      lines.push(`    You last saw lines ${seen.from}-${seen.to} at this version (${oneLine(seen.boundary)}).${changed}`);
    }
  }
  return lines;
}

function checkLines(ledger: WorkLedger, compressOlderGreen: boolean): string[] {
  if (ledger.checks.length === 0) return [];
  const checks = ledger.checks;
  const latestGreen = checks.findLastIndex((check) => check.outcome === "pass");
  const lines: string[] = [];
  let collapsed = 0;
  for (let index = 0; index < checks.length; index += 1) {
    const check = checks[index]!;
    if (compressOlderGreen && check.outcome === "pass" && index !== latestGreen) {
      collapsed += 1;
      continue;
    }
    const excerpt = capped(check.excerpt, 200);
    lines.push(`${check.id} ${check.outcome}${excerpt ? ` ${excerpt}` : ""}`);
  }
  if (collapsed > 0) {
    const firstGreen = checks.findIndex((check, index) => check.outcome === "pass" && index !== latestGreen);
    lines.splice(Math.min(firstGreen, lines.length), 0, `${collapsed} older passing checks collapsed`);
  }
  return lines.map((line, index) => `${index === 0 ? "Checks: " : "  "}${line}`);
}

function attemptLines(ledger: WorkLedger, keepLatestOnly: boolean): string[] {
  if (ledger.failedAttempts.length === 0) return [];
  const attempts = keepLatestOnly ? ledger.failedAttempts.slice(-1) : ledger.failedAttempts;
  return attempts.map((attempt, index) => {
    const path = attempt.path ? ` ${oneLine(attempt.path)}` : "";
    const line = `${oneLine(attempt.tool)}${path} (${capped(attempt.reason, 200)}, ${attempt.count}x)`;
    return `${index === 0 ? "Tried and failed: " : "  "}${line}`;
  });
}

function blockerLines(ledger: WorkLedger): string[] {
  return ledger.blockers.map((blocker, index) => {
    const line = `${blocker.kind}: ${oneLine(blocker.detail)}`;
    return `${index === 0 ? "Blocked by: " : "  "}${line}`;
  });
}

function renderLines(
  ledger: WorkLedger,
  audience: "maker" | "selector" | "review",
  budget: StateCardBudget,
  opts: {
    compressOlderGreen: boolean;
    keepUntouchedOutlines: boolean;
    keepLatestAttemptOnly: boolean;
    visibleFiles: LedgerFile[];
    hiddenFiles: number;
  },
): string[] {
  const lines = [`Objective: ${capped(ledger.objective, 600)}`];
  if (ledger.requirements.length > 0) {
    lines.push("Requirements:", ...ledger.requirements.map((requirement) => requirementLine(ledger, requirement)));
  }
  if (ledger.files.length > 0) {
    lines.push("Files you have worked on (current version):");
    for (const file of opts.visibleFiles) lines.push(...fileLines(file, audience, opts.keepUntouchedOutlines));
    if (opts.hiddenFiles > 0) lines.push(`  and ${opts.hiddenFiles} more`);
  }
  lines.push(...attemptLines(ledger, opts.keepLatestAttemptOnly));
  lines.push(...checkLines(ledger, opts.compressOlderGreen));
  lines.push(...blockerLines(ledger));
  if (ledger.lastReport?.trim()) {
    const escaped = capped(ledger.lastReport, 800).replace(/\\/g, "\\\\").replace(/"/g, "\\\"");
    lines.push(`Last report (yours, ${boundaryLabel(ledger)}): "${escaped}"`);
  }
  if (ledger.nextAction?.trim()) lines.push(`Next (yours): ${oneLine(ledger.nextAction)}`);
  const attachmentBudget = budget.attachmentsLeft === undefined ? "" : ` · ${budget.attachmentsLeft} attachments left`;
  lines.push(`Budget: segment ${ledger.segment} · ${budget.segmentsLeft} segments left · ${lineCountMinutes(budget.segmentMsLeft)} min left in segment · ${lineCountMinutes(budget.sessionMsLeft)} min left in session${attachmentBudget}`);
  return lines;
}

export function renderStateCard(ledger: WorkLedger, options: { audience: "maker" | "selector" | "review"; budget: StateCardBudget }): string {
  const { audience, budget } = options;
  const cap = STATE_CARD_CAPS[audience];
  const opts = {
    compressOlderGreen: false,
    keepUntouchedOutlines: true,
    keepLatestAttemptOnly: false,
    visibleFiles: [...ledger.files],
    hiddenFiles: 0,
  };
  let lines = renderLines(ledger, audience, budget, opts);
  if (lines.join("\n").length > cap) {
    opts.compressOlderGreen = true;
    lines = renderLines(ledger, audience, budget, opts);
  }
  if (lines.join("\n").length > cap && audience === "maker") {
    opts.keepUntouchedOutlines = false;
    lines = renderLines(ledger, audience, budget, opts);
  }
  if (lines.join("\n").length > cap) {
    opts.keepLatestAttemptOnly = true;
    lines = renderLines(ledger, audience, budget, opts);
  }
  while (lines.join("\n").length > cap && opts.visibleFiles.length > 0) {
    // Drop older, untouched files before written files; among equal priority, retain newer paths.
    let removable = opts.visibleFiles.findIndex((file) => !file.written);
    if (removable < 0) removable = 0;
    opts.visibleFiles = opts.visibleFiles.filter((_file, index) => index !== removable);
    opts.hiddenFiles += 1;
    lines = renderLines(ledger, audience, budget, opts);
  }
  return lines.join("\n");
}
