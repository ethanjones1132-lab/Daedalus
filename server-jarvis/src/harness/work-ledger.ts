import { contentSha256 } from "../orchestration/content-fingerprint";
import { applyReport, type Deliverable } from "./selector-gate";
import type { ReceiptOutcome, RequirementState } from "./selector-contract";
import type { HelperSummary } from "../code-mode/helper-types";
import { outlineFile, type OutlineEntry } from "./file-outline";
import type { AcceptExample, ContractCommand, Criterion, DecisionEntry, ExperimentRecord, FactSheet, JudgedVerdict, PlanStep, SessionGrant, StageName, TaskKind, Tier } from "./stages/types";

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
  /** Most recent reported token count for this failure. */
  tokens?: number;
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
  version: 2 | 3;
  workId: string;
  sessionId: string;
  objective: string;
  workspace: string;
  requirements: LedgerRequirement[];
  deliverables: Deliverable[];
  plan?: string | null;
  suggestion?: { id: string; why: string } | null;
  gaps?: string[];
  refusal?: string | null;
  files: LedgerFile[];
  failedAttempts: FailedAttempt[];
  checks: LedgerCheck[];
  blockers: LedgerBlocker[];
  writeConflicts?: string[];
  lastReport: string | null;
  nextAction: string | null;
  terminalSubtype?: "success" | "partial";
  engine?: "selector" | "stage";
  stage?: StageName;
  criteria?: Criterion[];
  taskKind?: TaskKind;
  commands?: ContractCommand[];
  records?: ExperimentRecord[];
  decisions?: DecisionEntry[];
  replans?: number;
  reviewSendBacks?: number;
  grant?: SessionGrant | null;
  facts?: FactSheet;
  steps?: PlanStep[];
  tier?: Tier;
  examples?: AcceptExample[];
  verdicts?: JudgedVerdict[];
  plannedFiles?: Array<{ path: string; role: "entry" | "module" | "test" | "doc" | "config" }>;
  greenAtStart?: string[];
  sizeHint?: "minimal";
  entry?: { runtime: "python" | "node" | "bun"; path: string };
  extras?: string[];
  ambiguousClaims: number;
  segment: number;
  attachment: number;
  round: number;
  usage: LedgerUsage;
}

/** Counters persist with the ledger. The optional ones are absent on ledgers saved before they existed; read them as 0. */
export interface LedgerUsage {
  requests: number;
  toolCalls: number;
  promptTokens: number | null;
  completionTokens: number | null;
  reads?: number;
  /** Reads of an already-seen range at the same hash, made at a different boundary. */
  rereads?: number;
  /** Writes that changed the file's hash. */
  writes?: number;
  checkRuns?: number;
  runCodeCalls?: number;
}

export interface WorkMetrics {
  reads: number;
  rereads: number;
  writes: number;
  checkRuns: number;
  runCodeCalls: number;
  toolCallsPerRequest: number;
}

export interface StateCardBudget {
  segmentsLeft: number;
  segmentMsLeft: number;
  sessionMsLeft: number;
  attachmentsLeft?: number;
}

const STATE_CARD_CAPS = { maker: 10_000, selector: 6_000, review: 6_000 } as const;

