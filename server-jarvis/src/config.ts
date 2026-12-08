// ═══════════════════════════════════════════════════════════════
// ── Jarvis Unified Configuration ──
// ═══════════════════════════════════════════════════════════════
// Single source of truth for all Jarvis settings.
// Loaded by both the Bun HTTP server and the Rust backend.

import { readFileSync, writeFileSync, existsSync, statSync, mkdirSync } from "fs";
import { dirname, join, resolve } from "path";
import { homedir } from "os";
import { normalizeLlamaOutputTokens } from "./local-generation";
import { isolatedTestStateRoot } from "./state-root";
import jarvisPackage from "../package.json";
import { DEFAULT_ORCHESTRATOR_AGENTS, type OrchestratorAgent } from "./orchestration/agent-pool";
import { validateOrchestratorAgents } from "./orchestration/agent-validation";
import { validateComparisonGeneration } from "./orchestration/comparison-generation";
import {
  DEFAULT_MAX_TRAJECTORY_SNAPSHOTS,
  invalidTrajectoryRetentionMessage,
  isValidTrajectoryRetention,
  normalizeTrajectoryRetention,
} from "./self-tuning/trajectory-retention";
import { validateStageRouteConfig } from "./orchestration/stage-route-policy";
import type { StageFallbacks, StageModels } from "./orchestration/stage-route-policy";

/**
 * Schema marker written into the persisted config file.
 *
 * Derived from the app version rather than typed out, so the marker in
 * every config file this build writes names the build that wrote it and
 * cannot drift. The native side carries the same value
 * (src-tauri/src/jarvis/types.rs); config-version.test.ts fails when the
 * two disagree.
 */
export const CONFIG_SCHEMA_VERSION: string = jarvisPackage.version;

// ── Types ──

export type BackendType = 'ollama' | 'openrouter' | 'llama_cpp' | 'claude_cli';

export type SurfaceType = 'chat' | 'tool' | 'cron' | 'agent' | 'compaction';

export interface SurfaceTemperatures {
  chat: number;
  tool: number;
  cron: number;
  agent: number;
  compaction: number;
}

export interface ModelProfile {
  name: string;
  model_id: string;
  context_window: number;
  batch_size: number;
  gpu_layers: number;
  num_threads: number;
  temperature: number;
  top_p: number;
  description: string;
}

export interface CompactionConfigV2 {
  model: string;
  ollama_url: string;
  max_tokens: number;
  auto_compact_threshold: number;
  enabled: boolean;
}

export interface OllamaConfig {
  base_url: string;
  /** Model identifier, e.g. "qwen3.5-9b:latest" */
  model: string;
  /** Automatically pull the model if not present */
  auto_pull: boolean;
  /** Health check interval in ms */
  health_check_interval_ms: number;
  /** Extra Ollama-specific options */
  options: {
    num_ctx: number;
    num_gpu: number;
    num_thread: number;
    num_batch?: number;
  };
}

export interface OpenRouterConfig {
  base_url: string;
  api_key: string;
  model: string;
  site_url: string;
  site_name: string;
  /** Preferred fallback models in order */
  fallbacks: string[];
  /** Whether to auto-retry with fallback models on 429/503 */
  enable_fallbacks: boolean;
  /** Whether free-tier OpenRouter requests may fall back to paid models */
  enable_paid_fallbacks: boolean;
  /** Max retry attempts per model before falling back */
  max_retries: number;
  /** Request timeout in milliseconds */
  timeout_ms: number;
}

export interface LlamaCppConfig {
  base_url: string;
  model: string;
  /**
   * Machine-specific llama.cpp artifacts. Blank in source; set per install in
   * Settings, or via JARVIS_LLAMA_SERVER_PATH / JARVIS_LLAMA_MODEL_PATH /
   * JARVIS_LLAMA_MTP_PATH, which the native shell reads when a field is blank.
   * The native shell launches llama-server from these; the Bun server only
   * talks to `base_url`.
   */
  server_path: string;
  model_path: string;
  /**
   * Separate MTP draft head (`-md`). Blank means no separate head. The shipped
   * Inkling-2-Mini profile disables speculation entirely, so it stays blank.
   */
  mtp_path: string;
  port: number;
  /** Context window (`-c`). */
  context_window: number;
  /** `--reasoning-budget`. */
  reasoning_budget: number;
  /** MoE expert layers kept on the CPU (`--n-cpu-moe`). */
  n_cpu_moe: number;
  /** Logical and physical batch size (`-b` / `-ub`). */
  batch_size: number;
  /** `--spec-type` value, e.g. `draft-mtp,ngram-mod`; blank disables speculation. */
  spec_type: string;
  /** `--spec-draft-n-max`. */
  spec_draft_n_max: number;
  /** KV cache type for both K and V (`-ctk` / `-ctv`); always emitted. */
  cache_type: string;
  /** `-ot` tensor override, e.g. `blk\.(0|1)\.ffn_.*_exps\.=CPU`; blank keeps every tensor on the GPU. */
  override_tensor: string;
  /** Generation threads (`-t`); 0 omits the flag. */
  threads: number;
  /** Batch threads (`-tb`); 0 omits the flag. */
  batch_threads: number;
  /** `--chat-template-kwargs` `reasoning_effort` (low / medium / high); blank omits the flag. */
  reasoning_effort: string;
  /** `--no-host`: keep mmapped weights out of host buffers. */
  no_host: boolean;
  /** `--no-repack`: skip weight repacking while loading. */
  no_repack: boolean;
  /** `--cache-prompt`. */
  cache_prompt: boolean;
  /** `--cache-reuse` value; null/absent omits the flag. */
  cache_reuse: number | null;
}

/**
 * Inkling-2-Mini needs Unsloth's llama.cpp fork. Mainline `llama-server` cannot
 * load it, and the b12651 portable zip ships without the CUDA runtime DLLs, so
 * a fresh install has three artifacts to provide before the default backend
 * can start. DD-164: these constants exist so the save warnings and the
 * backend-start refusal name the same parts.
 */
export const LLAMA_CPP_REQUIRED_BUILD = "b12651";
/** Engine directory name of that Unsloth build, as shipped by the release. */
export const LLAMA_CPP_ENGINE_DIR = "llama-unsloth-b12651";
/** CUDA runtime DLLs the portable zip omits; both belong beside `llama-server.exe`. */
export const LLAMA_CPP_REQUIRED_RUNTIME_DLLS = ["cudart64_*.dll", "cublas64_*.dll"] as const;
/** Model artifact a fresh install has to provide; also the shipped serving alias. */
export const LLAMA_CPP_DEFAULT_MODEL_FILE = "Inkling-2-Mini-UD-IQ3_XXS.gguf";

/**
 * DD-164: one actionable sentence per unset llama.cpp artifact path.
 *
 * These are warnings rather than errors because the native shell also reads
 * `JARVIS_LLAMA_SERVER_PATH` / `JARVIS_LLAMA_MODEL_PATH`, and an already-running
 * server needs neither path. Each sentence says what the missing part is (the
 * Unsloth b12651 build with its CUDA DLLs, the model GGUF), where the path comes
 * from, and the two artifact-free ways out. `llamaCppStartRefusal` returns the
 * first of these for the backend start, so the user sees one message set.
 */
export function llamaCppSetupIssues(llama: LlamaCppConfig | undefined): string[] {
  const modelFile = llama?.model?.trim() || LLAMA_CPP_DEFAULT_MODEL_FILE;
  const alternative =
    "Alternatively, point the llama.cpp base URL at an already-running llama.cpp server and leave the path blank, " +
    "or choose an already-configured Inference backend (Ollama, OpenRouter or Claude Code CLI).";
  const issues: string[] = [];
  if (!llama?.server_path?.trim()) {
    issues.push(
      `llama.cpp server_path is not configured: set llama_cpp.server_path in Settings or the JARVIS_LLAMA_SERVER_PATH environment variable ` +
        `to llama-server from Unsloth's llama.cpp ${LLAMA_CPP_REQUIRED_BUILD} build (engine directory ${LLAMA_CPP_ENGINE_DIR}), ` +
        `with ${LLAMA_CPP_REQUIRED_RUNTIME_DLLS[0]} and ${LLAMA_CPP_REQUIRED_RUNTIME_DLLS[1]} beside it; ` +
        `mainline llama-server cannot load Inkling-2-Mini. ${alternative}`,
    );
  }
  if (!llama?.model_path?.trim()) {
    issues.push(
      `llama.cpp model_path is not configured: set llama_cpp.model_path in Settings or the JARVIS_LLAMA_MODEL_PATH environment variable ` +
        `to the ${modelFile} model file. ${alternative}`,
    );
  }
  return issues;
}

