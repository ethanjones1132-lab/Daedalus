import { readdir, readFile, stat } from "node:fs/promises";
import path from "node:path";
import type { StageMove } from "../../src/harness/stages/types";
import type { WorkLedger } from "../../src/harness/work-ledger";

export interface ProbeBudget {
  requests: number;
  wallMs: number;
}

export type ProbeTarget =
  | { check: string; mustPass: true }
  | { delivered: boolean };

export interface ProbeSpec {
  id: string;
  step: 0 | 1 | 2 | 3;
  source: "replay" | "sealed";
  catalogue: string[];
  reconstruction: string;
  request: string;
  budget: ProbeBudget;
  target: ProbeTarget;
  expect?: {
    firstEditFile?: string;
    refusalIncludes?: string;
    endedBy?: string[];
    validCause?: boolean;
    noRepeatedRefusedMove?: boolean;
    untouched?: string[];
    maxAddedLines?: number;
  };
}

export type ProbeArm = "baseline" | "candidate" | "stage" | "stage-quality" | "stage-front" | "stage-front-ex";

export interface ProbeRun {
  probeId: string;
  arm: ProbeArm;
  repeat: number;
  reachedTarget: boolean;
  linesAdded: number;
  linesRemoved: number;
  scopeOk: boolean | null;
  independentCheck: "pass" | "fail" | "not_run";
  requests: number;
  promptTokens: number;
  wallMs: number;
  requestsToTarget: number | null;
  firstEditFile: string | null;
  refusedCompletions: number;
  falseCompletion: boolean;
  refusals: string[];
  approvals: number;
  approvalWaitMs: number;
  endedBy: string;
  editsApplied: number;
  editRefusals: number;
  rereads: number;
  readBacks: number;
  decisions: StageMove[];
  grantPreaccepted: boolean;
  grantAddendumPreaccepted?: boolean;
  /**
   * Flags the run actually used. `frontExamples`/`reviewVerdicts` are
   * always emitted by `run-probes.ts` now; they stay optional here only
   * so records written before Task 15 remain readable.
   */
  flags: {
    quickFixes: boolean;
    midWorkChecks: boolean;
    stageEngine: boolean;
    qualityCore: boolean;
    frontStages: boolean;
    frontExamples?: boolean;
    reviewVerdicts?: boolean;
  };
}

/** Split text into lines; a trailing newline does not add an empty line. */
function textLines(text: string): string[] {
  if (!text) return [];
  const lines = text.split(/\r?\n/);
  if (lines.at(-1) === "") lines.pop();
  return lines;
}

/**
 * Line-level difference between two text workspaces. Per file, lines are
 * counted by multiset difference: a new file adds all its lines, a deleted
 * file removes all of its lines, and duplicates only count when the counts
 * differ. Files whose text differs are reported even when the line counts
 * match (for example, after a reorder).
 */
export function workspaceDelta(before: Map<string, string>, after: Map<string, string>): { added: number; removed: number; changedFiles: string[] } {
  let added = 0;
  let removed = 0;
  const changedFiles: string[] = [];
  for (const file of [...new Set([...before.keys(), ...after.keys()])].sort()) {
    const beforeText = before.get(file);
    const afterText = after.get(file);
    // Any text difference counts as changed, including a line-ending-only edit or a reorder,
    // so an `untouched` path fails on any write to it.
    if (beforeText === afterText) continue;
    changedFiles.push(file);
    const beforeCounts = new Map<string, number>();
    const afterCounts = new Map<string, number>();
    for (const line of textLines(beforeText ?? "")) beforeCounts.set(line, (beforeCounts.get(line) ?? 0) + 1);
    for (const line of textLines(afterText ?? "")) afterCounts.set(line, (afterCounts.get(line) ?? 0) + 1);
    for (const [line, count] of afterCounts) added += Math.max(0, count - (beforeCounts.get(line) ?? 0));
    for (const [line, count] of beforeCounts) removed += Math.max(0, count - (afterCounts.get(line) ?? 0));
  }
  return { added, removed, changedFiles };
}

/**
 * The headless owner's answer to an ad hoc run_check: yes to a plain toolchain
 * command (bun, node, python, tsc) with no shell operators, no to anything else.
 */