export function cloneLedger(ledger: WorkLedger): WorkLedger {
  return {
    ...ledger,
    requirements: ledger.requirements.map((item) => ({ ...item })),
    deliverables: ledger.deliverables.map((item) => ({ ...item })),
    ...(ledger.suggestion ? { suggestion: { ...ledger.suggestion } } : {}),
    ...(ledger.gaps ? { gaps: [...ledger.gaps] } : {}),
    ...(ledger.writeConflicts ? { writeConflicts: [...ledger.writeConflicts] } : {}),
    files: ledger.files.map((file) => ({
      ...file,
      outline: file.outline.map((entry) => ({ ...entry })),
      seen: file.seen.map((range) => ({ ...range })),
      writtenHashes: [...file.writtenHashes],
    })),
    failedAttempts: ledger.failedAttempts.map((attempt) => ({ ...attempt })),
    checks: ledger.checks.map((check) => ({ ...check })),
    blockers: ledger.blockers.map((blocker) => ({ ...blocker })),
    ...(ledger.criteria ? {
      criteria: ledger.criteria.map((criterion) => ({
        ...criterion,
        method: { ...criterion.method },
        ...(criterion.origin ? { origin: { ...criterion.origin } } : {}),
      })),
    } : {}),
    ...(ledger.commands ? { commands: ledger.commands.map((command) => ({ ...command, argv: [...command.argv] })) } : {}),
    ...(ledger.records ? {
      records: ledger.records.map((record) => ({
        ...record,
        errors: record.errors.map((error) => ({ ...error })),
        criterionIds: [...record.criterionIds],
        ...(record.screenshots ? { screenshots: [...record.screenshots] } : {}),
      })),
    } : {}),
    ...(ledger.decisions ? { decisions: ledger.decisions.map((decision) => ({ ...decision })) } : {}),
    ...(ledger.facts ? {
      facts: {
        ...ledger.facts,
        files: ledger.facts.files.map((file) => ({ ...file, outline: [...file.outline] })),
        toolchain: ledger.facts.toolchain.map((tool) => ({ ...tool })),
        commandChecks: ledger.facts.commandChecks.map((check) => ({ ...check })),
      },
    } : {}),
    ...(ledger.steps ? {
      steps: ledger.steps.map((step) => ({
        ...step,
        files: [...step.files],
        ...(step.closes ? { closes: [...step.closes] } : {}),
        ...(step.redAtStart ? { redAtStart: [...step.redAtStart] } : {}),
      })),
    } : {}),
    ...(ledger.tier ? { tier: ledger.tier } : {}),
    ...(ledger.examples ? {
      examples: ledger.examples.map((example) => example.kind === "cli"
        ? {
          ...example,
          args: [...example.args],
          stdoutHas: [...example.stdoutHas],
          stderrHas: [...example.stderrHas],
        }
        : { ...example }),
    } : {}),
    ...(ledger.verdicts ? { verdicts: ledger.verdicts.map((verdict) => ({ ...verdict })) } : {}),
    ...(ledger.plannedFiles ? { plannedFiles: ledger.plannedFiles.map((file) => ({ ...file })) } : {}),
    ...(ledger.greenAtStart ? { greenAtStart: [...ledger.greenAtStart] } : {}),
    ...(ledger.sizeHint ? { sizeHint: ledger.sizeHint } : {}),
    ...(ledger.entry ? { entry: { ...ledger.entry } } : {}),
    ...(ledger.extras ? { extras: [...ledger.extras] } : {}),
    ...(ledger.grant !== undefined
      ? { grant: ledger.grant ? { ...ledger.grant, commandIds: [...ledger.grant.commandIds] } : null }
      : {}),
    usage: { ...ledger.usage },
  };
}

// Disk callers supply the original bytes. Text callers supply the UTF-8 content itself.
type LedgerFileInput = { path: string } & ({ text: string } | { bytes: Buffer });

function describeFile(input: LedgerFileInput): { text: string; hash: string } {
  return "bytes" in input
    ? { text: input.bytes.toString("utf8"), hash: contentSha256(input.bytes) }
    : { text: input.text, hash: contentSha256(input.text) };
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

function ellipsize(value: string, limit: number): string {
  return value.length <= limit ? value : `${value.slice(0, limit - 1)}…`;
}

function capped(value: string, limit: number): string {
  return ellipsize(oneLine(value), limit);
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
  };
}

export function boundaryLabel(ledger: WorkLedger): string {
  return `s${Math.max(1, ledger.segment)}·a${ledger.attachment}·r${ledger.round}`;
}

export function observeFile(ledger: WorkLedger, input: LedgerFileInput): WorkLedger {
  const next = cloneLedger(ledger);
  const { text, hash } = describeFile(input);
  const file = ensureFile(next, input.path, hash);
  if (file.sha256 !== hash) {
    file.seen = file.seen.filter((range) => range.sha256 === hash);
    file.changedOutside = true;
  }
  file.lines = editorLineCount(text);
  file.sha256 = hash;
  file.outline = outlineFile(input.path, text);
  return next;
}