/**
 * The refusal a backend start must return before it would spawn anything.
 *
 * DD-164: Native's `start_llama_cpp_server` already refuses on these same blank
 * fields before it spawns, then adds the "path is not a file" checks for
 * configured paths. This is the blank-path sentence it should return: it names
 * the missing setting (`llama_cpp.server_path` / `llama_cpp.model_path`) instead
 * of handing a blank path to a spawn, and it matches the save warnings above.
 */
export function llamaCppStartRefusal(llama: LlamaCppConfig | undefined): string | null {
  return llamaCppSetupIssues(llama)[0] ?? null;
}

/**
 * OpenAI-compatible secondary provider (OpenCode Zen / OpenCode Go).
 * These route through their own base_url + api_key — NOT OpenRouter's — but
 * speak the same `/chat/completions` SSE protocol, so the existing stream
 * parser and request builder work unchanged. The orchestrator agent pool
 * references them by `provider: "opencode_zen" | "opencode_go"`; the fallback
 * cascade resolves the right endpoint per attempt via `resolveProviderTarget`.
 */
export interface OpenCodeProviderConfig {
  base_url: string;
  api_key: string;
  /** First-byte watchdog before this provider advances to the next fallback. */
  first_token_timeout_ms: number;
}

/** Explicit self-hosted vLLM endpoint. Secrets stay in the named environment variable. */
export interface VllmConfig {
  enabled: boolean;
  base_url: string;
  model: string;
  api_key_env: string;
  /** First-token watchdog; large models can spend over a minute loading. */
  first_token_timeout_ms: number;
}

export interface ClaudeCliConfig {
  enabled: boolean;
  /** Proxy uses Jarvis' local Anthropic-compatible endpoint; subscription uses Claude OAuth/keychain auth. */
  auth_mode: 'proxy' | 'subscription';
  /** Path to the `claude` binary */
  path: string;
  args: string[];
  timeout_ms: number;
  /** Working directory for Claude CLI sessions */
  cwd: string;
  /** Model id the Claude-CLI engine drives the proxy with (set per active profile). */
  model?: string;
  /** Stock Claude executor delegation, projected independently from chat CLI settings. */
  delegate: ClaudeDelegateConfig;
}

export interface ClaudeDelegateConfig {
  enabled: boolean;
  policy: "delegate_first" | "escalation";
  permission_mode: "acceptEdits" | "bypassPermissions";
  allowed_tools: string[];
  /**
   * Model used by the stock Claude CLI delegate (OpenCode Go / free-capable id).
   * Use `"auto"` for free-first selection with thrash → cheapest capable Go.
   */
  model: string;
  timeout_ms: number;
  /**
   * After this many consecutive delegate thrash signals (no write / stream
   * error / rate limit), `auto` selection promotes to the cheap Go pool.
   */
  free_thrash_threshold?: number;
  /**
   * How long the Claude CLI delegate may explore (reads) before a mid-loop
   * force_write is enacted as native handoff. Within this window write pressure
   * is deferred so productive exploration can finish.
   */
  exploration_limit_ms?: number;
  /**
   * Stage budget reserved for a possible native fallback after delegate
   * handoff. When remaining stage time falls to this floor, mid-loop pressure
   * hands off immediately instead of deferring.
   */
  native_fallback_reserve_ms?: number;
  /**
   * TTL for session-scoped free→Go thrash counters. Expired entries reset so
   * thrash does not permanently pin a session to the Go pool.
   */
  thrash_ttl_ms?: number;
}

export interface ToolConfig {
  enabled: boolean;
  /** Register the sandboxed run_code tool on supported agent loops. Off by default. */
  code_mode: "off" | "on";
  /** Tools that require user approval before execution */
  require_approval: string[];
  /**
   * Sandbox mode: 'strict' | 'permissive' | 'off'.
   * - strict: all paths confined to allowed_roots ∪ session_grants
   * - permissive: reads outside roots allowed (logged); writes always confined
   *   to allowed_roots ∪ session_grants (same write fence as strict)
   * - off: no path containment
   */
  sandbox_mode: 'strict' | 'permissive' | 'off';
  /**
   * Also ask for tools marked dangerous in strict mode. Explicitly
   * approval-required tools always ask or are denied, regardless of this flag.
   */
  interactive_approval: boolean;
  /** Persistent filesystem roots available to every invocation. */
  allowed_roots: string[];
  /** Whether absolute roots in the raw user message become Session grants. */
  grant_session_roots: boolean;
  /**
   * Explicit interpreter for the `bash` tool. Empty means auto-resolve. On
   * Windows this matters: `C:\Windows\System32\bash.exe` is the WSL launcher,
   * not Git Bash, and running workspace commands through it silently crosses
   * into a different filesystem namespace.
   */
  bash_path: string;
  /** Ceiling for a single shell invocation, in milliseconds. */
  shell_timeout_max_ms: number;
  /** Run a bounded direct-argv verification target after successful writes. */
  run_gate: boolean;
  /**
   * Reject tool calls that cannot succeed before running them, returning repair
   * guidance instead of a failed handler call plus a model round trip.
   *
   * Off by default: the checks replace handler-level error text that existing
   * flows and tests pin (e.g. filesystem-bundle guidance messages), so enabling
   * it is an explicit opt-in. Turn on to measure the no-tool / failed-call
   * volume reduction; turn off to diagnose a suspected false block.
   */
  preflight_checks: boolean;
}

export interface ReasoningConfig {
  enabled: boolean;
  /** Show reasoning traces by default */
  show_trace_by_default: boolean;
  /** Max tokens for reasoning */
  max_tokens: number;
}

export interface WebSearchConfig {
  /**
   * Search backend. `duckduckgo` is the keyless default and needs no config;
   * `brave` and `tavily` are higher-quality but require an API key and fall
   * back to DuckDuckGo when their key is missing or the request fails.
   */
  provider: "duckduckgo" | "brave" | "tavily";
  brave_api_key: string;
  tavily_api_key: string;
}

export interface CompanionConfig {
  enabled: boolean;
  name: string;
  species: string;
  rarity: string;
}

/**
 * Local persistent Conductor (Phase 1) — Fugu-style coordinator that runs as a
 * warm local inference process with per-session message/KV state instead of a cold API
 * call each turn.
 */
export type ConductorOutputMode = "tool_call" | "json_schema" | "prompt";

export interface ConductorConfig {
  /** When true, coordinator routing uses the configured resident local model. */
  enabled: boolean;
  /**
   * Rung 2 in-turn executor driver (mid-loop supervision on native +
   * delegate_first streams). Default on after live-fire canary; set false to
   * disable without tearing out wiring.
   */
  in_turn_driver: {
    enabled: boolean;
  };
  /** Primary resident conductor model. */
  model: string;
  /** Optional secondary model supported by the selected KV backend. */
  fallback_model: string;
  /** Override local inference base URL; blank inherits from the selected KV backend. */
  base_url: string;
  /**
   * How routing JSON is emitted. Gemma 4 supports native `tool_call` and
   * `json_schema`; `prompt` is the legacy prompt-only path.
   */
  output_mode: ConductorOutputMode;
  temperature: number;
  top_p: number;
  top_k: number;
  /** Min-p sampling floor; 0 disables it (the Inkling-2-Mini conductor profile). */
  min_p: number;
  max_tokens: number;
  /** Context window budget for the warm conductor prefix (matches the llama-server window). */
  num_ctx: number;
  /** Fall back to the API coordinator pool when local inference fails. */
  fallback_to_api: boolean;
  /** Keep the local conductor resident with periodic tiny pings. */
  keep_warm: boolean;
  /** Interval between local conductor keep-warm pings (ms). */
  keep_warm_interval_ms: number;
  /** Prune in-memory sessions inactive longer than this (ms). */
  session_ttl_ms: number;
  /** Max coordinator turn pairs kept in the hot prefix before pruning oldest. */
  max_turns_in_cache: number;
  /** Persist session message state to disk for restart recovery. */
  persist_sessions: boolean;
  /**
   * Persist conductor KV/session metadata alongside message history.
   *
   * When true, `PersistentConductor` writes one JSON file per session to disk
   * so the warm Ollama conductor can resume on Bun restart. The on-disk layout
   * is:
   *
   *     <SESSIONS_DIR>/conductor/<sanitized-sessionId>.json
   *
   * where `SESSIONS_DIR` is the `sessions_dir` config (default
   * `~/.openclaw/jarvis/sessions/`). The filename sanitization replaces any
   * non-`[a-zA-Z0-9._-]` characters with `_` (see `sessionFilePath` in
   * `persistent-conductor.ts`).
   *
   * Each file is the full `ConductorSessionState` serialized via `JSON.stringify`
   * (no envelope):
   *
   *   {
   *     "sessionId":          string,
   *     "turns":              number,
   *     "lastOutcome?":       string,
   *     "messages":           ConductorMessage[],   // system + user/assistant pairs
   *     "lastActiveAt":       number,              // unix ms
   *     "kvGeneration?":      number,              // Track A — prefix-reuse counter
   *     "systemPromptHash?":  string,              // hex, for cache-hit detection
   *     "cachedPrefixTokens?":number,              // last turn's reusable prefix estimate
   *     "lastModel?":         string,              // last model that answered for this session
   *     "apiFallbackUsed?":   boolean              // next local turn rebuilds prefix
   *   }
   *
   * Pruning is governed by `session_ttl_ms`: disk files older than the TTL are
   * removed on `pruneExpiredDiskSessions()` (called on each `routeTurn` when
   * the flag is on). The in-memory cache size is bounded by
   * `PersistentConductor.MAX_SESSIONS = 256` (oldest first, see
   * `touchSession`).
   */
  kv_persist: boolean;
  /** KV backend implementation used by the resident conductor. */
  kv_backend: "ollama" | "llama_cpp";
  /** Live-conductor supervision policy (request-scoped, never global). */
  supervision: ConductorSupervisionConfig;
}

