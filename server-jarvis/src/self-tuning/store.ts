import { isolatedTestStateRoot, jarvisStateRoot } from "../state-root";
import { Database, SQLQueryBindings } from "bun:sqlite";
import { existsSync, mkdirSync } from "fs";
import { dirname, join } from "path";
import { homedir } from "os";
import { execSync } from "child_process";
import {
  invalidTrajectoryRetentionMessage,
  isValidTrajectoryRetention,
  normalizeTrajectoryRetention,
} from "./trajectory-retention";

export interface AgentRun {
  id: string;
  session_id: string;
  user_request: string;
  task_type: string;
  pipeline: string; // JSON string array
  completed: number;
  final_output?: string;
  user_rating?: number;
  duration_ms?: number;
  tool_calls_count?: number;
  token_count?: number;
  /**
   * Truthful run outcome: "success" | "degraded" | "failed" | "partial".
   * Distinct from `completed` (which only marks that the run finished).
   * `partial` is a user-visible truncated/incomplete answer (stream cut,
   * stage timeout, token cap). Learning/reward paths map partial→degraded
   * at the reward boundary only so reward math keeps its 3-way vocabulary.
   * Added via a guarded ALTER in getDb() so existing DBs gain the column
   * without a full migration.
   */
  outcome?: string;
  /** How the run's success was verified (e.g. runtime_check, none). */
  verified_via?: string | null;
  /** Verification depth tier (e.g. existing, deep). */
  check_tier?: string | null;
  /**
   * Why a verification check declined (tier none) — e.g. no_code_written
   * or the build detector's not_applicable reason.
   */
  check_declined_reason?: string | null;
  /**
   * Phase B scalar run reward in [-1, 1] (ground-truth only; see run-reward.ts).
   * Offline-replayable from reward_json + stage tool evidence.
   */
  reward_score?: number | null;
  /** JSON RunRewardBreakdown (+ optional snapshot) for offline replay. */
  reward_json?: string | null;
  created_at?: string;
}

export interface StageRun {
  id: string;
  agent_run_id: string;
  mode_id: string;
  turn_number: number;
  input_tokens?: number;
  output_tokens?: number;
  tool_calls_json?: string;
  duration_ms?: number;
  was_successful: number;
  had_error: number;
  error_message?: string;
  /**
   * Normalized stream stop reason (T0.1/T0.2): stop|length|tool_calls|
   * provider_cut|turn_deadline|stage_deadline|watchdog|cancelled|…
   * Guarded-ALTER on existing DBs.
   */
  stop_reason?: string | null;
  /**
   * When the stage returned partial content (e.g. stage_timeout, stream_cut,
   * token_cap). Distinct from error_message (hard failures).
   */
  partial_error_code?: string | null;
  /**
   * Bounded JSON diagnostics for Claude-delegate process failures
   * (request id, exit code, sanitized stderr tail). Not user-visible.
   */
  diagnostic_json?: string | null;
  /**
   * Underlying exception / detail text for a typed stage failure
   * (e.g. the EMFILE message behind `delegate_snapshot_error`).
   * Distinct from `error_message` (which holds the stable code).
   */
  failure_detail?: string | null;
  created_at?: string;
}

export interface TuningProposal {
  id: string;
  agent_run_id: string;
  proposal_type: string;
  task_type: string;
  current_value?: string;
  proposed_value?: string;
  rationale?: string;
  applied: number;
  created_at?: string;
  /** ISO timestamp set when applied=1; split point for post-apply measurement. */
  applied_at?: string | null;
  /** Success rate of completed task_type runs at apply time (0..1). */
  baseline_success_rate?: number | null;
  /** Count of completed task_type runs at apply time; compact snapshot boundary for the ordered run list. */
  pre_apply_run_count?: number | null;
  /** Optional legacy JSON run-id snapshot; new applied proposals use pre_apply_run_count to keep rows small. */
  pre_apply_run_ids?: string | null;
  /** Closed when measurement can never be completed (proposal row is retained). */
  measurement_closed_at?: string | null;
  /** Stable reason for permanently closing an unmeasurable proposal. */
  measurement_close_reason?: "baseline_unavailable" | "apply_snapshot_unavailable" | null;
}

export interface TuningOutcome {
  id: string;
  proposal_id: string;
  user_rating_delta?: number;
  token_delta?: number;
  success_rate_delta?: number;
  measured_at?: string;
  /** Post-apply success rate (0..1). */
  measured?: number | null;
  /** Baseline success rate captured at apply (0..1). */
  baseline?: number | null;
  /** 1 if measured > baseline, else 0. */
  improved?: number | null;
  /** Number of post-apply completed runs in the measurement window. */
  sample_n?: number | null;
  notes?: string | null;
}

/** Input for the self-tuning outcome loop (M7). */
export interface TuningOutcomeMeasurement {
  measured: number;
  baseline: number;
  improved: boolean;
  sample_n: number;
  notes?: string;
}

/**
 * A tuning proposal id: bounded length and a conservative charset, so a
 * mistyped or hostile id is refused before it reaches SQLite rather than
 * binding a parameter that was never checked.
 */
export const TUNING_PROPOSAL_ID_PATTERN = /^[A-Za-z0-9_.:-]{1,128}$/;

export function isTuningProposalId(value: unknown): value is string {
  return typeof value === "string" && TUNING_PROPOSAL_ID_PATTERN.test(value);
}

/** Why an apply did not apply. Stable codes — never prose, never DB detail. */
export type ApplyTuningProposalReason =
  | "invalid_id"
  | "not_found"
  | "store_unavailable"
  | "store_failed";

export type ApplyTuningProposalResult =
  | {
      ok: true;
      id: string;
      /** False when the row was already applied: this call changed nothing. */
      applied: boolean;
      applied_at: string | null;
      /** Apply-time success rate, or null when it was not measurable. */
      baseline: number | null;
      baseline_state: "available" | "unavailable";
      pre_apply_run_count: number | null;
    }
  | { ok: false; id: string; reason: ApplyTuningProposalReason };

/** Auditable directive emitted by the optional live conductor. */
export interface ConductorDirectiveRow {
  id: string;
  agent_run_id: string;
  stage: string;
  directive_type: string;
  /** Origin of the decision (resident model, deterministic reflex, or fail-open path). */
  decision_source?: string;
  /** Correlates a resident decision/failure with its model attribution row. */
  escalation_id?: string;
  reason?: string;
  new_remaining_json?: string;
  inject_note?: string;
  inject_for_stage?: string;
  created_at?: string;
}

/** Phase 4: conductor routing decision paired with eventual pipeline outcome. */
export interface ConductorRun {
  id: string;
  agent_run_id: string;
  session_id: string;
  routing_json: string;
  conductor_source: string;
  conductor_model?: string;
  task_type: string;
  topology: string;
  pipeline_json: string;
  normalized_pipeline_json?: string;
  route_source?: string;
  run_outcome?: string;
  /** Wall-clock time the routing decision itself took, covering every path
   *  (local conductor, API coordinator, deterministic, trivial). */
  latency_ms?: number;
  created_at?: string;
}

/** Compact routing-quality aggregate consumed by the persistent conductor. */
export interface ConductorOutcomeSummary {
  task_type: string;
  pipeline_shape: string;
  sample_count: number;
  success_count: number;
  success_rate: number;
  latest_at?: string;
}

/** Phase 4: worker instruction variant → stage outcome. */
export interface WorkerInstructionOutcome {
  id: string;
  agent_run_id: string;
  stage_id: string;
  instruction_hash: string;
  instruction_variant: string;
  instruction_text?: string;
  was_successful: number;
  had_error: number;
  created_at?: string;
}

/** Phase 4: model/provider attribution per pipeline stage. */
export interface ModelAttribution {
  id: string;
  agent_run_id: string;
  stage_id: string;
  /**
   * Optional FK-style link to the specific `stage_runs.id` row this attribution
   * describes. `stage_id` is a stage *name* ("executor"); without this column
   * joins fan out across every turn of that stage in the run.
   */
  stage_run_id?: string | null;
  agent_id?: string;
  provider: string;
  model_id: string;
  was_successful: number;
  had_error: number;
  duration_ms?: number;
  /** Wall time from request dispatch to first semantic stream progress. */
  first_token_ms?: number;
  fallback_used: number;
  /** Correlates an in-turn supervision call with its persisted directive. */
  escalation_id?: string;
  created_at?: string;
}

/** Phase 4: multi-turn trajectory for future GRPO training. */
export interface TrajectorySnapshot {
  id: string;
  agent_run_id: string;
  session_id: string;
  snapshot_json: string;
  created_at?: string;
}

export type ConductorRunOutcome = "success" | "degraded" | "failed";

export type RunFinalizationStatus =
  | "claimed"
  | "already_terminal"
  | "not_started"
  | "missing"
  | "missing_conductor"
  | "unavailable";

export interface TerminalRunInput {
  finalOutput: string;
  durationMs: number;
  toolCallsCount: number;
  tokenCount: number;
  outcome: "success" | "degraded" | "failed" | "partial" | "cancelled";
  verifiedVia?: string | null;
  checkTier?: string | null;
  checkDeclinedReason?: string | null;
  rewardScore?: number | null;
  rewardJson?: string | null;
}

export interface InstructionVariantEffect {
  variantId: string;
  stageId: string;
  taskType: string;
  success: boolean;
}

export interface AgentPerformanceEffect {
  agentId: string;
  stageId: string;
  taskType: string;
  success: boolean;
  durationMs: number;
}

export interface RunCompletionBundle {
  conductorRunId: string | null;
  conductorOutcome: ConductorRunOutcome;
  instructionVariants: InstructionVariantEffect[];
  workerInstructionOutcomes: WorkerInstructionOutcome[];
  agentPerformance: AgentPerformanceEffect[];
  trajectorySnapshot?: TrajectorySnapshot;
  maxTrajectorySnapshots?: number;
}

/** Phase 4: rolling agent performance aggregates. */
export interface AgentPerformanceRow {
  agent_id: string;
  stage_id: string;
  task_type: string;
  success_count: number;
  failure_count: number;
  total_duration_ms: number;
  sample_count: number;
  last_updated?: string;
}

/** Phase 4: instruction variant bandit stats. */
export interface InstructionVariantRow {
  variant_id: string;
  stage_id: string;
  task_type: string;
  success_count: number;
  failure_count: number;
  sample_count: number;
  last_updated?: string;
}

/**
 * Per-model verified-write evidence for the Claude CLI delegate selector.
 * Survives process restart so free-pool failure is not re-learned every boot.
 */