export function recordRead(ledger: WorkLedger, input: { path: string; sha256: string; from: number; to: number }): WorkLedger {
  const next = cloneLedger(ledger);
  const file = ensureFile(next, input.path, input.sha256);
  const range = { from: input.from, to: input.to, sha256: input.sha256, boundary: boundaryLabel(ledger) };
  const reread = file.seen.some((seen) => seen.sha256 === range.sha256 && seen.boundary !== range.boundary
    && seen.from <= range.to && range.from <= seen.to);
  next.usage.reads = (next.usage.reads ?? 0) + 1;
  if (reread) next.usage.rereads = (next.usage.rereads ?? 0) + 1;
  const duplicate = file.seen.findIndex((seen) => seen.from === range.from && seen.to === range.to && seen.sha256 === range.sha256);
  if (duplicate >= 0) file.seen[duplicate] = range;
  else file.seen.push(range);
  return next;
}

export function recordWrite(ledger: WorkLedger, input: LedgerFileInput): WorkLedger {
  const next = cloneLedger(ledger);
  const { text, hash } = describeFile(input);
  const known = next.files.some((candidate) => candidate.path === input.path);
  const file = ensureFile(next, input.path, hash);
  if (!known || file.sha256 !== hash) next.usage.writes = (next.usage.writes ?? 0) + 1;
  if (file.sha256 !== hash) file.seen = file.seen.filter((range) => range.sha256 === hash);
  file.lines = editorLineCount(text);
  file.sha256 = hash;
  file.outline = outlineFile(input.path, text);
  file.written = true;
  file.changedOutside = false;
  if (!file.writtenHashes.includes(hash)) file.writtenHashes.push(hash);
  return next;
}

export function recordFailedAttempt(ledger: WorkLedger, input: Omit<FailedAttempt, "count" | "boundary">): WorkLedger {
  const next = cloneLedger(ledger);
  const existing = next.failedAttempts.find((attempt) => attempt.tool === input.tool
    && attempt.path === input.path && attempt.reason === input.reason);
  if (existing) {
    existing.count += 1;
    if (input.tokens !== undefined) existing.tokens = input.tokens;
  }
  else next.failedAttempts.push({ ...input, count: 1, boundary: boundaryLabel(ledger) });
  return next;
}

export function recordCheck(ledger: WorkLedger, check: Omit<LedgerCheck, "boundary">): WorkLedger {
  const next = cloneLedger(ledger);
  next.checks.push({ ...check, boundary: boundaryLabel(ledger) });
  next.usage.checkRuns = (next.usage.checkRuns ?? 0) + 1;
  return next;
}

export function recordRunCodeCall(ledger: WorkLedger): WorkLedger {
  const next = cloneLedger(ledger);
  next.usage.runCodeCalls = (next.usage.runCodeCalls ?? 0) + 1;
  return next;
}

export function workMetrics(ledger: WorkLedger): WorkMetrics {
  const usage = ledger.usage;
  return {
    reads: usage.reads ?? 0,
    rereads: usage.rereads ?? 0,
    writes: usage.writes ?? 0,
    checkRuns: usage.checkRuns ?? 0,
    runCodeCalls: usage.runCodeCalls ?? 0,
    toolCallsPerRequest: Math.round((usage.toolCalls / Math.max(1, usage.requests)) * 100) / 100,
  };
}

export function formatWorkMetrics(metrics: WorkMetrics): string {
  return `Metrics: reads ${metrics.reads} (rereads ${metrics.rereads}) · writes ${metrics.writes} · checks ${metrics.checkRuns} · run_code ${metrics.runCodeCalls} · tools/request ${metrics.toolCallsPerRequest}`;
}

export function recordBlocker(ledger: WorkLedger, blocker: Omit<LedgerBlocker, "boundary">): WorkLedger {
  const next = cloneLedger(ledger);
  next.blockers.push({ ...blocker, boundary: boundaryLabel(ledger) });
  return next;
}

export function recordWriteConflict(ledger: WorkLedger, path: string): WorkLedger {
  const previous = ledger.writeConflicts ?? [];
  return { ...ledger, writeConflicts: [...previous.filter((item) => item !== path), path] };
}