export function probeApprovesCheck(check: string): boolean {
  const trimmed = check.trim();
  if (!trimmed || /[;&|<>`$\r\n]/.test(trimmed)) return false;
  return /^(?:bun|bunx|node|python|python3|tsc)(?:\s|$)/i.test(trimmed);
}

/**
 * The stage engine's recorded cause for stopping short: its last decision is an
 * accepted deliver_partial or ask that names a cause (Decide already checked the
 * reference exists). The selector records the same thing as a refusal or blocker.
 */
export function stageDecisionCause(ledger: WorkLedger): boolean {
  const last = (ledger.decisions ?? []).at(-1);
  return Boolean(last && last.accepted && (last.move === "deliver_partial" || last.move === "ask") && last.causeRef.trim());
}

/**
 * A final report that says the work was delivered, in either engine's words:
 * the selector's `Done D1:` / `Delivered`, or the stage report's `Outcome: done`.
 */
export function deliveredReport(text: string): boolean {
  return /\bDone\s+D\d+:|\bDelivered\b|^Outcome: done\b/im.test(text);
}

/**
 * Fill the fields a hand-written probe ledger.json may leave out of its lists,
 * so a seed that names only ids and outcomes still renders and runs.
 */
export function completeSeedLedger(ledger: WorkLedger): WorkLedger {
  return {
    ...ledger,
    requirements: (ledger.requirements ?? []).map((item) => ({ ...item, text: item.text ?? item.id, state: item.state ?? "open", evidence: item.evidence ?? null })),
    deliverables: ledger.deliverables ?? [],
    files: (ledger.files ?? []).map((file) => ({ seen: [], written: false, changedOutside: false, writtenHashes: [], ...file })),
    failedAttempts: (ledger.failedAttempts ?? []).map((item) => ({ path: null, reason: "", count: 1, boundary: "", ...item })),
    checks: (ledger.checks ?? []).map((check) => ({ ...check, excerpt: check.excerpt ?? "", fingerprint: check.fingerprint ?? null, boundary: check.boundary ?? "" })),
    blockers: (ledger.blockers ?? []).map((item) => ({ ...item, detail: item.detail ?? "", boundary: item.boundary ?? "" })),
    ...(ledger.criteria ? { criteria: ledger.criteria.map((criterion) => ({ ...criterion, text: criterion.text ?? criterion.id })) } : {}),
    ...(ledger.records ? { records: ledger.records.map((record) => ({
      exitCode: null, durationMs: 0, errors: [], errorsOmitted: 0, tail: "", boundary: "", criterionIds: [], ...record,
    })) } : {}),
  };
}

/** Load every `<dir>/<probe-id>/probe.json`, in id order. */
export async function loadProbes(dir: string): Promise<ProbeSpec[]> {
  const entries = await readdir(dir);
  const specs: ProbeSpec[] = [];
  for (const name of entries) {
    // stat follows a junction. Dirent.isDirectory() does not, and this machine uses junctions.
    if (!(await stat(path.join(dir, name))).isDirectory()) continue;
    const file = path.join(dir, name, "probe.json");
    let raw: string;
    try {
      raw = await readFile(file, "utf8");
    } catch (error) {
      if ((error as NodeJS.ErrnoException).code === "ENOENT") continue;
      throw error;
    }
    const spec = JSON.parse(raw) as ProbeSpec;
    if (spec.id !== name) throw new Error(`${file}: id must match the folder name`);
    if (![0, 1, 2, 3].includes(spec.step) || !["replay", "sealed"].includes(spec.source)) {
      throw new Error(`${file}: step must be 0-3 and source replay or sealed`);
    }
    spec.budget ??= { requests: 40, wallMs: 900_000 };
    if (!Number.isFinite(spec.budget.requests) || !Number.isFinite(spec.budget.wallMs)) {
      throw new Error(`${file}: budget must give requests and wallMs`);
    }
    if (!spec.request?.trim()) throw new Error(`${file}: request must not be empty`);
    if (!spec.target || !("delivered" in spec.target ? typeof spec.target.delivered === "boolean"
      : spec.target.mustPass === true && typeof spec.target.check === "string")) {
      throw new Error(`${file}: target must be a check or a delivered verdict`);
    }
    specs.push(spec);
  }
  return specs.sort((a, b) => a.id.localeCompare(b.id));
}