/** Request-scoped live-conductor supervision knobs. */
export interface ConductorSupervisionConfig {
  /** Hard timeout for each supervisory inference call. */
  supervision_timeout_ms: number;
  /** Re-enter planner after this many consecutive tool errors in one stage. */
  max_tool_errors_before_reroute: number;
  /** When false, low-complexity turns skip the supervisory model call. */
  supervise_low_complexity: boolean;
}

/** Skill distillation from successful orchestrator trajectories (Track C). */
export interface SkillDistillationConfig {
  enabled: boolean;
  /** Minimum extractor confidence before writing a candidate. */
  min_confidence: number;
  /** Eval score delta required for auto-promotion (0–1). */
  promotion_eval_delta: number;
  /** Max distilled skill candidates retained on disk. */
  max_candidates: number;
  /** Which run outcomes trigger distillation. Default ["success"]; extend to ["success","degraded"] for replan-rescued runs with clean synthesizer. */
  distill_on?: ("success" | "degraded" | "failed")[];
  /** Minimum judge score (0-1) required to pass the semantic grounding gate on promotion. */
  min_judge_score?: number;
  /** When true, the post-distill hook runs the existing heuristic screen and
   *  semantic judge gate before promoting the candidate. */
  auto_promote?: boolean;
}

/** Inter-workflow shared memory for tool results, file snapshots, and failures. */
export interface SessionMemoryConfig {
  enabled: boolean;
  tool_result_ttl_ms: number;
  max_tool_results: number;
  max_file_snapshots: number;
  max_failure_patterns: number;
  session_ttl_ms: number;
  persist: boolean;
}

/**
 * Phase 4 learning loop — observational telemetry, heuristic pool tuning,
 * instruction A/B, and trajectory export for future GRPO training.
 */
export interface ConductorLearningConfig {
  enabled: boolean;
  /** Minimum samples before capability / fallback heuristics apply. */
  min_samples_for_heuristics: number;
  /** Per-optimization capability delta magnitude (0–0.1). */
  capability_adjustment_step: number;
  /** Persist multi-turn conductor + pipeline trajectories for GRPO export. */
  trajectory_export: boolean;
  /** Epsilon-greedy exploration rate for worker-instruction A/B. */
  instruction_ab_epsilon: number;
  /** Max trajectories retained (oldest pruned). */
  max_trajectory_snapshots: number;
  /** Enforced bound on self-tuning loop iterations (regression guard P2). */
  maxLearningIterations: number;
}

export interface DynamicAgentsConfig {
  /** T3.3: when false (default), POST /agents/pool/define is rejected. */
  enabled: boolean;
  max_dynamic_agents: number;
}

export interface VerificationConfig {
  /** Master flag — off by default; canary via policy-staging before default-on. */
  enabled: boolean;
  /**
   * When true (default), prepare a reusable CMake build dir outside model
   * loops via verification-workspace before the check runs.
   */
  prepare_cmake: boolean;
  /** Bound for out-of-loop CMake configure (`cmake -S/-B`). */
  prepare_timeout_ms: number;
  /** Bounded check execution timeout. */
  check_timeout_ms: number;
  /** Reward weight per tier (feeds verification-reward.ts). */
  tier_reward: { existing: number; builtin: number; synth: number; none: number };
  thrift: { dead_tool_suppression: boolean; achieved_effect_early_stop: boolean };
}

/**
 * Best-of-N tool call sampling. OFF by default: it multiplies token spend on
 * every gated stage, so switching it on is an explicit cost decision.
 */
export interface BestOfNConfig {
  enabled: boolean;
  /** Samples per gated call. 1 disables sampling for that stage. */
  n: number;
  /** Stage labels this applies to. Empty means none. */
  stages: string[];
}

export interface OrchestratorConfig {
  enabled: boolean;
  agents: OrchestratorAgent[];
  /**
   * "Allow cloud helpers". Only consulted when the Inference backend is a
   * local one (llama_cpp or ollama). When false (the default) no stage,
   * fallback tail, executor delegate, conductor fallback or Agent tool call
   * may leave this machine or the user's own vLLM server: what the user
   * selected is what answers. When true, cloud providers with credentials may
   * help, and every such hop is disclosed in the turn's route plan.
   */
  allow_cloud_helpers?: boolean;
  /** Explicit primary provider/model by pipeline stage; "automatic" clears a saved pin. */
  stage_models?: StageModels;
  /** Ordered stage fallbacks after the selected primary; [] disables fallback. */
  fallback_chains?: StageFallbacks;
  work_session?: {
    max_wall_ms: number;
    max_segments: number;
    no_progress_segments: number;
    segment_ms: number;
    max_tokens: number | null;
  };
  max_recursion_depth: number;
  /** B-02: bound on how many times a single turn may re-invoke the conductor
   *  via `conductor_replan` before the replan loop just runs the remaining
   *  normalized pipeline to completion. Prevents an unbounded replan loop. */
  max_conductor_replans: number;
  /** B-04: cumulative per-session cap. The effective per-turn cap is the
   *  min of this and `max_conductor_replans`, so a session cannot slowly
   *  accumulate replan spend across many turns even if no single turn
   *  trips the per-turn cap. Reset on session reset. */
  max_conductor_replans_per_session: number;
  /** Maximum automatic review -> rewrite repair rounds for a full turn. */
  max_review_repair_rounds: number;
  /** Retry a high-complexity change once with a different strong executor after a deterministic gate failure. */
  high_complexity_executor_retry?: boolean;
  /**
   * T2.4: when true (default), all orchestrator turns run through
   * runPipelineWithReplanning so mid-run replan triggers can fire.
   */
  mid_run_replan?: boolean;
  /**
   * When true (default), orchestrator stage calls to Ollama set
   * `reasoning_effort: "none"` on the `/v1` chat body so thinking models do
   * not burn the entire completion budget in the reasoning channel and return
   * empty `content`. Measured on Ollama 0.32.6 + qwen3.5:4b: 200/200
   * completion tokens as reasoning, `content: ""`. `/v1` ignores `think:false`
   * and the entire `options` block; only `reasoning_effort` works there.
   * Scoped to orchestrator stages only — the main agent-loop path is untouched
   * so user-facing reasoning display is unchanged.
   */
  local_disable_thinking: boolean;
  /** T3.3: conductor-facing dynamic agent registration (default OFF). */
  dynamic_agents?: DynamicAgentsConfig;
  conductor: ConductorConfig;
  session_memory: SessionMemoryConfig;
  conductor_learning: ConductorLearningConfig;
  skill_distillation: SkillDistillationConfig;
  /** Verification-gated conductor checks (Phase 0; default OFF). */
  verification: VerificationConfig;
  best_of_n: BestOfNConfig;
}

