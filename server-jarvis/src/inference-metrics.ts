// ═══════════════════════════════════════════════════════════════
// Inference metrics — in-process ring buffer (Phase 2.3)
// ═══════════════════════════════════════════════════════════════
//
// Keeps the last RING_SIZE per-request observations in memory with zero
// external dependencies. Consumed by GET /health/inference so the UI
// (SystemHealthView) can show per-backend latency/error/usage without
// reading log files.
//
// Call `recordInference` at the end of each successful or failed inference
// turn. Read the snapshot with `inferenceMetricsSnapshot`.
//
// Track A (Conductor Evolution): the snapshot also folds in the conductor
// KV/prefix-reuse window from `./orchestration/conductor-metrics` so the
// same dashboard can show "is the warm Ollama conductor actually reusing
// its prefix on turn 2+?" without a second fetch. The import is
// dependency-safe: conductor-metrics does not import inference-metrics
// (verified — the dependency graph is one-way).

// The set of backends the inference observability layer tracks. It includes
// every routable AgentPool provider (OpenRouter, OpenCode, Ollama, llama.cpp,
// vLLM) plus the direct Claude CLI path so per-turn metrics can preserve the
// provider that handled the request instead of collapsing it into a selected
// default.
import {
  conductorCacheSnapshot,
  type ConductorCacheRecord,
} from "./orchestration/conductor-metrics";

export type Backend = "ollama" | "llama_cpp" | "openrouter" | "claude_cli" | "opencode_zen" | "opencode_go" | "vllm";

/**
 * Map a provider string from the orchestrator's pool (`poolProvider`,
 * `actualProviderUsed`) to the `Backend` enum used by `recordInference`. The
 * pool emits provider names from `OrchestratorAgent.provider`; the configured
 * `active_backend` can be used only when the orchestrator failed before it
 * recorded a provider. Unknown provider strings fall back to the selected
 * backend so a future provider does not create an invalid metrics bucket.
 */
export function backendForProvider(
  provider: string | undefined,
  fallback?: string,
): Backend {
  switch (provider) {
    case "ollama":
    case "llama_cpp":
    case "openrouter":
    case "claude_cli":
    case "opencode_zen":
    case "opencode_go":
    case "vllm":
      return provider;
    default:
      if (fallback === "ollama") return "ollama";
      if (fallback === "llama_cpp") return "llama_cpp";
      if (fallback === "claude_cli") return "claude_cli";
      return "openrouter";
  }
}

export interface CascadeTelemetry {
  attempts: number;
  used: boolean;
  depth: number;
  reason?: string;
}

export interface FirstTokenProgress {
  /** Any model output arrived, including hidden reasoning. Used by watchdogs. */
  transportReceived: boolean;
  /** User-visible prose or a tool call arrived. Used by TTFT telemetry. */
  visibleReceived: boolean;
  /** Milliseconds to the first visible token/tool call, recorded once. */
  firstTokenMs?: number;
}

/**
 * Keep transport liveness separate from visible first-token telemetry.
 * Providers may stream hidden reasoning before answer prose; treating that as
 * the visible token used to prevent the later real token from being timed,
 * causing successful stages to fall back to their full duration as TTFT.
 */
export function observeFirstTokenProgress(
  current: FirstTokenProgress | undefined,
  kind: "transport" | "visible",
  elapsedMs: number,
): FirstTokenProgress {
  const previous = current ?? {
    transportReceived: false,
    visibleReceived: false,
    firstTokenMs: undefined,
  };
  const elapsed = Number.isFinite(elapsedMs)
    ? Math.max(0, Math.round(elapsedMs))
    : 0;
  if (kind === "transport") {
    return { ...previous, transportReceived: true };
  }
  return {
    transportReceived: true,
    visibleReceived: true,
    firstTokenMs: previous.firstTokenMs ?? elapsed,
  };
}

/**
 * Normalize fallback metadata at the stage boundary. Historically index.ts
 * used `excludeModels.size`, which is only an outer retry proxy and remains
 * zero when chatCompletionWithFallback internally retries 429s or advances a
 * cascade. The provider result is authoritative; outer exclusions are kept
 * only when they represent additional empty/stall advances.
 */
