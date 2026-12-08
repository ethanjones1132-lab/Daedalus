import { defaultConfig, type JarvisConfig } from "../config";
import type { TurnBudget } from "../orchestration/turn-budget";

export interface WorkSessionLimits {
  maxWallMs: number;
  maxSegments: number;
  noProgressSegments: number;
  segmentMs: number;
  maxTokens: number | null;
}

const DEFAULTS = defaultConfig().orchestrator.work_session!;

function boundedInteger(value: unknown, fallback: number, minimum: number, maximum: number): number {
  if (typeof value !== "number" || !Number.isFinite(value) || value === 0) return fallback;
  return Math.floor(Math.max(minimum, Math.min(maximum, value)));
}

function tokenLimit(value: unknown): number | null {
  return typeof value === "number" && Number.isInteger(value) && value > 0 ? value : null;
}

export function resolveWorkSessionLimits(cfg: JarvisConfig): WorkSessionLimits {
  const saved = cfg.orchestrator?.work_session;

  return {
    maxWallMs: boundedInteger(saved?.max_wall_ms, DEFAULTS.max_wall_ms, 300_000, 14_400_000),
    maxSegments: boundedInteger(saved?.max_segments, DEFAULTS.max_segments, 1, 24),
    noProgressSegments: boundedInteger(saved?.no_progress_segments, DEFAULTS.no_progress_segments, 1, 6),
    segmentMs: boundedInteger(saved?.segment_ms, DEFAULTS.segment_ms, 300_000, 1_800_000),
    maxTokens: tokenLimit(saved?.max_tokens),
  };
}

/** Clamp a fresh segment budget to its absolute work-session segment deadline. */
export function capWorkSegmentBudget(budget: TurnBudget, deadlineAt: number): void {
  budget.deadlineAt = Math.min(budget.deadlineAt, deadlineAt);
  budget.turn_ms = Math.max(0, Math.min(budget.turn_ms, budget.deadlineAt - budget.startedAt));
  for (const [stage, milliseconds] of Object.entries(budget.stage_ms)) {
    budget.stage_ms[stage] = Math.min(milliseconds, budget.turn_ms);
  }
}

/** Grant local warmup, browser repair, or productive progress without crossing the segment wall. */
export function extendWorkSegmentBudget(
  budget: TurnBudget,
  stage: string,
  requestedMs: number,
  deadlineAt: number,
): number {
  const grantMs = Math.min(Math.max(0, requestedMs), Math.max(0, deadlineAt - budget.deadlineAt));
  if (grantMs > 0) budget.extendForLocalModelWarmup(stage, grantMs);
  return grantMs;
}