export interface DelegateWriteScoreboardRow {
  model: string;
  attempts: number;
  verified_writes: number;
  benched: number;
  updated_at?: string;
}

/**
 * B-04: per-replan telemetry row. One row is written every time the
 * `conductor_replan` loop re-invokes the conductor mid-pipeline. Survives
 * restart so a "did the conductor start thrashing?" question can be answered
 * with a single SQL query, not a log scrape. The `capped` column marks
 * whether the loop terminated because of the per-turn budget (`"per_turn"`)
 * or the per-session budget (`"per_session"`); empty string means the loop
 * completed normally without hitting a cap.
 */
export interface ReplanEvent {
  id: string;
  agent_run_id: string;
  session_id: string;
  /** 1-indexed position of THIS replan within its turn (1, 2, 3, ...). */
  replan_index: number;
  /** Coordinator's rationale, truncated to a sane bound for the DB. */
  rationale: string;
  /** JSON-encoded array of stages the conductor returned. */
  revised_pipeline: string;
  /** Comma-separated keys of the `worker_instructions` map, e.g. "executor,reviewer". */
  revised_worker_instructions_keys: string;
  /** Outcome of the segment that was just executed before this replan. */
  segment_outcome: string;
  /** "" (no cap hit) | "per_turn" | "per_session". */
  capped: string;
  created_at?: string;
}

function getWindowsHome(): string | null {
  try {
    const raw = execSync("cmd.exe /c echo %USERPROFILE%", {
      encoding: "utf-8",
      stdio: ["ignore", "pipe", "ignore"],
      timeout: 2000,
    });
    const trimmed = raw.trim();
    if (trimmed && trimmed.match(/^[a-zA-Z]:\\/)) {
      const drive = trimmed[0].toLowerCase();
      const path = trimmed.slice(2).replace(/\\/g, "/");
      return `/mnt/${drive}${path}`;
    }
  } catch (e) {
    // Fail silently
  }
  return null;
}

export function locateJarvisDb(): string | null {
  const winHome = getWindowsHome();
  const candidates: string[] = [];
  if (isolatedTestStateRoot()) return null;
  const user = homedir().split("/").pop() || "ethan";

  if (winHome) {
    candidates.push(join(winHome, ".local", "share", "com.jarvis.desktop", "jarvis.db"));
    candidates.push(join(winHome, "AppData", "Local", "com.jarvis.desktop", "jarvis.db"));
    candidates.push(join(winHome, ".openclaw", "jarvis", "memory", "jarvis.db"));
  }

  candidates.push(`/mnt/c/Users/${user}/.local/share/com.jarvis.desktop/jarvis.db`);
  candidates.push(`/mnt/c/Users/${user}/AppData/Local/com.jarvis.desktop/jarvis.db`);
  candidates.push(`/mnt/c/Users/${user}/.openclaw/jarvis/memory/jarvis.db`);

  candidates.push(join(homedir(), ".local", "share", "com.jarvis.desktop", "jarvis.db"));
  candidates.push(join(homedir(), ".openclaw", "jarvis", "memory", "jarvis.db"));
  candidates.push(join(homedir(), ".openclaw", "jarvis", "jarvis.db"));
  candidates.push(join(homedir(), "jarvis.db"));

  for (const c of candidates) {
    if (existsSync(c)) {
      return c;
    }
  }
  return null;
}

// Self-tuning telemetry lives in its OWN Bun-native SQLite DB (WSL ext4), NOT the shared
// Windows jarvis.db. That DB is held open by the native Rust process in WAL mode; a second
// opener reaching it over the /mnt/c 9p mount cannot coordinate the -shm shared-memory file
// across the Win/WSL boundary, which throws SQLITE_IOERR ("disk I/O error") on every write.
// Rust only *creates* these tables (migrations) and never reads them, so keeping the data
// server-side is safe. Schema mirrors src-tauri/src/db/migrations.rs::create_self_tuning_tables.
const SELF_TUNING_SCHEMA = `
  CREATE TABLE IF NOT EXISTS agent_runs (
    id TEXT PRIMARY KEY,
    session_id TEXT NOT NULL,
    user_request TEXT NOT NULL,
    task_type TEXT NOT NULL,
    pipeline TEXT NOT NULL,
    completed INTEGER NOT NULL DEFAULT 0,
    final_output TEXT,
    user_rating INTEGER,
    duration_ms INTEGER,
    tool_calls_count INTEGER,
    token_count INTEGER,
    outcome TEXT,
    verified_via TEXT,
    check_tier TEXT,
    check_declined_reason TEXT,
    reward_score REAL,
    reward_json TEXT,
    created_at TEXT NOT NULL DEFAULT (strftime('%Y-%m-%dT%H:%M:%fZ','now'))
  );
  CREATE TABLE IF NOT EXISTS stage_runs (
    id TEXT PRIMARY KEY,
    agent_run_id TEXT NOT NULL REFERENCES agent_runs(id) ON DELETE CASCADE,
    mode_id TEXT NOT NULL,
    turn_number INTEGER NOT NULL,
    input_tokens INTEGER,
    output_tokens INTEGER,
    tool_calls_json TEXT DEFAULT '[]',
    duration_ms INTEGER,
    was_successful INTEGER NOT NULL DEFAULT 0,
    had_error INTEGER NOT NULL DEFAULT 0,
    error_message TEXT,
    stop_reason TEXT,
    partial_error_code TEXT,
    diagnostic_json TEXT,
    failure_detail TEXT,
    created_at TEXT NOT NULL DEFAULT (strftime('%Y-%m-%dT%H:%M:%fZ','now'))
  );
  CREATE INDEX IF NOT EXISTS idx_stage_runs_agent_run_id ON stage_runs(agent_run_id);
  CREATE TABLE IF NOT EXISTS tuning_proposals (
    id TEXT PRIMARY KEY,
    agent_run_id TEXT NOT NULL REFERENCES agent_runs(id) ON DELETE CASCADE,
    proposal_type TEXT NOT NULL,
    task_type TEXT NOT NULL,
    current_value TEXT,
    proposed_value TEXT,
    rationale TEXT,
    applied INTEGER NOT NULL DEFAULT 0,
    applied_at TEXT,
    baseline_success_rate REAL,
    pre_apply_run_count INTEGER,
    pre_apply_run_ids TEXT,
    measurement_closed_at TEXT,
    measurement_close_reason TEXT,
    created_at TEXT NOT NULL DEFAULT (strftime('%Y-%m-%dT%H:%M:%fZ','now'))
  );
  CREATE INDEX IF NOT EXISTS idx_tuning_proposals_agent_run_id ON tuning_proposals(agent_run_id);
  CREATE TABLE IF NOT EXISTS tuning_outcomes (
    id TEXT PRIMARY KEY,
    proposal_id TEXT NOT NULL REFERENCES tuning_proposals(id) ON DELETE CASCADE,
    user_rating_delta REAL,
    token_delta REAL,
    success_rate_delta REAL,
    measured REAL,
    baseline REAL,
    improved INTEGER,
    sample_n INTEGER,
    notes TEXT,
    measured_at TEXT NOT NULL DEFAULT (strftime('%Y-%m-%dT%H:%M:%fZ','now'))
  );
  CREATE INDEX IF NOT EXISTS idx_tuning_outcomes_proposal_id ON tuning_outcomes(proposal_id);
  CREATE TABLE IF NOT EXISTS conductor_directives (
    id TEXT PRIMARY KEY,
    agent_run_id TEXT NOT NULL REFERENCES agent_runs(id) ON DELETE CASCADE,
    stage TEXT NOT NULL,
    directive_type TEXT NOT NULL,
    decision_source TEXT,
    escalation_id TEXT,
    reason TEXT,
    new_remaining_json TEXT,
    inject_note TEXT,
    inject_for_stage TEXT,
    created_at TEXT NOT NULL DEFAULT (strftime('%Y-%m-%dT%H:%M:%fZ','now'))
  );
  CREATE INDEX IF NOT EXISTS idx_conductor_directives_agent_run_id ON conductor_directives(agent_run_id);
  CREATE TABLE IF NOT EXISTS conductor_runs (
    id TEXT PRIMARY KEY,
    agent_run_id TEXT NOT NULL REFERENCES agent_runs(id) ON DELETE CASCADE,
    session_id TEXT NOT NULL,
    routing_json TEXT NOT NULL,
    conductor_source TEXT NOT NULL,
    conductor_model TEXT,
    task_type TEXT NOT NULL,
    topology TEXT NOT NULL,
    pipeline_json TEXT NOT NULL,
    normalized_pipeline_json TEXT,
    route_source TEXT,
    run_outcome TEXT,
    latency_ms INTEGER,
    created_at TEXT NOT NULL DEFAULT (strftime('%Y-%m-%dT%H:%M:%fZ','now'))
  );
  CREATE INDEX IF NOT EXISTS idx_conductor_runs_agent_run_id ON conductor_runs(agent_run_id);
  CREATE TABLE IF NOT EXISTS worker_instruction_outcomes (
    id TEXT PRIMARY KEY,
    agent_run_id TEXT NOT NULL REFERENCES agent_runs(id) ON DELETE CASCADE,
    stage_id TEXT NOT NULL,
    instruction_hash TEXT NOT NULL,
    instruction_variant TEXT NOT NULL,
    instruction_text TEXT,
    was_successful INTEGER NOT NULL DEFAULT 0,
    had_error INTEGER NOT NULL DEFAULT 0,
    created_at TEXT NOT NULL DEFAULT (strftime('%Y-%m-%dT%H:%M:%fZ','now'))
  );
  CREATE INDEX IF NOT EXISTS idx_worker_instruction_outcomes_agent_run_id ON worker_instruction_outcomes(agent_run_id);
  CREATE TABLE IF NOT EXISTS model_attributions (
    id TEXT PRIMARY KEY,
    agent_run_id TEXT NOT NULL REFERENCES agent_runs(id) ON DELETE CASCADE,
    stage_id TEXT NOT NULL,
    stage_run_id TEXT,
    agent_id TEXT,
    provider TEXT NOT NULL,
    model_id TEXT NOT NULL,
    was_successful INTEGER NOT NULL DEFAULT 0,
    had_error INTEGER NOT NULL DEFAULT 0,
    duration_ms INTEGER,
    first_token_ms INTEGER,
    fallback_used INTEGER NOT NULL DEFAULT 0,
    escalation_id TEXT,
    created_at TEXT NOT NULL DEFAULT (strftime('%Y-%m-%dT%H:%M:%fZ','now'))
  );
  CREATE INDEX IF NOT EXISTS idx_model_attributions_agent_run_id ON model_attributions(agent_run_id);
  -- NOTE: no index on stage_run_id here. This block runs before the guarded
  -- ALTERs below, and on a PRE-EXISTING database the CREATE TABLE above is a
  -- no-op, so the column does not exist yet and an index on it throws --
  -- aborting the whole schema exec and taking the entire store offline.
  -- That is exactly what happened live on 2026-08-05: the deployed build
  -- recorded zero telemetry for a full session. The index is created in the
  -- migration section below, after the ALTER that adds the column.
  CREATE TABLE IF NOT EXISTS trajectory_snapshots (
    id TEXT PRIMARY KEY,
    agent_run_id TEXT NOT NULL REFERENCES agent_runs(id) ON DELETE CASCADE,
    session_id TEXT NOT NULL,
    snapshot_json TEXT NOT NULL,
    created_at TEXT NOT NULL DEFAULT (strftime('%Y-%m-%dT%H:%M:%fZ','now'))
  );
  CREATE INDEX IF NOT EXISTS idx_trajectory_snapshots_agent_run_id ON trajectory_snapshots(agent_run_id);
  CREATE TABLE IF NOT EXISTS agent_performance (
    agent_id TEXT NOT NULL,
    stage_id TEXT NOT NULL,
    task_type TEXT NOT NULL,
    success_count INTEGER NOT NULL DEFAULT 0,
    failure_count INTEGER NOT NULL DEFAULT 0,
    total_duration_ms INTEGER NOT NULL DEFAULT 0,
    sample_count INTEGER NOT NULL DEFAULT 0,
    last_updated TEXT NOT NULL DEFAULT (strftime('%Y-%m-%dT%H:%M:%fZ','now')),
    PRIMARY KEY (agent_id, stage_id, task_type)
  );
  CREATE TABLE IF NOT EXISTS instruction_variant_stats (
    variant_id TEXT NOT NULL,
    stage_id TEXT NOT NULL,
    task_type TEXT NOT NULL,
    success_count INTEGER NOT NULL DEFAULT 0,
    failure_count INTEGER NOT NULL DEFAULT 0,
    sample_count INTEGER NOT NULL DEFAULT 0,
    last_updated TEXT NOT NULL DEFAULT (strftime('%Y-%m-%dT%H:%M:%fZ','now')),
    PRIMARY KEY (variant_id, stage_id, task_type)
  );
  CREATE TABLE IF NOT EXISTS replan_events (
    id TEXT PRIMARY KEY,
    agent_run_id TEXT NOT NULL REFERENCES agent_runs(id) ON DELETE CASCADE,
    session_id TEXT NOT NULL,
    replan_index INTEGER NOT NULL,
    rationale TEXT NOT NULL,
    revised_pipeline TEXT NOT NULL,
    revised_worker_instructions_keys TEXT NOT NULL,
    segment_outcome TEXT NOT NULL,
    capped TEXT NOT NULL DEFAULT '',
    created_at TEXT NOT NULL DEFAULT (strftime('%Y-%m-%dT%H:%M:%fZ','now'))
  );
  CREATE INDEX IF NOT EXISTS idx_replan_events_session_id ON replan_events(session_id);
  CREATE INDEX IF NOT EXISTS idx_replan_events_agent_run_id ON replan_events(agent_run_id);
  CREATE TABLE IF NOT EXISTS delegate_write_scoreboard (
    model TEXT PRIMARY KEY,
    attempts INTEGER NOT NULL DEFAULT 0,
    verified_writes INTEGER NOT NULL DEFAULT 0,
    benched INTEGER NOT NULL DEFAULT 0,
    updated_at TEXT NOT NULL DEFAULT (strftime('%Y-%m-%dT%H:%M:%fZ','now'))
  );
`;