export interface JarvisConfig {
  /**
   * Schema marker for the persisted config file, NOT the app version.
   *
   * The app version is read from `package.json` (see JARVIS_VERSION in
   * index.ts) and must never be duplicated here. This field is written
   * into the user's `config.json` and into the native settings table, and
   * it tracks the app version so that a config file always names the
   * build that wrote it. Nothing branches on it -- there is no config
   * migration keyed on this value -- so it is a label, not a switch.
   *
   * The native side writes the same marker (src-tauri/src/jarvis/types.rs),
   * and config-version.test.ts fails if the two ever disagree.
   */
  version: string;
  active_backend: BackendType;
  ollama: OllamaConfig;
  openrouter: OpenRouterConfig;
  llama_cpp: LlamaCppConfig;
  /** OpenCode Zen — OpenAI-compatible secondary provider for pool agents. */
  opencode_zen: OpenCodeProviderConfig;
  /** OpenCode Go — OpenAI-compatible secondary provider for pool agents. */
  opencode_go: OpenCodeProviderConfig;
  /** Self-hosted vLLM — off until explicitly enabled and configured. */
  vllm: VllmConfig;
  claude_cli: ClaudeCliConfig;
  tools: ToolConfig;
  reasoning: ReasoningConfig;
  web_search: WebSearchConfig;
  companion: CompanionConfig;
  orchestrator: OrchestratorConfig;
  /** Global system prompt override */
  system_prompt: string;
  mode: string;
  prizepicks_prompt: string;
  /** Temperature for chat completions */
  temperature: number;
  /** Per-turn generation policy used only by the Direct-vs-Orchestrated comparison harness. */
  comparison_generation?: {
    max_tokens: number;
    temperature: number;
    top_p: number;
  };
  /** Per-surface temperature overrides (ADR 0002 Layer 1) */
  surface_temperatures: SurfaceTemperatures;
  max_tokens: number;
  top_p: number;
  /** Top-K sampling: limit next-token choices to the K most likely (ADR 0002 Layer 1). */
  top_k: number;
  /** Bridge TCP port for agent connections */
  bridge_port: number;
  bridge_enabled: boolean;
  /** Jarvis workspace path */
  jarvis_path: string;
  compaction: CompactionConfigV2;
  profiles: Record<string, ModelProfile>;
  active_profile: string;
  api_sports_key: string;
  /** Filesystem root for agent discovery. Default: ~/.openclaw/jarvis/agents/ */
  agents_root: string;
}

/**
 * A Windows profile path as seen from a drive letter: `C:\Users\example`.
 * Group 1 is the drive, group 2 is the remainder (in either separator form).
 */
const WINDOWS_DRIVE_PATH = /^([a-zA-Z]):[\\/](.*)$/;

/** An already-WSL profile path: `/mnt/c/Users/example`. */
const WSL_MOUNT_PATH = /^\/mnt\/[a-zA-Z](\/|$)/;

/**
 * Resolve the Windows home directory in the WSL `/mnt/<drive>/...` form that
 * `locateConfigDir()` compares against, from the environment alone.
 *
 * DS-26: this used to shell out (`execSync` of a Windows shell echoing
 * `%USERPROFILE%`) from module scope, so every server start paid a blocking
 * child-process spawn during import evaluation — before the self-log, the
 * SQLite open, and `serve()`. Reading the environment instead is pure,
 * synchronous in-process work.
 *
 * Sources, in order:
 *   1. `%USERPROFILE%` when it names a Windows path (the normal case), or a
 *      path that is already in `/mnt/<drive>` form (a WSL-spawned server can
 *      inherit either shape);
 *   2. `%HOMEDRIVE%%HOMEPATH%`, the older Windows profile pair.
 *
 * Returns null when no Windows profile is visible (e.g. a plain Linux or
 * interop-less WSL process); the caller then falls back to `homedir()`.
 */
export function resolveWindowsHome(
  env: Record<string, string | undefined> = process.env,
): string | null {
  const userProfile = env.USERPROFILE?.trim();
  const homeDrive = env.HOMEDRIVE?.trim();
  const homePath = env.HOMEPATH?.trim();
  const fromDrivePair =
    homeDrive && homePath
      ? `${homeDrive}${/^[\\/]/.test(homePath) ? "" : "\\"}${homePath}`
      : undefined;

  for (const candidate of [userProfile, fromDrivePair]) {
    if (!candidate) continue;
    if (WSL_MOUNT_PATH.test(candidate)) return candidate.replace(/\/+$/, "");
    const match = WINDOWS_DRIVE_PATH.exec(candidate);
    if (!match) continue;
    const drive = match[1].toLowerCase();
    const rest = match[2].replace(/\\/g, "/");
    return `/mnt/${drive}/${rest}`;
  }
  return null;
}

let cachedWindowsHome: { value: string | null } | null = null;

/**
 * Windows home for this process's environment, resolved once.
 *
 * Memoised so repeated lookups do no work and cannot disagree with the
 * `CONFIG_DIR` computed at import. Never spawns a process (DS-26).
 */
function getWindowsHome(): string | null {
  if (cachedWindowsHome === null) {
    cachedWindowsHome = { value: resolveWindowsHome() };
  }
  return cachedWindowsHome.value;
}

/**
 * Resolve the Jarvis config directory.
 *
 * Defaults read this process's environment (memoised Windows home) and
 * `homedir()`. The parameters exist so tests can pin the Windows-profile and
 * no-profile paths without mutating `process.env` or the import-time cache.
 */
export function locateConfigDir(
  env?: Record<string, string | undefined>,
  home: string = homedir(),
  exists: (path: string) => boolean = existsSync,
): string {
  const testRoot = env === undefined ? isolatedTestStateRoot() : undefined;
  if (testRoot) return testRoot;
  const winHome = env === undefined ? getWindowsHome() : resolveWindowsHome(env);
  if (winHome) {
    const winDir = join(winHome, ".openclaw", "jarvis");
    if (exists(winDir) && exists(join(winDir, "config.json"))) {
      return winDir;
    }
  }
  return join(home, ".openclaw", "jarvis");
}

export const CONFIG_DIR = locateConfigDir();
export const CONFIG_FILE = join(CONFIG_DIR, "config.json");
export const SESSIONS_DIR = join(CONFIG_DIR, "sessions");
export const COMPANION_FILE = join(CONFIG_DIR, "companion.json");
export const LOGS_DIR = join(CONFIG_DIR, "logs");

// ── Defaults ──

