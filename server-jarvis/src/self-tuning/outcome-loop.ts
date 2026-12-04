/**
 * M7 — close the self-tuning loop.
 *
 * Flow:
 *  1. `applyTuningProposal` marks applied + snapshots baseline success rate
 *  2. Subsequent completed agent runs accumulate for the proposal's task_type
 *  3. Once ≥ minSamples post-apply runs exist, write a `tuning_outcomes` row
 *     with measured vs baseline and improved true/false
 *
 * A row is written only when `decideProposalMeasurement` can actually compare
 * two rates. A window with too few known outcomes, or a proposal whose baseline
 * was never measurable, stays pending and unmeasured rather than being recorded
 * as an `improved` verdict against a fabricated zero.
 *
 * Call `evaluatePendingTuningOutcomes` from completeAgentRun (or a cron) so
 * outcomes get written without a separate offline job.
 */

import {
  SelfTuningStore,
  type TuningOutcome,
} from "./store";
import {
  DEFAULT_MIN_POST_APPLY_SAMPLES,
  decideProposalMeasurement,
  postApplyRuns,
} from "./tuning-measurement";

export { DEFAULT_MIN_POST_APPLY_SAMPLES, postApplyRuns };

export interface EvaluatePendingOptions {
  minSamples?: number;
}

/**
 * For each applied proposal without an outcome yet, if enough post-apply
 * completed runs of the same task_type exist, measure success rate vs the
 * baseline captured at apply time and record a tuning_outcomes row.
 *
 * @returns outcomes written on this pass (empty when nothing was ready).
 */
export function evaluatePendingTuningOutcomes(
  store: SelfTuningStore,
  opts: EvaluatePendingOptions = {},
): TuningOutcome[] {
  const minSamples = Math.max(1, opts.minSamples ?? DEFAULT_MIN_POST_APPLY_SAMPLES);
  const pending = store.getProposalsPendingMeasurement();
  const permanentlyUnmeasurable: Array<{
    id: string;
    reason: "baseline_unavailable" | "apply_snapshot_unavailable";
  }> = [];
  const eligible: typeof pending = [];
  for (const prop of pending) {
    if (prop.baseline_success_rate == null) {
      permanentlyUnmeasurable.push({ id: prop.id, reason: "baseline_unavailable" });
    } else if (prop.pre_apply_run_ids == null && prop.pre_apply_run_count == null && !prop.applied_at) {
      permanentlyUnmeasurable.push({ id: prop.id, reason: "apply_snapshot_unavailable" });
    } else {
      eligible.push(prop);
    }
  }
  store.closeUnmeasurableTuningProposals(permanentlyUnmeasurable);

  // Each completed-run history is immutable for this evaluation pass. Reuse it
  // for every proposal of that task type instead of issuing a query per row.
  const runsByTaskType = new Map<string, ReturnType<SelfTuningStore["getCompletedAgentRunsForTaskType"]>>();
  for (const prop of eligible) {
    if (!runsByTaskType.has(prop.task_type)) {
      runsByTaskType.set(prop.task_type, store.getCompletedAgentRunsForTaskType(prop.task_type));
    }
  }

  const measurements: Array<{ proposalId: string; measurement: {
    measured: number; baseline: number; improved: boolean; sample_n: number; notes: string;
  } }> = [];
  for (const prop of eligible) {
    const verdict = decideProposalMeasurement({
      proposal: prop,
      outcome: null,
      completedRuns: runsByTaskType.get(prop.task_type) ?? [],
      minSamples,
    });
    if (verdict.state !== "measured") continue;
    const measured = verdict.measured as number;
    const baseline = verdict.baseline as number;
    measurements.push({
      proposalId: prop.id,
      measurement: {
        measured,
        baseline,
        improved: verdict.improved === 1,
        sample_n: verdict.sample_n,
        notes: `task_type=${prop.task_type} proposal_type=${prop.proposal_type}: ` +
          `post-apply success_rate=${measured.toFixed(3)} vs baseline=${baseline.toFixed(3)} ` +
          `over sample_n=${verdict.sample_n} (min=${minSamples})`,
      },
    });
  }

  return store.recordTuningOutcomes(measurements);
}