/**
 * Persistent schema version for the dedicated telemetry DB (DS-29, 2026-10-21
 * startup audit).
 *
 * `SELF_TUNING_SCHEMA` is `CREATE ... IF NOT EXISTS`, so it can never widen a
 * table that already exists. The 25 additive columns those tables gained over
 * time therefore needed `ALTER TABLE ... ADD COLUMN` on every pre-existing DB,
 * and every one of those statements was wrapped in `catch {}` — on an
 * already-current DB all 25 threw "duplicate column name" and were swallowed,
 * so the 25 failing statements ran on *every* boot and a genuine migration
 * failure (locked DB, full disk, corrupt schema) was indistinguishable from
 * "already there".
 *
 * The version lives in SQLite's own header (`PRAGMA user_version`), so it is
 * transactional and survives process restarts. Nothing else writes that field
 * for this file (verified: zero `user_version` uses in `src-tauri/src` and
 * `server-jarvis/src` before this change), so a value at or above this
 * constant is treated as already-current — or as belonging to a newer/foreign
 * writer — and is never overwritten.
 *
 * Bump this constant (and extend `ADDITIVE_COLUMN_MIGRATIONS`) whenever a
 * column is added to `SELF_TUNING_SCHEMA`; current-version files are skipped,
 * so an unbumped add would never reach them.
 */
export const SELF_TUNING_SCHEMA_VERSION = 2;

/** One additive column an older telemetry database must guarantee. */
interface AdditiveColumnMigration {
  table: string;
  column: string;
  /** SQLite type as declared by the legacy `ALTER TABLE ... ADD COLUMN`. */
  type: string;
}

/**
 * Additive columns preserve the original migration order and append newer
 * additions so SQLite column ordering remains stable for upgraded DBs.
 */
const ADDITIVE_COLUMN_MIGRATIONS: readonly AdditiveColumnMigration[] = [
  // Run truthfulness: outcome, how it was verified, and the verification tier.
  { table: "agent_runs", column: "outcome", type: "TEXT" },
  { table: "agent_runs", column: "verified_via", type: "TEXT" },
  { table: "agent_runs", column: "check_tier", type: "TEXT" },
  // Theme 1 / Task 3: why verification declined (tier none).
  { table: "agent_runs", column: "check_declined_reason", type: "TEXT" },
  // Phase B: scalar ground-truth run reward (B1–B3).
  { table: "agent_runs", column: "reward_score", type: "REAL" },
  { table: "agent_runs", column: "reward_json", type: "TEXT" },
  // Model attribution detail.
  { table: "model_attributions", column: "first_token_ms", type: "INTEGER" },
  { table: "model_attributions", column: "escalation_id", type: "TEXT" },
  // Theme 1 / Task 1: join attributions to the exact stage_runs row.
  { table: "model_attributions", column: "stage_run_id", type: "TEXT" },
  // Conductor directive provenance.
  { table: "conductor_directives", column: "decision_source", type: "TEXT" },
  { table: "conductor_directives", column: "escalation_id", type: "TEXT" },
  // T0.2: truncation honesty columns on stage_runs.
  { table: "stage_runs", column: "stop_reason", type: "TEXT" },
  { table: "stage_runs", column: "partial_error_code", type: "TEXT" },
  // Task 5: delegate process diagnostics (request id / stderr tail).
  { table: "stage_runs", column: "diagnostic_json", type: "TEXT" },
  // Theme 1 / Task 2: exception text behind a typed stage error code.
  { table: "stage_runs", column: "failure_detail", type: "TEXT" },
  // P5.1: conductor routing latency was only ever a console.log line.
  { table: "conductor_runs", column: "latency_ms", type: "INTEGER" },
  // M7: self-tuning outcome loop — baseline snapshot on apply.
  { table: "tuning_proposals", column: "applied_at", type: "TEXT" },
  { table: "tuning_proposals", column: "baseline_success_rate", type: "REAL" },
  { table: "tuning_proposals", column: "pre_apply_run_count", type: "INTEGER" },
  { table: "tuning_proposals", column: "pre_apply_run_ids", type: "TEXT" },
  { table: "tuning_proposals", column: "measurement_closed_at", type: "TEXT" },
  { table: "tuning_proposals", column: "measurement_close_reason", type: "TEXT" },
  // M7: rich measured outcomes.
  { table: "tuning_outcomes", column: "measured", type: "REAL" },
  { table: "tuning_outcomes", column: "baseline", type: "REAL" },
  { table: "tuning_outcomes", column: "improved", type: "INTEGER" },
  { table: "tuning_outcomes", column: "sample_n", type: "INTEGER" },
  { table: "tuning_outcomes", column: "notes", type: "TEXT" },
];

/**
 * Index on the newest additive column. It is deliberately NOT part of
 * `SELF_TUNING_SCHEMA` (that block runs before the migration and would throw
 * `no such column: stage_run_id` on a pre-existing table — see the 2026-08-05
 * incident note above); the migration creates it only once the column exists.
 */
const MODEL_ATTRIBUTIONS_STAGE_RUN_INDEX_SQL = `
  CREATE INDEX IF NOT EXISTS idx_model_attributions_stage_run_id
  ON model_attributions(stage_run_id)
`;

const schemaEnsuredPaths = new Set<string>();

/** Read `PRAGMA user_version` (0 when unset, which is every pre-v1 DB). */
function readSchemaVersion(db: Database): number {
  const row = db.query("PRAGMA user_version").get() as { user_version?: number } | null;
  const version = Number(row?.user_version ?? 0);
  return Number.isFinite(version) && version >= 0 ? version : 0;
}

/** Column names of one telemetry table, via SQLite's own schema introspection. */
function existingColumns(db: Database, table: string): Set<string> {
  // The table name is interpolated, not bound: `PRAGMA table_info(...)` takes an
  // identifier, and every caller passes a literal from our own migrations list.
  const rows = db.query(`PRAGMA table_info(${table})`).all() as Array<{ name: string }>;
  return new Set(rows.map((row) => row.name));
}

interface SchemaEnsureResult {
  /** Version in force after this call (ours, or a newer foreign version). */
  version: number;
  /** Additive `ALTER TABLE ... ADD COLUMN` statements actually executed. */
  applied: number;
}

/**
 * Bring one telemetry DB connection to `SELF_TUNING_SCHEMA_VERSION`.
 *
 * - Version already at/above ours: nothing is written at all (no ALTERs, no
 *   marker rewrite). A newer/foreign `user_version` is left untouched.
 * - Unversioned DB (fresh file, partially migrated legacy file, or a fully
 *   migrated file from before this marker existed): the additive columns that
 *   are genuinely missing are added from introspection, never from "an ALTER
 *   threw, so the column must already exist". Anything unexpected propagates.
 * - The DDL and the version stamp share one `BEGIN IMMEDIATE` transaction, so
 *   either every required column + the stage_run_id index is applied and the
 *   marker lands, or nothing does — a failed migration leaves version 0 and
 *   the next open retries from the untouched schema.
 *
 * Throws on any genuine SQLite failure; callers own fail-closed handling.
 */