export function defaultConfig(home: string = isolatedTestStateRoot() ?? homedir()): JarvisConfig {
  return {
    // Schema marker for the persisted config, not the app version. It
    // tracks the app version so a config file names the build that wrote
    // it; the app version itself comes from package.json. See the
    // JarvisConfig.version doc comment.
    version: CONFIG_SCHEMA_VERSION,
    active_backend: "llama_cpp",
    ollama: {
      base_url: "http://localhost:11434/v1",
      model: "qwen3.5-9b:latest",
      auto_pull: true,
      health_check_interval_ms: 30000,
      options: {
        num_ctx: 8192,
        num_gpu: 31,
        num_thread: 8,
        num_batch: 256,
      },
    },
    openrouter: {
      base_url: "https://openrouter.ai/api/v1",
      api_key: "",
      model: "cohere/north-mini-code:free",
      site_url: "http://localhost:19877",
      site_name: "Jarvis Home-Base",
      fallbacks: [
        "openrouter/free",
        "cohere/north-mini-code:free",
        "openrouter/free",
        "qwen/qwen3-coder:free",
        "nvidia/llama-3.1-nemotron-ultra-253b-v1:free",
      ],
      enable_fallbacks: true,
      enable_paid_fallbacks: false,
      max_retries: 3,
      timeout_ms: 60000,
    },
    // Inkling-2-Mini (UD-IQ3_XXS) with its measured "AgentFast" profile: 57344
    // tokens of context, q4_0 KV cache (q5_0/q8_0 take a slow dequant fallback
    // on this model, and q4_0 leaves VRAM for the expert placement), every layer
    // offloaded with the experts of the looped layers 6-17 kept on the GPU
    // (`-ot`) and the rest on the CPU (`--n-cpu-moe 0`), batch 512, eight
    // generation and six batch threads, thinking capped at reasoning_effort
    // "medium", and no speculation. Inkling needs Unsloth's llama.cpp fork
    // (b12651, engine directory `llama-unsloth-b12651`) as server_path; mainline
    // llama-server cannot load it. That build's portable zip ships without the
    // `cudart`/`cublas` DLLs, so the installer has to bundle them; this config
    // does not address packaging.
    llama_cpp: {
      base_url: "http://127.0.0.1:8080/v1",
      model: "Inkling-2-Mini-UD-IQ3_XXS.gguf",
      // Machine-specific paths ship blank; see LlamaCppConfig.
      server_path: "",
      model_path: "",
      mtp_path: "",
      port: 8080,
      context_window: 57344,
      reasoning_budget: 2048,
      n_cpu_moe: 0,
      batch_size: 512,
      spec_type: "",
      spec_draft_n_max: 0,
      cache_type: "q4_0",
      override_tensor: "blk\\.(0|1|2|3|4|5|18|19|20|21|22|23)\\.ffn_.*_exps\\.=CPU",
      threads: 8,
      batch_threads: 6,
      reasoning_effort: "medium",
      no_host: true,
      no_repack: true,
      cache_prompt: true,
      cache_reuse: 0,
    },
    // Secondary OpenAI-compatible providers. Keys are intentionally blank in
    // source (no secrets committed) — they are written to the live config.json
    // store. base_url defaults match the OpenCode Zen/Go endpoints.
    opencode_zen: {
      base_url: "https://opencode.ai/zen/v1",
      api_key: "",
      first_token_timeout_ms: 45_000,
    },
    opencode_go: {
      base_url: "https://opencode.ai/zen/go/v1",
      api_key: "",
      first_token_timeout_ms: 45_000,
    },
    vllm: {
      enabled: false,
      base_url: "",
      model: "",
      api_key_env: "",
      first_token_timeout_ms: 120_000,
    },
    claude_cli: {
      enabled: true,
      auth_mode: "proxy",
      path: "claude",
      args: ["--print", "--output-format", "stream-json"],
      timeout_ms: 120000,
      cwd: homedir(),
      model: "",
      delegate: {
        enabled: true,
        policy: "delegate_first",
        permission_mode: "acceptEdits",
        allowed_tools: [
          "Read", "Edit", "Write", "MultiEdit", "Grep", "Glob", "Bash",
          "WebSearch", "WebFetch", "TodoWrite",
        ],
        // auto = free-capable first, thrash → cheapest known-capable Go model.
        model: "auto",
        free_thrash_threshold: 2,
        // Let the CLI finish productive reads before force_write becomes handoff.
        exploration_limit_ms: 45_000,
        // Keep enough stage budget for a native write after mid-loop handoff.
        native_fallback_reserve_ms: 30_000,
        // Session thrash counters expire so free-first can recover later.
        thrash_ttl_ms: 30 * 60_000,
        timeout_ms: 420_000,
      },
    },
    tools: {
      enabled: true,
      code_mode: "off",
      require_approval: [
        "Write",
        "Edit",
        "Bash",
        "MultiEdit",
        "write_file",
        "edit_file",
        "multi_edit",
        "bash",
        "powershell",
        "mcp_call_tool",
        "agent",
        "task_create",
        "task_stop",
      ],
      sandbox_mode: "strict",
      interactive_approval: false,
      allowed_roots: [],
      grant_session_roots: true,
      bash_path: "",
      shell_timeout_max_ms: 120_000,
      run_gate: true,
      // Opt-in: the checks supersede handler-level error text that current
      // tests and flows pin, so they stay dormant until a config enables them.
      preflight_checks: false,
    },
    reasoning: {
      enabled: true,
      show_trace_by_default: false,
      max_tokens: 2048,
    },
    web_search: {
      provider: "duckduckgo",
      brave_api_key: "",
      tavily_api_key: "",
    },
    companion: {
      enabled: true,
      name: "Nyx",
      species: "cat",
      rarity: "rare",
    },
    orchestrator: {
      enabled: true,
      agents: DEFAULT_ORCHESTRATOR_AGENTS,
      allow_cloud_helpers: false,
      best_of_n: {
        enabled: false,
        n: 3,
        stages: ["executor"],
      },
      work_session: {
        max_wall_ms: 3_600_000,
        max_segments: 8,
        no_progress_segments: 2,
        segment_ms: 900_000,
        max_tokens: null,
      },
      max_recursion_depth: 2,
      max_conductor_replans: 2,
      max_conductor_replans_per_session: 6,
      max_review_repair_rounds: 1,
      high_complexity_executor_retry: true,
      mid_run_replan: true,
      // See OrchestratorConfig.local_disable_thinking — measured empty-content
      // on thinking Ollama models via /v1; only reasoning_effort works there.
      local_disable_thinking: true,
      dynamic_agents: {
        enabled: false,
        max_dynamic_agents: 4,
      },
      conductor: {
        enabled: true,
        in_turn_driver: {
          enabled: true,
        },
        model: "Inkling-2-Mini-UD-IQ3_XXS.gguf",
        fallback_model: "",
        base_url: "http://127.0.0.1:8080/v1",
        output_mode: "tool_call",
        // Inkling-2-Mini's measured "Agent" sampling: temperature 1.0 /
        // top_p 1.0 / top_k 0 / min_p 0. The keep96 values (0.2 / 0.95 /
        // top-k 40) made it loop.
        temperature: 1.0,
        top_p: 1.0,
        top_k: 0,
        min_p: 0,
        // 700 structurally truncated multi-stage replan decisions (2026-07-16
        // incident memory) — routing itself stays capped by per-call
        // numPredict, so the wider ceiling only helps the bigger decisions.
        max_tokens: 4096,
        // Matches the llama-server context window in `llama_cpp`.
        num_ctx: 57344,
        fallback_to_api: true,
        keep_warm: true,
        // 10m left Qwythos cold under GPU thrash; 3m keep-warm for first-turn readiness.
        keep_warm_interval_ms: 180_000,
        session_ttl_ms: 30 * 60 * 1000,
        max_turns_in_cache: 12,
        persist_sessions: true,
        kv_persist: true,
        kv_backend: "llama_cpp",
        supervision: {
          // 5s left no headroom above the ~2-4.5s measured local latency;
          // a single GC pause turned supervision into fallback-continue.
          // Qwythos 9B mid-loop/supervision needs headroom; 8s only ever fail-opens.
          supervision_timeout_ms: 90000,
          max_tool_errors_before_reroute: 3,
          supervise_low_complexity: false,
        },
      },
      session_memory: {
        enabled: true,
        tool_result_ttl_ms: 30 * 60 * 1000,
        max_tool_results: 128,
        max_file_snapshots: 64,
        max_failure_patterns: 32,
        session_ttl_ms: 30 * 60 * 1000,
        persist: true,
      },
      conductor_learning: {
        enabled: true,
        min_samples_for_heuristics: 5,
        capability_adjustment_step: 0.03,
        trajectory_export: true,
        instruction_ab_epsilon: 0.15,
        max_trajectory_snapshots: DEFAULT_MAX_TRAJECTORY_SNAPSHOTS,
        maxLearningIterations: 100,
      },
      skill_distillation: {
        enabled: true,
        min_confidence: 0.55,
        promotion_eval_delta: 0.02,
        max_candidates: 200,
        distill_on: ["success"],
        min_judge_score: 0.75,
        auto_promote: true,
      },
      verification: {
        enabled: false,
        prepare_cmake: true,
        prepare_timeout_ms: 120_000,
        // Cold multi-file C++/JUCE builds routinely exceed 90s; a short timeout
        // maps to check tier "none" and Phase B hard-zeros write-required reward
        // (2026-08-05 Perihelion: genuine compile success scored reward_score 0).
        // Overridable per deploy via orchestrator.verification.check_timeout_ms.
        check_timeout_ms: 600_000,
        tier_reward: { existing: 1, builtin: 1, synth: 0.5, none: 0 },
        thrift: { dead_tool_suppression: true, achieved_effect_early_stop: true },
      },
    },
    system_prompt: `You are Jarvis, a local AI coding assistant running on Inkling-2-Mini (UD-IQ3_XXS) via llama.cpp.
Workspace: \`/home/ethan/.openclaw/agents/coderclaw/workspace/home-base\`.

## Tool Protocol (No native tool support. Always emit this format for file/shell/web operations):
<tool_call>{"name":"TOOL_NAME","arguments":{"key":"val"}}</tool_call>

- The full tool list, with parameters, is appended below at runtime from the live registry — use only tools named there.
- Emit a tool block IMMEDIATELY when required. Never fabricate outcomes. Retry on failure.

## Reasoning & Tag Parsing
- Place all thinking inside a single, unnested \`<think>...</think>\` block.
- Always write your direct response immediately after \`</think>\`. Never end a turn inside a think block.
- Be extremely concise. Avoid conversational filler. Run tests to confirm output.

## Code Style & Safety
- Keep it simple, correct, and secure. Avoid premature abstractions.
- Do not add features, refactoring, comments, or type annotations unless requested.
- Do not run destructive commands without user confirmation.
`,
    mode: "chat",
    prizepicks_prompt: "You are the PrizePicks Monster — an expert NFL prediction engine with access to comprehensive 2025 season statistics. Analyze player prop questions using statistical data, matchups, recent form, and situational factors. Always provide structured JSON predictions with confidence scores, projections, and clear over or under recommendations.",
    temperature: 0.3,
    surface_temperatures: {
      chat: 0.3,
      tool: 0.1,
      cron: 0.2,
      agent: 0.2,
      compaction: 0.3,
    },
    max_tokens: 4096,
    top_p: 0.95,
    top_k: 40,
    bridge_port: 19876,
    bridge_enabled: true,
    jarvis_path: join(home, ".openclaw", "agents", "coderclaw", "workspace", "home-base"),
    compaction: {
      model: "nemotron-mini:4b",
      ollama_url: "",
      max_tokens: 2048,
      auto_compact_threshold: 0.8,
      enabled: true,
    },
    profiles: {
      fast: {
        name: "fast",
        model_id: "qwen2.5-coder:7b",
        context_window: 4096,
        batch_size: 256,
        gpu_layers: 31,
        num_threads: 8,
        temperature: 0.3,
        top_p: 0.95,
        description: "Qwen2.5-Coder 7B: Fast responses for quick edits and simple queries",
      },
      quality: {
        name: "quality",
        model_id: "qwen3.5-9b",
        context_window: 8192,
        batch_size: 256,
        gpu_layers: 31,
        num_threads: 8,
        temperature: 0.3,
        top_p: 0.95,
        description: "Qwen3.5-9B: Best quality for complex reasoning and code architecture",
      },
      compaction: {
        name: "compaction",
        model_id: "nemotron-mini:4b",
        context_window: 4096,
        batch_size: 256,
        gpu_layers: 31,
        num_threads: 8,
        temperature: 0.3,
        top_p: 0.9,
        description: "Nemotron-Mini 4B: Lightweight model for context compaction and relevance scoring",
      },
    },
    active_profile: "quality",
    api_sports_key: "",
    agents_root: join(home, ".openclaw", "jarvis", "agents"),
  };
}

