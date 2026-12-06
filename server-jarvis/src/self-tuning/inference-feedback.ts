import { jarvisStateRoot } from "../state-root";
/**
 * Operational inference-feedback loader.
 *
 * Domain ownership:
 * - This path is **immediate operational feedback** from the cron-produced
 *   inference-feedback report (routing score deltas, stage adjustments,
 *   empirical first-token budgets, model capability nudges). It is NOT the
 *   staged shadow→canary→promote lifecycle.
 * - Explicit staged proposals for routing / budget / recovery go through
 *   `ConductorLearningLoop.proposeStagedPolicy` → policy-staging holdback.
 * - Instruction A/B and per-agent capability deltas remain immediate via
 *   conductor-learning (optimizeAndApply / selectInstructionVariants).
 *
 * Promote/rollback of staged policy merges keys into the same maps without
 * clobbering concurrent operational feedback for keys outside the snapshot.
 */
import { existsSync, readFileSync } from "node:fs";
import { homedir } from "node:os";
import { join } from "node:path";
import { clearInferenceFeedbackState, getLearnedPoolState, recordInferenceFeedbackExpiry } from "./learned-pool-state";
import { reapplyProductionPolicySnapshot } from "./policy-staging";

export interface FeedbackApplyResult {
  applied: number;
  ignored: number;
  reason?: "missing" | "invalid" | "expired";
  /**
   * Deadline of the report now in force, as a normalized ISO-8601 string.
   * Absent when nothing was applied. The learned values are re-validated
   * against this instant on every read, so it is the operator-visible
   * statement of how long this policy can still steer routing.
   */
  expiresAt?: string;
}

export function inferenceFeedbackPath(): string {
  return join(jarvisStateRoot(), "inference-feedback.json");
}

function finiteClamped(value: unknown, low: number, high: number): number | undefined {
  const numeric = Number(value);
  if (!Number.isFinite(numeric)) return undefined;
  return Math.max(low, Math.min(high, numeric));
}

/**
 * Apply operational inference-feedback into live learned-pool maps immediately.
 * Staged policy proposals must not use this path — use proposeStagedPolicy.
 *
 * Always clears the four cron-managed maps first, then reloads feedback, then
 * re-merges staged production so a promote cannot be undone in-process by a
 * feedback refresh (until restart would re-load policy-versions.json).
 *
 * Every accepted value is stamped with the report's `expires_at`, so a producer
 * that never re-runs cannot leave one measurement steering routing and the
 * first-token watchdog past its deadline (see `learned-pool-state`).
 */
export function applyInferenceFeedback(
  value: unknown,
  options: { now?: Date } = {},
): FeedbackApplyResult {
  clearInferenceFeedbackState();
  try {
    if (!value || typeof value !== "object") return { applied: 0, ignored: 0, reason: "invalid" };
    const report = value as Record<string, any>;
    if (report.schema_version !== 1 || !report.routing_policy?.model_adjustments) {
      return { applied: 0, ignored: 0, reason: "invalid" };
    }
    const expiresAt = Date.parse(String(report.expires_at ?? ""));
    if (!Number.isFinite(expiresAt) || expiresAt <= (options.now ?? new Date()).getTime()) {
      return { applied: 0, ignored: 0, reason: "expired" };
    }

    const state = getLearnedPoolState();
    const minSamples = Math.max(1, Number(report.routing_policy.min_samples) || 1);
    let applied = 0;
    let ignored = 0;
    for (const [key, raw] of Object.entries(report.routing_policy.model_adjustments as Record<string, any>)) {
      if (!key.includes(":") || !raw || typeof raw !== "object" || Number(raw.sample_count) < minSamples) {
        ignored += 1;
        continue;
      }
      const routing = finiteClamped(raw.routing_score_delta, -0.25, 0.15);
      const speed = finiteClamped(raw.speed_capability_delta, -0.15, 0.10);
      const reliability = finiteClamped(raw.reliability_capability_delta, -0.15, 0.10);
      const firstToken = finiteClamped(raw.first_token_timeout_ms, 1_000, 55_000);
      if (routing !== undefined) {
        state.modelRoutingScoreDeltas.set(key, routing);
        recordInferenceFeedbackExpiry("modelRoutingScoreDeltas", key, expiresAt, state);
      }
      const deltas: Record<string, number> = {};
      if (speed !== undefined) deltas.speed = speed;
      if (reliability !== undefined) deltas.json_reliability = reliability;
      if (Object.keys(deltas).length > 0) {
        state.modelCapabilityDeltas.set(key, deltas);
        recordInferenceFeedbackExpiry("modelCapabilityDeltas", key, expiresAt, state);
      }
      if (firstToken !== undefined) {
        state.modelFirstTokenTimeouts.set(key, firstToken);
        recordInferenceFeedbackExpiry("modelFirstTokenTimeouts", key, expiresAt, state);
      }
      applied += 1;
    }
    for (const [key, raw] of Object.entries(report.routing_policy.stage_adjustments ?? {})) {
      if (key.split(":").length < 3 || !raw || typeof raw !== "object") {
        ignored += 1;
        continue;
      }
      const stageAdj = raw as Record<string, unknown>;
      const sampleCount = Number(stageAdj.sample_count);
      if (!Number.isFinite(sampleCount) || sampleCount < minSamples) {
        ignored += 1;
        continue;
      }
      const routing = finiteClamped(stageAdj.routing_score_delta, -0.25, 0.15);
      if (routing !== undefined) {
        state.stageModelRoutingScoreDeltas.set(key, routing);
        recordInferenceFeedbackExpiry("stageModelRoutingScoreDeltas", key, expiresAt, state);
      }
      applied += 1;
    }
    return { applied, ignored, reason: undefined, expiresAt: new Date(expiresAt).toISOString() };
  } finally {
    // Promote keys share these maps; re-merge so cron refresh cannot undo production.
    reapplyProductionPolicySnapshot();
  }
}

export function loadInferenceFeedback(path = inferenceFeedbackPath()): FeedbackApplyResult {
  if (!existsSync(path)) {
    clearInferenceFeedbackState();
    reapplyProductionPolicySnapshot();
    return { applied: 0, ignored: 0, reason: "missing" };
  }
  try {
    return applyInferenceFeedback(JSON.parse(readFileSync(path, "utf8")));
  } catch {
    clearInferenceFeedbackState();
    reapplyProductionPolicySnapshot();
    return { applied: 0, ignored: 0, reason: "invalid" };
  }
}