function ensureSelfTuningSchema(db: Database): SchemaEnsureResult {
  const current = readSchemaVersion(db);
  if (current >= SELF_TUNING_SCHEMA_VERSION) return { version: current, applied: 0 };

  // Take the write lock before deciding the file is unversioned, so two
  // concurrent openers cannot both run the ALTER set.
  db.exec("BEGIN IMMEDIATE");
  try {
    const version = readSchemaVersion(db);
    if (version >= SELF_TUNING_SCHEMA_VERSION) {
      db.exec("COMMIT");
      return { version, applied: 0 };
    }

    // Base tables and additive columns must roll back together. A failed
    // upgrade must not leave newly created telemetry tables behind.
    db.exec(SELF_TUNING_SCHEMA);

    const columnsByTable = new Map<string, Set<string>>();
    let applied = 0;
    for (const migration of ADDITIVE_COLUMN_MIGRATIONS) {
      let columns = columnsByTable.get(migration.table);
      if (!columns) {
        columns = existingColumns(db, migration.table);
        columnsByTable.set(migration.table, columns);
      }
      // Introspection, not a caught error: an ALTER is only attempted when the
      // column is genuinely absent.
      if (columns.has(migration.column)) continue;
      db.exec(`ALTER TABLE ${migration.table} ADD COLUMN ${migration.column} ${migration.type}`);
      columns.add(migration.column);
      applied += 1;
    }

    // Every column this index covers is now either pre-existing or just added.
    db.exec(MODEL_ATTRIBUTIONS_STAGE_RUN_INDEX_SQL);

    // Same transaction as the DDL: rolled back together on any failure above,
    // so a later open sees the pre-migration version and retries.
    db.exec(`PRAGMA user_version = ${SELF_TUNING_SCHEMA_VERSION}`);
    db.exec("COMMIT");
    return { version: SELF_TUNING_SCHEMA_VERSION, applied };
  } catch (e) {
    try {
      db.exec("ROLLBACK");
    } catch { /* transaction already unwound by SQLite */ }
    throw e;
  }
}

class RunFinalizationAbort extends Error {
  constructor(readonly status: "already_terminal") {
    super(status);
    this.name = "RunFinalizationAbort";
  }
}

/** Dedicated, WSL-native self-tuning DB path (parent dir created lazily). */
export function selfTuningDbPath(): string {
  const p = join(jarvisStateRoot(), "self-tuning.db");
  try { mkdirSync(dirname(p), { recursive: true }); } catch { /* best effort */ }
  return p;
}

/** A success-rate dial that reports how much of its sample it could actually see. */
export interface SuccessRateDial {
  /** Successes over the known completed runs (0..1). 0 when none are known. */
  rate: number;
  /** Completed runs considered. */
  sample_n: number;
  /** Completed runs whose outcome is known (explicit `outcome` or a rating). */
  known_n: number;
  /** Completed runs with neither an `outcome` nor a `user_rating`. */
  unknown_n: number;
  /** True when at least one completed run had a known outcome. */
  known: boolean;
}

/**
 * Simple success-rate dial over completed agent runs.
 * Prefer the truthful `outcome` column; fall back to user_rating for legacy rows.
 *
 * A completed run with neither an outcome nor a rating is *unknown*, not a
 * success: the `outcome` column arrived through a guarded ALTER, so every
 * pre-migration completed row is NULL and used to score 1.0 — which made a
 * captured baseline fiction and every later `improved` verdict a comparison
 * against it. Unrated rows are now excluded from the denominator and counted in
 * `unknown_n` so the shortfall is visible instead of silently scored.
 */
export function successRateOfRuns(runs: AgentRun[]): SuccessRateDial {
  const completed = runs.filter((r) => r.completed === 1);
  const sample_n = completed.length;
  if (sample_n === 0) return { rate: 0, sample_n: 0, known_n: 0, unknown_n: 0, known: false };
  let successes = 0;
  let known_n = 0;
  let unknown_n = 0;
  for (const r of completed) {
    if (r.outcome === "success") {
      successes += 1;
      known_n += 1;
      continue;
    }
    if (
      r.outcome === "failed" ||
      r.outcome === "degraded" ||
      r.outcome === "partial" ||
      r.outcome === "cancelled"
    ) {
      known_n += 1;
      continue;
    }
    // Legacy rows without outcome: a rating still decides (>= 3 counts as
    // success). No outcome and no rating is unknown — never a success.
    if (r.user_rating == null) {
      unknown_n += 1;
      continue;
    }
    known_n += 1;
    if (r.user_rating >= 3) successes += 1;
  }
  return {
    rate: known_n === 0 ? 0 : successes / known_n,
    sample_n,
    known_n,
    unknown_n,
    known: known_n > 0,
  };
}

export class SelfTuningStore {
  private cachedDb: Database | null = null;

  constructor(private dbPathOverride?: string) {}

  private getDb(): Database | null {
    try {
      // 2026-07-13 finding: several orchestration.test.ts cases construct
      // PipelineExecutor with a ConductorWiring object ({ bus, live }, no
      // `.collector` field) or with `undefined` for the collector arg. Both
      // fall through to the default `new SelfTuningStore()` (no override),
      // which then wrote straight into the REAL production self-tuning.db
      // on every `bun test` run — confirmed via sentinel agent_run_ids
      // "run-abort"/"run-record-1" (no parent agent_runs row) polluting
      // production data and inflating apparent stage error rates in any
      // aggregate diagnosis. `bun test` sets NODE_ENV=test automatically
      // (verified empirically), so a caller with no EXPLICIT override
      // during a test run gets a safe, fully-functional in-memory DB
      // instead — this is a systemic guard, not a per-call-site patch, so
      // it protects every future test that makes the same mistake too. An
      // explicit dbPathOverride (including passing ":memory:" directly,
      // handled by the next branch) always wins over this guard.
      if (!this.dbPathOverride && process.env.NODE_ENV === "test") {
        if (!this.cachedDb) {
          const db = new Database(":memory:");
          db.exec(SELF_TUNING_SCHEMA);
          db.close = () => {};
          this.cachedDb = db;
        }
        return this.cachedDb;
      }
      if (this.dbPathOverride === ":memory:") {
        if (!this.cachedDb) {
          const db = new Database(":memory:");
          db.exec(SELF_TUNING_SCHEMA);
          db.close = () => {}; // Make close a no-op so the in-memory DB stays alive
          this.cachedDb = db;
        }
        return this.cachedDb;
      }
      // Default to the dedicated, WSL-native self-tuning DB (see SELF_TUNING_SCHEMA note).
      const dbPath = this.dbPathOverride || selfTuningDbPath();
      const db = new Database(dbPath, { create: true });
      if (!schemaEnsuredPaths.has(dbPath)) {
        // Task 4.2: state the resolved sink once per process. The 2026-07-12
        // re-audit initially declared this collector "dark" because it
        // queried the vestigial June-era stage_runs tables in jarvis.db —
        // production telemetry actually lives here. One log line makes the
        // real sink discoverable from the server log instead of forensics.
        console.log(`[SelfTuningStore] telemetry sink: ${dbPath}`);
        try {
          // DS-29: versioned additive migration. An already-current file does
          // no schema work at all; a legacy file is introspected and upgraded
          // in one transaction. Genuine failures propagate to the outer catch.
          const schema = ensureSelfTuningSchema(db);
          // `applied=0` is the cold-start evidence DS-29 asked for: the legacy
          // failing ALTERs no longer run on every boot.
          console.log(
            `[SelfTuningStore] schema ready: version=${schema.version} applied=${schema.applied}`,
          );
        } catch (e) {
          // Fail closed (the caller still gets `null`) but never leak the
          // connection the failed migration abandoned, and never memoize the
          // path: the rolled-back file is retried by the next open.
          try {
            db.close();
          } catch { /* connection already unusable */ }
          throw e;
        }
        schemaEnsuredPaths.add(dbPath);
      }
      return db;
    } catch (e) {
      console.error("[SelfTuningStore] open failed:", e);
      return null;
    }
  }

  insertAgentRun(run: AgentRun): boolean {
    const db = this.getDb();
    if (!db) return false;
    try {
      db.prepare(
        `INSERT INTO agent_runs (id, session_id, user_request, task_type, pipeline, completed, final_output, user_rating, duration_ms, tool_calls_count, token_count)
         VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?)`
      ).run(
        run.id,
        run.session_id,
        run.user_request,
        run.task_type,
        run.pipeline,
        run.completed,
        run.final_output ?? null,
        run.user_rating ?? null,
        run.duration_ms ?? null,
        run.tool_calls_count ?? null,
        run.token_count ?? null
      );
      return true;
    } catch (e) {
      console.error("[SelfTuningStore] insertAgentRun failed:", e);
      return false;
    } finally {
      db.close();
    }
  }

  updateAgentRun(runId: string, updates: Partial<AgentRun>): void {
    const db = this.getDb();
    if (!db) return;
    try {
      const keys = Object.keys(updates);
      if (keys.length === 0) return;
      const setClause = keys.map((k) => `${k} = ?`).join(", ");
      const params = keys.map((k) => (updates as any)[k]);
      params.push(runId);
      db.prepare(`UPDATE agent_runs SET ${setClause} WHERE id = ?`).run(...params);
    } catch (e) {
      console.error("[SelfTuningStore] updateAgentRun failed:", e);
    } finally {
      db.close();
    }
  }

  completeAgentRunOnce(runId: string, updates: Partial<AgentRun>): boolean {
    const db = this.getDb();
    if (!db) return false;
    try {
      const keys = Object.keys(updates);
      if (keys.length === 0) return false;
      const setClause = keys.map((k) => `${k} = ?`).join(", ");
      const params = keys.map((k) => (updates as any)[k]);
      params.push(runId);
      const result = db
        .prepare(`UPDATE agent_runs SET ${setClause} WHERE id = ? AND completed = 0`)
        .run(...params);
      return result.changes > 0;
    } catch (e) {
      console.error("[SelfTuningStore] completeAgentRunOnce failed:", e);
      return false;
    } finally {
      db.close();
    }
  }

