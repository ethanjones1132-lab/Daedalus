import { defaultConfig, type JarvisConfig } from "../config";
import type { TurnBudget } from "../orchestration/turn-budget";
import type { ExecutionContext } from "../tool-runtime";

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

type RequestApproval = NonNullable<ExecutionContext["requestApproval"]>;

/** Pause both the turn budget and the segment's outer wall while approval is pending. */
export function createWorkSegmentApproval(budget: TurnBudget, deadlineAt: number, now = Date.now) {
  let activeWaits = 0;
  let waitStartedAt = 0;
  let settledWaitMs = 0;

  return {
    liveDeadlineAt() {
      const current = now();
      const pendingWaitMs = activeWaits > 0 ? Math.max(0, current - waitStartedAt) : 0;
      return Math.min(deadlineAt + settledWaitMs + pendingWaitMs, current + budget.remainingMs(current));
    },
    wrapApproval(requestApproval: RequestApproval): RequestApproval {
      return async (request) => {
        const startedAt = now();
        const resumeBudget = budget.pauseForApproval(startedAt);
        if (activeWaits++ === 0) waitStartedAt = startedAt;
        try {
          return await requestApproval(request);
        } finally {
          const resumedAt = now();
          resumeBudget(resumedAt);
          if (--activeWaits === 0) settledWaitMs += Math.max(0, resumedAt - waitStartedAt);
        }
      };
    },
  };
}

/** Stage tool approvals must pause the same segment clock as selector tool approvals. */
export function wrapStageApproval(
  segmentApproval: Pick<ReturnType<typeof createWorkSegmentApproval>, "wrapApproval">,
  stageApproval: RequestApproval,
): RequestApproval {
  return segmentApproval.wrapApproval(stageApproval);
}

/**
 * Track the wall time a work session spends waiting on tool approvals so the
 * session deadline can move forward by that amount. Concurrent waits share one
 * wall interval: the clock counts real time elapsed, not the sum of overlaps.
 */
export function createSessionApprovalClock(now = Date.now): {
  wrap<A extends unknown[], R>(fn: (...args: A) => Promise<R>): (...args: A) => Promise<R>;
  waitedMs(): number;
} {
  let activeWaits = 0;
  let waitStartedAt = 0;
  let settledWaitMs = 0;

  return {
    wrap<A extends unknown[], R>(fn: (...args: A) => Promise<R>): (...args: A) => Promise<R> {
      return async (...args) => {
        const startedAt = now();
        if (activeWaits++ === 0) waitStartedAt = startedAt;
        try {
          return await fn(...args);
        } finally {
          const settledAt = now();
          if (--activeWaits === 0) settledWaitMs += Math.max(0, settledAt - waitStartedAt);
        }
      };
    },
    waitedMs() {
      const current = now();
      const pendingWaitMs = activeWaits > 0 ? Math.max(0, current - waitStartedAt) : 0;
      return settledWaitMs + pendingWaitMs;
    },
  };
}
