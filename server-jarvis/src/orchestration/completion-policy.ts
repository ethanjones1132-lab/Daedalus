import type { CheckResult } from "./check-runner";
import type { TaskRunStatus } from "./task-run";

export type PersistedRunOutcome = "success" | "degraded" | "failed" | "partial";

export interface CompletionDecisionInput {
  pipelineOutcome: PersistedRunOutcome;
  reconciledStatus: TaskRunStatus;
  writeIntent: boolean;
  repeated: boolean;
  checkResult?: CheckResult;
  /**
   * True when at least one write-effect tool call landed successfully this turn.
   *
   * 2026-08-05: verification used to hinge on `writeIntent` alone. That flag
   * lives on the task-run contract, and a continuation that mints a fresh
   * contract sets it false — so a turn that wrote 21 files to a JUCE plugin and
   * never compiled fell through to `non_write_complete` and persisted as
   * success with `check_tier="none"`. Landed writes are ground truth; a
   * classification is not.
   */
  wroteCode?: boolean;
  /**
   * The turn's classified requirement. `full_execution` demands verification
   * on its own, so a write turn whose contract flag was lost still fails
   * closed rather than reporting success unverified.
   */
  requirement?: string;
  /**
   * Every successful write this turn was a data file (.txt/.csv/.tsv)
   * and each of those paths was read back afterwards. A text report does not
   * need a compiler. Source writes never qualify.
   */
  readBackVerified?: boolean;
}

/**
 * Whether this turn must produce an authoritative check before it may persist
 * as success. Any one of: the sticky contract flag, a landed write, or a
 * full_execution requirement.
 */
export function requiresVerification(input: CompletionDecisionInput): boolean {
  return input.writeIntent
    || input.wroteCode === true
    || input.requirement === "full_execution";
}

export interface CompletionDecision {
  taskStatus: TaskRunStatus;
  runOutcome: PersistedRunOutcome;
  reason:
    | "pipeline_failed"
    | "pipeline_partial"
    | "pipeline_degraded"
    | "repetition_detected"
    | "task_plan_open"
    | "write_unverified"
    | "readback_verified"
    | "verification_failed"
    | "verified_complete"
    | "non_write_complete"
    | "answer_delivered";
}

const DATA_FILE = /\.(?:txt|csv|tsv)$/i;
const SOURCE_FILE = /\.(?:c|cc|cpp|cs|css|go|h|hpp|html|java|js|jsx|kt|kts|lua|mjs|php|ps1|py|rb|rs|scala|sh|svelte|swift|ts|tsx|vue)$/i;
const WRITE_NAMES = new Set(["write_file", "edit_file", "multi_edit", "apply_patch"]);

function callPath(call: { arguments?: Record<string, unknown> }): string {
  const args = call.arguments ?? {};
  for (const key of ["path", "file_path", "target_path", "target"]) {
    const value = args[key];
    if (typeof value === "string" && value.trim()) return value.trim().replace(/\\/g, "/").toLowerCase();
  }
  return "";
}

/**
 * True when the turn's writes are data files and each one was read back
 * after it was written. Used so a correct `reorder.txt` is not marked
 * unverified for lack of a test runner.
 */
export function dataFileReadBackVerified(
  calls: readonly { name: string; is_error?: boolean; arguments?: Record<string, unknown> }[],
): boolean {
  const writeIndexes = calls.flatMap((call, index) =>
    !call.is_error && WRITE_NAMES.has(call.name) ? [index] : []);
  if (writeIndexes.length === 0) return false;
  for (const index of writeIndexes) {
    const target = callPath(calls[index]!);
    if (!target || !DATA_FILE.test(target) || SOURCE_FILE.test(target)) return false;
    const readBack = calls.slice(index + 1).some((call) =>
      !call.is_error && call.name === "read_file" && callPath(call) === target);
    if (!readBack) return false;
  }
  return true;
}

export function isAuthoritativelyGreen(check: CheckResult | undefined): boolean {
  return Boolean(check && check.tier !== "none" && check.ran && check.passed === true);
}

/** Severity rank for outcome floors: higher means stricter / worse. */
const OUTCOME_SEVERITY: Record<PersistedRunOutcome, number> = {
  success: 0,
  degraded: 1,
  partial: 2,
  failed: 3,
};

/**
 * Apply a verification reward floor only when it makes the outcome stricter.
 * Prevents mapCheckToReward success floors from promoting partial/degraded
 * fail-closed decisions (e.g. write_unverified, pipeline_partial) to success.
 */
export function applyStricterOutcomeFloor(
  base: PersistedRunOutcome,
  floor: PersistedRunOutcome | null | undefined,
): PersistedRunOutcome {
  if (floor == null) return base;
  return OUTCOME_SEVERITY[floor] > OUTCOME_SEVERITY[base] ? floor : base;
}

export function decideCompletion(input: CompletionDecisionInput): CompletionDecision {
  if (input.pipelineOutcome === "failed" || input.reconciledStatus === "failed") {
    return { taskStatus: "failed", runOutcome: "failed", reason: "pipeline_failed" };
  }
  if (input.repeated) {
    return { taskStatus: "paused", runOutcome: "degraded", reason: "repetition_detected" };
  }
  if (input.pipelineOutcome === "partial") {
    return { taskStatus: "paused", runOutcome: "partial", reason: "pipeline_partial" };
  }
  if (input.pipelineOutcome === "degraded") {
    if (requiresVerification(input) && input.checkResult?.passed === false) {
      return { taskStatus: "paused", runOutcome: "partial", reason: "verification_failed" };
    }
    return { taskStatus: "paused", runOutcome: "degraded", reason: "pipeline_degraded" };
  }
  // A question that only needs an answer (conversational / answer_only), with
  // no write intent and nothing written: the delivered answer is the work. The
  // quick-answer path seeds a one-step plan that no stage can verify, so before
  // 2026-11-07 every such answer ended `partial` with `task_plan_open` (audit
  // 2026-10-29 finding 2, reproduced: "2 + 2 = 4." reported partial). Only a
  // still-active plan qualifies; paused or blocked plans stay partial.
  if (
    (input.requirement === "conversational" || input.requirement === "answer_only")
    && !requiresVerification(input)
    && input.reconciledStatus === "active"
  ) {
    return { taskStatus: "completed", runOutcome: "success", reason: "answer_delivered" };
  }
  if (input.reconciledStatus !== "completed") {
    return { taskStatus: input.reconciledStatus, runOutcome: "partial", reason: "task_plan_open" };
  }
  const mustVerify = requiresVerification(input);
  if (mustVerify && input.checkResult?.passed === false) {
    return { taskStatus: "paused", runOutcome: "partial", reason: "verification_failed" };
  }
  if (mustVerify && input.readBackVerified === true && !isAuthoritativelyGreen(input.checkResult)) {
    return { taskStatus: "completed", runOutcome: "success", reason: "readback_verified" };
  }
  if (mustVerify && !isAuthoritativelyGreen(input.checkResult)) {
    return { taskStatus: "paused", runOutcome: "partial", reason: "write_unverified" };
  }
  if (mustVerify) {
    return { taskStatus: "completed", runOutcome: "success", reason: "verified_complete" };
  }
  // pipelineOutcome is "success" here — failed/partial/degraded already returned.
  return {
    taskStatus: "completed",
    runOutcome: "success",
    reason: "non_write_complete",
  };
}