  private applyRunCompletionEffects(db: Database, completion: RunCompletionBundle): void {
    for (const effect of completion.instructionVariants) {
      db.prepare(
        `INSERT INTO instruction_variant_stats (variant_id, stage_id, task_type, success_count, failure_count, sample_count)
         VALUES (?, ?, ?, ?, ?, 1)
         ON CONFLICT(variant_id, stage_id, task_type) DO UPDATE SET
           success_count = success_count + excluded.success_count,
           failure_count = failure_count + excluded.failure_count,
           sample_count = sample_count + 1,
           last_updated = strftime('%Y-%m-%dT%H:%M:%fZ','now')`,
      ).run(
        effect.variantId,
        effect.stageId,
        effect.taskType,
        effect.success ? 1 : 0,
        effect.success ? 0 : 1,
      );
    }

    for (const row of completion.workerInstructionOutcomes) {
      db.prepare(
        `INSERT INTO worker_instruction_outcomes (id, agent_run_id, stage_id, instruction_hash, instruction_variant, instruction_text, was_successful, had_error)
         VALUES (?, ?, ?, ?, ?, ?, ?, ?)`,
      ).run(
        row.id,
        row.agent_run_id,
        row.stage_id,
        row.instruction_hash,
        row.instruction_variant,
        row.instruction_text ?? null,
        row.was_successful,
        row.had_error,
      );
    }

    for (const effect of completion.agentPerformance) {
      db.prepare(
        `INSERT INTO agent_performance (agent_id, stage_id, task_type, success_count, failure_count, total_duration_ms, sample_count)
         VALUES (?, ?, ?, ?, ?, ?, 1)
         ON CONFLICT(agent_id, stage_id, task_type) DO UPDATE SET
           success_count = success_count + excluded.success_count,
           failure_count = failure_count + excluded.failure_count,
           total_duration_ms = total_duration_ms + excluded.total_duration_ms,
           sample_count = sample_count + 1,
           last_updated = strftime('%Y-%m-%dT%H:%M:%fZ','now')`,
      ).run(
        effect.agentId,
        effect.stageId,
        effect.taskType,
        effect.success ? 1 : 0,
        effect.success ? 0 : 1,
        effect.durationMs,
      );
    }

    if (!completion.trajectorySnapshot) return;
    const snapshot = completion.trajectorySnapshot;
    db.prepare(
      `INSERT INTO trajectory_snapshots (id, agent_run_id, session_id, snapshot_json)
       VALUES (?, ?, ?, ?)`,
    ).run(snapshot.id, snapshot.agent_run_id, snapshot.session_id, snapshot.snapshot_json);

    const requestedMax = completion.maxTrajectorySnapshots ?? 500;
    const effectiveMax = isValidTrajectoryRetention(requestedMax)
      ? requestedMax
      : normalizeTrajectoryRetention(requestedMax);
    if (!isValidTrajectoryRetention(requestedMax)) {
      console.warn(invalidTrajectoryRetentionMessage(requestedMax, "SelfTuningStore"));
    }
    const count = (db.query("SELECT COUNT(*) as c FROM trajectory_snapshots").get() as { c: number }).c;
    if (count > effectiveMax) {
      db.prepare(
        `DELETE FROM trajectory_snapshots WHERE id IN (
          SELECT id FROM trajectory_snapshots ORDER BY created_at ASC LIMIT ?
        )`,
      ).run(count - effectiveMax);
    }
  }

  completeConductorRunBundle(
    id: string,
    completion: RunCompletionBundle,
    options: { allowMissingConductor?: boolean } = {},
  ): RunFinalizationStatus {
    const db = this.getDb();
    if (!db) return "unavailable";
    try {
      const transaction = db.transaction(() => {
        const conductor = db
          .query("SELECT run_outcome FROM conductor_runs WHERE id = ?")
          .get(id) as { run_outcome: string | null } | null;
        if (!conductor) {
          if (!options.allowMissingConductor) return "missing" as const;
          if (
            completion.trajectorySnapshot &&
            db
              .query("SELECT id FROM trajectory_snapshots WHERE agent_run_id = ? LIMIT 1")
              .get(completion.trajectorySnapshot.agent_run_id)
          ) {
            return "already_terminal" as const;
          }
          this.applyRunCompletionEffects(db, completion);
          return "claimed" as const;
        }
        if (conductor.run_outcome != null) return "already_terminal" as const;
        const result = db
          .prepare("UPDATE conductor_runs SET run_outcome = ? WHERE id = ? AND run_outcome IS NULL")
          .run(completion.conductorOutcome, id);
        if (result.changes !== 1) return "already_terminal" as const;
        this.applyRunCompletionEffects(db, completion);
        return "claimed" as const;
      });
      return transaction();
    } catch (e) {
      console.error("[SelfTuningStore] completeConductorRunBundle failed:", e);
      return "unavailable";
    } finally {
      db.close();
    }
  }

  finalizeRun(
    runId: string,
    input: TerminalRunInput,
    completion: RunCompletionBundle,
  ): RunFinalizationStatus {
    const db = this.getDb();
    if (!db) return "unavailable";
    try {
      const transaction = db.transaction(() => {
        const parent = db
          .query("SELECT completed FROM agent_runs WHERE id = ?")
          .get(runId) as { completed: number } | null;
        if (!parent) return "missing" as const;
        if (parent.completed !== 0) return "already_terminal" as const;
        if (completion.conductorRunId) {
          const conductor = db
            .query("SELECT run_outcome FROM conductor_runs WHERE id = ?")
            .get(completion.conductorRunId) as { run_outcome: string | null } | null;
          if (!conductor) return "missing_conductor" as const;
          if (conductor.run_outcome != null) return "already_terminal" as const;
        }

        const parentResult = db.prepare(
          `UPDATE agent_runs
           SET completed = 1,
               final_output = ?,
               duration_ms = ?,
               tool_calls_count = ?,
               token_count = ?,
               outcome = ?,
               verified_via = ?,
               check_tier = ?,
               check_declined_reason = ?,
               reward_score = ?,
               reward_json = ?
           WHERE id = ? AND completed = 0`,
        ).run(
          input.finalOutput,
          input.durationMs,
          input.toolCallsCount,
          input.tokenCount,
          input.outcome,
          input.verifiedVia ?? null,
          input.checkTier ?? null,
          input.checkDeclinedReason ?? null,
          input.rewardScore ?? null,
          input.rewardJson ?? null,
          runId,
        );
        if (parentResult.changes !== 1) return "already_terminal" as const;

        if (completion.conductorRunId) {
          const conductorResult = db.prepare(
            "UPDATE conductor_runs SET run_outcome = ? WHERE id = ? AND run_outcome IS NULL",
          ).run(completion.conductorOutcome, completion.conductorRunId);
          if (conductorResult.changes !== 1) throw new RunFinalizationAbort("already_terminal");
          this.applyRunCompletionEffects(db, completion);
        }
        return "claimed" as const;
      });
      return transaction();
    } catch (e) {
      if (e instanceof RunFinalizationAbort) return e.status;
      console.error("[SelfTuningStore] finalizeRun failed:", e);
      return "unavailable";
    } finally {
      db.close();
    }
  }

  insertStageRun(stage: StageRun): void {
    const db = this.getDb();
    if (!db) return;
    try {
      db.prepare(
        `INSERT INTO stage_runs (id, agent_run_id, mode_id, turn_number, input_tokens, output_tokens, tool_calls_json, duration_ms, was_successful, had_error, error_message, stop_reason, partial_error_code, diagnostic_json, failure_detail)
         VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?)`
      ).run(
        stage.id,
        stage.agent_run_id,
        stage.mode_id,
        stage.turn_number,
        stage.input_tokens ?? null,
        stage.output_tokens ?? null,
        stage.tool_calls_json ?? "[]",
        stage.duration_ms ?? null,
        stage.was_successful,
        stage.had_error,
        stage.error_message ?? null,
        stage.stop_reason ?? null,
        stage.partial_error_code ?? null,
        stage.diagnostic_json ?? null,
        stage.failure_detail ?? null,
      );
    } catch (e) {
      console.error("[SelfTuningStore] insertStageRun failed:", e);
    } finally {
      db.close();
    }
  }

  insertTuningProposal(prop: TuningProposal): void {
    const db = this.getDb();
    if (!db) return;
    try {
      db.prepare(
        `INSERT INTO tuning_proposals (id, agent_run_id, proposal_type, task_type, current_value, proposed_value, rationale, applied)
         VALUES (?, ?, ?, ?, ?, ?, ?, ?)`
      ).run(
        prop.id,
        prop.agent_run_id,
        prop.proposal_type,
        prop.task_type,
        prop.current_value ?? null,
        prop.proposed_value ?? null,
        prop.rationale ?? null,
        prop.applied
      );
    } catch (e) {
      console.error("[SelfTuningStore] insertTuningProposal failed:", e);
    } finally {
      db.close();
    }
  }

  /** Insert proposals that are applied immediately, sharing one apply-time snapshot per task type. */
  insertAppliedTuningProposals(proposals: TuningProposal[]): void {
    if (proposals.length === 0) return;
    const snapshots = new Map<string, {
      appliedAt: string;
      baseline: number | null;
      runCount: number;
    }>();
    for (const proposal of proposals) {
      if (!snapshots.has(proposal.task_type)) {
        const priorRuns = this.getCompletedAgentRunsForTaskType(proposal.task_type);
        const dial = successRateOfRuns(priorRuns);
        snapshots.set(proposal.task_type, {
          appliedAt: new Date().toISOString(),
          baseline: dial.known ? dial.rate : null,
          runCount: priorRuns.length,
        });
      }
    }

    const db = this.getDb();
    if (!db) return;
    try {
      const insert = db.prepare(
        `INSERT INTO tuning_proposals
         (id, agent_run_id, proposal_type, task_type, current_value, proposed_value, rationale, applied,
          applied_at, baseline_success_rate, pre_apply_run_count, pre_apply_run_ids)
         VALUES (?, ?, ?, ?, ?, ?, ?, 1, ?, ?, ?, NULL)`,
      );
      const writeBatch = db.transaction(() => {
        for (const proposal of proposals) {
          const snapshot = snapshots.get(proposal.task_type)!;
          insert.run(
            proposal.id,
            proposal.agent_run_id,
            proposal.proposal_type,
            proposal.task_type,
            proposal.current_value ?? null,
            proposal.proposed_value ?? null,
            proposal.rationale ?? null,
            snapshot.appliedAt,
            snapshot.baseline,
            snapshot.runCount,
          );
        }
      });
      writeBatch();
    } catch (e) {
      console.error("[SelfTuningStore] insertAppliedTuningProposals failed:", e);
    } finally {
      db.close();
    }
  }

