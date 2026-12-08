import { defaultConfig, type JarvisConfig } from "../config";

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