export function applyMakerReport(ledger: WorkLedger, narrative: string | undefined, options?: { quickFixes?: boolean }): WorkLedger {
  const next = cloneLedger(ledger);
  const parsed = applyReport(ledger.deliverables, narrative, options);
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

export function setPlan(ledger: WorkLedger, plan: string | null): WorkLedger {
  return { ...ledger, plan };
}

export function setSuggestion(ledger: WorkLedger, suggestion: { id: string; why: string } | null): WorkLedger {
  return { ...ledger, suggestion: suggestion && { ...suggestion } };
}

export function setGaps(ledger: WorkLedger, gaps: readonly string[]): WorkLedger {
  return { ...ledger, gaps: [...gaps] };
}

export function setRefusal(ledger: WorkLedger, refusal: string | null): WorkLedger {
  return { ...ledger, refusal };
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

interface CardLine {
  text: string;
  keep?: boolean | "full";
}

function requirementLines(ledger: WorkLedger): CardLine[] {
  if (ledger.requirements.length === 0) return [];
  const lines: CardLine[] = [{ text: "Requirements:", keep: true }];
  const omitted: string[] = [];
  let unresolved = 0;
  for (const requirement of ledger.requirements) {
    const open = requirement.state !== "verified";
    if (open && ++unresolved > 12) {
      omitted.push(oneLine(requirement.id));
    } else {
      lines.push({ text: requirementLine(ledger, requirement), keep: open });
    }
  }
  if (omitted.length > 0) {
    const prefix = `  …and ${omitted.length} more open requirements (`;
    const ids = ellipsize(omitted.join(", "), 200 - prefix.length - 1);
    lines.push({ text: `${prefix}${ids})`, keep: true });
  }
  return lines;
}

function deliverableLines(deliverables: Deliverable[]): CardLine[] {
  if (deliverables.length === 0) return [];
  const open = deliverables.filter((item) => item.status === "open");
  const done = deliverables.filter((item) => item.status === "done");
  const visibleOpen = open.slice(0, 12);
  const visibleDone = done.slice(0, 12 - visibleOpen.length);
  const visible = new Set([...visibleDone, ...visibleOpen]);
  const lines: CardLine[] = [{ text: "Deliverables: (your reports)", keep: open.length > 0 }];
  for (const item of deliverables) {
    if (!visible.has(item)) continue;
    const id = /^D\d+$/.test(item.id) ? ` ${item.id}` : "";
    lines.push({
      text: `  ${item.status === "open" ? "Open" : "Done"}${id}: ${oneLine(item.text)}`,
      keep: item.status === "open",
    });
  }
  const omittedOpen = open.slice(visibleOpen.length);
  const omittedDone = done.length - visibleDone.length;
  if (omittedOpen.length > 0) {
    const prefix = `  …and ${omittedOpen.length} more open deliverables (`;
    const suffix = omittedDone > 0 ? `), plus ${omittedDone} done` : ")";
    const ids = ellipsize(omittedOpen.map((item) => oneLine(item.id)).join(", "), 200 - prefix.length - suffix.length);
    lines.push({ text: `${prefix}${ids}${suffix}`, keep: true });
  } else if (omittedDone > 0) {
    lines.push({ text: `  …and ${omittedDone} more done deliverables` });
  }
  return lines;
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
      if (seen.sha256 === file.sha256) {
        lines.push(`    You last saw lines ${seen.from}-${seen.to} at this version (${oneLine(seen.boundary)}).`);
      }
    }
    if (file.changedOutside) lines.push("    Changed outside this run since you read it.");
  }
  return lines;
}

function checkLines(ledger: WorkLedger, compressOlderGreen: boolean): CardLine[] {
  if (ledger.checks.length === 0) return [];
  const checks = ledger.checks;
  const latestGreen = checks.findLastIndex((check) => check.outcome === "pass");
  const latestFailure = checks.findLastIndex((check) => check.outcome === "fail");
  const lines: CardLine[] = [];
  let collapsed = 0;
  for (let index = 0; index < checks.length; index += 1) {
    const check = checks[index]!;
    if (compressOlderGreen && check.outcome === "pass" && index !== latestGreen) {
      collapsed += 1;
      continue;
    }
    const excerpt = capped(check.excerpt, 200);
    lines.push({
      text: `${capped(check.id, 120)} ${check.outcome}${excerpt ? ` ${excerpt}` : ""}`,
      keep: index === latestFailure ? "full" : false,
    });
  }
  if (collapsed > 0) {
    const firstGreen = checks.findIndex((check, index) => check.outcome === "pass" && index !== latestGreen);
    lines.splice(Math.min(firstGreen, lines.length), 0, { text: `${collapsed} older passing checks collapsed` });
  }
  return lines.map(({ text, keep }, index) => ({ text: `${index === 0 ? "Checks: " : "  "}${text}`, keep }));
}