  insertTuningOutcome(outcome: TuningOutcome): void {
    const db = this.getDb();
    if (!db) return;
    try {
      db.prepare(
        `INSERT INTO tuning_outcomes (id, proposal_id, user_rating_delta, token_delta, success_rate_delta, measured, baseline, improved, sample_n, notes)
         VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, ?)`
      ).run(
        outcome.id,
        outcome.proposal_id,
        outcome.user_rating_delta ?? null,
        outcome.token_delta ?? null,
        outcome.success_rate_delta ?? null,
        outcome.measured ?? null,
        outcome.baseline ?? null,
        outcome.improved ?? null,
        outcome.sample_n ?? null,
        outcome.notes ?? null,
      );
    } catch (e) {
      console.error("[SelfTuningStore] insertTuningOutcome failed:", e);
    } finally {
      db.close();
    }
  }

  /**
   * M7: record a measured outcome for an applied proposal.
   * Idempotent per proposal — a second call returns the existing row without writing.
   */
  recordTuningOutcome(
    proposalId: string,
    measurement: TuningOutcomeMeasurement,
  ): TuningOutcome | null {
    const existing = this.getTuningOutcomes(proposalId);
    if (existing.length > 0) return existing[0] ?? null;

    const delta = measurement.measured - measurement.baseline;
    const outcome: TuningOutcome = {
      id: `tout_${crypto.randomUUID()}`,
      proposal_id: proposalId,
      success_rate_delta: delta,
      measured: measurement.measured,
      baseline: measurement.baseline,
      improved: measurement.improved ? 1 : 0,
      sample_n: measurement.sample_n,
      notes: measurement.notes ?? null,
    };
    this.insertTuningOutcome(outcome);
    return this.getTuningOutcomes(proposalId)[0] ?? outcome;
  }

  getTuningOutcomes(proposalId?: string): TuningOutcome[] {
    const db = this.getDb();
    if (!db) return [];
    try {
      if (proposalId) {
        return db
          .query("SELECT * FROM tuning_outcomes WHERE proposal_id = ? ORDER BY measured_at DESC")
          .all(proposalId) as TuningOutcome[];
      }
      return db.query("SELECT * FROM tuning_outcomes ORDER BY measured_at DESC").all() as TuningOutcome[];
    } catch (e) {
      console.error("[SelfTuningStore] getTuningOutcomes failed:", e);
      return [];
    } finally {
      db.close();
    }
  }

  getTuningProposal(id: string): TuningProposal | null {
    const db = this.getDb();
    if (!db) return null;
    try {
      const row = db.query("SELECT * FROM tuning_proposals WHERE id = ?").get(id) as TuningProposal | null;
      return row ?? null;
    } catch (e) {
      console.error("[SelfTuningStore] getTuningProposal failed:", e);
      return null;
    } finally {
      db.close();
    }
  }

  /**
   * Applied proposals that do not yet have a tuning_outcomes row.
   * These are waiting for enough post-apply runs of the same task_type.
   */
  getProposalsPendingMeasurement(): TuningProposal[] {
    const db = this.getDb();
    if (!db) return [];
    try {
      return db
        .query(
          `SELECT p.* FROM tuning_proposals p
           WHERE p.applied = 1
             AND p.measurement_closed_at IS NULL
             AND NOT EXISTS (SELECT 1 FROM tuning_outcomes o WHERE o.proposal_id = p.id)
           ORDER BY COALESCE(p.applied_at, p.created_at) ASC`,
        )
        .all() as TuningProposal[];
    } catch (e) {
      console.error("[SelfTuningStore] getProposalsPendingMeasurement failed:", e);
      return [];
    } finally {
      db.close();
    }
  }

  /** Permanently close proposals whose comparison can never be formed. */
  closeUnmeasurableTuningProposals(
    proposals: Array<{ id: string; reason: "baseline_unavailable" | "apply_snapshot_unavailable" }>,
  ): void {
    if (proposals.length === 0) return;
    const db = this.getDb();
    if (!db) return;
    try {
      db.exec("BEGIN IMMEDIATE");
      const update = db.prepare(
        `UPDATE tuning_proposals
         SET measurement_closed_at = strftime('%Y-%m-%dT%H:%M:%fZ','now'), measurement_close_reason = ?
         WHERE id = ? AND applied = 1 AND measurement_closed_at IS NULL
           AND NOT EXISTS (SELECT 1 FROM tuning_outcomes WHERE proposal_id = tuning_proposals.id)`,
      );
      for (const proposal of proposals) update.run(proposal.reason, proposal.id);
      db.exec("COMMIT");
    } catch (e) {
      try { db.exec("ROLLBACK"); } catch { /* already rolled back */ }
      console.error("[SelfTuningStore] closeUnmeasurableTuningProposals failed:", e);
    } finally {
      db.close();
    }
  }

  /** Insert a batch of measured outcomes in one transaction. */
  recordTuningOutcomes(outcomes: Array<{ proposalId: string; measurement: TuningOutcomeMeasurement }>): TuningOutcome[] {
    if (outcomes.length === 0) return [];
    const db = this.getDb();
    if (!db) return [];
    const written: TuningOutcome[] = [];
    try {
      db.exec("BEGIN IMMEDIATE");
      const existing = db.prepare("SELECT * FROM tuning_outcomes WHERE proposal_id = ? ORDER BY measured_at DESC LIMIT 1");
      const insert = db.prepare(
        `INSERT INTO tuning_outcomes (id, proposal_id, success_rate_delta, measured, baseline, improved, sample_n, notes)
         SELECT ?, ?, ?, ?, ?, ?, ?, ?
         WHERE NOT EXISTS (SELECT 1 FROM tuning_outcomes WHERE proposal_id = ?)`,
      );
      for (const { proposalId, measurement } of outcomes) {
        const prior = existing.get(proposalId) as TuningOutcome | null;
        if (prior) {
          written.push(prior);
          continue;
        }
        const outcome: TuningOutcome = {
          id: `tout_${crypto.randomUUID()}`,
          proposal_id: proposalId,
          success_rate_delta: measurement.measured - measurement.baseline,
          measured: measurement.measured,
          baseline: measurement.baseline,
          improved: measurement.improved ? 1 : 0,
          sample_n: measurement.sample_n,
          notes: measurement.notes ?? null,
        };
        insert.run(
          outcome.id,
          proposalId,
          measurement.measured - measurement.baseline,
          measurement.measured,
          measurement.baseline,
          measurement.improved ? 1 : 0,
          measurement.sample_n,
          measurement.notes ?? null,
          proposalId,
        );
        written.push((existing.get(proposalId) as TuningOutcome | null) ?? outcome);
      }
      db.exec("COMMIT");
      return written;
    } catch (e) {
      try { db.exec("ROLLBACK"); } catch { /* already rolled back */ }
      console.error("[SelfTuningStore] recordTuningOutcomes failed:", e);
      return [];
    } finally {
      db.close();
    }
  }

  /** Completed agent runs for a task_type, oldest-first (stable post-apply slice). */
  getCompletedAgentRunsForTaskType(taskType: string): AgentRun[] {
    const db = this.getDb();
    if (!db) return [];
    try {
      return db
        .query(
          `SELECT * FROM agent_runs
           WHERE task_type = ? AND completed = 1
           ORDER BY created_at ASC, id ASC`,
        )
        .all(taskType) as AgentRun[];
    } catch (e) {
      console.error("[SelfTuningStore] getCompletedAgentRunsForTaskType failed:", e);
      return [];
    } finally {
      db.close();
    }
  }

  getAgentRuns(): AgentRun[] {
    const db = this.getDb();
    if (!db) return [];
    try {
      return db.query("SELECT * FROM agent_runs ORDER BY created_at DESC").all() as AgentRun[];
    } catch (e) {
      console.error("[SelfTuningStore] getAgentRuns failed:", e);
      return [];
    } finally {
      db.close();
    }
  }

  /** Runs matching any of `taskTypes` with `created_at` in `[startIsoInclusive, endIsoExclusive)`.
   *  Backs the D5 "performance since promotion" panel — see `computeCandidatePerformance`
   *  in `intelligence/skill-promotion.ts`, which supplies this as its `fetchRuns` callback. */
  getAgentRunsForTaskTypesInWindow(
    taskTypes: string[],
    startIsoInclusive: string,
    endIsoExclusive: string,
  ): AgentRun[] {
    const db = this.getDb();
    if (!db || taskTypes.length === 0) return [];
    try {
      const placeholders = taskTypes.map(() => "?").join(",");
      return db
        .query(
          `SELECT * FROM agent_runs WHERE task_type IN (${placeholders}) AND created_at >= ? AND created_at < ? ORDER BY created_at ASC`,
        )
        .all(...taskTypes, startIsoInclusive, endIsoExclusive) as AgentRun[];
    } catch (e) {
      console.error("[SelfTuningStore] getAgentRunsForTaskTypesInWindow failed:", e);
      return [];
    } finally {
      db.close();
    }
  }

  getStageRuns(agentRunId: string): StageRun[] {
    const db = this.getDb();
    if (!db) return [];
    try {
      return db.query("SELECT * FROM stage_runs WHERE agent_run_id = ? ORDER BY turn_number ASC").all(agentRunId) as StageRun[];
    } catch (e) {
      console.error("[SelfTuningStore] getStageRuns failed:", e);
      return [];
    } finally {
      db.close();
    }
  }

  getPendingProposals(): TuningProposal[] {
    const db = this.getDb();
    if (!db) return [];
    try {
      return db.query("SELECT * FROM tuning_proposals WHERE applied = 0 ORDER BY created_at DESC").all() as TuningProposal[];
    } catch (e) {
      console.error("[SelfTuningStore] getPendingProposals failed:", e);
      return [];
    } finally {
      db.close();
    }
  }

  getAppliedProposals(): TuningProposal[] {
    const db = this.getDb();
    if (!db) return [];
    try {
      return db.query("SELECT * FROM tuning_proposals WHERE applied = 1 ORDER BY created_at DESC").all() as TuningProposal[];
    } catch (e) {
      console.error("[SelfTuningStore] getAppliedProposals failed:", e);
      return [];
    } finally {
      db.close();
    }
  }