export function resolveCascadeTelemetry(
  result: { retries?: number; fallback_depth?: number; fallback_reason?: string } | undefined,
  outerExclusions = 0,
): CascadeTelemetry {
  const providerRetries = Math.max(0, Number(result?.retries ?? 0));
  const attempts = Math.max(providerRetries, Math.max(0, outerExclusions));
  return {
    attempts,
    used: attempts > 0,
    depth: Math.max(0, Number(result?.fallback_depth ?? 0)),
    ...(result?.fallback_reason ? { reason: result.fallback_reason } : {}),
  };
}

export interface InferenceRecord {
  ts: number;       // unix ms
  backend: Backend;
  model: string;
  ok: boolean;
  latency_ms: number;
  tokens_in: number;
  tokens_out: number;
  error?: string;   // set when ok=false
  fallback_used?: boolean;
  /** OpenRouter fallback-chain retry count for this turn (0 = primary succeeded). */
  retry_count?: number;
  /** Model actually used when a fallback chain was engaged. */
  fallback_model?: string;
}

export type InferenceAttemptOutcome =
  | "success"
  | "truncated"
  | "first_token_timeout"
  | "stream_idle_timeout"
  | "visible_progress_timeout"
  | "degenerate_stream"
  | "empty_completion"
  | "http_error"
  | "network_error"
  | "request_timeout"
  | "cancelled";

export interface InferenceAttemptRecord {
  ts: number;
  session_id?: string;
  run_id?: string;
  stage: string;
  provider: Backend;
  model: string;
  outcome: InferenceAttemptOutcome;
  latency_ms: number;
  first_token_ms?: number;
  fallback_attempt: number;
}

const RING_SIZE = 200;
const ring: InferenceRecord[] = [];
let ringHead = 0;
const attemptRing: InferenceAttemptRecord[] = [];
let attemptRingHead = 0;

export function recordInference(rec: InferenceRecord): void {
  ring[ringHead % RING_SIZE] = rec;
  ringHead += 1;
}

export function recordInferenceAttempt(rec: InferenceAttemptRecord): void {
  attemptRing[attemptRingHead % RING_SIZE] = rec;
  attemptRingHead += 1;
}

/** Start one request observation. The returned finisher is idempotent, so a
 * response path that is handled by both a retry branch and an outer catch can
 * never count the same HTTP request twice. The record contains attribution and
 * timing only; prompts, completions, and tool output are never accepted here.
 */
export function startInferenceAttempt(input: {
  session_id?: string;
  run_id?: string;
  stage: string;
  provider: Backend;
  model: string;
  fallback_attempt?: number;
}, now: () => number = Date.now): (outcome: InferenceAttemptOutcome, firstTokenMs?: number) => boolean {
  const startedAt = now();
  let recorded = false;
  return (outcome, firstTokenMs) => {
    if (recorded) return false;
    recorded = true;
    const completedAt = now();
    recordInferenceAttempt({
      ...(input.session_id ? { session_id: input.session_id } : {}),
      ...(input.run_id ? { run_id: input.run_id } : {}),
      ts: completedAt,
      stage: input.stage,
      provider: input.provider,
      model: input.model,
      outcome,
      latency_ms: Math.max(0, completedAt - startedAt),
      ...(firstTokenMs !== undefined ? { first_token_ms: firstTokenMs } : {}),
      fallback_attempt: input.fallback_attempt ?? 0,
    });
    return true;
  };
}

/** Ordered oldest→newest snapshot of up to RING_SIZE recent records. */
function ringSnapshot(): InferenceRecord[] {
  if (ringHead < RING_SIZE) return ring.slice(0, ringHead);
  const tail = ringHead % RING_SIZE;
  return [...ring.slice(tail), ...ring.slice(0, tail)];
}

function attemptRingSnapshot(): InferenceAttemptRecord[] {
  if (attemptRingHead < RING_SIZE) return attemptRing.slice(0, attemptRingHead);
  const tail = attemptRingHead % RING_SIZE;
  return [...attemptRing.slice(tail), ...attemptRing.slice(0, tail)];
}