function attemptLines(ledger: WorkLedger, keepLatestOnly: boolean): CardLine[] {
  if (ledger.failedAttempts.length === 0) return [];
  const attempts = keepLatestOnly ? ledger.failedAttempts.slice(-1) : ledger.failedAttempts;
  return attempts.map((attempt, index) => {
    const path = attempt.path ? ` ${oneLine(attempt.path)}` : "";
    const line = `${oneLine(attempt.tool)}${path} (${capped(attempt.reason, 200)}, ${attempt.count}x)`;
    return {
      text: `${index === 0 ? "Tried and failed: " : "  "}${line}`,
      keep: index === attempts.length - 1,
    };
  });
}

function blockerLines(ledger: WorkLedger): CardLine[] {
  return ledger.blockers.slice(-5).map((blocker, index) => {
    const line = `${blocker.kind}: ${oneLine(blocker.detail)}`;
    return { text: `${index === 0 ? "Blocked by: " : "  "}${line}` };
  });
}

function helperLines(helpers: HelperSummary[]): CardLine[] {
  const visible = helpers.slice(0, 12);
  if (visible.length === 0) return [];
  return [
    { text: "Helpers:" },
    ...visible.map((helper) => ({
      text: `  ${capped(helper.name, 40)}${capped(helper.signature, 200)} — ${capped(oneLine(helper.doc), 200)}${helper.quarantined ? " (quarantined)" : ""}`,
    })),
  ];
}