  /**
   * Mark a proposal applied and open a pending measurement window (M7).
   * Captures baseline success rate + pre-apply run count for the proposal's task_type
   * so later evaluation can compare post-apply runs without recomputing history.
   *
   * Reports what it actually did: a missing row is `not_found` rather than a
   * silent `applied = 1` write that affected nothing, a malformed id is refused
   * before the DB is opened, and a re-apply returns the stored snapshot without
   * re-baselining (which would have silently swallowed the post-apply runs the
   * open window is waiting for). A baseline with no known outcome behind it is
   * recorded as unavailable, not as 0.
   */
  applyTuningProposal(id: string): ApplyTuningProposalResult {
    if (!isTuningProposalId(id)) {
      return { ok: false, id: String(id), reason: "invalid_id" };
    }
    const prop = this.getTuningProposal(id);
    if (!prop) {
      return { ok: false, id, reason: "not_found" };
    }

    if (prop.applied === 1) {
      return {
        ok: true,
        id,
        applied: false,
        applied_at: prop.applied_at ?? null,
        baseline: prop.baseline_success_rate ?? null,
        baseline_state: prop.baseline_success_rate == null ? "unavailable" : "available",
        pre_apply_run_count: prop.pre_apply_run_count ?? null,
      };
    }

    const priorRuns = this.getCompletedAgentRunsForTaskType(prop.task_type);
    const baseline = successRateOfRuns(priorRuns);
    const appliedAt = new Date().toISOString();
    const priorIds = JSON.stringify(priorRuns.map((r) => r.id));
    const baselineState: "available" | "unavailable" = baseline.known ? "available" : "unavailable";

    const db = this.getDb();
    if (!db) return { ok: false, id, reason: "store_unavailable" };
    try {
      db.prepare(
        `UPDATE tuning_proposals
         SET applied = 1,
             applied_at = ?,
             baseline_success_rate = ?,
             pre_apply_run_count = ?,
             pre_apply_run_ids = ?
         WHERE id = ?`,
      ).run(
        appliedAt,
        baselineState === "available" ? baseline.rate : null,
        baseline.sample_n,
        priorIds,
        id,
      );
    } catch (e) {
      console.error("[SelfTuningStore] applyTuningProposal failed:", e);
      return { ok: false, id, reason: "store_failed" };
    } finally {
      db.close();
    }
    return {
      ok: true,
      id,
      applied: true,
      applied_at: appliedAt,
      baseline: baselineState === "available" ? baseline.rate : null,
      baseline_state: baselineState,
      pre_apply_run_count: baseline.sample_n,
    };
  }

  updateUserRating(runId: string, rating: number): void {
    const db = this.getDb();
    if (!db) return;
    try {
      db.prepare("UPDATE agent_runs SET user_rating = ? WHERE id = ?").run(rating, runId);
    } catch (e) {
      console.error("[SelfTuningStore] updateUserRating failed:", e);
    } finally {
      db.close();
    }
  }

  insertConductorRun(run: ConductorRun): boolean {
    const db = this.getDb();
    if (!db) return false;
    try {
      db.prepare(
        `INSERT INTO conductor_runs (id, agent_run_id, session_id, routing_json, conductor_source, conductor_model, task_type, topology, pipeline_json, normalized_pipeline_json, route_source, run_outcome, latency_ms)
         VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?)`,
      ).run(
        run.id,
        run.agent_run_id,
        run.session_id,
        run.routing_json,
        run.conductor_source,
        run.conductor_model ?? null,
        run.task_type,
        run.topology,
        run.pipeline_json,
        run.normalized_pipeline_json ?? null,
        run.route_source ?? null,
        run.run_outcome ?? null,
        run.latency_ms ?? null,
      );
      return true;
    } catch (e) {
      console.error("[SelfTuningStore] insertConductorRun failed:", e);
      return false;
    } finally {
      db.close();
    }
  }

  insertConductorDirective(directive: ConductorDirectiveRow): void {
    const db = this.getDb();
    if (!db) return;
    try {
      db.prepare(
        `INSERT INTO conductor_directives
          (id, agent_run_id, stage, directive_type, decision_source, escalation_id, reason, new_remaining_json, inject_note, inject_for_stage)
         VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, ?)`,
      ).run(
        directive.id,
        directive.agent_run_id,
        directive.stage,
        directive.directive_type,
        directive.decision_source ?? null,
        directive.escalation_id ?? null,
        directive.reason ?? null,
        directive.new_remaining_json ?? null,
        directive.inject_note ?? null,
        directive.inject_for_stage ?? null,
      );
    } catch (e) {
      console.error("[SelfTuningStore] insertConductorDirective failed:", e);
    } finally {
      db.close();
    }
  }

  updateConductorRun(id: string, updates: Partial<ConductorRun>): void {
    const db = this.getDb();
    if (!db) return;
    try {
      const keys = Object.keys(updates);
      if (keys.length === 0) return;
      const setClause = keys.map((k) => `${k} = ?`).join(", ");
      const params = keys.map((k) => (updates as Record<string, unknown>)[k]);
      params.push(id);
      db.prepare(`UPDATE conductor_runs SET ${setClause} WHERE id = ?`).run(...(params as unknown as SQLQueryBindings[]));
    } catch (e) {
      console.error("[SelfTuningStore] updateConductorRun failed:", e);
    } finally {
      db.close();
    }
  }

  insertWorkerInstructionOutcome(row: WorkerInstructionOutcome): void {
    const db = this.getDb();
    if (!db) return;
    try {
      db.prepare(
        `INSERT INTO worker_instruction_outcomes (id, agent_run_id, stage_id, instruction_hash, instruction_variant, instruction_text, was_successful, had_error)
         VALUES (?, ?, ?, ?, ?, ?, ?, ?)`,
      ).run(
        row.id,
        row.agent_run_id,
        row.stage_id,
        row.instruction_hash,
        row.instruction_variant,
        row.instruction_text ?? null,
        row.was_successful,
        row.had_error,
      );
    } catch (e) {
      console.error("[SelfTuningStore] insertWorkerInstructionOutcome failed:", e);
    } finally {
      db.close();
    }
  }

  /**
   * What instruction text each stage of a run actually received. The table was
   * write-only, which is why a run could record an arm it never sent without
   * anything noticing.
   */
  getWorkerInstructionOutcomes(agentRunId: string): WorkerInstructionOutcome[] {
    const db = this.getDb();
    if (!db) return [];
    try {
      return db
        .prepare(
          `SELECT * FROM worker_instruction_outcomes WHERE agent_run_id = ? ORDER BY created_at ASC`,
        )
        .all(agentRunId) as WorkerInstructionOutcome[];
    } catch (e) {
      console.error("[SelfTuningStore] getWorkerInstructionOutcomes failed:", e);
      return [];
    } finally {
      db.close();
    }
  }

  insertModelAttribution(row: ModelAttribution): void {
    const db = this.getDb();
    if (!db) return;
    try {
      db.prepare(
        `INSERT INTO model_attributions (id, agent_run_id, stage_id, stage_run_id, agent_id, provider, model_id, was_successful, had_error, duration_ms, first_token_ms, fallback_used, escalation_id)
         VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?)`,
      ).run(
        row.id,
        row.agent_run_id,
        row.stage_id,
        row.stage_run_id ?? null,
        row.agent_id ?? null,
        row.provider,
        row.model_id,
        row.was_successful,
        row.had_error,
        row.duration_ms ?? null,
        row.first_token_ms ?? null,
        row.fallback_used,
        row.escalation_id ?? null,
      );
    } catch (e) {
      console.error("[SelfTuningStore] insertModelAttribution failed:", e);
    } finally {
      db.close();
    }
  }

  insertTrajectorySnapshot(snapshot: TrajectorySnapshot): void {
    const db = this.getDb();
    if (!db) return;
    try {
      db.prepare(
        `INSERT INTO trajectory_snapshots (id, agent_run_id, session_id, snapshot_json)
         VALUES (?, ?, ?, ?)`,
      ).run(snapshot.id, snapshot.agent_run_id, snapshot.session_id, snapshot.snapshot_json);
    } catch (e) {
      console.error("[SelfTuningStore] insertTrajectorySnapshot failed:", e);
    } finally {
      db.close();
    }
  }

  pruneTrajectorySnapshots(maxRows: number): void {
    let effectiveMaxRows = maxRows;
    if (!isValidTrajectoryRetention(effectiveMaxRows)) {
      console.warn(invalidTrajectoryRetentionMessage(effectiveMaxRows, "SelfTuningStore"));
      effectiveMaxRows = normalizeTrajectoryRetention(effectiveMaxRows);
    }
    const db = this.getDb();
    if (!db) return;
    try {
      const count = (db.query("SELECT COUNT(*) as c FROM trajectory_snapshots").get() as { c: number }).c;
      if (count <= effectiveMaxRows) return;
      const excess = count - effectiveMaxRows;
      db.prepare(
        `DELETE FROM trajectory_snapshots WHERE id IN (
          SELECT id FROM trajectory_snapshots ORDER BY created_at ASC LIMIT ?
        )`,
      ).run(excess);
    } catch (e) {
      console.error("[SelfTuningStore] pruneTrajectorySnapshots failed:", e);
    } finally {
      db.close();
    }
  }

  upsertAgentPerformance(
    agentId: string,
    stageId: string,
    taskType: string,
    success: boolean,
    durationMs: number,
  ): void {
    const db = this.getDb();
    if (!db) return;
    try {
      db.prepare(
        `INSERT INTO agent_performance (agent_id, stage_id, task_type, success_count, failure_count, total_duration_ms, sample_count)
         VALUES (?, ?, ?, ?, ?, ?, 1)
         ON CONFLICT(agent_id, stage_id, task_type) DO UPDATE SET
           success_count = success_count + excluded.success_count,
           failure_count = failure_count + excluded.failure_count,
           total_duration_ms = total_duration_ms + excluded.total_duration_ms,
           sample_count = sample_count + 1,
           last_updated = strftime('%Y-%m-%dT%H:%M:%fZ','now')`,
      ).run(
        agentId,
        stageId,
        taskType,
        success ? 1 : 0,
        success ? 0 : 1,
        durationMs,
      );
    } catch (e) {
      console.error("[SelfTuningStore] upsertAgentPerformance failed:", e);
    } finally {
      db.close();
    }
  }