export interface BackendStats {
  backend: Backend;
  requests: number;
  errors: number;
  error_rate: number;
  p50_ms: number;
  p95_ms: number;
  total_tokens_in: number;
  total_tokens_out: number;
  last_error?: string;
  last_model?: string;
  last_ts?: number;
  /** Total retry attempts across all records for this backend (0 = no retries). */
  total_retries: number;
  /** Number of turns that engaged a fallback model. */
  fallbacks_used: number;
  last_fallback_model?: string;
}

function percentile(sorted: number[], p: number): number {
  if (!sorted.length) return 0;
  const i = Math.floor((p / 100) * (sorted.length - 1));
  return sorted[i];
}

export interface ConductorCacheSummary {
  /** Number of conductor turns in the rolling window (0 = no turns observed yet). */
  window_size: number;
  /** Fraction of turns where the warm Ollama conductor reused its prefix (0..1). */
  cache_hit_rate: number;
  /** Average prefix tokens that had to be recomputed across the window (lower = better reuse). */
  avg_prefix_recomputed: number;
  /** Last 20 raw records, oldest→newest, for drill-down. */
  records: ConductorCacheRecord[];
  /** Unix ms when this snapshot was generated. */
  generated_at: number;
}

export interface InferenceMetricsSnapshot {
  window_size: number;
  backends: BackendStats[];
  generated_at: number;
  recent_attempts: InferenceAttemptRecord[];
  /**
   * Conductor KV/prefix-reuse observability (Track A). `null` when no
   * conductor turns have been recorded yet in this Bun process — the UI
   * should render an empty/disabled state, not a "0% hit rate" that looks
   * like a real measurement.
   */
  conductor_cache: ConductorCacheSummary | null;
}

export function inferenceMetricsSnapshot(): InferenceMetricsSnapshot {
  const records = ringSnapshot();
  const byBackend = new Map<Backend, InferenceRecord[]>();
  for (const r of records) {
    const arr = byBackend.get(r.backend) ?? [];
    arr.push(r);
    byBackend.set(r.backend, arr);
  }

  const stats: BackendStats[] = [];
  for (const [backend, recs] of byBackend) {
    const errors = recs.filter((r) => !r.ok);
    const latencies = recs.map((r) => r.latency_ms).sort((a, b) => a - b);
    const last = recs[recs.length - 1];
    const retriesList = recs.map((r) => r.retry_count ?? 0);
    const totalRetries = retriesList.reduce((s, r) => s + r, 0);
    const fallbacksUsed = recs.filter((r) => !!r.fallback_used).length;
    const lastFallbackM = recs.filter((r) => r.fallback_model).map((r) => r.fallback_model).pop();
    stats.push({
      backend,
      requests: recs.length,
      errors: errors.length,
      error_rate: recs.length ? errors.length / recs.length : 0,
      p50_ms: percentile(latencies, 50),
      p95_ms: percentile(latencies, 95),
      total_tokens_in: recs.reduce((s, r) => s + r.tokens_in, 0),
      total_tokens_out: recs.reduce((s, r) => s + r.tokens_out, 0),
      last_error: errors.at(-1)?.error,
      last_model: last?.model,
      last_ts: last?.ts,
      total_retries: totalRetries,
      fallbacks_used: fallbacksUsed,
      last_fallback_model: lastFallbackM,
    });
  }

  // Conductor cache is a module-singleton ring in conductor-metrics.ts.
  // When no turns have been recorded yet, window_size is 0 — we surface
  // `null` so the UI shows a "no data" state instead of a fake "0% hit rate"
  // that looks like a real (bad) measurement.
  const conductorSnap = conductorCacheSnapshot();
  const conductor_cache: ConductorCacheSummary | null = conductorSnap.window_size === 0
    ? null
    : {
      window_size: conductorSnap.window_size,
      cache_hit_rate: conductorSnap.cache_hit_rate,
      avg_prefix_recomputed: conductorSnap.avg_prefix_recomputed,
      records: conductorSnap.records,
      generated_at: conductorSnap.generated_at,
    };

  return {
    window_size: records.length,
    backends: stats,
    generated_at: Date.now(),
    recent_attempts: attemptRingSnapshot().slice(-30),
    conductor_cache,
  };
}