function renderLines(
  ledger: WorkLedger,
  audience: "maker" | "selector" | "review",
  opts: {
    compressOlderGreen: boolean;
    keepOptionalContext: boolean;
    keepUntouchedOutlines: boolean;
    keepLatestAttemptOnly: boolean;
    helpers: HelperSummary[];
    visibleFiles: LedgerFile[];
    hiddenFiles: number;
  },
): CardLine[] {
  const lines: CardLine[] = [{ text: `Objective: ${capped(ledger.objective, 600)}`, keep: true }];
  for (const line of requirementLines(ledger)) lines.push(line);
  for (const line of deliverableLines(ledger.deliverables)) lines.push(line);
  if (audience === "maker") {
    for (const line of helperLines(opts.helpers)) lines.push(line);
  }
  if (ledger.refusal?.trim()) {
    lines.push({ text: `Refused completion: ${oneLine(ledger.refusal)}`, keep: true });
  }
  if (opts.keepOptionalContext) {
    if (ledger.gaps?.length) lines.push({ text: `Coverage gap: ${ledger.gaps.map(oneLine).join("; ")}` });
    if (ledger.plan?.trim()) lines.push({ text: capped(`Plan (yours): ${ledger.plan}`, 1_500) });
    if (audience === "selector" && ledger.suggestion) {
      const { id, why } = ledger.suggestion;
      lines.push({ text: `Suggested next (yours): ${oneLine(id)} — ${oneLine(why)}` });
    }
  }
  if (ledger.files.length > 0) {
    lines.push({ text: "Files you have worked on (current version):" });
    for (const file of opts.visibleFiles) {
      for (const text of fileLines(file, audience, opts.keepUntouchedOutlines)) lines.push({ text });
    }
    if (opts.hiddenFiles > 0) lines.push({ text: `  and ${opts.hiddenFiles} more` });
  }
  for (const line of attemptLines(ledger, opts.keepLatestAttemptOnly)) lines.push(line);
  for (const path of ledger.writeConflicts?.slice(-5) ?? []) {
    lines.push({ text: `Note: ${capped(path, 200)} was last written by another task` });
  }
  for (const line of checkLines(ledger, opts.compressOlderGreen)) lines.push(line);
  for (const line of blockerLines(ledger)) lines.push(line);
  if (ledger.lastReport?.trim()) {
    const escaped = oneLine(ledger.lastReport).replace(/[\\"]/g, "\\$&");
    lines.push({ text: `Last report (yours, ${boundaryLabel(ledger)}): "${ellipsize(escaped, 800)}"` });
  }
  if (ledger.nextAction?.trim()) {
    lines.push({ text: `Next (yours): ${oneLine(ledger.nextAction)}`, keep: true });
  }
  return lines;
}

function truncateCard(lines: CardLine[], footer: string, cap: number): string {
  const tail = `[state card truncated]\n${footer}`;
  const available = cap - tail.length;
  const kept = lines.filter((line) => line.keep);
  const keptLength = kept.reduce((length, { text }) => length + text.length + 1, 0);
  // Keep the bounded check diagnostic intact. Share the rest among the other protected lines.
  const full = kept.filter((line) => line.keep === "full");
  const fullLength = full.reduce((length, { text }) => length + text.length + 1, 0);
  const limit = keptLength <= available ? Infinity : Math.floor((available - fullLength) / (kept.length - full.length)) - 1;
  let spare = available - kept.reduce((length, { text, keep }) =>
    length + (keep === "full" ? text.length : Math.min(text.length, limit)) + 1, 0);
  const body: string[] = [];
  for (const { text, keep } of lines) {
    if (keep) {
      body.push(keep === "full" ? text : ellipsize(text, limit));
    } else if (spare > 1) {
      const fitted = ellipsize(text, spare - 1);
      body.push(fitted);
      spare -= fitted.length + 1;
    }
  }
  return [...body, tail].join("\n");
}

export function renderStateCard(ledger: WorkLedger, options: {
  audience: "maker" | "selector" | "review";
  budget: StateCardBudget;
  resumeNote?: string;
  helpers?: HelperSummary[];
}): string {
  const { audience, budget, resumeNote } = options;
  const cap = STATE_CARD_CAPS[audience];
  const attachmentBudget = budget.attachmentsLeft === undefined ? "" : ` · ${budget.attachmentsLeft} attachments left`;
  const segmentLabel = budget.segmentsLeft === 1 ? "segment" : "segments";
  const budgetLine = `Budget: segment ${Math.max(1, ledger.segment)} · ${budget.segmentsLeft} ${segmentLabel} left · ${lineCountMinutes(budget.segmentMsLeft)} min left in segment · ${lineCountMinutes(budget.sessionMsLeft)} min left in session${attachmentBudget}`;
  const note = resumeNote ? oneLine(resumeNote) : "";
  const footer = note ? `${ellipsize(`Resume note: ${note}`, 600)}\n${budgetLine}` : budgetLine;
  const opts = {
    compressOlderGreen: false,
    keepOptionalContext: true,
    keepUntouchedOutlines: true,
    keepLatestAttemptOnly: false,
    helpers: audience === "maker" ? (options.helpers ?? []).slice(0, 12) : [],
    visibleFiles: [...ledger.files],
    hiddenFiles: 0,
  };
  let lines = renderLines(ledger, audience, opts);
  const overCap = () => lines.reduce((length, { text }) => length + text.length + 1, footer.length) > cap;
  if (overCap()) {
    opts.compressOlderGreen = true;
    lines = renderLines(ledger, audience, opts);
  }
  if (overCap()) {
    opts.keepOptionalContext = false;
    lines = renderLines(ledger, audience, opts);
  }
  if (overCap() && audience === "maker" && opts.helpers.length > 0) {
    opts.helpers = [];
    lines = renderLines(ledger, audience, opts);
  }
  if (overCap() && audience === "maker") {
    opts.keepUntouchedOutlines = false;
    lines = renderLines(ledger, audience, opts);
  }
  if (overCap()) {
    opts.keepLatestAttemptOnly = true;
    lines = renderLines(ledger, audience, opts);
  }
  while (overCap() && opts.visibleFiles.length > 0) {
    // Drop older, untouched files before written files; among equal priority, retain newer paths.
    let removable = opts.visibleFiles.findIndex((file) => !file.written);
    if (removable < 0) removable = 0;
    opts.visibleFiles = opts.visibleFiles.filter((_file, index) => index !== removable);
    opts.hiddenFiles += 1;
    lines = renderLines(ledger, audience, opts);
  }
  if (overCap()) return truncateCard(lines, footer, cap);
  return [...lines.map(({ text }) => text), footer].join("\n");
}