  upsertInstructionVariantStats(
    variantId: string,
    stageId: string,
    taskType: string,
    success: boolean,
  ): void {
    const db = this.getDb();
    if (!db) return;
    try {
      db.prepare(
        `INSERT INTO instruction_variant_stats (variant_id, stage_id, task_type, success_count, failure_count, sample_count)
         VALUES (?, ?, ?, ?, ?, 1)
         ON CONFLICT(variant_id, stage_id, task_type) DO UPDATE SET
           success_count = success_count + excluded.success_count,
           failure_count = failure_count + excluded.failure_count,
           sample_count = sample_count + 1,
           last_updated = strftime('%Y-%m-%dT%H:%M:%fZ','now')`,
      ).run(variantId, stageId, taskType, success ? 1 : 0, success ? 0 : 1);
    } catch (e) {
      console.error("[SelfTuningStore] upsertInstructionVariantStats failed:", e);
    } finally {
      db.close();
    }
  }

  getAgentPerformance(taskType?: string): AgentPerformanceRow[] {
    const db = this.getDb();
    if (!db) return [];
    try {
      if (taskType) {
        return db.query("SELECT * FROM agent_performance WHERE task_type = ?").all(taskType) as AgentPerformanceRow[];
      }
      return db.query("SELECT * FROM agent_performance").all() as AgentPerformanceRow[];
    } catch (e) {
      console.error("[SelfTuningStore] getAgentPerformance failed:", e);
      return [];
    } finally {
      db.close();
    }
  }

  getInstructionVariantStats(taskType?: string): InstructionVariantRow[] {
    const db = this.getDb();
    if (!db) return [];
    try {
      if (taskType) {
        return db.query("SELECT * FROM instruction_variant_stats WHERE task_type = ?").all(taskType) as InstructionVariantRow[];
      }
      return db.query("SELECT * FROM instruction_variant_stats").all() as InstructionVariantRow[];
    } catch (e) {
      console.error("[SelfTuningStore] getInstructionVariantStats failed:", e);
      return [];
    } finally {
      db.close();
    }
  }

  getConductorRuns(agentRunId?: string): ConductorRun[] {
    const db = this.getDb();
    if (!db) return [];
    try {
      if (agentRunId) {
        return db.query("SELECT * FROM conductor_runs WHERE agent_run_id = ?").all(agentRunId) as ConductorRun[];
      }
      return db.query("SELECT * FROM conductor_runs ORDER BY created_at DESC").all() as ConductorRun[];
    } catch (e) {
      console.error("[SelfTuningStore] getConductorRuns failed:", e);
      return [];
    } finally {
      db.close();
    }
  }

  /**
   * Return recent routing outcomes grouped by task type and effective pipeline
   * shape. The aggregation intentionally happens in SQLite so the conductor
   * never scans or ships the full routing history into a prompt.
   */
  getRecentConductorOutcomeSummaries(days = 7, limit = 3): ConductorOutcomeSummary[] {
    const db = this.getDb();
    if (!db) return [];
    try {
      const boundedDays = Math.min(30, Math.max(1, Math.floor(days)));
      const boundedLimit = Math.min(3, Math.max(1, Math.floor(limit)));
      return db.query(
        `SELECT
           task_type,
           COALESCE(NULLIF(normalized_pipeline_json, ''), pipeline_json) AS pipeline_shape,
           COUNT(*) AS sample_count,
           SUM(CASE WHEN run_outcome = 'success' THEN 1 ELSE 0 END) AS success_count,
           CAST(SUM(CASE WHEN run_outcome = 'success' THEN 1 ELSE 0 END) AS REAL) / COUNT(*) AS success_rate,
           MAX(created_at) AS latest_at
         FROM conductor_runs
         WHERE created_at >= datetime('now', '-' || ? || ' days')
           AND run_outcome IS NOT NULL
         GROUP BY task_type, pipeline_shape
         ORDER BY sample_count DESC, latest_at DESC
         LIMIT ?`,
      ).all(boundedDays, boundedLimit) as ConductorOutcomeSummary[];
    } catch (e) {
      console.error("[SelfTuningStore] getRecentConductorOutcomeSummaries failed:", e);
      return [];
    } finally {
      db.close();
    }
  }

  getConductorDirectives(agentRunId: string): ConductorDirectiveRow[] {
    const db = this.getDb();
    if (!db) return [];
    try {
      return db.query(
        "SELECT * FROM conductor_directives WHERE agent_run_id = ? ORDER BY created_at ASC",
      ).all(agentRunId) as ConductorDirectiveRow[];
    } catch (e) {
      console.error("[SelfTuningStore] getConductorDirectives failed:", e);
      return [];
    } finally {
      db.close();
    }
  }

  getModelAttributions(agentRunId: string): ModelAttribution[] {
    const db = this.getDb();
    if (!db) return [];
    try {
      return db.query("SELECT * FROM model_attributions WHERE agent_run_id = ?").all(agentRunId) as ModelAttribution[];
    } catch (e) {
      console.error("[SelfTuningStore] getModelAttributions failed:", e);
      return [];
    } finally {
      db.close();
    }
  }

  getRecentStageAttributions(stageId: string, sinceIso: string, limit = 400): ModelAttribution[] {
    const db = this.getDb();
    if (!db) return [];
    const boundedLimit = Math.max(1, Math.floor(limit || 400));
    try {
      return db.query(
        `SELECT * FROM model_attributions
         WHERE stage_id = ? AND created_at >= ?
         ORDER BY created_at DESC, rowid DESC
         LIMIT ?`,
      ).all(stageId, sinceIso, boundedLimit) as ModelAttribution[];
    } catch (e) {
      console.error("[SelfTuningStore] getRecentStageAttributions failed:", e);
      return [];
    } finally {
      db.close();
    }
  }

  getTrajectorySnapshots(limit = 50): TrajectorySnapshot[] {
    const db = this.getDb();
    if (!db) return [];
    try {
      return db.query("SELECT * FROM trajectory_snapshots ORDER BY created_at DESC LIMIT ?").all(limit) as TrajectorySnapshot[];
    } catch (e) {
      console.error("[SelfTuningStore] getTrajectorySnapshots failed:", e);
      return [];
    } finally {
      db.close();
    }
  }

  /**
   * Exact-tuple lookup of the one stored trajectory snapshot for a completed
   * run and Session. Returns the single matching row, or `null` when the tuple
   * has zero or more than one row (absent or ambiguous) or the read fails —
   * callers must fail closed rather than treating this as evidence.
   */
  getTrajectorySnapshotByRunAndSession(
    agentRunId: string,
    sessionId: string,
  ): TrajectorySnapshot | null {
    const db = this.getDb();
    if (!db) return null;
    try {
      const rows = db
        .query(
          "SELECT id, agent_run_id, session_id, snapshot_json, created_at FROM trajectory_snapshots WHERE agent_run_id = ? AND session_id = ? LIMIT 2",
        )
        .all(agentRunId, sessionId) as TrajectorySnapshot[];
      return rows.length === 1 ? rows[0] : null;
    } catch (e) {
      console.error("[SelfTuningStore] getTrajectorySnapshotByRunAndSession failed:", e);
      return null;
    } finally {
      db.close();
    }
  }

  // B-04: replan telemetry. One row per `conductor_replan` re-invocation.
  // Insert errors are logged and swallowed (telemetry must never break a turn).
  insertReplanEvent(ev: ReplanEvent): void {
    const db = this.getDb();
    if (!db) return;
    try {
      db.prepare(
        `INSERT INTO replan_events (id, agent_run_id, session_id, replan_index, rationale, revised_pipeline, revised_worker_instructions_keys, segment_outcome, capped)
         VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?)`
      ).run(
        ev.id,
        ev.agent_run_id,
        ev.session_id,
        ev.replan_index,
        ev.rationale,
        ev.revised_pipeline,
        ev.revised_worker_instructions_keys,
        ev.segment_outcome,
        ev.capped ?? "",
      );
    } catch (e) {
      console.error("[SelfTuningStore] insertReplanEvent failed:", e);
    } finally {
      db.close();
    }
  }

  getReplanEventsForSession(sessionId: string): ReplanEvent[] {
    const db = this.getDb();
    if (!db) return [];
    try {
      return db.query("SELECT * FROM replan_events WHERE session_id = ? ORDER BY created_at ASC, replan_index ASC").all(sessionId) as ReplanEvent[];
    } catch (e) {
      console.error("[SelfTuningStore] getReplanEventsForSession failed:", e);
      return [];
    } finally {
      db.close();
    }
  }

  // W1.1: persistent delegate verified-write scoreboard (self-tuning.db).
  getAllDelegateWriteScoreboard(): DelegateWriteScoreboardRow[] {
    const db = this.getDb();
    if (!db) return [];
    try {
      return db.query(
        "SELECT model, attempts, verified_writes, benched, updated_at FROM delegate_write_scoreboard ORDER BY model ASC",
      ).all() as DelegateWriteScoreboardRow[];
    } catch (e) {
      console.error("[SelfTuningStore] getAllDelegateWriteScoreboard failed:", e);
      return [];
    } finally {
      db.close();
    }
  }

  getDelegateWriteScoreboardRow(model: string): DelegateWriteScoreboardRow | null {
    const db = this.getDb();
    if (!db) return null;
    try {
      const row = db.query(
        "SELECT model, attempts, verified_writes, benched, updated_at FROM delegate_write_scoreboard WHERE model = ?",
      ).get(model.trim()) as DelegateWriteScoreboardRow | null;
      return row ?? null;
    } catch (e) {
      console.error("[SelfTuningStore] getDelegateWriteScoreboardRow failed:", e);
      return null;
    } finally {
      db.close();
    }
  }

  upsertDelegateWriteScoreboard(entry: {
    model: string;
    attempts: number;
    verifiedWrites: number;
    benched: boolean;
  }): void {
    const db = this.getDb();
    if (!db) return;
    try {
      db.prepare(
        `INSERT INTO delegate_write_scoreboard (model, attempts, verified_writes, benched, updated_at)
         VALUES (?, ?, ?, ?, strftime('%Y-%m-%dT%H:%M:%fZ','now'))
         ON CONFLICT(model) DO UPDATE SET
           attempts = excluded.attempts,
           verified_writes = excluded.verified_writes,
           benched = excluded.benched,
           updated_at = excluded.updated_at`,
      ).run(
        entry.model.trim(),
        entry.attempts,
        entry.verifiedWrites,
        entry.benched ? 1 : 0,
      );
    } catch (e) {
      console.error("[SelfTuningStore] upsertDelegateWriteScoreboard failed:", e);
    } finally {
      db.close();
    }
  }

  clearDelegateWriteScoreboard(): void {
    const db = this.getDb();
    if (!db) return;
    try {
      db.exec("DELETE FROM delegate_write_scoreboard");
    } catch (e) {
      console.error("[SelfTuningStore] clearDelegateWriteScoreboard failed:", e);
    } finally {
      db.close();
    }
  }
}