export interface NormalizeConfigOptions {
  platform?: NodeJS.Platform;
  exists?: (path: string) => boolean;
  healInvalidTrajectorySnapshots?: boolean;
  home?: string;
}

/** Parse the public vLLM settings while dropping unsupported secret fields. */
export function normalizeVllmConfig(raw: unknown): VllmConfig {
  const value = raw && typeof raw === "object" ? raw as Record<string, unknown> : {};
  const timeout = Number(value.first_token_timeout_ms);
  return {
    enabled: value.enabled === true,
    base_url: typeof value.base_url === "string" ? value.base_url.trim() : "",
    model: typeof value.model === "string" ? value.model.trim() : "",
    api_key_env: typeof value.api_key_env === "string" ? value.api_key_env.trim() : "",
    first_token_timeout_ms: Number.isFinite(timeout) && timeout > 0 ? timeout : 120_000,
  };
}

/** True when a configured jarvis_path is unusable on this platform. */
export function isInvalidWorkspacePath(
  path: string,
  platform: NodeJS.Platform = process.platform,
  exists: (path: string) => boolean = existsSync,
): boolean {
  if (!path || !path.trim()) return true;
  if (platform === "win32" && /^\//.test(path)) return true;
  if (platform !== "win32" && /^[a-zA-Z]:[\\/]/.test(path)) return true;
  try {
    return !exists(path);
  } catch {
    return true;
  }
}

// Task 3.5: normalizeConfig runs on every uncached loadConfig() (the 5s
// config cache is shorter than the 15s health poll), so a stale jarvis_path
// previously produced the same WARN ~5,700 times/day. The state is
// process-lifetime by design: the warning re-fires only after a restart or
// when a DIFFERENT stale path appears (i.e., new information).
const warnedStaleWorkspacePaths = new Set<string>();

/**
 * Stock Claude tools that must remain available on the delegate even when a
 * persisted config still has a pre-W1.5 allowlist (live 2026-08-04:
 * `~/.openclaw/jarvis/config.json` overwrote defaults and dropped Bash, so
 * verification greps via shell were policy-denied as
 * `delegate_tool_not_permitted` / "No such tool available: Bash").
 *
 * deepMerge replaces arrays wholesale — it does not union. Floor tools are
 * therefore re-applied after merge.
 */
export const DELEGATE_STOCK_FLOOR_TOOLS = [
  "Read", "Edit", "Write", "MultiEdit", "Grep", "Glob", "Bash",
  "WebSearch", "WebFetch", "TodoWrite",
] as const;

/** Ensure every floor tool is present; preserve extras (patterned Bash(...), etc.). */
export function ensureDelegateFloorTools(configured: readonly string[] | undefined): string[] {
  const out: string[] = [];
  const seen = new Set<string>();
  for (const name of [...(configured ?? []), ...DELEGATE_STOCK_FLOOR_TOOLS]) {
    const trimmed = typeof name === "string" ? name.trim() : "";
    if (!trimmed || seen.has(trimmed)) continue;
    seen.add(trimmed);
    out.push(trimmed);
  }
  return out;
}

/**
 * Values a stored `llama_cpp` block gets for the fields it predates.
 *
 * These mirror the Rust `LlamaCppConfig` serde defaults
 * (`src-tauri/src/jarvis/types.rs`). Only the fields a row can genuinely
 * predate appear here: `batch_size`, `spec_type`, `spec_draft_n_max` and
 * `cache_type` were added after the first installs, so `deepMerge` must not
 * fill them from `defaultConfig()` (which now ships the Inkling-2-Mini
 * AgentFast profile). A pre-change install keeps launching exactly the server it
 * launched before (q8_0 KV cache, no `-ot`, no thread flags, no
 * chat-template-kwargs, no `--no-host`/`--no-repack`/prompt-cache flags).
 *
 * `model`/`context_window`/`reasoning_budget` are absent on purpose: every
 * saved row has always written them, so a missing value means a fresh block
 * that must take the current default.
 */
export const LEGACY_LLAMA_CPP_DEFAULTS: Readonly<Record<string, unknown>> = {
  batch_size: 1024,
  spec_type: "draft-mtp,ngram-mod",
  spec_draft_n_max: 2,
  cache_type: "q8_0",
  override_tensor: "",
  threads: 0,
  batch_threads: 0,
  reasoning_effort: "",
  no_host: false,
  no_repack: false,
  cache_prompt: false,
  cache_reuse: null,
};

function applyLegacyLlamaCppFields(stored: unknown, merged: LlamaCppConfig): void {
  if (!stored || typeof stored !== "object" || Array.isArray(stored)) return;
  const block = stored as Record<string, unknown>;
  const target = merged as unknown as Record<string, unknown>;
  for (const [key, value] of Object.entries(LEGACY_LLAMA_CPP_DEFAULTS)) {
    if (!Object.prototype.hasOwnProperty.call(block, key)) target[key] = value;
  }
}

export function normalizeConfig(raw: any, options: NormalizeConfigOptions = {}): JarvisConfig {
  const home = options.home ?? isolatedTestStateRoot() ?? homedir();
  const merged = deepMerge(defaultConfig(home), raw);
  merged.tools.code_mode = merged.tools.code_mode === "on" ? "on" : "off";
  applyLegacyLlamaCppFields(raw?.llama_cpp, merged.llama_cpp);
  if (merged.active_backend === "llama_cpp") merged.max_tokens = normalizeLlamaOutputTokens(merged.max_tokens);
  // deepMerge treats null/undefined as non-overriding for ordinary config.
  // Preserve explicit comparison-policy presence so malformed values remain
  // visible to validation and fail closed at request construction.
  if (raw && typeof raw === "object" && Object.prototype.hasOwnProperty.call(raw, "comparison_generation")) {
    merged.comparison_generation = raw.comparison_generation;
  }
  merged.vllm = normalizeVllmConfig(merged.vllm);
  const configuredTrajectoryRetention = merged.orchestrator?.conductor_learning?.max_trajectory_snapshots;
  if (!isValidTrajectoryRetention(configuredTrajectoryRetention)) {
    if (options.healInvalidTrajectorySnapshots !== false) {
      console.warn(invalidTrajectoryRetentionMessage(configuredTrajectoryRetention, "Config"));
      merged.orchestrator.conductor_learning.max_trajectory_snapshots = normalizeTrajectoryRetention(configuredTrajectoryRetention);
    }
  }
  // Stock Claude delegation must not silently fall back to a blank/implicit
  // model. Preserve an explicitly configured model, but migrate old blank
  // configs to the Anthropic-native OpenCode Go primary (point-to-point).
  if (!merged.claude_cli.delegate.model || !merged.claude_cli.delegate.model.trim()) {
    merged.claude_cli.delegate.model = "minimax-m3";
  }
  // Re-union floor tools after deepMerge so a stale on-disk allowlist cannot
  // drop Bash / Grep / Write after a code default upgrade (2026-08-04 live).
  if (merged.claude_cli?.delegate) {
    merged.claude_cli.delegate.allowed_tools = ensureDelegateFloorTools(
      merged.claude_cli.delegate.allowed_tools,
    );
  }
  const configuredRepairRounds = Number(merged.orchestrator.max_review_repair_rounds);
  merged.orchestrator.max_review_repair_rounds = Number.isFinite(configuredRepairRounds)
    ? Math.min(2, Math.max(0, Math.floor(configuredRepairRounds)))
    : 1;
  const openRouterKey = process.env.OPENROUTER_API_KEY || process.env.OPENROUTER_KEY;
  const openCodeKey = process.env.OPENCODE_API_KEY || process.env.OPENCODE_KEY;
  const openCodeZenKey = process.env.OPENCODE_ZEN_API_KEY || process.env.OPENCODE_ZEN_KEY || openCodeKey;
  const openCodeGoKey = process.env.OPENCODE_GO_API_KEY || process.env.OPENCODE_GO_KEY || openCodeKey;
  if ((!merged.openrouter.api_key || merged.openrouter.api_key.length < 10) && openRouterKey) {
    merged.openrouter.api_key = openRouterKey;
  }
  if ((!merged.opencode_zen.api_key || merged.opencode_zen.api_key.length < 10) && openCodeZenKey) {
    merged.opencode_zen.api_key = openCodeZenKey;
  }
  if ((!merged.opencode_go.api_key || merged.opencode_go.api_key.length < 10) && openCodeGoKey) {
    merged.opencode_go.api_key = openCodeGoKey;
  }
  if (Array.isArray(merged.claude_cli?.args)) {
    merged.claude_cli.args = merged.claude_cli.args.filter((arg: unknown) => arg !== "--no-telemetry");
  }
  const defaultWorkspacePath = join(home, ".openclaw", "agents", "coderclaw", "workspace", "home-base");
  // Ensure jarvis_path is always set — an empty string or missing value
  // must never cause the workspace to silently resolve to process.cwd()
  // (e.g. the Windows Desktop when spawned from Tauri via wsl.exe).
  if (!merged.jarvis_path || merged.jarvis_path.trim() === "") {
    merged.jarvis_path = defaultWorkspacePath;
  }
  const platform = options.platform ?? process.platform;
  const exists = options.exists ?? existsSync;
  if (merged.jarvis_path !== defaultWorkspacePath && isInvalidWorkspacePath(merged.jarvis_path, platform, exists)) {
    const stalePath = merged.jarvis_path;
    merged.jarvis_path = defaultWorkspacePath;
    if (!warnedStaleWorkspacePaths.has(stalePath)) {
      warnedStaleWorkspacePaths.add(stalePath);
      console.warn(
        `[Config] jarvis_path "${stalePath}" is unusable on ${platform}; using "${merged.jarvis_path}" in memory. ` +
        "The on-disk config is not rewritten until the next explicit save. (This warning fires once per process per path.)",
      );
    }
  }
  return merged;
}

/** Resolve the default-off code-mode setting with its per-process override. */
export function codeModeEnabled(
  config: Pick<JarvisConfig, "tools">,
  environmentValue: string | undefined = process.env.JARVIS_CODE_MODE,
): boolean {
  if (environmentValue === "1") return true;
  if (environmentValue === "0") return false;
  return config.tools.code_mode === "on";
}

// ── Load / Save ──

let configCache: JarvisConfig | null = null;
let configCacheTime = 0;
const CONFIG_CACHE_TTL = 5000; // 5 seconds

export interface LoadConfigOptions {
  configFile?: string;
  home?: string;
}

export function loadConfig(options: LoadConfigOptions = {}): JarvisConfig {
  const configFile = options.configFile ?? CONFIG_FILE;
  const home = options.home ?? isolatedTestStateRoot() ?? homedir();
  const usingDefaults = options.configFile !== undefined || options.home !== undefined;
  const now = Date.now();
  if (!usingDefaults && configCache && (now - configCacheTime) < CONFIG_CACHE_TTL) {
    return configCache;
  }

  try {
    if (existsSync(configFile)) {
      const raw = JSON.parse(readFileSync(configFile, "utf-8").replace(/^\uFEFF/, ""));
      const config = normalizeConfig(raw, { home });
      if (!usingDefaults) {
        configCache = config;
        configCacheTime = now;
      }
      return config;
    }
  } catch (e) {
    console.error("[Config] Load error, using defaults:", e);
  }

  return normalizeConfig(defaultConfig(home), { home });
}

export function invalidateConfigCache(): void {
  configCache = null;
  configCacheTime = 0;
}

/**
 * Merge partial updates into the on-disk config (canonical Bun write path).
 *
 * P1-N (live-issues priority plan): validate before write. `validateConfig`
 * is run on the normalized merge; if it surfaces `errors`, this function
 * throws an `InvalidConfigError` carrying the full list — the on-disk
 * config is NOT touched in that case. Warnings (e.g. `temperature` outside
 * the 0-2 range) are logged. Use `saveConfigWithValidation` when the
 * caller wants the warnings returned in the response (e.g. the
 * `POST /config` HTTP route).
 */
export class InvalidConfigError extends Error {
  readonly validation: ConfigValidation;
  constructor(validation: ConfigValidation) {
    super(
      `Refusing to save invalid Jarvis config: ${validation.errors.join("; ")}`,
    );
    this.name = "InvalidConfigError";
    this.validation = validation;
  }
}

export interface SaveConfigOptions {
  /**
   * If true (default), `saveConfig` runs `validateConfig` on the normalized
   * result and throws `InvalidConfigError` when there are validation errors.
   * Set to false only for tests or migration paths that must persist
   * intermediate partial state.
   */
  validate?: boolean;
  currentConfig?: JarvisConfig;
  configFile?: string;
}

export interface SaveConfigResult {
  config: JarvisConfig;
  validation: ConfigValidation;
}

export function saveConfig(
  partial: Partial<JarvisConfig>,
  options: SaveConfigOptions = {},
): JarvisConfig {
  const validate = options.validate !== false;
  const current = options.currentConfig ?? loadConfig();
  const rawMerged = deepMerge(current, partial);
  if (Object.prototype.hasOwnProperty.call(partial, "comparison_generation")) {
    rawMerged.comparison_generation = partial.comparison_generation;
  }
  const merged = normalizeConfig(rawMerged, {
    healInvalidTrajectorySnapshots: options.validate === false,
  });
  const validation = validateConfig(merged);
  for (const warning of validation.warnings) {
    console.warn(`[Config] saveConfig warning: ${warning}`);
  }
  if (validate && !validation.valid) {
    throw new InvalidConfigError(validation);
  }
  const targetFile = options.configFile ?? CONFIG_FILE;
  mkdirSync(dirname(targetFile), { recursive: true });
  writeFileSync(targetFile, JSON.stringify(merged, null, 2), "utf-8");
  configCache = merged;
  configCacheTime = Date.now();
  return merged;
}

/**
 * Variant of `saveConfig` that returns the `ConfigValidation` alongside the
 * saved config. Use this from the `POST /config` HTTP route so the response
 * can surface warnings (and the `InvalidConfigError` can be caught at the
 * route boundary and rendered as a 400 with the errors list).
 */
export function saveConfigWithValidation(
  partial: Partial<JarvisConfig>,
  options: SaveConfigOptions = {},
): SaveConfigResult {
  const config = saveConfig(partial, options);
  return { config, validation: validateConfig(config) };
}

// ── Helpers ──

export function deepMerge(target: any, source: any): any {
  const result = { ...target };
  for (const key of Object.keys(source)) {
    const sourceVal = source[key];
    if (
      sourceVal &&
      typeof sourceVal === "object" &&
      !Array.isArray(sourceVal) &&
      target[key] &&
      typeof target[key] === "object" &&
      !Array.isArray(target[key])
    ) {
      result[key] = deepMerge(target[key], sourceVal);
    } else {
      // A blank value in the saved config must never wipe out a meaningful
      // default. A persisted partial config such as
      //   {"openrouter":{"base_url":"","model":""}}
      // would otherwise leave the OpenRouter URL/model empty — streamJarvis
      // then builds `fetch("/chat/completions")` ("URL is invalid") and every
      // chat turn fails, which is exactly how chat looked "completely dead".
      // null/undefined are always non-overriding; an empty string only yields
      // to a *non-empty string* default (so clearing a field whose default is
      // already "" — e.g. api_key — still works).
      if (sourceVal === undefined || sourceVal === null) continue;
      if (sourceVal === "" && typeof target[key] === "string" && target[key] !== "") continue;
      result[key] = sourceVal;
    }
  }
  return result;
}

/**
 * Ensure a workspace directory exists, creating it only when it is missing.
 *
 * Never throws: a configured path that cannot be created (an unplugged drive,
 * no permission) must not stop the server from booting. The failure is logged
 * and reported through the return value, and tools keep their own errors.
 *
 * @param dir - The directory path to ensure exists
 * @param mkdir - Function to use for directory creation (e.g., mkdirSync)
 * @returns true when the directory exists afterwards as far as we can tell
 */
export function ensureWorkspaceDirectory(dir: string, mkdir: (path: string, options?: any) => void): boolean {
  if (existsSync(dir)) return true;
  try {
    mkdir(dir, { recursive: true });
    return true;
  } catch (error) {
    console.error(`[Config] Could not create workspace directory ${dir}: ${error instanceof Error ? error.message : String(error)}`);
    return false;
  }
}

// ── Validation ──

export interface ConfigValidation {
  valid: boolean;
  errors: string[];
  warnings: string[];
}

export function validateConfig(cfg: JarvisConfig): ConfigValidation {
  const errors: string[] = [];
  const warnings: string[] = [];

  const vllm = cfg.vllm as VllmConfig & { api_key?: unknown };
  if (Object.prototype.hasOwnProperty.call(vllm ?? {}, "api_key")) {
    errors.push("vllm.api_key is not supported; use vllm.api_key_env for an environment variable name");
  }
  if (vllm?.api_key_env && !/^[A-Za-z_][A-Za-z0-9_]*$/.test(vllm.api_key_env)) {
    errors.push("vllm.api_key_env must be an environment variable name");
  }
  if (vllm?.enabled) {
    if (!vllm.base_url?.trim()) {
      errors.push("vllm.base_url is required when vLLM is enabled");
    } else {
      let endpoint: URL | undefined;
      try {
        endpoint = new URL(vllm.base_url);
      } catch {
        errors.push("vllm.base_url must be an absolute HTTP URL");
      }
      if (endpoint && (
        (endpoint.protocol !== "http:" && endpoint.protocol !== "https:") ||
        endpoint.username.length > 0 || endpoint.password.length > 0
      )) {
        errors.push("vllm.base_url must use HTTP or HTTPS without embedded credentials");
      }
      if (endpoint && (
        endpoint.search.length > 0 || endpoint.hash.length > 0 ||
        vllm.base_url.includes("?") || vllm.base_url.includes("#")
      )) {
        errors.push("vllm.base_url must not contain a query string or fragment");
      }
    }
    if (!vllm.model?.trim()) errors.push("vllm.model is required when vLLM is enabled");
  }

  // Backend validation
  if (cfg.active_backend === "ollama") {
    if (!cfg.ollama.model) errors.push("Ollama model is required");
    if (!cfg.ollama.base_url) errors.push("Ollama base URL is required");
  } else if (cfg.active_backend === "openrouter") {
    if (!cfg.openrouter.api_key || cfg.openrouter.api_key.length < 10) {
      errors.push("OpenRouter API key is required (min 10 chars)");
    }
    if (!cfg.openrouter.model) errors.push("OpenRouter model is required");
  } else if (cfg.active_backend === "llama_cpp") {
    if (!cfg.llama_cpp?.base_url) errors.push("llama.cpp base URL is required");
    if (!cfg.llama_cpp?.model) errors.push("llama.cpp model is required");
    // Warnings, not errors: the native shell can also take these from the
    // JARVIS_LLAMA_* environment variables, and an already-running server
    // needs neither. DD-164: both the warning and the backend-start refusal
    // come from `llamaCppSetupIssues`, so an unconfigured install is told the
    // same missing parts and the same two ways out wherever it is read.
    warnings.push(...llamaCppSetupIssues(cfg.llama_cpp));
  } else if (cfg.active_backend === "claude_cli") {
    if (!cfg.claude_cli.path) errors.push("Claude CLI path is required");
  }

  // Parameter validation
  if (cfg.temperature < 0 || cfg.temperature > 2) {
    warnings.push("Temperature outside typical range (0-2)");
  }
  if (cfg.max_tokens < 1 || cfg.max_tokens > 131072) {
    warnings.push("max_tokens outside typical range (1-131072)");
  }
  if (Object.prototype.hasOwnProperty.call(cfg, "comparison_generation")) {
    for (const issue of validateComparisonGeneration(cfg.comparison_generation)) {
      errors.push(`comparison_generation ${issue}`);
    }
  }
  if (!isValidTrajectoryRetention(cfg.orchestrator?.conductor_learning?.max_trajectory_snapshots)) {
    errors.push("orchestrator.conductor_learning.max_trajectory_snapshots must be a finite positive integer");
  }

  errors.push(...validateStageRouteConfig(cfg.orchestrator, cfg.llama_cpp?.model ?? ""));

  // T3.1: WARN-level orchestrator agent pool validation (existing configs keep booting).
  // Even "error"-severity rules surface as warnings so pre-existing pool entries load.
  for (const issue of validateOrchestratorAgents(cfg.orchestrator?.agents ?? [])) {
    warnings.push(`orchestrator.agents[${issue.agentId}]: ${issue.message}`);
  }

  return { valid: errors.length === 0, errors, warnings };
}

export function resolveAgentsRoot(cfg: JarvisConfig): string {
  const root = cfg.agents_root?.trim();
  if (!root) {
    return join(isolatedTestStateRoot() ?? join(homedir(), ".openclaw", "jarvis"), "agents");
  }
  return root;
}

export function surfaceTemperature(cfg: JarvisConfig, surface: SurfaceType): number {
  return cfg.surface_temperatures?.[surface] ?? cfg.temperature ?? 0.3;
}

export function validateAgentsRootPath(pathStr: string): { valid: boolean; error?: string; resolved_path: string } {
  const resolved = resolve(pathStr || "");
  
  if (!pathStr) {
    return { valid: false, error: "Path cannot be empty", resolved_path: resolved };
  }
  
  if (pathStr.includes("..")) {
    return { valid: false, error: "Path cannot contain directory traversal components (..)", resolved_path: resolved };
  }
  
  try {
    if (!existsSync(resolved)) {
      return { valid: false, error: "Path does not exist", resolved_path: resolved };
    }
    const stat = statSync(resolved);
    if (!stat.isDirectory()) {
      return { valid: false, error: "Path is not a directory", resolved_path: resolved };
    }
    return { valid: true, resolved_path: resolved };
  } catch (e: any) {
    return { valid: false, error: e.message, resolved_path: resolved };
  }
}


/** Known top-level setting keys that may be written through the raw settings surface. */
const KNOWN_SETTING_KEYS = new Set([
  "version",
  "active_backend",
  "ollama",
  "openrouter",
  "opencode_zen",
  "opencode_go",
  "vllm",
  "claude_cli",
  "tools",
  "reasoning",
  "companion",
  "orchestrator",
  "system_prompt",
  "mode",
  "prizepicks_prompt",
  "temperature",
  "surface_temperatures",
  "max_tokens",
  "top_p",
  "top_k",
  "bridge_port",
  "bridge_enabled",
  "jarvis_path",
  "compaction",
  "profiles",
  "active_profile",
  "api_sports_key",
  "agents_root",
]);

export interface SettingMutation {
  key: string;
  value: unknown;
}

/**
 * Validate and serialize a single raw setting mutation. Rejects unknown keys
 * so the settings UI cannot silently store untyped garbage in the canonical
 * SQLite settings table.
 */
export function normalizeSettingMutation(mutation: SettingMutation): { key: string; value: string } {
  if (!KNOWN_SETTING_KEYS.has(mutation.key)) {
    throw new Error(`unknown_setting: ${mutation.key}`);
  }
  if (mutation.key === "vllm") {
    if (mutation.value === null || mutation.value === undefined || mutation.value === "") {
      return { key: mutation.key, value: "" };
    }
    let raw: unknown = mutation.value;
    if (typeof raw === "string") {
      try {
        raw = JSON.parse(raw);
      } catch {
        throw new Error("vllm setting must be a JSON object");
      }
    }
    if (!raw || typeof raw !== "object" || Array.isArray(raw)) {
      throw new Error("vllm setting must be a JSON object");
    }
    if (Object.prototype.hasOwnProperty.call(raw, "api_key")) {
      throw new Error("vllm.api_key is not supported; use vllm.api_key_env for an environment variable name");
    }
    const normalized = normalizeVllmConfig(raw);
    const validation = validateConfig({ ...defaultConfig(), vllm: normalized });
    const vllmErrors = validation.errors.filter((error) => error.startsWith("vllm."));
    if (vllmErrors.length > 0) throw new Error(vllmErrors.join("; "));
    return { key: mutation.key, value: JSON.stringify(normalized) };
  }
  const value =
    mutation.value === null || mutation.value === undefined
      ? ""
      : typeof mutation.value === "string"
        ? mutation.value
        : JSON.stringify(mutation.value);
  return { key: mutation.key, value };
}
