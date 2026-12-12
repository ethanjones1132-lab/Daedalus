// ═══════════════════════════════════════════════════════════════
// ── Jarvis Bun Server v2.0 ──
// ═══════════════════════════════════════════════════════════════
// WSL-side HTTP server on port 19877.
// Uses OpenAI-compatible APIs for llama.cpp, Ollama, and OpenRouter.
// Inkling-2-Mini (UD-IQ3_XXS) via llama.cpp is the default local chat and persistent-conductor backend.
// DD-083 post-import mark: ESM hoists the import block below, so this line
// runs only after the whole import graph has evaluated. The pre-import mark is
// the body of ./startup-mark, deliberately the first import: it imports
// nothing itself, so its pre-import timestamp runs before any other module body.
console.log(`[Jarvis startup] process entry uptime=${process.uptime()}s timeOrigin=${performance.timeOrigin}`);
// DD-083: must stay the first import — this module's body is the earliest code
// the child can run after the runtime loader, and it logs the child's clock.
import "./startup-mark";
// Task 4.3: the self-log tee must install before ANY other module logs, so
// every line of this process's life is in the guaranteed log regardless of
// how the server was spawned (Tauri supervisor, deploy script, manual bun).
import { installSelfLog, selfLogPath } from "./self-log";
import { bufferLocalModelOutput } from "./harness/local-model-output";
import { SERVER_PORT, guardServerBind, installRejectionGuard, resolveBindTarget } from "./server-guards";
import { protectLocalApi, SERVER_TOKEN_ENV, takeLaunchToken } from "./local-api-auth";
installSelfLog();
// DD-035 / DS-30: installed right after the self-log tee (so the line is
// captured no matter how this process was spawned) and before any async startup
// work. Bun exits the process on an unhandled rejection by default, and this
// entrypoint has many floating promises; a stray rejection must become one
// bounded log line with the server still running, never a mid-turn shutdown.
installRejectionGuard();
const serverLaunchToken = takeLaunchToken(SERVER_TOKEN_ENV);
// Native memory bootstrap must capture and strip the owned capability from
// `process.env` before any tool runtime or child subprocess can clone it.
import {
  createGoalRunRegistry,
  createNativeMemoryRegistry,
  handleNativeMemoryRequest,
  resolveTurnMemory,
  type ConsumeMemoryResult,
  type ConsumedGoalBinding,
  type MemoryAppliedObservation,
  type MemoryTurnTerminalStatus,
  type ScopeCandidateIdentity,
} from "./native-memory";
import { resolveBoundMemoryWorkspace } from "./memory-workspace";
import {
  fitTurnMemory,
  resolveTurnMemoryInputBudget,
  withTurnMemory,
  TURN_MEMORY_CLI_OVERHEAD_RESERVE_TOKENS,
  TURN_MEMORY_UNKNOWN_CONTEXT_TOKENS,
  type AppliedTurnMemory,
} from "./turn-memory-context";
import type { PreparedMemoryTurn } from "./memory-contract";
import type { MemoryRevalidationPolicy, MemoryRevalidationResult } from "./memory-contract";
import type { ToolCallRecord } from "./orchestration/stage-output";
import {
  appliedRevalidationPolicy,
  assessMemoryRevalidation,
  buildMemoryRevalidationPolicy,
  filterUnrevalidatedSelections,
  unavailableForUntrustedTransport,
} from "./memory-revalidation";
import {
  configureMemoryDerivedState,
  invalidateMemoryDerivedState,
  MemoryDerivedStateUnavailableError,
  noteMemoryDerivedActivity,
  trySessionInvalidationWatermark,
} from "./memory-derived-state";
import { NFL_2025_PLAYERS, NFL_2025_DEFENSES } from "./football";
import { PRIZEPICKS_SYSTEM_PROMPT, buildPrizePicksContext, buildFullDatabaseContext, normalizeStatType, findPlayerName, generateWeeklyPicks } from "./prizepicks";
// Single source for the app version reported by /health and /. Kept in sync
// with src-tauri/Cargo.toml, src-tauri/tauri.conf.json, and src-ui/package.json.
import jarvisPackage from "../package.json";

import { serve } from "bun";
import { readdirSync, existsSync, readFileSync, writeFileSync, mkdirSync, realpathSync } from "fs";
import { join, isAbsolute, relative, resolve } from "path";
import { homedir } from "os";
import { spawn, execSync } from "child_process";
import { loadConfig, saveConfig, saveConfigWithValidation, normalizeConfig, resolveAgentsRoot, InvalidConfigError, CONFIG_DIR, COMPANION_FILE, SESSIONS_DIR, surfaceTemperature, ensureWorkspaceDirectory } from "./config";
import type { JarvisConfig, OllamaConfig, SurfaceType } from "./config";
import { Database } from "bun:sqlite";
import { buildLearningPrompt, buildReviewPrompt, buildCodebaseAuditPrompt, buildFootballAuditPrompt } from "./cron-prompts";
import { createLifecycleService, validateLifecycleSnapshot, type LifecycleService, type LifecycleSnapshot } from "./agent-lifecycle";
import { createBoundaryProjectionStore } from "./activation-boundary";
import { handleAgentRequest, isAgentRoute, reportAgentsRoot } from "./agent-routes";
import { handleTuningProposalsRequest } from "./tuning-routes";
import { createCheckerModelCall, createDelegateMakerTurn, createHarnessExecution } from "./harness/execution";
import { choiceUrl, runChatHarnessSelector } from "./harness/chat-selector";
import { createSelectorTranscript } from "./harness/selector-transcript";
import {
  recoverUnfinishedWork, recordDispatchRoute, reportLedgerPersistenceFailure, resolveResumeLedger, saveLedger,
} from "./harness/selector-checkpoints";
import { isArtifactRequest, isSelectorWork, decideWorkspaceRoute } from "./harness/selector-gate";
import { requestSegmentReview } from "./harness/segment-review";
import { createLedger } from "./harness/work-ledger";
import { runWorkSession } from "./harness/work-session";
import { grantRequest, createGrantedApproval } from "./harness/stages/grant";
import { detectContractCommands } from "./harness/stages/commands";
import { segmentNewlyPassing } from "./harness/stages/decide";
import { workspaceContentHash } from "./harness/stages/workspace-hash";
import { capWorkSegmentBudget, createSessionApprovalClock, createWorkSegmentApproval, extendWorkSegmentBudget, resolveWorkSessionLimits, wrapStageApproval } from "./harness/work-session-limits";
import { handleHarnessRequest, type HarnessExecution } from "./harness/routes";
import { createKnownProjectRootResolver } from "./harness/project-roots";
import { HarnessStore } from "./harness/store";
import { handleChatStreamRequest, type ChatStreamOptions } from "./chat-routes";
import { logReadResponse, readLogTail } from "./log-read";
import { effectiveOllamaUrl, checkOllamaHealth, checkOllamaModelSupportsTools, resolveWindowsHostIP, resolveDesiredOllamaModel } from "./ollama";
import {
  buildClaudeCliChatArgs,
  streamClaudeCli,
  isClaudeCliAvailable,
  compactTurnHistoryForCli,
  claudeCliPostResultErrorAction,
  claudeCliSupportsNoSessionPersistence,
  configuredCliForcesResume,
} from "./claude-cli";
import { ReasoningParser, stripReasoningFromText, type ReasoningEvent } from "./reasoning";
import { applyCachedCompaction, getMessagesHash, type CompactionCacheEntry } from "./compaction-cache";
// DD-102: the history fitter lives in its own module (this entrypoint binds a
// socket at import time, so a pure function here cannot be tested) and is
// re-exported below to keep the entrypoint's surface unchanged.
import { CONTEXT_TOO_SMALL, ContextTooSmallError, optimizeContextWindow } from "./context-window";

import {
  listOpenRouterModels,
  checkOpenRouterHealth,
  chatCompletionWithFallback,
  isOpenRouterModelSupportsTools,
  logOpenRouterCost,
  resolveOpenRouterMaxTokens,
  resolveEffectiveOpenRouterRequestConfig,
  applyOpenRouterRequestConfig,
} from "./openrouter";
import type { OpenRouterCostInfo } from "./openrouter";
import {
  checkVllmHealth,
  fetchVllmChat,
  isHttpProviderId,
  providerChatUrl,
  providerHeaders,
  providerSupportsNativeTools,
  resolveProviderTarget,
} from "./providers";
import { cloudHelpersAllowed, runtimeFactsSystemMessage } from "./provider-availability";
import { routableAgentsWithProviderHealth } from "./orchestration/routable-agent-pool";
import {
  recordInference,
  recordInferenceAttempt,
  inferenceMetricsSnapshot,
  backendForProvider,
  observeFirstTokenProgress,
  resolveCascadeTelemetry,
  type Backend,
  type FirstTokenProgress,
} from "./inference-metrics";
import { createApprovalRegistry, installTurnApprovalMemo } from "./approval-registry";
import { createDiscordSendHandler, SqliteDeliveryReceiptStore } from "./channels/discord";
import { summarizeTurnMetrics } from "./orchestration/turn-metrics";
import {
  actualInferenceRouteTelemetry,
  observedStageRouteSseFrame,
} from "./orchestration/inference-route-telemetry";

// One process-level approval registry: the chat surface emits
// `tool_approval_request` SSE events and awaits decisions here.
// The UI resolves them via POST /tool/decision.
const approvalRegistry = createApprovalRegistry();
const discordReceiptStore = new SqliteDeliveryReceiptStore();
const discordSendHandler = createDiscordSendHandler({
  token: () => process.env.JARVIS_DISCORD_BOT_TOKEN,
  receiptStore: discordReceiptStore,
});
import type { ToolCall } from "./tool-types";

/** Write-effect tools, for carrying this turn's mutation targets forward. */
const TURN_WRITE_TOOLS = new Set(["write_file", "edit_file", "multi_edit", "apply_patch"]);
import {
  buildTextToolInstructions,
  createStageStreamSanitizer,
  extractTextToolCalls,
  hasExplicitWebSearchIntent,
  hasLocalWorkspaceToolIntent,
  isNativeToolProtocolUnsupportedError,
  rejectedTextToolCallResult,
  resolveToolCallsFromTurn,
  textToolResultsPrompt,
  webSearchQueryFromPrompt,
} from "./text-tools";
import {
  createToolRuntime,
  makeExecutionContext,
  toApiTools,
} from "./tool-runtime";
import type { ToolRuntime, ExecutionContext, ToolResult } from "./tool-runtime";
import { resolveWorkspacePathIdentity } from "./orchestration/path-identity";
import { registerStandardBundles } from "./bundles-registry";
import { registerChatRunCode } from "./code-mode/runtime-registration";
import { openHelperLibrary } from "./code-mode/helpers";
import { deprecatedSessionsPostResponse } from "./session-authority";
import { searchWeb } from "./web-bundle";
import { getSessionState, clearSessionState } from "./interactive-bundle";
import { StreamSession, VisibleTextPipe, isTerminalPipelineErrorCode } from "./stream-emitter";
import {
  markNativeToolProtocolUnsupported,
  supportsNativeToolsForProvider,
} from "./native-tool-support";
import {
  createStreamLivenessTracker,
  createDisconnectAwareWrite,
  StageBudgetExhaustedError,
  StageDeadlineExceededError,
  StreamIdleTimeoutError,
  startSseHeartbeat,
  TurnDeadlineExceededError,
  VisibleProgressTimeoutError,
} from "./stream-liveness";
import {
  ActiveStreamRegistry,
  bindClientDisconnectToStreamLease,
  classifyAbortReason,
  classifyBodyAbort,
  CLIENT_DISCONNECTED_ABORT_REASON,
  createIdempotentReaderCancel,
  registerAbortHandler,
  resolveReadStopReason,
  shouldArmFinalGrace,
} from "./stream-control";
import {
  classifyCallAbort,
  decideStageOutcomePublication,
  linkStageAbortToTransport,
  settleStageAttempt,
  StageAbortedError,
  type StageSettlementDecision,
} from "./orchestration/stage-abort-link";
import { runEmptyCompletionCascade } from "./orchestration/empty-cascade-advance";
import {
  createStreamFinishTracker,
  serverCancelFromReadStop,
} from "./stream-finish";
import { AGENT_SYSTEM_PROMPT_HEADER } from "./orchestration/agent-system-prompt";
import {
  assembleCacheStableMessages,
  logCachedTokensProbe,
} from "./orchestration/prompt-cache-stable";
import { defineAgent } from "./orchestration/define-agent";
import { lengthLimitRecovery, repeatedInspectionCall, repeatedInspectionRedirect, repeatedReadRedirect, toolArgumentsComplete } from "./generation-recovery";
import { readFileContext } from "./filesystem-bundle";
import { prepareToolResultForContext } from "./tool-result-truncation";
import { detectDegenerateTail } from "./stream-degeneration";
import { extractDeltaText } from "./sse-delta";
import { buildCliToolResultFrame } from "./cli-tool-result-frame";
import { SessionRepetitionStore, assessRepetition, shouldShortCircuitRepeat } from "./orchestration/repetition-guard";
import { Coordinator } from "./orchestration/coordinator";
import { PersistentConductor } from "./orchestration/persistent-conductor";
import { enterLocalSlot } from "./orchestration/local-slot";
import {
  SessionMemory,
  mergeSharedContextHints,
  type ContinuityAction,
} from "./orchestration/session-memory";
import {
  AgentPool,
  firstTokenTimeoutFor,
  formatPoolDiversity,
  orchestrationRoutingTier,
  preferLocalForStage,
} from "./orchestration/agent-pool";
import {
  discoverLiveOrchestratorAgents,
  latestLiveModelCatalogSnapshot,
} from "./orchestration/live-model-catalog";
import { excludedModelKeys } from "./model-failure-memory";
import { PipelineExecutor, productionExecutorDelegateRuntime } from "./orchestration/pipeline";
import { extractRootGrants } from "./orchestration/workspace-grants";
import { combinedStageExclusions, StageHealthRegistry, type RecoverableFailureKind } from "./orchestration/stage-health";
import { ModelScorecard, type ScorecardAttempt } from "./orchestration/model-scorecard";
import { computeBoundedRequestTimeoutMs, createTurnBudget, directLocalPrefillRemainingMs, extendForLocalInference, requestTimeoutMessage } from "./orchestration/turn-budget";
import { assessWorkspaceEvidence, isDeepReadRequest, resolveWorkspaceReadScope } from "./orchestration/evidence-sufficiency";
import { FORCE_DEEP_READ_PATTERN } from "./orchestration/repetition-guard";
import { acquireAdmissionForStream } from "./orchestration/admission-boundary";
import { OrchestrationAdmissionController, type AdmissionLease } from "./orchestration/admission-controller";
import type { PipelineProgressState, PipelineRecursionEvent } from "./orchestration/pipeline";
import { ConductorBus } from "./orchestration/conductor-bus";
import type { ConductorDirective } from "./orchestration/conductor-bus";
import { LiveConductor } from "./orchestration/conductor";
import type { StageName } from "./orchestration/coordinator";
import {
  hasWriteIntent,
  resolveTurnRequirement,
  shouldRememberRequirement,
  type TurnRequirement,
} from "./orchestration/turn-requirements";
import {
  applyContinuationLeanRoute,
  applyForcedDeepReadRoute,
  normalizeRoute,
  reconcileRouteWithBudget,
  type ExecutionProfile,
} from "./orchestration/route-normalization";
import { resolveCoordinatorRouteEntry } from "./orchestration/coordinator-route-entry";
import { runPipelineWithReplanning } from "./orchestration/replan-loop";
import { mapCheckToReward } from "./orchestration/verification-reward";
import {
  buildStoredRunRewardSnapshot,
  computeRunRewardFromStored,
  planEvidenceFromItems,
  serializeRunRewardBreakdown,
} from "./orchestration/run-reward";
import { collectReadToolPaths, resolveTaskTargetPaths } from "./orchestration/effect-gate";
import {
  applyStricterOutcomeFloor,
  dataFileReadBackVerified,
  decideCompletion,
} from "./orchestration/completion-policy";
import { buildBoundedHistoryBlock, HISTORY_BUDGET_TOKENS } from "./orchestration/context-budget";
import { SessionReplanCounter } from "./orchestration/replan-telemetry";
import { conductorLearning, outcomeCollector, RunFinalizer, selfTuningProposer, SelfTuningStore } from "./self-tuning/mod";
import { conductorCacheSnapshot, conductorDirectiveSnapshot, recordConductorDirective } from "./orchestration/conductor-metrics";
import {
  computeCandidatePerformance,
  distillSkillCandidate,
  evaluateSkillPromotion,
  listSkillCandidates,
  readSkillCandidate,
  promoteCandidates,
  promoteSkillCandidate,
  resolveSkillsForTurn,
  runGroundingJudge,
  runSkillPromotionPass,
  updateSkillCandidateEval,
  updateSkillCandidateStatus,
} from "./intelligence/mod";
import { makeCallModel } from "./eval/call-model";
import { normalizeStreamedToolCalls } from "./streaming-tool-calls";
import { countTokens } from "./tokens";
import { applyLlamaGenerationBounds, createLocalReasoningGuard, LocalReasoningLimitError, normalizeLlamaOutputTokens } from "./local-generation";
import { WorkspaceAffinityStore } from "./orchestration/workspace-affinity";
import { createRuntimeMonitor, shouldLogRuntimePerformance } from "./performance/runtime-monitor";
import { loadInferenceFeedback } from "./self-tuning/inference-feedback";
import {
  loadPolicyVersions,
  getPolicyVersionStore,
  type PolicyEvidence,
} from "./self-tuning/policy-staging";
import {
  assessTaskRunAcceptance,
  getActivePlanItem,
  reconcileTaskRunStatus,
  recordCheckpointStage,
  resolveDeepReadIntent,
  resolveGoalExecutionState,
  recordWriteTargets,
  unfinishedPlanItemInputs,
  type TaskRunContract,
  type TaskRunGoalLink,
} from "./orchestration/task-run";
import { finishWithRunOutcome } from "./orchestration/terminal-outcome";
import { withWireToolCalls } from "./orchestration/tool-call-wire";
import { RoutePlan, routeAttemptSseFrame, type RouteChoice } from "./orchestration/route-plan";
import { createToolTraceObserver } from "./orchestration/tool-trace";
import { applyComparisonGeneration } from "./orchestration/comparison-generation";
import { hasStageRouteOverride, resolveStageRoute, runStageRoute, stageTargetKey, type StageTarget } from "./orchestration/stage-route-policy";
import { requestStageTarget } from "./orchestration/stage-target-request";
import { extendTurnForLlamaWarmup, LLAMA_UNAVAILABLE_MESSAGE, LLAMA_WARMUP_BUDGET_MS, requestLlamaCppWhileWarming, LlamaWarmupError } from "./llama-warmup";
import { finishSinglePassCompletion } from "./single-pass-completion";
import { classifySinglePassToolArgs } from "./single-pass-tool-args";
import { nextVerifiedWebSearchState } from "./verified-web-search";
import { createTurnTiming } from "./orchestration/turn-timing";
import { collectToolPathTargets } from "./orchestration/mid-loop-intervention";
import { INFERENCE_FEEDBACK_CRON_JOB_ID, refreshInferenceFeedback } from "./self-tuning/inference-feedback-refresh";
import { handleCronRunRequest } from "./cron-inference";
import { handleSkillCandidateRequest } from "./skill-candidate-routes";
import { decodeBulkSkillPromotionRequest, PromoteRequestInvalidError } from "./skill-promotion-request";
import { observeRequestFailure } from "./request-error-log";

// ── Structured Logging Override ──────────────────────────────────────────────
const originalLog = console.log;
const originalError = console.error;

function formatLogLine(level: string, ...args: any[]): string {
  const ts = new Date().toISOString();
  let target = "Jarvis";
  let message = "";

  if (args.length > 0 && typeof args[0] === "string" && args[0].startsWith("[")) {
    const endBracket = args[0].indexOf("]");
    if (endBracket > 0) {
      target = args[0].slice(1, endBracket).trim().replace(/\s+/g, "_");
      const rest = args[0].slice(endBracket + 1).trim();
      const otherArgs = args.slice(1).map(x => {
        if (x instanceof Error) return x.stack || x.message;
        return typeof x === "object" ? JSON.stringify(x) : String(x);
      }).join(" ");
      message = rest + (otherArgs ? " " + otherArgs : "");
    }
  }

  if (!message) {
    message = args.map(x => {
      if (x instanceof Error) return x.stack || x.message;
      return typeof x === "object" ? JSON.stringify(x) : String(x);
    }).join(" ");
  }

  // Escape newlines to prevent breaking line-based log parsing
  const escapedMessage = message.replace(/\r?\n/g, " ↵ ");

  return `${ts} ${level} ${target}: ${escapedMessage}`;
}

console.log = (...args: any[]) => {
  originalLog(formatLogLine("INFO", ...args));
};

console.error = (...args: any[]) => {
  originalError(formatLogLine("ERROR", ...args));
};

console.warn = (...args: any[]) => {
  originalLog(formatLogLine("WARN", ...args));
};

const MODEL_REQUEST_TIMEOUT_MS = 300_000;
const MODEL_INTER_TOKEN_TIMEOUT_MS = 60_000;
const MODEL_VISIBLE_PROGRESS_TIMEOUT_MS = Math.min(
  600_000,
  Math.max(
    MODEL_INTER_TOKEN_TIMEOUT_MS,
    Number(process.env.JARVIS_VISIBLE_PROGRESS_TIMEOUT_MS ?? 180_000) || 180_000,
  ),
);
const TOTAL_TURN_TIMEOUT_MS = Math.min(
  3_600_000,
  Math.max(60_000, Number(process.env.JARVIS_TOTAL_TURN_TIMEOUT_MS ?? 480_000) || 480_000),
);
const LOCAL_BROWSER_REPAIR_WINDOW_MS = 6 * 60_000;
const LOCAL_BROWSER_REPAIR_TURN_CAP_MS = 21 * 60_000;
const CRON_EXECUTION_DEADLINE_MS = Math.min(
  3_600_000,
  Math.max(1_000, Number(process.env.JARVIS_CRON_DEADLINE_MS ?? 240_000) || 240_000),
);
// First-token watchdog. See chatCompletionWithFallback for the upstream
// implementation. This constant governs the orchestrator-level defense
// in depth that aborts the read loop if the response body is open but
// no semantic content or tool delta has arrived in the configured window.
// Once the first delta arrives, the separate inter-token watchdog takes over.
const MODEL_FIRST_TOKEN_TIMEOUT_MS = 30_000;
const SSE_HEARTBEAT_ENABLED = process.env.JARVIS_SSE_HEARTBEAT_ENABLED !== "0";
const SSE_HEARTBEAT_INTERVAL_MS = Math.min(
  60_000,
  Math.max(5_000, Number(process.env.JARVIS_SSE_HEARTBEAT_INTERVAL_MS ?? 15_000) || 15_000),
);
const MAX_TOOL_RESULT_CHARS = 2000;  // Truncate tool results going back to model context
const MAX_TOOL_EXECUTION_TURNS = 10;
const activeStreams = new ActiveStreamRegistry();
const orchestrationAdmission = new OrchestrationAdmissionController({ interactive: 2, background: 1 });
const stageHealth = new StageHealthRegistry();
const modelScorecard = new ModelScorecard();
const SCORECARD_SEEDED_STAGES = ["coordinator", "planner", "executor", "reviewer", "rewriter", "synthesizer"] as const;
try {
  const scorecardSeedStore = new SelfTuningStore();
  const sinceIso = new Date(Date.now() - (7 * 24 * 60 * 60 * 1000)).toISOString();
  for (const stage of SCORECARD_SEEDED_STAGES) {
    modelScorecard.seedFromHistory(stage, scorecardSeedStore.getRecentStageAttributions(stage, sinceIso, 400));
  }
} catch (e) {
  console.warn("[Jarvis Orchestrator] model scorecard history seed skipped:", e);
}
// Cross-turn no-progress guard (orchestration/repetition-guard.ts): compares
// a finalized turn's answer + evidence keys against the previous turn's, for
// the same session. See the 2026-07-12 incident note in repetition-guard.ts.
const repetitionStore = new SessionRepetitionStore();
const RECOVERABLE_STAGE_FAILURES = new Set([
  "FirstTokenTimeoutError",
  "StreamIdleTimeoutError",
  "VisibleProgressTimeoutError",
  "DegenerateStreamError",
]);

function recoverableStageFailure(error: unknown): {
  kind: RecoverableFailureKind;
  provider: string;
  modelId: string;
  stage: string;
} | undefined {
  const candidate = error as {
    name?: string;
    provider?: string;
    model?: string;
    stage?: string;
  } | undefined;
  if (!candidate || !RECOVERABLE_STAGE_FAILURES.has(String(candidate.name))) return undefined;
  const provider = String(candidate.provider ?? "unknown");
  const modelId = String(candidate.model ?? "unknown");
  if (provider === "unknown" || modelId === "unknown") return undefined;
  const kind: RecoverableFailureKind = candidate.name === "FirstTokenTimeoutError"
    ? "first_token_timeout"
    : candidate.name === "StreamIdleTimeoutError"
      ? "stream_idle_timeout"
      : candidate.name === "DegenerateStreamError"
        ? "degenerate_stream"
        : "visible_progress_timeout";
  return { kind, provider, modelId, stage: String(candidate.stage ?? "agent") };
}

function visibleTextFromReasoningEvent(event: ReasoningEvent): string {
  switch (event.type) {
    case "content":
      return event.text;
    case "reasoning_chunk":
      return event.text;
    default:
      return "";
  }
}

function ensureActiveToolCall(activeToolCalls: Array<{ id?: string; name?: string; arguments?: string }>, idx: number) {
  if (!activeToolCalls[idx]) {
    activeToolCalls[idx] = { id: "", name: "", arguments: "" };
  }
  return activeToolCalls[idx];
}

async function resolveOutputMaxTokens(
  cfg: JarvisConfig,
  isOllama: boolean,
  modelName: string,
  messages: Array<any>,
  requested?: unknown,
): Promise<number | undefined> {
  if (!isOllama) {
    return resolveOpenRouterMaxTokens(cfg, modelName, messages, requested);
  }

  const raw = requested ?? cfg.max_tokens;
  const parsed = typeof raw === "number" ? raw : Number(raw);
  if (!Number.isFinite(parsed) || parsed <= 0) return undefined;

  return Math.floor(parsed);
}

async function applyOutputMaxTokens(
  requestBody: Record<string, any>,
  cfg: JarvisConfig,
  isOllama: boolean,
  modelName: string,
  messages: Array<any>,
  requested?: unknown,
): Promise<void> {
  const maxTokens = await resolveOutputMaxTokens(cfg, isOllama, modelName, messages, requested);
  if (maxTokens !== undefined) requestBody.max_tokens = maxTokens;
}

/**
 * Build a ToolRuntime for the chat loop by registering the canonical tool
 * bundles. Every surface (chat, cron, agent, mcp) now executes through this
 * same ToolRuntime contract; the chat surface composes the full bundle set.
 */
function buildChatRuntime(
  cfg: JarvisConfig,
  workspacePath = cfg.jarvis_path,
  signal?: AbortSignal,
  surface: "chat" | "cron" = "chat",
  wallDeadlineAt?: () => number,
): {
  runtime: ToolRuntime;
  ctx: ExecutionContext;
} {
  const runtime = createToolRuntime();
  registerStandardBundles(runtime);

  const ctx = makeExecutionContext(surface, cfg, {
    workspace_path: workspacePath,
    signal,
  });
  registerChatRunCode(runtime, ctx, wallDeadlineAt);

  return { runtime, ctx };
}

/** Map a pipeline run outcome onto the frozen memory terminal vocabulary. */
function terminalStatusForRunOutcome(
  outcome: "success" | "degraded" | "failed" | "partial",
): MemoryTurnTerminalStatus {
  if (outcome === "success") return "completed";
  if (outcome === "failed") return "failed";
  return "partial";
}

function pathWithinRoot(realRoot: string, realCandidate: string): boolean {
  const rel = relative(realRoot, realCandidate);
  return rel === "" || (!rel.startsWith("..") && !isAbsolute(rel));
}

/**
 * Canonical path attached to a runtime evidence ref. A relative argument is
 * resolved against the trusted execution workspace (never the Bun process
 * cwd) and accepted only when the real path stays inside the execution
 * workspace or an authorized session grant. A path that is nonexistent,
 * outside every authorized root, or otherwise not runtime-normalizable yields
 * null rather than a fabricated location. Observation is not authority.
 */
function canonicalToolArgumentPath(
  args: Record<string, unknown> | undefined | null,
  ctx: Pick<ExecutionContext, "workspace_path" | "session_grants">,
): string | null {
  if (!args || typeof args !== "object") return null;
  const workspace = typeof ctx.workspace_path === "string" && ctx.workspace_path ? ctx.workspace_path : null;
  const roots = [workspace, ...(ctx.session_grants ?? [])]
    .filter((root): root is string => typeof root === "string" && root.length > 0)
    .map((root) => {
      try { return realpathSync(root); } catch { return null; }
    })
    .filter((root): root is string => root !== null);
  if (roots.length === 0) return null;

  // `relative_workspace_path` is the runtime's own alias for `path`; include
  // it so a path the runtime normalized is still attributable.
  for (const key of ["path", "relative_workspace_path", "file_path", "directory"] as const) {
    const value = (args as Record<string, unknown>)[key];
    if (typeof value !== "string" || value.trim().length === 0) continue;
    const candidate = isAbsolute(value)
      ? value
      : workspace
        ? resolve(workspace, value)
        : null;
    if (!candidate) return null;
    try {
      const real = realpathSync(candidate);
      if (!roots.some((root) => pathWithinRoot(root, real))) return null;
      return resolveWorkspacePathIdentity(real) ?? null;
    } catch {
      return null;
    }
  }
  return null;
}

/**
 * Build a sandbox permissions block describing tool constraints to the model.
 * Rendered as a stable system-prompt prefix that never changes between turns,
 * enabling prompt caching for the static portion of the context.
 */
function buildSandboxPermissions(cfg: JarvisConfig, activeWorkspacePath = cfg.jarvis_path): string {
  const mode = cfg.tools?.sandbox_mode ?? "strict";
  const workspacePath = activeWorkspacePath || "configured workspace";
  const lines: string[] = [
    "## Sandbox & Permissions",
    "",
    "You are running within Jarvis's tool runtime. The following constraints apply to every tool call:",
    "",
    `- **Workspace scope**: File access is bounded to \`${workspacePath}\`. Paths outside this scope are rejected.`,
    `- **Shell sandbox**: Shell commands execute under sandbox mode \`${mode}\`.`,
    "  - `strict`: Dangerous tools (write, edit, bash) are blocked on non-interactive surfaces and require approval on interactive surfaces.",
    "  - `permissive`: Warnings are shown but tools are allowed.",
    "  - `off`: No sandbox enforcement (full access).",
    "- **Network access**: Web searches and HTTP requests may be restricted to approved domains.",
    "- **Non-interactive surfaces**: Cron and agent runs default to read-only. Write operations are blocked unless explicitly configured.",
    "- **Prohibited**: Do not attempt to bypass sandbox restrictions, escape the workspace, or execute shell commands that modify system state outside the workspace.",
  ];
  return lines.join("\n");
}

export interface JarvisSession {
  id: string;
  name: string;
  created_at: string;
  model: string;
  message_count: number;
  last_active?: string;
  total_tokens?: number;
  /**
   * Canonical persisted Agent identity for the Session. Scope input only; it
   * is never a filesystem grant or memory authority.
   */
  agent_id: string;
  /** Explicit validated project binding, if any. `null` is Agent scope. */
  project_root: string | null;
}

export interface JarvisMessage {
  role: 'user' | 'assistant' | 'system' | 'tool';
  content: string;
  timestamp?: string;
  tool_name?: string;
  isStreaming?: boolean;
}

export interface BridgeRequest {
  from: string;
  message: string;
  session: string;
  timeout_secs?: number;
}

export interface BridgeResponse {
  response: string;
  session_id: string;
  tokens_used?: number;
  error?: string;
}

type StreamJarvisOptions = ChatStreamOptions;

/**
 * A successfully consumed native memory snapshot for one turn. Only a
 * validated, single-consumption registry envelope produces this value; an
 * absent/raw/failed reference never does. Presence here is the sole
 * authorization for runtime observations and final-request injection.
 */
interface ActiveTurnMemory {
  preparationId: string;
  envelope: PreparedMemoryTurn;
  consumeStatus: ConsumeMemoryResult["status"];
}

// OpenClaw interfaces removed — Jarvis is now self-contained

export interface CompanionState {
  enabled: boolean;
  name: string;
  species: string;
  rarity: string;
  mood: string;
  happiness: number;
  energy: number;
  level?: number;
  xp?: number;
  xp_to_next?: number;
  interactions_total: number;
  last_interaction?: string;
}

export function loadCompanionState(cfg: JarvisConfig): CompanionState {
  const comp = cfg.companion || { enabled: true, name: "Nyx", species: "cat", rarity: "rare" };
  const baseState: CompanionState = {
    enabled: comp.enabled,
    name: comp.name,
    species: comp.species,
    rarity: comp.rarity,
    mood: "idle",
    happiness: 85,
    energy: 92,
    level: 1,
    xp: 0,
    xp_to_next: 100,
    interactions_total: 0,
    last_interaction: undefined,
  };

  try {
    if (existsSync(COMPANION_FILE)) {
      const saved = JSON.parse(readFileSync(COMPANION_FILE, "utf-8"));
      return {
        ...baseState,
        ...saved,
        enabled: comp.enabled,
        name: comp.name || saved.name || baseState.name,
        species: comp.species || saved.species || baseState.species,
        rarity: comp.rarity || saved.rarity || baseState.rarity,
      };
    }
  } catch (e) {
    console.error("[Companion] Failed to load companion state:", e);
  }
  return baseState;
}

export function saveCompanionState(state: CompanionState): void {
  try {
    writeFileSync(COMPANION_FILE, JSON.stringify(state, null, 2));
  } catch (e) {
    console.error("[Companion] Failed to save companion state:", e);
  }
}

// ═══════════════════════════════════════════════════════════════
// ── Constants ──
// ═══════════════════════════════════════════════════════════════

/** Process-wide local conductor — maintains per-session Ollama prefix state. */
const persistentConductor = new PersistentConductor(loadConfig);

/** Ephemeral owned-registry for native memory. Empty when this server was not
 *  launched with the native capability; internal routes then report
 *  `memory_unavailable` instead of serving a second App-memory authority.
 *  Semantic mutations drive scoped derived-state cleanup through the `derived`
 *  field of the private `/internal/memory/invalidate` route; the predecessor's
 *  broad `sessionMemory.clearAll()` callback was removed so independent
 *  TaskRuns/tool/file/check caches survive memory mutation. */
const nativeMemoryRegistry = createNativeMemoryRegistry();

/** Ephemeral bounded one-shot registry for native-authorized Goal run
 *  bindings. Independent of native memory; a binding becomes TaskRun/run Goal
 *  authority only after the owned native child registered it (which itself
 *  only happens after native validated the Goal's Session/Agent/scope binding).
 *  A public `/chat/stream` caller cannot register or forge a binding. */
const goalRunRegistry = createGoalRunRegistry();

/** Inter-workflow shared memory — tool results, file snapshots, failure patterns. */
const sessionMemory = new SessionMemory(() => loadConfig().orchestrator.session_memory);

// Phase 3.2 scoped derived-state cleanup. Each hook persists synchronously and
// throws on failure so the private route withholds its ACK on incomplete
// cleanup. Unrelated Sessions, independent evidence caches, and TaskRuns are
// never globally reset.
configureMemoryDerivedState({
  sessionsRoot: SESSIONS_DIR,
  host: {
    evictSessionDerivedState: (sessionId, invalidation) => {
      sessionMemory.evictMemoryDerivedState(sessionId, invalidation);
    },
    evictConductorSession: (sessionId) => {
      persistentConductor.evictDerivedState(sessionId);
    },
  },
});

/** Last effective authority per session, retained for terse continuation turns. */
const MAX_CONTINUATION_REQUIREMENTS = 256;
const continuationRequirements = new Map<string, TurnRequirement>();
const workspaceAffinity = new WorkspaceAffinityStore();
const inferenceFeedbackLoad = loadInferenceFeedback();
console.log(
  `[Jarvis Orchestrator] Inference feedback startup load: applied=${inferenceFeedbackLoad.applied} ` +
  `ignored=${inferenceFeedbackLoad.ignored} status=${inferenceFeedbackLoad.reason ?? "active"}`,
);
// Staged routing/budget/recovery policy versions (production/candidate/canary/LKG).
// Loaded after inference feedback so a promoted production snapshot re-applies
// over the cron report when both touch the same maps; restart keeps rollback.
loadPolicyVersions();
{
  const pol = getPolicyVersionStore();
  console.log(
    `[Jarvis Orchestrator] Policy staging startup load: production=${pol.production?.id ?? "none"} ` +
    `candidate=${pol.candidate?.id ?? "none"} canary=${pol.canary?.id ?? "none"} ` +
    `lkg=${pol.lastKnownGood?.id ?? "none"}`,
  );
}

function rememberContinuationRequirement(sessionId: string, requirement: TurnRequirement): void {
  continuationRequirements.delete(sessionId);
  continuationRequirements.set(sessionId, requirement);
  while (continuationRequirements.size > MAX_CONTINUATION_REQUIREMENTS) {
    const oldest = continuationRequirements.keys().next().value;
    if (!oldest) break;
    continuationRequirements.delete(oldest);
  }
}

/** B-04: per-session cumulative counter for `conductor_replan` re-invocations.
 *  Backs both the per-session replan cap and the persistent `replan_events`
 *  telemetry table. The store is the same self-tuning DB the rest of the
 *  orchestrator writes to; a fresh instance is created per process because
 *  the store has no meaningful in-process state. */
const replanCounter = new SessionReplanCounter({
  maxPerSession: loadConfig().orchestrator.max_conductor_replans_per_session,
  store: new SelfTuningStore(),
});
const BRIDGE_PORT = 19876;
const JARVIS_VERSION = jarvisPackage.version;

// Build identity for /health — lets us tell which build is actually serving
// a request (2026-07 incident: a stale deployed bundle silently served
// leaked-JSON bugs for days because /health only reported the static
// version string, identical across every build). build-and-deploy.ps1
// injects these via `bun build --define` from `git rev-parse HEAD`; running
// from source (bun run / bunx bun test) never gets --define, so these fall
// back to reading the real env var and finally to the "dev" sentinel.
const JARVIS_GIT_SHA = process.env.JARVIS_GIT_SHA ?? "dev";
const JARVIS_BUILT_AT = process.env.JARVIS_BUILT_AT ?? null;
const JARVIS_GIT_DIRTY = process.env.JARVIS_GIT_DIRTY === "true"
  ? true
  : process.env.JARVIS_GIT_DIRTY === "false"
    ? false
    : null;
const JARVIS_SOURCE_TREE_SHA256 = process.env.JARVIS_SOURCE_TREE_SHA256 ?? null;

let totalRequests = 0;
const startTime = Date.now();
const runtimePerformanceMonitor = createRuntimeMonitor();
runtimePerformanceMonitor.start();
const runtimePerformanceLogIntervalMs = Math.max(
  1_000,
  Number(process.env.JARVIS_PERF_LOG_INTERVAL_MS ?? 10_000) || 10_000,
);
const runtimePerformanceLogTimer = shouldLogRuntimePerformance(process.env.JARVIS_PERF_MONITOR)
  ? setInterval(() => {
      console.log(`[Jarvis Perf] ${JSON.stringify(runtimePerformanceMonitor.snapshot({ reset: true }))}`);
    }, runtimePerformanceLogIntervalMs)
  : undefined;
(runtimePerformanceLogTimer as any)?.unref?.();

const compactionCache = new Map<string, CompactionCacheEntry>();

function normalizeMessagesForLLM(msgs: Array<any>): Array<any> {
  if (!msgs || msgs.length === 0) return [];
  
  const normalized: Array<any> = [];
  const systemContents: string[] = [];
  
  // Collect all system messages at the very beginning
  let i = 0;
  while (i < msgs.length && msgs[i] && msgs[i].role === "system") {
    if (msgs[i].content) {
      systemContents.push(msgs[i].content);
    }
    i++;
  }
  
  if (systemContents.length > 0) {
    normalized.push({
      role: "system",
      content: systemContents.join("\n\n---\n\n"),
    });
  }
  
  // Process the rest of the messages
  for (let j = i; j < msgs.length; j++) {
    const msg = msgs[j];
    if (!msg) continue;
    if (msg.role === "system") {
      // Convert middle/end system messages to user messages to prevent template compilation errors in llama.cpp (e.g. Qwen)
      normalized.push({
        ...msg,
        role: "user",
        content: msg.content?.startsWith("[") ? msg.content : `[System: ${msg.content}]`,
      });
    } else {
      // Pipeline history carries parsed { id, name, arguments } calls;
      // llama.cpp rejects anything but the OpenAI wire shape.
      normalized.push(withWireToolCalls(msg));
    }
  }
  
  return normalized;
}

function agentsDbPath(): string {
  return join(CONFIG_DIR, "agent_projections.db");
}

const cliSessionMap = new Map<string, string>(); // appSessionId → Claude CLI session ID for --resume

/**
 * The agents root is resolved per request: the frozen module-level service
 * used to bake in whatever `config.json` held at first boot, so a root fixed
 * through Settings never took effect until the Bun server was restarted.
 * Loading the config and building the (cheap, closure-only) service here also
 * lets `resolveAgentsRoot` own the empty-string fallback instead of scanning
 * `""` silently.
 */
const agentProjectionStore = createBoundaryProjectionStore(CONFIG_DIR);

function currentAgentLifecycle(): { service: LifecycleService; declared: boolean; resolved_path: string } {
  const cfg = loadConfig();
  const raw = (cfg.agents_root ?? "").trim();
  const resolved = resolveAgentsRoot(cfg);
  return { service: createLifecycleService(resolved, agentProjectionStore), declared: raw !== "", resolved_path: resolved };
}

function resolveConfig(configOverride?: Partial<JarvisConfig> | null): JarvisConfig {
  return configOverride ? normalizeConfig(configOverride) : loadConfig();
}






// ═══════════════════════════════════════════════════════════════
// ── Skills ──
// ═══════════════════════════════════════════════════════════════
interface SkillDef {
  name: string; description: string; category: string; enabled: boolean;
  source: string; usage_count: number; last_used: string | null;
}

const BUNDLED_SKILLS: SkillDef[] = [
  { name: "code-review", description: "Review code for quality and best practices", category: "development", enabled: true, source: "bundled", usage_count: 0, last_used: null },
  { name: "debug", description: "Debug issues in your codebase", category: "development", enabled: true, source: "bundled", usage_count: 0, last_used: null },
  { name: "test-gen", description: "Generate unit tests for your code", category: "development", enabled: true, source: "bundled", usage_count: 0, last_used: null },
  { name: "docs", description: "Generate documentation for your code", category: "documentation", enabled: true, source: "bundled", usage_count: 0, last_used: null },
  { name: "refactor", description: "Suggest refactoring improvements", category: "development", enabled: true, source: "bundled", usage_count: 0, last_used: null },
  { name: "security-audit", description: "Scan for security vulnerabilities", category: "security", enabled: true, source: "bundled", usage_count: 0, last_used: null },
  { name: "git-helper", description: "Git workflow assistance", category: "workflow", enabled: true, source: "bundled", usage_count: 0, last_used: null },
  { name: "explain", description: "Explain complex code or concepts", category: "learning", enabled: true, source: "bundled", usage_count: 0, last_used: null },
  { name: "sql", description: "Write and optimize SQL queries", category: "data", enabled: true, source: "bundled", usage_count: 0, last_used: null },
  { name: "api-design", description: "Design REST and GraphQL APIs", category: "development", enabled: true, source: "bundled", usage_count: 0, last_used: null },
  { name: "batch", description: "Run batch operations on multiple files", category: "workflow", enabled: true, source: "bundled", usage_count: 0, last_used: null },
  { name: "remember", description: "Save and recall memories across sessions", category: "memory", enabled: true, source: "bundled", usage_count: 0, last_used: null },
  { name: "verify", description: "Verify changes work correctly", category: "development", enabled: true, source: "bundled", usage_count: 0, last_used: null },
  { name: "simplify", description: "Simplify complex code or text", category: "development", enabled: true, source: "bundled", usage_count: 0, last_used: null },
  { name: "loop", description: "Run a prompt in a loop with conditions", category: "workflow", enabled: true, source: "bundled", usage_count: 0, last_used: null },
  { name: "performance-profile", description: "Analyze performance bottlenecks and resource utilization", category: "performance", enabled: true, source: "bundled", usage_count: 0, last_used: null },
  { name: "architecture-review", description: "Analyze system structure, boundaries, and dependencies for scalability, modularity, and alignment with clean architecture", category: "architecture", enabled: true, source: "bundled", usage_count: 0, last_used: null },
  { name: "enterprise-observability", description: "Audit and implement production-grade telemetry, logging, tracing, and alerting for large scale enterprise services", category: "observability", enabled: true, source: "bundled", usage_count: 0, last_used: null },
  { name: "enterprise-resilience", description: "Audit and implement robust distributed systems patterns including circuit breakers, retry policy, backoff, fallback, rate limiting, and bulkhead isolation", category: "resilience", enabled: true, source: "bundled", usage_count: 0, last_used: null },
  { name: "inference-optimization", description: "Audit, design, and optimize LLM inference pathways, prompt formatting, context compaction, and response streaming", category: "performance", enabled: true, source: "bundled", usage_count: 0, last_used: null },
];

function loadSkills(): SkillDef[] {
  const cfg = loadConfig();
  const skillsDir = join(cfg.jarvis_path, "skills", "bundled");
  const skills = [...BUNDLED_SKILLS];
  try {
    if (existsSync(skillsDir)) {
      for (const f of readdirSync(skillsDir)) {
        if (f.endsWith(".ts") && !skills.some(s => s.name === f.replace(".ts", ""))) {
          skills.push({ name: f.replace(".ts", ""), description: "Loaded from Jarvis source", category: "custom", enabled: true, source: "jarvis", usage_count: 0, last_used: null });
        }
      }
    }
  } catch {}
  return skills;
}

// ═══════════════════════════════════════════════════════════════
// ── Tools ──
// ═══════════════════════════════════════════════════════════════
interface ToolDef {
  name: string; description: string;
  parameters: { name: string; param_type: string; description: string; required: boolean }[];
}

const BUILTIN_TOOLS: ToolDef[] = [
  { name: "Bash", description: "Execute shell commands", parameters: [{ name: "command", param_type: "string", description: "Shell command to execute", required: true }, { name: "timeout", param_type: "number", description: "Timeout in ms", required: false }] },
  { name: "Read", description: "Read file contents", parameters: [{ name: "file_path", param_type: "string", description: "Absolute path to file", required: true }, { name: "offset", param_type: "number", description: "Line offset", required: false }] },
  { name: "Edit", description: "Edit files with string replacements", parameters: [{ name: "file_path", param_type: "string", description: "Path to file", required: true }, { name: "old_string", param_type: "string", description: "Text to replace", required: true }, { name: "new_string", param_type: "string", description: "Replacement text", required: true }] },
  { name: "Write", description: "Write content to files", parameters: [{ name: "file_path", param_type: "string", description: "Path to file", required: true }, { name: "content", param_type: "string", description: "File content", required: true }] },
  { name: "Glob", description: "Find files by glob pattern", parameters: [{ name: "pattern", param_type: "string", description: "Glob pattern", required: true }, { name: "path", param_type: "string", description: "Search directory", required: false }] },
  { name: "Grep", description: "Search file contents with regex", parameters: [{ name: "pattern", param_type: "string", description: "Regex pattern", required: true }, { name: "path", param_type: "string", description: "Search directory", required: false }] },
  { name: "WebFetch", description: "Fetch and extract web content", parameters: [{ name: "url", param_type: "string", description: "URL to fetch", required: true }, { name: "prompt", param_type: "string", description: "Extraction prompt", required: true }] },
  { name: "WebSearch", description: "Search the web", parameters: [{ name: "query", param_type: "string", description: "Search query", required: true }] },
  { name: "TodoWrite", description: "Manage task list", parameters: [{ name: "todos", param_type: "array", description: "Todo items", required: true }] },
  { name: "Task", description: "Launch sub-agents", parameters: [{ name: "description", param_type: "string", description: "Task description", required: true }, { name: "prompt", param_type: "string", description: "Sub-agent prompt", required: true }] },
  { name: "MultiEdit", description: "Apply multiple edits to a file", parameters: [{ name: "file_path", param_type: "string", description: "Path to file", required: true }, { name: "edits", param_type: "array", description: "Edit operations", required: true }] },
  { name: "NotebookEdit", description: "Edit Jupyter notebook cells", parameters: [{ name: "notebook_path", param_type: "string", description: "Path to notebook", required: true }, { name: "cell_id", param_type: "string", description: "Cell identifier", required: true }] },
  { name: "AskUserQuestion", description: "Ask the user a question and WAIT for their response. Use when you need clarification, confirmation, or a decision before proceeding. The conversation pauses until the user answers. Pass an array of question objects with 'question' text and optional 'header', 'options', and 'multiSelect' fields.", parameters: [{ name: "questions", param_type: "array", description: "Array of question objects, each with a 'question' string and optional fields", required: true }] },
  { name: "EnterPlanMode", description: "Enter planning mode for complex multi-step tasks. Before writing any code or making changes, analyze the task and create a detailed step-by-step plan. The plan is presented to the user for approval before execution begins. Use this when: the task has 3+ steps, involves risk or side effects, or the user explicitly asks for planning.", parameters: [] },
  { name: "ExitPlanMode", description: "Exit planning mode with the completed plan. Call this after you have analyzed the task and written your step-by-step plan. Pass the full plan text so the user can review and approve it before you begin executing.", parameters: [{ name: "plan", param_type: "string", description: "The complete step-by-step plan text for user review", required: true }] },
];

function loadTools(): ToolDef[] { return BUILTIN_TOOLS; }

// ═══════════════════════════════════════════════════════════════
// ── Model Discovery ──
// ═══════════════════════════════════════════════════════════════
async function discoverModels(configOverride?: Partial<JarvisConfig>): Promise<any[]> {
  const cfg = resolveConfig(configOverride);
  if (cfg.active_backend === "llama_cpp") {
    try {
      const response = await fetch(`${cfg.llama_cpp.base_url.replace(/\/+$/, "")}/models`, { signal: AbortSignal.timeout(5000) });
      if (!response.ok) return [];
      const json = await response.json();
      return (json.data ?? []).map((model: any) => ({
        id: model.id ?? cfg.llama_cpp.model,
        name: model.id ?? cfg.llama_cpp.model,
        context_length: cfg.llama_cpp.context_window,
        pricing: "free",
        description: "Local model served by llama.cpp",
        source: "llama_cpp",
        already_installed: true,
      }));
    } catch (error) {
      console.warn("[Jarvis] llama.cpp model discovery failed:", error);
      return [];
    }
  }
  if (cfg.active_backend === "ollama") {
    let emptyReachableModels: any[] | null = null;
    for (const cleanUrl of ollamaBaseUrlCandidates(cfg.ollama)) {
      try {
        const ctrl = new AbortController();
        setTimeout(() => ctrl.abort(), 8000);
        const resp = await fetch(`${cleanUrl}/api/tags`, { signal: ctrl.signal });
        if (!resp.ok) continue;
        const json = await resp.json();
        const models = json.models || [];
        const discovered = models.map((m: any) => ({
          id: m.name, name: m.name,
          context_length: m.context_length || m.details?.context_length || 32768,
          pricing: "free",
          description: `Size: ${((m.size || 0) / 1e9).toFixed(1)}B params`,
          source: "ollama", digest: m.digest || "", size_bytes: m.size || 0, modified_at: m.modified_at || "",
        }));
        if (discovered.length === 0) {
          emptyReachableModels = discovered;
          continue;
        }
        return discovered;
      } catch (e) { console.error(`[Jarvis] Ollama model discovery failed at ${cleanUrl}:`, e); }
    }
    return emptyReachableModels ?? [];
  } else {
    try {
      const models = await listOpenRouterModels(cfg);
      return models.map(m => ({
        id: m.id,
        name: m.name,
        context_length: m.context_length,
        max_completion_tokens: m.max_completion_tokens ?? m.top_provider?.max_completion_tokens ?? null,
        pricing: m.pricing,
        pricing_prompt: m.pricing?.prompt ?? "",
        pricing_completion: m.pricing?.completion ?? "",
        is_free: m.is_free,
        is_router: m.is_router,
        modality: m.modality,
        supported_parameters: m.supported_parameters,
        default_parameters: m.default_parameters,
        description: m.description.slice(0, 80),
        source: "openrouter",
      }));
    } catch (e) { console.error("[Jarvis] OpenRouter model discovery failed:", e); return []; }
  }
}

// ═══════════════════════════════════════════════════════════════
// ── Connection Test ──
// ═══════════════════════════════════════════════════════════════
async function testConnection(configOverride?: Partial<JarvisConfig>): Promise<{ ok: boolean; latency_ms: number; error?: string }> {
  const cfg = resolveConfig(configOverride);
  if (cfg.active_backend === "llama_cpp") {
    const startedAt = Date.now();
    try {
      const response = await fetch(`${cfg.llama_cpp.base_url.replace(/\/+$/, "")}/models`, { signal: AbortSignal.timeout(5000) });
      if (!response.ok) return { ok: false, latency_ms: Date.now() - startedAt, error: `llama.cpp returned HTTP ${response.status}` };
      const json = await response.json();
      const models = Array.isArray(json.data) ? json.data : [];
      const available = models.some((model: any) => !model.id || model.id === cfg.llama_cpp.model);
      return { ok: available, latency_ms: Date.now() - startedAt, error: available ? undefined : `Model "${cfg.llama_cpp.model}" is not served by llama.cpp` };
    } catch (error: any) {
      return { ok: false, latency_ms: Date.now() - startedAt, error: error?.message ?? String(error) };
    }
  }
  if (cfg.active_backend === "ollama") {
    const health = await checkOllamaHealth(cfg.ollama);
    return { ok: health.running && health.modelAvailable, latency_ms: health.latencyMs, error: health.error };
  }
  if (cfg.active_backend === "claude_cli") {
    const path = cfg.claude_cli.path || "claude";
    const available = await isClaudeCliAvailable(path, cfg.claude_cli.auth_mode);
    return { ok: available, latency_ms: 0, error: available ? undefined : `Claude CLI not found at '${path}'. Make sure 'claude' is on PATH.` };
  }
  // OpenRouter
  if (!cfg.openrouter.api_key || cfg.openrouter.api_key.length <= 5 || cfg.openrouter.api_key === "ollama") {
    return { ok: false, latency_ms: 0, error: "No OpenRouter API key configured. Add your key in the Config tab." };
  }
  const health = await checkOpenRouterHealth(cfg, true);
  return { ok: health.ok, latency_ms: health.latencyMs, error: health.error };
}

function cleanOllamaBaseUrl(url: string): string {
  return url.replace(/\/v1\/?$/, "").replace(/\/+$/, "");
}

function uniqueStrings(values: string[]): string[] {
  return Array.from(new Set(values.filter(Boolean)));
}

function ollamaBaseUrlCandidates(cfg: OllamaConfig): string[] {
  return uniqueStrings([
    cleanOllamaBaseUrl(cfg.base_url),
    "http://localhost:11434",
    "http://127.0.0.1:11434",
    cleanOllamaBaseUrl(effectiveOllamaUrl(cfg)),
  ]);
}

function equivalentOllamaModelName(a: string, b: string): boolean {
  const normalize = (value: string) => value.replace(/:latest$/, "");
  return a === b || a === `${b}:latest` || `${a}:latest` === b || normalize(a) === normalize(b);
}

interface CachedOllamaTarget {
  chatUrl: string;
  modelName: string;
  tried: string[];
  supportsNativeTools: boolean;
  timestamp: number;
}
const ollamaTargetCache = new Map<string, CachedOllamaTarget>();
const OLLAMA_TARGET_CACHE_TTL = 10000; // 10 seconds

async function resolveOllamaChatTarget(
  cfg: JarvisConfig,
  desiredModel?: string,
): Promise<{ chatUrl: string; modelName: string; tried: string[]; supportsNativeTools: boolean }> {
  const preferredModel = desiredModel ?? cfg.ollama.model;
  const cacheKey = preferredModel;
  const now = Date.now();
  const cached = ollamaTargetCache.get(cacheKey);
  if (cached && (now - cached.timestamp) < OLLAMA_TARGET_CACHE_TTL) {
    return cached;
  }

  const tried: string[] = [];
  let bestReachable: { chatUrl: string; modelName: string; tried: string[]; supportsNativeTools: boolean } | null = null;

  for (const cleanUrl of ollamaBaseUrlCandidates(cfg.ollama)) {
    try {
      const ctrl = new AbortController();
      const timeout = setTimeout(() => ctrl.abort(), 3000);
      const tagsResp = await fetch(`${cleanUrl}/api/tags`, { signal: ctrl.signal });
      clearTimeout(timeout);

      if (!tagsResp.ok) {
        tried.push(`${cleanUrl} -> HTTP ${tagsResp.status}`);
        continue;
      }

      const tagsJson = await tagsResp.json();
      const models = (tagsJson.models || [])
        .map((model: any) => model.name || model.model || "")
        .filter(Boolean);

      if (models.length === 0) {
        tried.push(`${cleanUrl} -> no models`);
        continue;
      }

      const modelName = resolveDesiredOllamaModel(desiredModel, cfg, models);

      // /api/tags doesn't report capabilities — query /api/show for the
      // resolved model to find out whether it supports native tool calls.
      const supportsNativeTools = await checkOllamaModelSupportsTools(cleanUrl, modelName);

      const target = {
        chatUrl: `${cleanUrl}/v1/chat/completions`,
        modelName,
        tried: [...tried],
        supportsNativeTools,
      };

      if (equivalentOllamaModelName(modelName, preferredModel)) {
        const result = { ...target, tried: [...tried] };
        ollamaTargetCache.set(cacheKey, { ...result, timestamp: now });
        return result;
      }

      bestReachable ??= target;
    } catch (error: any) {
      tried.push(`${cleanUrl} -> ${error?.message || String(error)}`);
    }
  }

  if (bestReachable) {
    const result = { ...bestReachable, tried };
    ollamaTargetCache.set(cacheKey, { ...result, timestamp: now });
    return result;
  }

  const fallbackUrl = ollamaBaseUrlCandidates(cfg.ollama)[0] ?? "http://localhost:11434";
  const fallback = {
    chatUrl: `${fallbackUrl}/v1/chat/completions`,
    modelName: preferredModel,
    tried,
    supportsNativeTools: false,
  };
  ollamaTargetCache.set(cacheKey, { ...fallback, timestamp: now });
  return fallback;
}

async function resolveOpenRouterModel(cfg: JarvisConfig): Promise<string> {
  const requested = cfg.openrouter.model;
  const candidates = uniqueStrings([
    requested,
    "openrouter/free",
    ...cfg.openrouter.fallbacks,
  ]);

  try {
    const models = await listOpenRouterModels(cfg);
    const ids = new Set(models.map(model => model.id).filter(Boolean));
    for (const candidate of candidates) {
      if (ids.has(candidate)) {
        if (candidate !== requested) {
          console.warn(`[Jarvis] OpenRouter model "${requested}" was not found; using "${candidate}" instead.`);
        }
        return candidate;
      }
    }
  } catch (error) {
    console.warn("[Jarvis] OpenRouter model validation failed:", error);
  }

  return requested;
}

// ═══════════════════════════════════════════════════════════════
// ── Jarvis chat (SSE stream via OpenAI-compatible API) ──
// ── Jarvis chat (SSE stream via OpenAI-compatible API) ──
// ═══════════════════════════════════════════════════════════════
// ── Auto-compaction helper ─────────────────────────────────
/**
 * Summarize older messages when context window is getting full.
 * Keeps the most recent `keepRecent` messages, summarizes the rest.
 * Returns the compacted message array.
 */
async function compactHistory(
  messages: Array<any>,
  cfg: JarvisConfig,
  isOllama: boolean,
  isLlamaCpp: boolean,
  ollamaTarget: { chatUrl: string; modelName: string } | null,
  resolvedOpenRouterModel: string | null,
  keepRecent: number = 20,
  signal?: AbortSignal,
  onLlamaWarming?: () => void,
): Promise<Array<any>> {
  if (messages.length <= keepRecent + 10) return messages;

  const oldMessages = messages.slice(0, messages.length - keepRecent);
  const recentMessages = messages.slice(-keepRecent);

  // Format old messages as conversation text for summarization
  const conversationText = oldMessages
    .map((m) => `${m.role}: ${m.content || ""}`.slice(0, 2000))
    .join("\n\n");

  const modelName = isLlamaCpp
    ? cfg.llama_cpp.model
    : isOllama
    ? (cfg.compaction?.enabled && cfg.compaction?.model ? cfg.compaction.model : (ollamaTarget?.modelName ?? cfg.ollama.model))
    : resolvedOpenRouterModel ?? cfg.openrouter.model;
  const chatUrl = isLlamaCpp
    ? `${cfg.llama_cpp.base_url.replace(/\/+$/, "")}/chat/completions`
    : isOllama
    ? (cfg.compaction?.enabled && cfg.compaction?.ollama_url ? `${cfg.compaction.ollama_url.replace(/\/+$/, "")}/v1/chat/completions` : (ollamaTarget?.chatUrl ?? `${cfg.ollama.base_url}/v1/chat/completions`))
    : `${cfg.openrouter.base_url}/chat/completions`;

  const requestBody: Record<string, any> = {
    model: modelName,
    messages: [
      { role: "system", content: "Summarize the conversation history concisely. Preserve key facts, decisions, tasks, and unresolved issues." },
      ...oldMessages,
    ],
    stream: false,
    temperature: surfaceTemperature(cfg, "compaction"),
    ...(isOllama ? { options: { temperature: surfaceTemperature(cfg, "compaction"), num_ctx: 4096 } } : {}),
    ...(isLlamaCpp ? { cache_prompt: true } : {}),
  };
  if (isOllama && !isLlamaCpp) {
    requestBody.max_tokens = cfg.compaction?.max_tokens ?? 2048;
  } else if (isLlamaCpp) {
    requestBody.max_tokens = cfg.compaction?.max_tokens ?? 2048;
    applyLlamaGenerationBounds(requestBody, cfg.llama_cpp.context_window, cfg.llama_cpp.reasoning_budget);
  } else {
    await applyOpenRouterRequestConfig(requestBody, cfg, modelName, requestBody.messages, {
      requestedTemperature: surfaceTemperature(cfg, "compaction"),
      requestedTopP: cfg.top_p,
      surface: "compaction",
    });
  }

  const headers: Record<string, string> = {
    "Content-Type": "application/json",
  };
  if (isOllama && !isLlamaCpp) headers.Authorization = "Bearer ollama";
  if (!isOllama && !isLlamaCpp) {
    headers.Authorization = `Bearer ${cfg.openrouter.api_key}`;
    headers["HTTP-Referer"] = cfg.openrouter.site_url || "http://localhost:19877";
    headers["X-Title"] = cfg.openrouter.site_name || "Jarvis";
  }

  const ctrl = new AbortController();
  const cleanupAbort = signal ? registerAbortHandler(signal, () => ctrl.abort()) : () => {};
  const timeout = setTimeout(() => ctrl.abort(), 60_000 + (isLlamaCpp ? LLAMA_WARMUP_BUDGET_MS : 0));

  let resp: Response;
  try {
    const request = () => fetch(chatUrl, {
      method: "POST",
      headers,
      body: JSON.stringify(requestBody),
      signal: ctrl.signal,
    });
    resp = isLlamaCpp
      ? await requestLlamaCppWhileWarming(request, { signal: ctrl.signal, onWarming: onLlamaWarming })
      : await request();
  } finally {
    clearTimeout(timeout);
    cleanupAbort();
  }

  if (!resp.ok) {
    throw new Error(`Compaction API ${resp.status}: ${(await resp.text()).slice(0, 200)}`);
  }

  const data = await resp.json();
  const summary: string =
    data?.choices?.[0]?.message?.content?.trim() ||
    data?.message?.content?.trim() ||
    "";

  if (!summary) {
    throw new Error("Compaction returned empty summary");
  }

  return [
    { role: "system", content: `[Previous conversation summary]\n${summary}` },
    ...recentMessages,
  ];
}

// DD-102: history fitting (pinned system messages, tool-call grouping, the
// minimal-history floor, and the `context_too_small` fail-closed result) lives
// in ./context-window so it can be tested without binding the server socket.
// Re-exported here so the entrypoint still exposes `optimizeContextWindow`.
export { CONTEXT_TOO_SMALL, optimizeContextWindow };

/** Thrown when the client aborts an in-flight stream — not a user-visible error. */
class StreamCancelledError extends Error {
  constructor() {
    super("stream cancelled");
    this.name = "StreamCancelledError";
  }
}

/**
 * Thrown when a model's first-token watchdog fires (per-model window expired
 * with no `choice.delta.content` chunk arriving). Distinct from
 * `StreamCancelledError`: a slow/hung model is NOT a user cancellation, and
 * must surface to the client as a real `error` frame (with
 * `code: "first_token_timeout"`) — never as a `cancelled` frame.
 *
 * Background: the 2026-07-02 P0-B live incident. The previous build's
 * watchdogs called `streamAbort.abort("First-token timeout")` from inside the
 * timer callback, which is the SAME `streamAbort` that the user Stop button
 * / `/chat/cancel` trigger. The shared abort domain conflated "the user
 * stopped the turn" with "the model is hung" — so a hung model emitted a
 * `cancelled` SSE frame, the UI had no `cancelled` handler, the frame was
 * dropped, the assistant bubble was finalized empty, and the user saw a
 * silent blank bubble with no error message. Per the 2026-07-02 live-issues
 * plan, first-token timeout now lives in its own abort domain (per-read-loop
 * `reader.cancel()` only) and surfaces as an explicit `error` frame so the
 * caller can retry / switch backend without losing the user-visible signal.
 */
class FirstTokenTimeoutError extends Error {
  readonly model: string;
  readonly stage: string;
  readonly windowMs: number;
  readonly provider: string;
  constructor(model: string, stage: string, windowMs: number, provider = "unknown") {
    super(`First-token timeout (${windowMs}ms) on model=${model} stage=${stage}`);
    this.name = "FirstTokenTimeoutError";
    this.model = model;
    this.stage = stage;
    this.windowMs = windowMs;
    this.provider = provider;
  }
}

/**
 * Thrown when the intra-stream degeneration guard (stream-degeneration.ts)
 * detects a phrase/unit repeating many times within a single generation's
 * output tail — classic LLM decoding-loop failure. Distinct from
 * StreamCancelledError (user-initiated) and from the cross-turn
 * no-progress repetition guard in orchestration/repetition-guard.ts (which
 * compares ACROSS turns, not within one generation).
 */
class DegenerateStreamError extends Error {
  readonly model: string;
  readonly stage: string;
  readonly provider: string;
  constructor(model: string, stage: string, provider = "unknown") {
    super(`Degenerate stream detected on model=${model} stage=${stage}`);
    this.name = "DegenerateStreamError";
    this.model = model;
    this.stage = stage;
    this.provider = provider;
  }
}


async function streamJarvis(message: string, sessionId: string, options: StreamJarvisOptions = {}): Promise<Response> {
  const turnStartedAt = Date.now();
  // Fail closed: record this Session turn's derived-context activity epoch
  // BEFORE any derived state is loaded or created (native and ordinary turns
  // alike). If the epoch cannot be durably persisted, no derived context may be
  // created, so the turn is refused rather than accumulating un-invalidatable
  // state.
  noteMemoryDerivedActivity(sessionId);
  // Invariant: the turn budget and coordinator route derive from the same
  // continuation-aware requirement; do not freeze a raw-message budget first.
  const priorTaskRun = sessionMemory.getTaskRun(sessionId);
  // 2026-07-18: a LIVE task run flips continuation polarity — short work
  // orders ("re-execute", "apply the edits") inherit the task's authority
  // instead of being re-classified from scratch (see resolveTurnRequirement).
  const priorTaskRunLive = Boolean(
    priorTaskRun && !["completed", "failed", "cancelled"].includes(priorTaskRun.status),
  );
  const initialResolvedRequirement = resolveTurnRequirement(
    message,
    priorTaskRun?.requirement ?? continuationRequirements.get(sessionId),
    priorTaskRunLive,
  );
  const initialRequirement = initialResolvedRequirement.result.requirement;
  // F5: "force deep read" is a real contract — extended budget + direct route.
  const forcedDeepRead = FORCE_DEEP_READ_PATTERN.test(message);
  // Deep-task turns (fresh deep-read intent or continuation of a deep task
  // run) get the same long-haul window: a multi-file audit structurally
  // cannot fit the 180s tier, and the 600s ceiling only binds when there is
  // real work left (turns end at synthesis completion regardless).
  const deepTaskIntent = resolveDeepReadIntent(message, priorTaskRun?.depth);
  // 2026-07-17: write/implementation turns share the deep-task contract.
  // Read-plan-write-verify against multiple files structurally cannot fit the
  // 150-180s tier on the live free-tier pool (run_35d30e5c needed 213s and
  // still shipped zero writes); like deep reads, the 600s ceiling only binds
  // while real work remains.
  const writeTaskIntent = initialRequirement === "full_execution" &&
    (hasWriteIntent(message) || (priorTaskRunLive && priorTaskRun?.writeIntent === true));
  // The turn budget is created AFTER the native continuity action is known
  // (below), from the same effective requirement/depth/intent used to begin and
  // route the turn — never a stored objective a side question must not use.
  // `ensureTurnBudget` is a closure over this binding.
  let turnBudget: ReturnType<typeof createTurnBudget>;
  const ensureTurnBudget = (stage: string): void => {
    if (Date.now() >= turnBudget.deadlineAt) {
      throw new TurnDeadlineExceededError(stage, turnBudget.turn_ms);
    }
  };
  const cfg = resolveConfig(options.config);
  const surface: SurfaceType = options.surface ?? "chat";
  const effectiveTemp = surfaceTemperature(cfg, surface);
  const turnHistory = (options.history ?? [])
    .filter((m) => ["user", "assistant", "system", "tool"].includes(m.role))
    .map((m) => {
      const msg: any = { role: m.role, content: m.content || "" };
      if ((m as any).tool_calls) msg.tool_calls = (m as any).tool_calls;
      if ((m as any).tool_call_id) msg.tool_call_id = (m as any).tool_call_id;
      return msg;
    });
  // Roots named by the RAW current message. For an explicit native objective
  // control (`Objective: ...`, clear, resume) the message text is CONTEXT, not
  // a permission source: a goal may name arbitrary paths and must never create
  // or widen session root grants. New roots from such a message are ignored;
  // the stored run's prior granted roots remain valid permissions.
  let turnSessionGrants = cfg.tools.grant_session_roots
    ? extractRootGrants(message)
    : [];

  // ── Native memory: resolve the trusted reference at the real workspace boundary ──
  // References only. The client cannot supply memory text, scope, Agent
  // identity, effective workspace, or terminal status. Project-scope recall
  // additionally requires canonical equality of prepared project root,
  // prepared effective workspace, and this actual active workspace (enforced
  // inside the registry). Any failure yields a null envelope and ordinary
  // inference; it never changes workspace grants.
  const providedTurnId = typeof options.turnId === "string" && options.turnId.length > 0
    ? options.turnId
    : undefined;
  // Ordinary streams receive a stable server-local transient turn identity so
  // terminal/status frames can always correlate them. It is never persisted,
  // never native-recorded, and carries no memory authority. A caller-provided
  // native turn id is preserved exactly.
  const memoryTurnId = providedTurnId ?? crypto.randomUUID();
  const memoryPreparationId = typeof options.memoryPreparationId === "string" && options.memoryPreparationId.length > 0
    ? options.memoryPreparationId
    : undefined;
  // Exact persisted native saved-user source row id for a native/Goal turn.
  // Bounded at the request boundary into private turn options; identity only,
  // never authority on its own.
  const sourceMessageId = typeof options.sourceMessageId === "string" && options.sourceMessageId.length > 0
    ? options.sourceMessageId
    : undefined;
  // Consume a native-authorized Goal run binding for this exact Session/turn
  // and exact native saved-source row, at most once, verifying the hash of the
  // actual message body against the native-bound value. The owned native child
  // registered it only after validating the Goal's Agent/workspace binding and
  // loading the exact persisted source row; no public field can create it and
  // it is independent of memory availability. A missing source id or a
  // null/mismatch/expired/replayed binding means a goal-less turn.
  const consumedGoalBinding: ConsumedGoalBinding | null =
    providedTurnId && sourceMessageId
      ? goalRunRegistry.consume(providedTurnId, sessionId, sourceMessageId, message)
      : null;
  const goalLink: TaskRunGoalLink | null = consumedGoalBinding
    ? {
        goalId: consumedGoalBinding.goal_id,
        bindingId: consumedGoalBinding.binding_id ?? providedTurnId,
        taskRunId: consumedGoalBinding.task_run_id,
        sessionId: consumedGoalBinding.session_id,
        agentId: consumedGoalBinding.agent_id,
        projectRoot: consumedGoalBinding.project_root,
        objective: consumedGoalBinding.objective,
        criteria: consumedGoalBinding.criteria,
        linkedAt: new Date().toISOString(),
      }
    : null;
  const scopeCandidateIdentity: ScopeCandidateIdentity | null =
    providedTurnId && memoryPreparationId
      ? {
          preparation_id: memoryPreparationId,
          turn_id: providedTurnId,
          session_id: sessionId,
          message,
        }
      : null;
  // Resolve the effective workspace BEFORE consuming memory. An authenticated
  // project binding may supply a missing root for a new bound Session only
  // within existing authorized roots; a latest explicit user path always wins.
  // Binding is not a grant, and the candidate is never its own authorization
  // override. This resets no permission and widens no read/write grant.
  const boundWorkspace = resolveBoundMemoryWorkspace({
    sessionId,
    identity: scopeCandidateIdentity,
    registry: nativeMemoryRegistry,
    affinity: workspaceAffinity,
    cfg,
    rawMessage: message,
    history: turnHistory,
    sessionGrants: turnSessionGrants,
  });
  const activeWorkspacePath = boundWorkspace.active_workspace;
  const workspaceReadScope = resolveWorkspaceReadScope(message, activeWorkspacePath);
  console.log(`[Jarvis] Active workspace session=${sessionId} path=${activeWorkspacePath}`);

  let turnMemoryConsume: ConsumeMemoryResult | null = null;
  if (providedTurnId && memoryPreparationId) {
    try {
      turnMemoryConsume = resolveTurnMemory(
        nativeMemoryRegistry,
        {
          preparationId: memoryPreparationId,
          turnId: providedTurnId,
          sessionId,
          message,
        },
        activeWorkspacePath,
      );
    } catch (error) {
      // Activity-tracking failure is fail-closed: do not silently downgrade to
      // "no memory" and continue building derived state with no epoch.
      if (error instanceof MemoryDerivedStateUnavailableError) throw error;
      console.warn(
        `[Jarvis] Native memory reference resolution failed session=${sessionId}: ` +
        `${error instanceof Error ? error.message : String(error)}`,
      );
      turnMemoryConsume = { envelope: null, status: "unavailable", code: "memory_unavailable" };
    }
  }
  // A bound project that could not supply this turn's workspace (unauthorized
  // or conflicting with an explicit user choice) is reported without injecting
  // its memory. The registry consume above remains authoritative when it ran.
  if (!turnMemoryConsume && boundWorkspace.memory_status !== null) {
    turnMemoryConsume = {
      envelope: null,
      status: boundWorkspace.memory_status,
      code: boundWorkspace.memory_status,
    };
  }
  const activeTurnMemory: ActiveTurnMemory | null = turnMemoryConsume?.envelope
    ? {
        preparationId: turnMemoryConsume.envelope.preparation_id,
        envelope: turnMemoryConsume.envelope,
        consumeStatus: turnMemoryConsume.status,
      }
    : null;
  const turnMemoryEnvelope = activeTurnMemory?.envelope ?? null;
  // Phase 4.3: build the fresh-source policy from the authenticated prepared
  // selection and the canonical workspace only. Public `/chat/stream` fields
  // (`memory`, `scope`, `agent_id`, message text) can never set it.
  const memoryRevalidationPolicy: MemoryRevalidationPolicy = buildMemoryRevalidationPolicy(
    turnMemoryEnvelope?.selected.map((item) => item.selection) ?? [],
    activeWorkspacePath,
  );
  // Snapshot the current invalidation watermark for this started turn. This
  // guard applies to EVERY turn that has a Session (native and ordinary HTTP),
  // not just native-provided turn ids. If a semantic mutation advances it
  // before a late write, that write is suppressed rather than allowed to
  // restore stale memory-derived metadata. A watermark that cannot be trusted
  // (null) is treated as permanently invalidated (fail closed).
  const turnStartedWatermark = trySessionInvalidationWatermark(sessionId);
  const turnInvalidated = (): boolean => {
    if (turnStartedWatermark === null) return true;
    const current = trySessionInvalidationWatermark(sessionId);
    return current === null || current !== turnStartedWatermark;
  };
  console.log(
    `[Jarvis] Memory turn session=${sessionId} turn=${memoryTurnId ?? "<none>"} ` +
    `status=${turnMemoryConsume?.status ?? "unavailable"} applied_envelope=${activeTurnMemory ? "yes" : "no"}`,
  );

  const streamLease = activeStreams.begin(sessionId);
  const streamAbort = streamLease.controller;
  // Private Phase 3.4 continuity action from the native registered envelope.
  // Only a consumed native envelope can populate TaskRun authority; HTTP-only
  // callers cannot supply it.
  const nativeContinuity = turnMemoryEnvelope?.continuity ?? undefined;
  const continuityAction: ContinuityAction | undefined = nativeContinuity
    ? {
        mode: nativeContinuity.mode,
        objective: nativeContinuity.snapshot.active_objective?.text ?? null,
      }
    : undefined;
  // Effective requirement/objective must derive from the SAME effective turn
  // contract used for routing so a side question/resume never computes the
  // wrong budget or continuation from a stored objective it should not use.
  //   - preserve: classify the CURRENT question independently (never inherit
  //     the prior full_execution requirement or sticky deep/write intent).
  //   - resume: use the accepted goal's continuation/prior requirement.
  //   - replace/clear: accepted current goal, independent of prior heuristics.
  //   - absent: existing continuation-aware resolution.
  const continuityMode = continuityAction?.mode;
  // A native objective control message can name arbitrary paths in its goal
  // text. Ignore those new roots for ALL native continuity modes; existing
  // prior grants on the stored run remain the only permissions (carried as
  // permission only, never re-derived from the objective text).
  if (continuityMode !== undefined) {
    turnSessionGrants = priorTaskRun?.sessionGrants ?? [];
  }
  // A user QUESTION (preserve) legitimately narrows its own read allowlist via
  // the existing resolver — keep it. An explicit goal control (replace/clear/
  // resume) is context, not a workspace scope declaration: never let explicit
  // paths inside the accepted goal text shape a read allowlist.
  const effectiveWorkspaceReadScope =
    continuityMode === "replace" || continuityMode === "clear" || continuityMode === "resume"
      ? undefined
      : workspaceReadScope;
  // The effective user text every downstream inference boundary must use, so
  // `resume` never feeds the literal "Continue active objective" and `replace`
  // uses the accepted goal rather than the raw directive. `preserve` and
  // `clear` use the current question. Never the literal directive phrase.
  const effectiveUserMessage = continuityMode === "resume" || continuityMode === "replace"
    ? (continuityAction?.objective ?? message)
    : message;
  // Rebind the execution message now that the ORIGINAL raw request has served
  // registry consume, workspace boundary/grant derivation and source proof.
  // Every later consumer (tool-intent detection, context-window optimization,
  // web-search/CLI prompt assembly, acceptance input, repetition and routing)
  // must see the accepted goal for a native resume/replace, never the literal
  // directive text. Preserve/clear/ordinary are unchanged because
  // `effectiveUserMessage` equals the original there. The original native
  // source tuple/message-hash is never re-recorded or replaced.
  message = effectiveUserMessage;
  // Native-mode requirement classification. Every native mode classifies the
  // EFFECTIVE user text with no inherited previous requirement: preserve uses
  // the current question, replace uses the accepted goal, clear uses the
  // current control command. Only a `resume` whose stored objective EXACTLY
  // matches the native accepted objective may inherit the prior requirement/
  // depth/writeIntent; a mismatched or neutralized stored goal (for example a
  // failed capture of a previewed replacement) classifies the accepted goal on
  // its own instead of resuming an unrelated plan.
  const matchingResume = continuityMode === "resume"
    && priorTaskRun !== undefined
    && continuityAction?.objective != null
    && priorTaskRun.objective === continuityAction.objective;
  const ownRequirement =
    resolveTurnRequirement(effectiveUserMessage, undefined, false).result.requirement;
  const effectiveRequirement = continuityMode === undefined
    ? initialResolvedRequirement.result.requirement
    : matchingResume
      ? (priorTaskRun?.requirement ?? ownRequirement)
      : ownRequirement;
  // `preserve` and `clear` run this turn's pipeline against a LOCAL contract so
  // completion/planning writers cannot reactivate a cleared boundary or touch
  // the stored task. `resume`/`replace` persist normally.
  const continuityLocalTaskRun =
    continuityMode === "preserve" || continuityMode === "clear";
  // Deep/write/forced-deep intent come from the EFFECTIVE task for every native
  // mode. Only a matching resume may inherit the prior depth/writeIntent; a
  // preserve side question, an explicit replace and a clear never inherit the
  // stored sticky flags, but do classify their own request (which may itself be
  // a deep read or a write).
  const effectiveForcedDeepRead = continuityMode === undefined
    ? forcedDeepRead
    : FORCE_DEEP_READ_PATTERN.test(effectiveUserMessage);
  const effectiveDeepTaskIntent = continuityMode === undefined
    ? deepTaskIntent
    : resolveDeepReadIntent(
        effectiveUserMessage,
        matchingResume ? priorTaskRun?.depth : undefined,
      );
  const effectiveWriteTaskIntent = continuityMode === undefined
    ? writeTaskIntent
    : effectiveRequirement === "full_execution" &&
      (hasWriteIntent(effectiveUserMessage)
        || (matchingResume && priorTaskRun?.writeIntent === true));
  // Rebuild the budget from the ACTUAL effective values so begin depth, route
  // requirement and budget agree. A native goal control can change the deep/
  // write tier even when the requirement string is unchanged. The ordinary
  // (no-continuity) path passes identical values, so its budget is unchanged.
  turnBudget = createTurnBudget(
    effectiveRequirement,
    effectiveDeepTaskIntent || effectiveForcedDeepRead || effectiveWriteTaskIntent ? "high" : "medium",
    turnStartedAt,
    { forcedDeepRead: effectiveForcedDeepRead, deepTask: effectiveDeepTaskIntent || effectiveWriteTaskIntent },
  );
  let llamaWarmupBudgetGranted = false;
  let activeTaskRun: TaskRunContract;
  try {
    // Depth is classified from the effective task: preserve/clear/replace use
    // the current message or accepted goal independently, never the stored
    // deep-task depth. Only a matching resume may keep the accepted goal's
    // depth.
    const beginDepth = effectiveDeepTaskIntent ? "deep" as const : "standard" as const;
    const beginInput = {
      message: effectiveUserMessage,
      requirement: effectiveRequirement,
      sessionId,
      workspacePath: activeWorkspacePath,
      sessionGrants: turnSessionGrants,
      depth: beginDepth,
      estimatedComplexity: (beginDepth === "deep" ? "high" : "medium") as "low" | "medium" | "high",
      continuity: continuityAction,
      goal: goalLink ?? undefined,
    };
    activeTaskRun = sessionMemory.beginTaskRun(sessionId, beginInput);
    // A clear persists the terminal boundary at begin, but its own turn must
    // not persist completion/planning over that boundary: run this turn on a
    // local detached contract. Same local guards as preserve.
    if (continuityMode === "clear") {
      activeTaskRun = sessionMemory.ephemeralQuestionContract(beginInput);
    }
  } catch (error) {
    streamLease.release();
    throw error;
  }
  // The effective contract for routing/planning/skills/inference. A preserve
  // side question / clear turn is fully ephemeral; its mutations target this
  // local contract only, so the stored task/plan/status/evidence stay intact.
  const { readable, writable } = new TransformStream();
  const rawWriter = writable.getWriter();
  const encoder = new TextEncoder();
  let completionNotified = false;
  const notifyCompletion = (): void => {
    if (completionNotified) return;
    completionNotified = true;
    try { options.onComplete?.(); } catch {}
  };
  totalRequests++;
  let _turnStart = Date.now();

  (async () => {
    // One turn-wide domain is reserved for user Stop, client disconnect, and
    // supersession by a newer turn in the same Session. Model attempt timeouts
    // stay stage-local and must never abort this controller.
    let admissionLease: AdmissionLease | undefined;
    let clientDisconnected = false;
    const markClientDisconnected = (): void => {
      clientDisconnected = true;
    };
    const cleanupRequestAbort = options.requestSignal
      ? bindClientDisconnectToStreamLease(options.requestSignal, streamLease, markClientDisconnected)
      : () => {};
    const cleanupExternalAbort = options.signal
      ? registerAbortHandler(options.signal, () => {
        if (!streamAbort.signal.aborted) streamAbort.abort(options.signal?.reason ?? "Cron execution cancelled");
      })
      : () => {};
    const writeBytes = createDisconnectAwareWrite(
      (chunk) => rawWriter.write(chunk),
      () => {
        markClientDisconnected();
        if (!streamAbort.signal.aborted) streamAbort.abort(CLIENT_DISCONNECTED_ABORT_REASON);
      },
    );
    const writer = {
      write: writeBytes,
      close: () => rawWriter.close(),
    };
    const streamWrite = async (frame: string): Promise<boolean> => {
      try {
        await writer.write(encoder.encode(frame));
        return true;
      } catch {
        return false;
      }
    };
    const localTextDisplay = (model: string) => {
      let sequence = 0;
      return bufferLocalModelOutput(async ({ requestId, channel, text }) => {
        await streamWrite("data: " + JSON.stringify({ type: "selector_model_output", source: "local_inference", model,
          session_id: sessionId, request_id: requestId, event_id: requestId + ":" + ++sequence,
          occurred_at: new Date().toISOString(), channel, text }) + "\n\n");
      });
    };
    const withLlamaWarmup = (
      stage: string,
      signal: AbortSignal,
      request: () => Promise<Response>,
    ): Promise<Response> => requestLlamaCppWhileWarming(request, {
        signal,
        onWarming: () => {
          if (!llamaWarmupBudgetGranted) {
            llamaWarmupBudgetGranted = true;
            extendTurnForLlamaWarmup(turnBudget, stage, LLAMA_WARMUP_BUDGET_MS);
          }
          void streamWrite(`data: ${JSON.stringify({ type: "model_warming", session_id: sessionId })}\n\n`);
        },
      });
    // ── Per-turn native memory observations ────────────────────────────────
    // All observations are gated on a validated consumed snapshot
    // (`activeTurnMemory`). A raw/forged/failed reference never attaches
    // evidence or a terminal outcome to any receipt. Frames carry IDs and
    // status only — never recalled content.
    let memoryTerminalRecorded = false;
    // Phase 4.3: actual runtime tool records for THIS turn, used only to assess
    // current-source evidence. Cache hits never reach `ctx.onToolResult`.
    const observedToolCallRecords: ToolCallRecord[] = [];
    // Set when the turn runs through a transport that cannot produce trusted
    // Jarvis runtime read refs (e.g. the external Claude CLI runner).
    let memoryRevalidationUntrusted = false;
    const emitMemoryStatusFrame = async (
      status: ConsumeMemoryResult["status"],
      envelope: PreparedMemoryTurn | null,
      code?: string,
    ): Promise<void> => {
      await streamWrite(`data: ${JSON.stringify({
        type: "memory_status",
        turn_id: memoryTurnId,
        status,
        selected_ids: envelope ? envelope.selected.map((item) => item.selection.id) : [],
        store_revision: envelope ? envelope.store_revision : null,
        ...(code ? { code } : {}),
        session_id: sessionId,
      })}\n\n`);
    };
    const observeTurnMemoryObservation = (observation: MemoryAppliedObservation): void => {
      if (!activeTurnMemory) return;
      // Actual applied IDs/status for the authenticated native receipt.
      nativeMemoryRegistry.observeApplied(activeTurnMemory.preparationId, observation);
      if (memoryTurnId) {
        void streamWrite(`data: ${JSON.stringify({
          type: "memory_applied",
          turn_id: memoryTurnId,
          stage: observation.stage,
          selected_ids: observation.selected_ids,
          status: observation.status,
          session_id: sessionId,
        })}\n\n`);
      }
    };
    const observeTurnMemoryApplied = (stage: string, applied: AppliedTurnMemory): void => {
      observeTurnMemoryObservation({
        stage,
        selected_ids: applied.selected_ids,
        status: applied.status,
      });
    };
    const observeTurnMemoryToolEvidence = (
      call: ToolCall,
      result: ToolResult,
      executionCtx: Pick<ExecutionContext, "workspace_path" | "session_grants">,
    ): void => {
      if (!activeTurnMemory) return;
      const rawOutput = result.is_error ? (result.error || result.output) : result.output;
      let digest = "";
      try {
        digest = new Bun.CryptoHasher("sha256").update(rawOutput ?? "").digest("hex");
      } catch {
        digest = "";
      }
      if (!digest) return;
      observedToolCallRecords.push({
        name: call.name,
        arguments: call.arguments,
        output: rawOutput ?? "",
        is_error: result.is_error,
        ...(result.error_code ? { error_code: result.error_code } : {}),
        duration_ms: result.duration_ms ?? 0,
      });
      nativeMemoryRegistry.observeToolEvidence(activeTurnMemory.preparationId, {
        tool_call_id: call.id,
        tool_name: call.name,
        canonical_path: canonicalToolArgumentPath(call.arguments, executionCtx),
        output_sha256: digest,
        observed_at: new Date().toISOString(),
        success: !result.is_error,
      });
    };
    /**
     * Fit the same snapshot against a CLEAN base message list and return the
     * cloned list carrying at most one carrier. Never mutate the clean base.
     * The envelope is supplied explicitly so a caller can attach a fail-closed
     * filtered envelope (Phase 4.3) rather than the raw prepared snapshot.
     */
    const attachTurnMemory = (
      envelope: PreparedMemoryTurn | null,
      cleanMessages: readonly any[],
      toolSchemas: unknown,
      contextWindowTokens: number | null,
      outputReserveTokens: number | null,
    ): { messages: any[]; applied: AppliedTurnMemory | null } => {
      if (!envelope) return { messages: cleanMessages as any[], applied: null };
      const applied = fitTurnMemory(
        envelope,
        cleanMessages as any,
        resolveTurnMemoryInputBudget({
          contextWindowTokens,
          outputReserveTokens,
          toolSchemaTokens: toolSchemas ? countTokens(JSON.stringify(toolSchemas)) : 0,
        }),
      );
      return {
        messages: applied.block ? withTurnMemory(cleanMessages as any, applied) : (cleanMessages as any[]),
        applied,
      };
    };

    // ── Phase 4.3 fail-closed envelope eligibility ─────────────────────────
    // A provider must never receive project descriptive/unknown memory that
    // requires current source unless THIS turn already produced authenticated
    // canonical read evidence. The filtered envelope is derived from the same
    // prepared policy and the same `assessMemoryRevalidation` contract used by
    // the terminal receipt; omitted items remain absent from the native applied
    // IDs so they are never labelled used.
    const trustedEligibleEnvelope = (): PreparedMemoryTurn | null => {
      if (!turnMemoryEnvelope) return null;
      if (memoryRevalidationUntrusted) {
        return filterUnrevalidatedSelections(
          turnMemoryEnvelope,
          memoryRevalidationPolicy,
          unavailableForUntrustedTransport(memoryRevalidationPolicy),
        );
      }
      let result: MemoryRevalidationResult;
      try {
        const evidence = activeTurnMemory
          ? nativeMemoryRegistry.receipt(activeTurnMemory.preparationId)?.runtime_evidence ?? []
          : [];
        result = assessMemoryRevalidation(
          memoryRevalidationPolicy,
          observedToolCallRecords,
          evidence,
          message,
          activeWorkspacePath,
        );
      } catch {
        result = {
          state: "unavailable",
          memory_ids: memoryRevalidationPolicy.memory_ids,
          evidence_tool_call_ids: [],
          reason_code: "unsupported_evidence_path",
        };
      }
      return filterUnrevalidatedSelections(turnMemoryEnvelope, memoryRevalidationPolicy, result);
    };
    // An external CLI transport (direct Claude CLI or the delegate) runs its
    // own tools and can never produce trusted runtime refs, so freshness-
    // required selections are always excluded from its context.
    const untrustedEligibleEnvelope: PreparedMemoryTurn | null = turnMemoryEnvelope
      ? filterUnrevalidatedSelections(
          turnMemoryEnvelope,
          memoryRevalidationPolicy,
          unavailableForUntrustedTransport(memoryRevalidationPolicy),
        )
      : null;
    // Single explicit fail-closed message shared by every blocked gate path.
    const memorySynthesisGateError =
      "This answer was stopped because recalled project memory was applied " +
      "without a successful current-turn read of the workspace source that " +
      "supports it. No answer was produced from unverified memory. Retry with " +
      "a specific file or directory so the workspace can be read first.";

    const recordMemoryTerminal = (
      status: MemoryTurnTerminalStatus,
      errorCode: string | null = null,
    ): void => {
      if (!activeTurnMemory || memoryTerminalRecorded) return;
      // A started turn retains a valid snapshot and MUST report its actual
      // terminal outcome, applied ids, and tool refs even if a semantic
      // mutation invalidated memory during the turn. These are diagnostics, not
      // accepted facts, so the derived-persistence watermark does NOT gate the
      // authenticated runtime lifecycle.
      memoryTerminalRecorded = true;
      // Phase 4.3: attach current-source evidence availability before the
      // terminal outcome freezes the receipt. Revalidation covers only the
      // relevant project descriptive/unknown selections ACTUALLY APPLIED this
      // turn (authenticated registry applied-selected IDs), never a
      // prepared-but-budget-omitted selection. A turn that requires fresh
      // workspace reads but ran on an untrusted transport (external CLI) is
      // explicitly `unavailable`; it is never reported as fresh.
      const terminalReceipt = nativeMemoryRegistry.receipt(activeTurnMemory.preparationId);
      const terminalPolicy = appliedRevalidationPolicy(
        memoryRevalidationPolicy,
        terminalReceipt?.applied_selected_ids ?? [],
      );
      let revalidation: MemoryRevalidationResult;
      if (memoryRevalidationUntrusted) {
        revalidation = unavailableForUntrustedTransport(terminalPolicy);
      } else {
        try {
          revalidation = assessMemoryRevalidation(
            terminalPolicy,
            observedToolCallRecords,
            terminalReceipt?.runtime_evidence ?? [],
            message,
            activeWorkspacePath,
          );
        } catch {
          revalidation = {
            state: "unavailable",
            memory_ids: terminalPolicy.memory_ids,
            evidence_tool_call_ids: [],
            reason_code: "unsupported_evidence_path",
          };
        }
      }
      nativeMemoryRegistry.observeRevalidation(activeTurnMemory.preparationId, revalidation);
      nativeMemoryRegistry.observeTerminal(activeTurnMemory.preparationId, {
        terminal_status: status,
        finished_at: new Date().toISOString(),
        run_id: orchestratorAgentRunId ?? null,
        error_code: errorCode,
      });
    };
    const session = new StreamSession({
      sessionId,
      write: streamWrite,
      isAborted: () => streamAbort.signal.aborted,
      turnId: memoryTurnId,
    });
    // Emit the stable turn identity + prepared selection metadata before
    // admission so setup failure, cancellation, and EOF still carry it. A
    // client-supplied memory_status can never elevate readiness/application.
    await emitMemoryStatusFrame(
      turnMemoryConsume?.status ?? "unavailable",
      turnMemoryEnvelope,
      turnMemoryConsume?.code ?? (activeTurnMemory ? undefined : "memory_unavailable"),
    );
    // Shared by Orchestrated and Direct Sessions so even an admission-time
    // cancellation can carry the attempts already observed for this turn.
    const routePlan = new RoutePlan();
    let pendingDirectRoute: { provider: string; model: string; choice: RouteChoice; startedAt: number } | undefined;
    const emitCancelled = async (): Promise<never> => {
      if (clientDisconnected) throw new StreamCancelledError();
      // 2026-07-13 finding (session 7254c3ae): a "superseded" cancellation
      // (a new send for the same session raced ahead of an in-flight turn)
      // previously looked identical to a deliberate Stop click in both the
      // SSE frame and downstream telemetry — real work was silently
      // discarded with no distinguishable trace. classifyAbortReason makes
      // the two cases observable; a supersede also gets a WARN log here
      // since it means a prior turn's real provider calls/file reads were
      // just thrown away.
      const cancelReason = classifyAbortReason(streamAbort.signal.reason);
      if (cancelReason === "superseded") {
        console.warn(`[Jarvis] Stream superseded by a newer turn session=${sessionId} — prior in-flight work discarded`);
      }
      // A client disconnect leaves the turn outcome unknowable to the client:
      // record it as unterminated, never as a successful completion.
      recordMemoryTerminal(clientDisconnected ? "unterminated" : "cancelled", cancelReason);
      if (pendingDirectRoute) {
        const attempt = routePlan.add({
          stage: "agent_loop",
          provider: pendingDirectRoute.provider,
          model: pendingDirectRoute.model,
          choice: pendingDirectRoute.choice,
          outcome: "cancelled",
          answered: false,
          duration_ms: Date.now() - pendingDirectRoute.startedAt,
          error: cancelReason,
        });
        if (attempt) void writer.write(encoder.encode(routeAttemptSseFrame(sessionId, attempt))).catch(() => {});
        pendingDirectRoute = undefined;
      }
      if (session.noteOutcome()) {
        session.noteTerminal();
        await streamWrite(`data: ${JSON.stringify({ type: "cancelled", session_id: sessionId, turn_id: memoryTurnId, reason: cancelReason, route: routePlan.summary() })}\n\n`);
      }
      throw new StreamCancelledError();
    };
    const ownsSessionState = (): boolean => streamLease.isCurrent() && !streamAbort.signal.aborted;
    const stopHeartbeat = SSE_HEARTBEAT_ENABLED
      ? startSseHeartbeat(sessionId, SSE_HEARTBEAT_INTERVAL_MS, streamWrite)
      : () => {};
    // Hoisted so the catch block can include them in error-path recordInference calls.
    // let-in-try is block-scoped and invisible to catch; declare here then reinitialize in the Ollama/OpenRouter path.
    let sessionCostInfo: OpenRouterCostInfo | null = null;
    let lastFallbackRetries = 0;
    let lastFallbackModel: string | undefined;
    let orchestratorAgentRunId: string | undefined;
  let orchestratorRunFinalizer: RunFinalizer | undefined;
    // Track the actual provider the fallback cascade engaged for THIS turn so
    // the per-turn `recordInference` call can attribute the request to the
    // real backend. The cascade can hop from openrouter → opencode_zen →
    // opencode_go (the 2026-06-24 cross-provider fallback) and `cfg.active_backend`
    // alone would mis-bucket every non-openrouter turn as "openrouter".
    let lastProviderUsed: string | undefined;
    // Hoisted to the outer try scope so the catch block's recordInference call
    // can read them — the per-turn `actualModelUsed`/`fetchRes` are declared
    // inside the `while` loop body, which is invisible to a sibling catch.
    let lastActualModelUsed: string | undefined;
    let releaseLocalSlot: (() => void) | undefined;
    try {
      const systemPrompt = options.systemPromptOverride ?? cfg.system_prompt;
      const acquiredLease = await acquireAdmissionForStream({
        acquire: () => orchestrationAdmission.acquire({
          workClass: surface === "cron" ? "background" : "interactive",
          signal: streamAbort.signal,
          deadlineAt: turnBudget.deadlineAt,
          agents: cfg.orchestrator.agents,
          validateAgents: cfg.orchestrator.enabled && cfg.active_backend !== "claude_cli",
        }),
        onDeadline: async () => {
          if (!turnInvalidated() && !continuityLocalTaskRun && sessionMemory.getTaskRun(sessionId) === activeTaskRun) {
            sessionMemory.updateTaskRun(sessionId, {
              status: "paused",
              lastOutcome: "admission_deadline",
            });
          }
          recordMemoryTerminal("failed", "turn_deadline_exceeded");
          await session.error(
            "The turn deadline expired while waiting for orchestration capacity.",
            "turn_deadline_exceeded",
          );
        },
        onCancelled: emitCancelled,
      });
      if (!acquiredLease) return;
      admissionLease = acquiredLease;
      const isLlamaCpp = cfg.active_backend === "llama_cpp";
      const isOllama = cfg.active_backend === "ollama" || isLlamaCpp;
      if (isLlamaCpp || cfg.active_backend === "ollama") {
        releaseLocalSlot = enterLocalSlot();
        console.log(`[local-slot] held t=${Date.now()}`);
      }
      const localTarget = isLlamaCpp
        ? { chatUrl: `${cfg.llama_cpp.base_url.replace(/\/+$/, "")}/chat/completions`, modelName: cfg.llama_cpp.model, tried: [cfg.llama_cpp.base_url], supportsNativeTools: true }
        : isOllama ? await resolveOllamaChatTarget(cfg) : null;
      const ollamaTarget = localTarget;
      const resolvedOpenRouterModel = cfg.active_backend === "openrouter"
        ? await resolveOpenRouterModel(cfg)
        : null;
      const modelLabel = cfg.active_backend === "claude_cli"
        ? `claude-cli:${cfg.ollama.model}`
        : cfg.active_backend === "openrouter"
          ? resolvedOpenRouterModel
          : isLlamaCpp ? cfg.llama_cpp.model : localTarget?.modelName ?? cfg.ollama.model;

      console.log(`[Jarvis] Stream start session=${sessionId} backend=${cfg.active_backend} model=${modelLabel}`);
      await session.init(modelLabel);
      await streamWrite(`data: ${JSON.stringify({
        type: "orchestrator_queue",
        queue_wait_ms: admissionLease.queue_wait_ms,
        work_class: admissionLease.work_class,
        session_id: sessionId,
      })}\n\n`);

      // ── Claude CLI path ──────────────────────────────────────────
      if (cfg.active_backend === "claude_cli") {
        // The external CLI runs its own tools and cannot produce trusted Jarvis
        // runtime read refs, so a turn requiring fresh workspace reads is never
        // reported as fresh.
        memoryRevalidationUntrusted = true;
        const reasoningParser = new ReasoningParser(sessionId);
        // Memory-enabled fresh-turn mode. A consumed snapshot must never ride
        // on `cliSessionMap` resume: deleted/invalidated memory could otherwise
        // survive in the CLI's persisted session. The mode additionally
        // requires the installed executable to accept
        // `--no-session-persistence`; if it cannot, or configured args force
        // resume/continue (including equals forms), report unavailable and run
        // ordinary CLI inference WITHOUT a memory appendix or an unknown flag.
        const memoryCliRequested = activeTurnMemory !== null;
        const cliArgsForceResume = configuredCliForcesResume(cfg.claude_cli.args);
        const cliSupportsNoPersistence = memoryCliRequested && !cliArgsForceResume
          ? await claudeCliSupportsNoSessionPersistence(cfg.claude_cli.path)
          : false;
        const memoryCliSupported = memoryCliRequested && !cliArgsForceResume && cliSupportsNoPersistence;
        if (memoryCliRequested && !memoryCliSupported) {
          const reason = cliArgsForceResume ? "cli_mode_unsupported" : "cli_capability_unavailable";
          console.warn(`[Jarvis] Memory-enabled Claude CLI mode unavailable (${reason}) session=${sessionId} — running ordinary CLI inference without recall`);
          await emitMemoryStatusFrame("unavailable", null, reason);
          // Truthful private receipt: record unavailability/empty application
          // rather than leaving recall_status at `ready` while only the wire
          // frame says unavailable.
          observeTurnMemoryObservation({ stage: "claude_cli", selected_ids: [], status: "unavailable" });
        }
        const resumedSessionId = memoryCliSupported ? undefined : cliSessionMap.get(sessionId);
        const historyForCli = !resumedSessionId
          ? compactTurnHistoryForCli(
              turnHistory,
              process.platform === "win32" ? 16_000 : 200_000,
            )
          : [];
        const historyPrompt = historyForCli.length > 0
          ? `${historyForCli.map(m => {
              if (m.role === "tool") {
                return `tool response:\n${m.content}`;
              }
              return `${m.role}: ${m.content}`;
            }).join("\n\n")}\n\n`
          : "";
        const basePromptBody = `${historyPrompt}user: ${message}`;
        let promptBody = basePromptBody;
        let cliMemoryApplied: AppliedTurnMemory | null = null;
        if (memoryCliSupported && activeTurnMemory) {
          // Budget against the actual CLI request: bounded history + user
          // prompt + the appended system prompt, plus an explicit conservative
          // reserve for unknown CLI stock/MCP tool-schema and output overhead.
          const cliBaseMessages: Array<{ role: string; content: string }> = [
            ...(systemPrompt ? [{ role: "system", content: systemPrompt }] : []),
            { role: "user", content: basePromptBody },
          ];
          cliMemoryApplied = fitTurnMemory(
            untrustedEligibleEnvelope ?? activeTurnMemory.envelope,
            cliBaseMessages,
            resolveTurnMemoryInputBudget({
              contextWindowTokens: null,
              // Reserve the configured positive output budget; the utility
              // falls back to its default only when none is configured.
              outputReserveTokens: cfg.max_tokens,
              additionalReserveTokens: TURN_MEMORY_CLI_OVERHEAD_RESERVE_TOKENS,
            }),
          );
          if (cliMemoryApplied.block) {
            promptBody = `${basePromptBody}\n\n${cliMemoryApplied.block}`;
          }
        }

        // Build CLI args: system prompt via --append-system-prompt, model, prompt as positional
        const cliArgs = buildClaudeCliChatArgs(
          [...(cfg.claude_cli.args || ["--print", "--verbose", "--output-format", "stream-json"])],
          {
            authMode: cfg.claude_cli.auth_mode,
            claudeModel: cfg.claude_cli.model,
            proxyModel: cfg.ollama?.model || "qwen3:8b",
          },
        );
        if (memoryCliSupported) {
          // No persistence: this fresh turn carries bounded native history and
          // the ephemeral snapshot, and must not become a resumable session.
          cliArgs.push("--no-session-persistence");
        }
        if (systemPrompt) {
          cliArgs.push("--append-system-prompt", systemPrompt);
        }
        let cliMemoryObserved = false;
        const observeCliMemoryOnDispatch = (): void => {
          if (cliMemoryObserved || !cliMemoryApplied) return;
          cliMemoryObserved = true;
          observeTurnMemoryApplied("claude_cli", cliMemoryApplied);
        };

        for await (const evt of streamClaudeCli(cfg, {
          prompt: promptBody,
          session_id: resumedSessionId,
          cwd: cfg.claude_cli.cwd,
          cliArgs,
        }, streamAbort.signal)) {
          if (streamAbort.signal.aborted) {
            await emitCancelled();
          }
          // Any real CLI event (not the pre-spawn `init`, not a spawn `error`)
          // proves a request was actually dispatched with the fitted snapshot.
          if (evt.type !== "init" && evt.type !== "error") {
            observeCliMemoryOnDispatch();
          }
          if (evt.type === "stream_event" && evt.delta?.text) {
            const text: string = evt.delta.text;
            for (const re of reasoningParser.processChunk(text)) {
              const visibleText = visibleTextFromReasoningEvent(re);
              if (!visibleText) continue;
              if (re.type === "reasoning_step") {
                if (cfg.reasoning.enabled) {
                  await writer.write(encoder.encode(`data: ${JSON.stringify({ type: "reasoning_step", step: re.step, session_id: sessionId })}\n\n`));
                }
              } else if (re.type === "reasoning_chunk") {
                if (cfg.reasoning.enabled) {
                  await writer.write(encoder.encode(`data: ${JSON.stringify({ type: "reasoning_chunk", text: visibleText, session_id: sessionId })}\n\n`));
                }
              } else {
                await writer.write(encoder.encode(`data: ${JSON.stringify({ type: "stream_event", delta: { text: visibleText }, session_id: sessionId })}\n\n`));
              }
            }
          } else if (evt.type === "tool_use") {
            await writer.write(encoder.encode(`data: ${JSON.stringify({
              type: "tool_use",
              id: evt.tool_use_id,
              name: evt.tool_name,
              input: evt.tool_input,
              session_id: sessionId,
            })}\n\n`));
          } else if (evt.type === "tool_result") {
            // The UI matches a result to its tool card by `call_id`; name the
            // same call the CLI opened (both id and call_id are the tool use id).
            const toolResultFrame = buildCliToolResultFrame({
              toolUseId: evt.tool_use_id,
              output: evt.tool_output,
              isError: evt.is_error,
              sessionId,
            });
            await writer.write(encoder.encode(`data: ${JSON.stringify(toolResultFrame)}\n\n`));
          } else if (evt.type === "message_stop") {
            // Transport terminator only. An assistant `message_stop` is NOT
            // the authoritative whole-turn result and must never latch the
            // turn as completed before a later error/partial/cancel.
            session.noteTerminal();
            await streamWrite(`data: ${JSON.stringify({ type: "message_stop", session_id: sessionId, turn_id: memoryTurnId })}\n\n`);
          } else if (evt.type === "error") {
            if (resumedSessionId) {
              cliSessionMap.delete(sessionId);
            }
            // A delivered `result` frame is the authoritative turn outcome, so a
            // signal kill during teardown must not rewrite it. The frame's
            // subtype is the only code-like field the decoder emits.
            const errorAction = claudeCliPostResultErrorAction(memoryTerminalRecorded, {
              code: evt.subtype ?? null,
            });
            if (errorAction.warn) {
              console.warn(
                `[Jarvis] Claude CLI error after the authoritative turn outcome was recorded - stored outcome kept session=${sessionId} code=${errorAction.code}`,
              );
            }
            if (errorAction.statusWrite) {
              recordMemoryTerminal(errorAction.statusWrite, "claude_cli_error");
            }
            if (errorAction.forward && session.noteOutcome()) {
              await writer.write(encoder.encode(`data: ${JSON.stringify({ ...evt, session_id: sessionId, turn_id: memoryTurnId })}\n\n`));
            }
          } else if (evt.type === "result") {
            // The CLI `result` record is the authoritative turn outcome.
            const cliResultIsError = evt.is_error === true
              || (typeof evt.subtype === "string" && evt.subtype.startsWith("error"));
            const cliResultIsPartial = !cliResultIsError
              && typeof evt.subtype === "string"
              && /partial|interrupt|length|max_turns|max_tokens/i.test(evt.subtype);
            recordMemoryTerminal(
              cliResultIsError ? "failed" : cliResultIsPartial ? "partial" : "completed",
              cliResultIsError ? (evt.subtype ?? "claude_cli_result_error") : null,
            );
            if (evt.session_id && !memoryCliSupported) {
              cliSessionMap.set(sessionId, evt.session_id);
            }
            if (reasoningParser) {
              for (const re of reasoningParser.flush()) {
                const visibleText = visibleTextFromReasoningEvent(re);
                if (!visibleText) continue;
                if (re.type === "reasoning_step") {
                  await writer.write(encoder.encode(`data: ${JSON.stringify({ type: "reasoning_step", step: re.step, session_id: sessionId })}\n\n`));
                } else if (re.type === "reasoning_chunk") {
                  await writer.write(encoder.encode(`data: ${JSON.stringify({ type: "reasoning_chunk", text: visibleText, session_id: sessionId })}\n\n`));
                } else {
                  await writer.write(encoder.encode(`data: ${JSON.stringify({ type: "stream_event", delta: { text: visibleText }, session_id: sessionId })}\n\n`));
                }
              }
              const trace = reasoningParser.finalize();
              await writer.write(encoder.encode(`data: ${JSON.stringify({ type: "reasoning_complete", trace, session_id: sessionId })}\n\n`));
            }
            if (session.noteOutcome()) {
              await writer.write(encoder.encode(`data: ${JSON.stringify({ ...evt, session_id: sessionId, turn_id: memoryTurnId })}\n\n`));
            }
          }
        }
        return;
      }

      // ── Build canonical tool runtime for this request ───────────
      const { runtime, ctx } = buildChatRuntime(
        cfg,
        activeWorkspacePath,
        streamAbort.signal,
        surface === "cron" ? "cron" : "chat",
        () => Date.now() + turnBudget.remainingMs(),
      );
      // Patch the execution context with the active session ID so
      // interactive tools (ask_user_question) can scope state per-session.
      ctx.session_id = sessionId;
      ctx.session_grants = activeTaskRun.sessionGrants ?? [];
      // Trusted canonical Tool runtime observation for this turn only, and
      // only when a validated snapshot was consumed. Hashes the raw result
      // before any caller context truncation.
      if (activeTurnMemory) {
        ctx.onToolResult = (call, result) => observeTurnMemoryToolEvidence(call, result, ctx);
      }
      if (cfg.orchestrator.enabled) {
        ctx.onToolTrace = createToolTraceObserver(sessionId, async (frame) => {
          await streamWrite(`data: ${JSON.stringify(frame)}\n\n`);
        });
      }
      const envSelectorFlag = (name: string, fallback: boolean): boolean => {
        const value = process.env[name];
        if (value === "1") return true;
        if (value === "0") return false;
        return fallback;
      };
      const quickFixes = envSelectorFlag("JARVIS_QUICK_FIXES", false);
      const stageEngineFlag = envSelectorFlag("JARVIS_STAGE_ENGINE", false);
      const qualityCore = envSelectorFlag("JARVIS_QUALITY_CORE", false);
      const frontStages = envSelectorFlag("JARVIS_FRONT_STAGES", false);
      const frontExamples = envSelectorFlag("JARVIS_FRONT_EXAMPLES", false);
      const reviewVerdicts = envSelectorFlag("JARVIS_REVIEW_VERDICTS", false);
      // Sessions handles these SSE frames directly (the Native fallback relays
      // them). Register first so a fast decision cannot outrun the registry.
      let sessionApprovalClock: ReturnType<typeof createSessionApprovalClock> | undefined;
      if (ctx.interactive && options.canRequestApproval) {
        if (quickFixes || stageEngineFlag) {
          sessionApprovalClock = createSessionApprovalClock();
          installTurnApprovalMemo(ctx, sessionApprovalClock.wrap(async (req) => {
            const resumeDeadline = turnBudget.pauseForApproval();
            try {
              const ask = (callId: string) => {
                const decision = approvalRegistry.requestWithReason({
                  call_id: callId,
                  tool_name: req.name,
                  arguments: req.arguments,
                  policy_source: req.policy_source,
                  session_id: sessionId,
                  surface: "chat",
                  signal: streamAbort.signal,
                });
                const sent = writer.write(
                  encoder.encode(
                    `data: ${JSON.stringify({
                      type: "tool_approval_request",
                      call_id: callId,
                      name: req.name,
                      arguments: req.arguments,
                      policy_source: req.policy_source,
                      session_id: sessionId,
                    })}\n\n`,
                  ),
                );
                return Promise.all([decision, sent]);
              };
              const [first] = await ask(req.call_id);
              // An abort is cancellation, not a rejection: the stream's abort
              // signal ends the turn, so just report the denial.
              if (first.reason === "aborted") return false;
              if (first.reason !== "timeout") return first.approved;
              // A timed-out approval gets exactly one re-ask under a fresh id.
              const [retry] = await ask(`${req.call_id}:retry`);
              return retry.approved;
            } finally {
              resumeDeadline();
            }
          }));
        } else {
          installTurnApprovalMemo(ctx, async (req) => {
            const resumeDeadline = turnBudget.pauseForApproval();
            try {
              const decision = approvalRegistry.request({
                call_id: req.call_id,
                tool_name: req.name,
                arguments: req.arguments,
                policy_source: req.policy_source,
                session_id: sessionId,
                surface: "chat",
                signal: streamAbort.signal,
              });
              const sent = writer.write(
                encoder.encode(
                  `data: ${JSON.stringify({
                    type: "tool_approval_request",
                    call_id: req.call_id,
                    name: req.name,
                    arguments: req.arguments,
                    policy_source: req.policy_source,
                    session_id: sessionId,
                  })}\n\n`,
                ),
              );
              const [approved] = await Promise.all([decision, sent]);
              return approved;
            } finally {
              resumeDeadline();
            }
          });
        }
      }

      // ── Local harness selector ───────────────────────────────────
      // A llama.cpp work turn lets the model pick a harness. Questions on
      // that same gate skip the role pipeline and use the direct loop below.
      // The route is recorded before any model call so a failed generation
      // still says which path was chosen and why.
      let selectorDirect = false;
      const selectorEligible = cfg.orchestrator?.enabled === true
        && cfg.active_backend === "llama_cpp"
        && !cloudHelpersAllowed(cfg)
        && Boolean(activeWorkspacePath);
      const decision = decideWorkspaceRoute({
        message,
        eligible: selectorEligible,
        explicitMode: cfg.orchestrator?.enabled === true ? "orchestrated" : "direct",
        workspace: activeWorkspacePath ?? "",
        unfinished: activeWorkspacePath ? recoverUnfinishedWork(sessionId, activeWorkspacePath) : undefined,
        readOnlyPermission: cfg.tools?.enabled === false,
      });
      const recorded = recordDispatchRoute({
        sessionId,
        workspace: activeWorkspacePath ?? "",
        decision,
      });
      await streamWrite(`data: ${JSON.stringify({
        type: "route_decision",
        route: decision.route,
        reason: decision.reason,
        read_only: decision.readOnly,
        work_id: recorded.workId,
        session_id: sessionId,
      })}\n\n`);
      if (selectorEligible && decision.route === "direct") {
        selectorDirect = true;
      } else if (selectorEligible && activeWorkspacePath) {
        extendForLocalInference(turnBudget, cfg.active_backend);
        // Empty-project delivery on the local 35B model needs both a code-sized
        // generation and independent verification after prompt processing.
        if (!decision.readOnly && isArtifactRequest(decision.objective ?? message) && turnBudget.turn_ms < 600_000) {
          turnBudget.extendForLocalModelWarmup("executor", 600_000 - turnBudget.turn_ms);
        }
        const execution = serverHarnessExecution();
        const resumeObjective = decision.reason === "resume_unfinished" ? decision.objective : null;
        const transcript = createSelectorTranscript({
          sessionId, model: cfg.llama_cpp.model, startedAt: turnBudget.startedAt,
          write: async (frame) => { await streamWrite("data: " + JSON.stringify(frame) + "\n\n"); },
        });
        await transcript.start();
        const resumeLedger = resumeObjective && recorded.workId
          ? await resolveResumeLedger({
            workId: recorded.workId,
            sessionId,
            objective: resumeObjective,
            workspace: activeWorkspacePath,
            onProgress: transcript.progress,
          })
          : undefined;
        const workSessionLimits = resolveWorkSessionLimits(cfg);
        const selectorWorkId = recorded.workId ?? `${sessionId}:${turnBudget.startedAt}`;
        const initialLedger = resumeLedger ?? createLedger({
          workId: selectorWorkId,
          sessionId,
          objective: decision.objective ?? message,
          workspace: activeWorkspacePath,
        });
        const engine = resumeLedger ? (resumeLedger.engine ?? "selector") : (stageEngineFlag ? "stage" : "selector");
        const sessionLedger = { ...initialLedger, engine };
        const saveWorkLedger = (ledger: Parameters<typeof saveLedger>[0]): void => {
          if (!recorded.workId) return;
          try {
            saveLedger(ledger);
          } catch (error) {
            void reportLedgerPersistenceFailure("save", ledger.workId, error, transcript.progress).catch(() => {});
          }
        };
        let completionGate: { ok: true } | { ok: false; refusal: string } | undefined;
        const codeMode = envSelectorFlag("JARVIS_CODE_MODE", cfg.tools.code_mode === "on");
        let segmentStartHash = "";
        const selected = await runWorkSession({
          ledger: sessionLedger,
          engine,
          ...(engine === "stage" ? { stageProgress: async (before, after) => {
            const end = await workspaceContentHash(activeWorkspacePath);
            return segmentNewlyPassing(before, after, { start: segmentStartHash || end, end });
          } } : {}),
          resumed: Boolean(resumeObjective && recorded.workId),
          limits: workSessionLimits,
          signal: streamAbort.signal,
          superseded: () => classifyAbortReason(streamAbort.signal.reason) === "superseded",
          saveLedger: saveWorkLedger,
          onFrame: transcript.workSegment,
          ...(quickFixes || engine === "stage" ? { approvalWaitMs: () => sessionApprovalClock?.waitedMs() ?? 0 } : {}),
          runSegment: async ({ ledger, segment, deadlineAt, signal, allowAnswer, cardBudget, sessionDeadlineAt }) => {
            if (engine === "stage") segmentStartHash = await workspaceContentHash(activeWorkspacePath);
            const segmentStartedAt = Date.now();
            const segmentBudget = createTurnBudget(
              effectiveRequirement,
              effectiveDeepTaskIntent || effectiveForcedDeepRead || effectiveWriteTaskIntent ? "high" : "medium",
              segmentStartedAt,
              { forcedDeepRead: effectiveForcedDeepRead, deepTask: effectiveDeepTaskIntent || effectiveWriteTaskIntent },
            );
            extendForLocalInference(segmentBudget, cfg.active_backend);
            capWorkSegmentBudget(segmentBudget, deadlineAt);
            if (!decision.readOnly && isArtifactRequest(decision.objective ?? message) && segmentBudget.turn_ms < 600_000) {
              extendWorkSegmentBudget(segmentBudget, "executor", 600_000 - segmentBudget.turn_ms, deadlineAt);
            }
            let lastChangedAt = 0;
            let browserRepairExtensionGranted = false;
            const segmentApproval = createWorkSegmentApproval(segmentBudget, deadlineAt);
            completionGate = undefined;
            if (engine === "stage" && !ledger.grant && segment === 1 && !resumeObjective) {
              const commands = await detectContractCommands(activeWorkspacePath);
              const request = { ...grantRequest(activeWorkspacePath, commands), call_id: `session-grant:${recorded.workId ?? selectorWorkId}` };
              const ask = async (req: typeof request) => {
                if (!ctx.requestApproval) return { approved: false, reason: "aborted" } as const;
                const approved = await ctx.requestApproval(req);
                return { approved, reason: "user" } as const;
              };
              const grantApproval = createGrantedApproval({ workspace: activeWorkspacePath, grant: () => ledger.grant ?? null, ask });
              const approved = await grantApproval(request);
              ledger = { ...ledger, grant: approved ? { workspace: activeWorkspacePath, edits: true, commandIds: commands.map(({ id }) => id), grantedAt: new Date().toISOString() } : null };
              saveWorkLedger(ledger);
            }
            const stageApproval = engine === "stage" ? createGrantedApproval({
              workspace: activeWorkspacePath,
              grant: () => ledger.grant ?? null,
              ask: async (req) => {
                if (!ctx.requestApproval) return { approved: false, reason: "aborted" };
                const approved = await ctx.requestApproval(req);
                return { approved, reason: "user" };
              },
            }) : undefined;
            const result = await runChatHarnessSelector({
              workspace: activeWorkspacePath,
              ...(codeMode && !decision.readOnly ? { helpers: openHelperLibrary(activeWorkspacePath) } : {}),
              message: resumeObjective ?? message,
              allowAnswer,
              cardBudget,
              sessionDeadlineAt,
              ...(resumeObjective ? { resumeNote: message } : {}),
              ledger,
              ...(decision.readOnly ? { readOnly: true } : {}),
              ...(recorded.workId ? { handoff: {
                workId: recorded.workId,
                objective: decision.objective ?? message,
                model: cfg.llama_cpp.model,
                startedAt: new Date(turnBudget.startedAt).toISOString(),
                deferLedgerSave: true,
              } } : {}),
              baseUrl: cfg.llama_cpp.base_url,
              model: cfg.llama_cpp.model,
              signal,
              deadlineAt: segmentBudget.deadlineAt,
              liveDeadlineAt: segmentApproval.liveDeadlineAt,
              finalizationReserveMs: segmentBudget.finalization_reserve_ms,
              sessionId,
              turnId: `${sessionId}:${turnBudget.startedAt}:segment-${segment}`,
              flags: {
                checkpoints: envSelectorFlag("JARVIS_SELECTOR_CHECKPOINTS", true),
                stableCache: envSelectorFlag("JARVIS_SELECTOR_STABLE_CACHE", true),
                readBundle: envSelectorFlag("JARVIS_SELECTOR_READ_BUNDLE", true),
                fusedFirstAction: envSelectorFlag("JARVIS_SELECTOR_FUSED_ACTION", false),
                continueConversation: envSelectorFlag("JARVIS_MAKER_CONTINUE_CONVERSATION", false),
                codeMode,
                quickFixes,
                midWorkChecks: envSelectorFlag("JARVIS_MIDWORK_CHECKS", false),
                stageEngine: engine === "stage",
                qualityCore,
                frontStages,
                frontExamples,
                reviewVerdicts,
              },
              sensors: execution.sensors,
              runMaker: execution.runMaker,
              ...(stageApproval ? { requestApproval: wrapStageApproval(segmentApproval, stageApproval) } : ctx.requestApproval ? { requestApproval: segmentApproval.wrapApproval(ctx.requestApproval) } : {}),
              onProgress: transcript.progress,
              onModelOutput: transcript.modelOutput,
              onCheck: transcript.check,
              onArtifact: transcript.artifact,
              onBrowserRepairRequested: (receipt) => {
                if (browserRepairExtensionGranted || decision.readOnly ||
                  receipt.verifierId !== "browser_interaction" || receipt.outcome !== "fail" ||
                  !receipt.requirementIds.includes("R-interaction")) return;
                browserRepairExtensionGranted = true;
                const repairCap = Math.min(LOCAL_BROWSER_REPAIR_TURN_CAP_MS, workSessionLimits.segmentMs);
                const remainingRepairWindow = Math.max(0, repairCap - segmentBudget.turn_ms);
                extendWorkSegmentBudget(segmentBudget, "executor", Math.min(LOCAL_BROWSER_REPAIR_WINDOW_MS, remainingRepairWindow), deadlineAt);
              },
              onActivity: async (event) => {
                // Productive progress earns extra time within this segment's hard wall.
                if (event.type === "tool_result" && event.ok && event.changed) lastChangedAt = Date.now();
                const productive = (event.type === "progress" && Date.now() - lastChangedAt < 120_000) || (event.type === "progress" && event.phase === "generating" && (event.output_chars ?? 0) >= 2048)
                  || (event.type === "tool_result" && event.ok && event.changed);
                if (!decision.readOnly && productive && segmentBudget.remainingMs() < 90_000 && segmentBudget.turn_ms < workSessionLimits.segmentMs) {
                  extendWorkSegmentBudget(segmentBudget, "executor", Math.min(90_000, workSessionLimits.segmentMs - segmentBudget.turn_ms), deadlineAt);
                }
                await transcript.activity(event);
              },
              onSelectorUsage: transcript.selectorUsage,
            });
            completionGate = result.completionGate;
            return { result, ledger: result.ledger ?? ledger };
          },
          review: ({ card, gate, segment, deadlineAt, signal }) => requestSegmentReview({
            url: choiceUrl(cfg.llama_cpp.base_url),
            model: cfg.llama_cpp.model,
            card,
            gate,
            signal,
            deadlineAt,
            session_id: sessionId,
            run_id: `${sessionId}:${turnBudget.startedAt}:segment-review:${segment}`,
            onUsage: transcript.selectorUsage,
          }),
          gate: async () => {
            try {
              return completionGate ?? { ok: false, refusal: "Completion could not be checked: the selector did not produce a completion decision." };
            } catch (error) {
              const detail = error instanceof Error ? error.message : String(error);
              return { ok: false, refusal: `Completion could not be checked: ${detail}` };
            }
          },
        }).finally(transcript.finish);
        if (selected.kind === "direct") selectorDirect = true;
        else {
          if (selected.code === "gate_passed") recordMemoryTerminal("completed");
          else recordMemoryTerminal("partial", selected.code);
          await session.finish(selected.text, {
            subtype: selected.subtype,
            isError: false,
            ...(selected.code === "gate_passed" ? {} : { code: selected.code, reason: selected.code }),
          });
          return;
        }
      }

      // ── Orchestrator path (PAMO-SET Phase 2) ─────────────────────
      if (cfg.orchestrator?.enabled && !selectorDirect) {
        // Task 3.3: fail-fast memo. If this request is a near-identical retry
        // of a request that just failed for lack of evidence/progress (and
        // carries nothing new — no concrete file, no 'force deep read'),
        // reply instantly with the prior failure reason instead of spending
        // a full pipeline run (~50s on the free-tier pool) rediscovering it.
        const previousOutcome = repetitionStore.lastOutcome(sessionId);
        if (previousOutcome && shouldShortCircuitRepeat(previousOutcome, message)) {
          console.warn(`[Jarvis Orchestrator] short-circuiting near-identical retry session=${sessionId} prior_code=${previousOutcome.errorCode}`);
          recordMemoryTerminal("partial", "retry_short_circuited");
          await session.finish(
            "This is essentially the same request that just failed " +
            `(${previousOutcome.errorCode === "no_progress_repetition" ? "no new evidence was gathered" : "not enough workspace evidence could be gathered"}), ` +
            "so re-running it would produce the same result. " +
            "Name a specific file or directory to start from, or say 'force deep read' to retry with extended budgets.",
            { subtype: "partial", code: "retry_short_circuited" },
          );
          return;
        }
        console.log(`[Jarvis Orchestrator] Starting session=${sessionId}`);
        // Refresh all three provider catalogs before constructing the pool.
        // This runs inside the already-open SSE stream (so the UI heartbeat is
        // alive), is cached for five minutes, and makes catalog membership the
        // source of truth for retired/new free models and the current Go plan.
        try {
          const liveCatalog = await discoverLiveOrchestratorAgents(cfg);
          cfg.orchestrator.agents = liveCatalog.agents;
          const catalogSummary = Object.entries(liveCatalog.catalogs)
            .map(([provider, state]) => `${provider}=${state.status}:${state.eligible_count}/${state.model_count}`)
            .join(", ");
          console.log(`[Jarvis Orchestrator] Live model catalogs: ${catalogSummary}`);
        } catch (error) {
          console.warn(`[Jarvis Orchestrator] Live catalog enrichment failed; retaining configured pool: ${error instanceof Error ? error.message : String(error)}`);
        }
        conductorLearning.setConfig(cfg.orchestrator.conductor_learning);
        const pruned = persistentConductor.pruneExpiredDiskSessions();
        if (pruned > 0) {
          console.log(`[Jarvis Orchestrator] Pruned ${pruned} expired conductor session file(s)`);
        }
        // AgentPool applies learned + cron feedback exactly once at selection.
        const agentPool = new AgentPool(await routableAgentsWithProviderHealth(cfg));
        const poolCoverage = agentPool.coverage();
        console.log(`[Jarvis Orchestrator] Agent pool coverage: ${formatPoolDiversity(poolCoverage)}${poolCoverage.stage_gaps.length > 0 ? `; gaps=${poolCoverage.stage_gaps.join(",")}` : ""}`);

        // Setup context message using turn history if present. Uses the
        // effective user text so a resume executes the accepted goal and a
        // replace uses the accepted objective, never the literal directive.
        let contextMessage = effectiveUserMessage;
        if (turnHistory.length > 0) {
          const historyBudget = HISTORY_BUDGET_TOKENS[effectiveRequirement];
          const historyBlock = buildBoundedHistoryBlock(turnHistory, historyBudget, 800);
          contextMessage = historyBlock
            ? `Conversation History:\n${historyBlock}\n\nLatest User Request: ${effectiveUserMessage}`
            : effectiveUserMessage;
        }
        // Continuation self-sufficiency (2026-07-16 evening): a bare
        // "continue" reached the executor/synthesizer as the literal word
        // whenever the client sent no history, and the stages concluded
        // "there's no active task". The task-run contract already knows the
        // objective server-side — inject it so continuation turns never
        // depend on client-supplied history (which may also be truncated
        // past the original request by the history budget).
        if (
          !turnInvalidated() &&
          activeTaskRun.reconstruction !== "reconstruction_required" &&
          activeTaskRun.turnCount > 1 &&
          activeTaskRun.objective &&
          activeTaskRun.objective.trim() !== effectiveUserMessage.trim()
        ) {
          const priorOutcome = priorTaskRun?.lastOutcome
            ? ` Last turn outcome: ${priorTaskRun.lastOutcome}.`
            : "";
          contextMessage =
            `[In-progress task, turn ${activeTaskRun.turnCount}] Objective: ` +
            `${activeTaskRun.objective.slice(0, 600)}${priorOutcome}\n\n${contextMessage}`;
        }

        let orchestratorTaskType = "general";

        // Custom CallModelFn for pipeline execution. `callModelAttempt` performs a
        // single model call; the `callModel` wrapper below adds a bounded
        // empty-completion retry that ADVANCES the provider cascade (the
        // synthesizer must never silently return nothing).
        // Track the actual model + provider used by the last `callModelAttempt`
        // invocation so the orchestrator's `recordInference` error/empty paths
        // (lines 1734/1754) can attribute the turn to the real provider, not
        // the user's selected `cfg.active_backend`. The pool routes through
        // opencode_zen/opencode_go for planner/executor/synthesizer defaults,
        // and those paths are otherwise invisible to `/health/inference`.
        let orchLastModel: string | undefined;
        let orchLastProvider: string | undefined;
        let orchLastFirstTokenMs: number | undefined;
        let orchLastScorecardAttempt: ScorecardAttempt | undefined;
        let orchFallbackRetryCount = 0;
        let orchFallbackEvents = 0;
        let orchLastFallbackReason: string | undefined;
        let orchLastFallbackModel: string | undefined;
        // Who actually answered this turn, and every attempt that led there.
        const callModelAttempt = async (
          messages: any[],
          callOptions?: any,
          excludeModels?: Set<string>,
          forcedTarget?: StageTarget,
          forcedAttemptIndex = 0,
          forcedFallbackReason?: string,
        ) => {
          ensureTurnBudget(callOptions?.stageLabel ?? "orchestrator_model_attempt");
          const stageAttemptStart = Date.now();
          let attemptModel: string | undefined;
          let attemptProvider: string | undefined;
          let attemptOutcome: import("./inference-metrics").InferenceAttemptOutcome = "http_error";
          let attemptFirstTokenMs: number | undefined;
          let attemptFallbackRetries = excludeModels?.size ?? 0;
          let attemptFallbackDepth = 0;
          let attemptFallbackReason: string | undefined = forcedFallbackReason;
          // Route plan: the selected backend unless the pool or cascade picks,
          // and "fallback" once an earlier candidate for this stage was excluded.
          let attemptRouteChoice: RouteChoice = forcedTarget
            ? (forcedAttemptIndex > 0 ? "fallback" : "configured")
            : excludeModels && excludeModels.size > 0 ? "fallback" : "configured";
          let attemptInitialModel: string | undefined;
          /** F2/F3: stage/turn budget exhaustion is not model failure. */
          let runtimeStarvation = false;
          /** Kept so the settlement below can name why the attempt stopped. */
          let attemptError: unknown;
          /**
           * One settlement for the whole attempt. Set on the success path (where
           * an abort that turned the final `reader.read()` into a clean `done`
           * can never be seen again by the loop's own guard) and read by the
           * `finally`, so the fallback cascade, the scorecard, the telemetry,
           * and the self-tuning attribution can never disagree about it.
           */
          let attemptSettlement: StageSettlementDecision | null = null;
          const attemptStage = callOptions?.stageLabel as string | undefined;
          const forcedBufferedActivity: string[] = [];
          try {
          const activeBackendIsOllama = cfg.active_backend === "ollama";
          const activeBackendIsLlamaCpp = cfg.active_backend === "llama_cpp";

          // Resolve model from agent pool when a stage label is provided.
          // Each orchestrator stage gets its designated model directly,
          // bypassing the generic cfg.openrouter.model default.
          // When cascadeTier is "cheap" the cascade's first (fastest/cheapest) agent
          // is used; when "strong" the last (highest-capability) is used. Without a
          // tier the pool's default_for agent for the stage is used (pickFor).
          // opencode_zen agents are routed through the same OpenRouter API endpoint
          // as native openrouter agents — same base_url and api_key apply.
          let poolModel: string | null = null;
          // Provider of the pool-selected agent. Drives endpoint + key routing
          // for the primary request (the fallback cascade routes per-attempt).
          let poolProvider: "openrouter" | "opencode_zen" | "opencode_go" | "vllm" | "ollama" | null = null;
          let poolResolvedAgent: import("./orchestration/agent-pool").OrchestratorAgent | undefined;
          const stageLabel = callOptions?.stageLabel as string | undefined;
          const cascadeTier = callOptions?.cascadeTier as "cheap" | "strong" | undefined;
          const modelComplexity = callOptions?.complexity
            ?? activeTaskRun.estimatedComplexity
            ?? "medium";
          // M5: remaining stage budget for latency-aware refuse. Prefer the
          // stage window; fall back to turn remaining when the stage has no
          // configured budget (e.g. synthesizer).
          const remainingStageMsForPick = stageLabel
            ? turnBudget.stageRemainingMs(stageLabel, Date.now())
            : undefined;
          // M1b: availability-gated local-first for planner/reviewer. Health is
          // cached (10s) so this is not a per-stage cold probe. Conductor
          // primary+fallback are preferred when present; pickFor falls back to
          // the portable qwen pair when localModels is omitted.
          let ollamaAvailableForPick = false;
          let localModelsForPick: string[] | undefined;
          if (!forcedTarget && stageLabel && preferLocalForStage(stageLabel)) {
            try {
              const health = await checkOllamaHealth(cfg.ollama);
              ollamaAvailableForPick = health.running;
              if (ollamaAvailableForPick) {
                const preferred = [
                  cfg.orchestrator?.conductor?.model,
                  cfg.orchestrator?.conductor?.fallback_model,
                ].filter((m): m is string => typeof m === "string" && m.trim().length > 0);
                if (preferred.length > 0 && health.models.length > 0) {
                  const installed = preferred.filter((m) =>
                    health.models.some((name) =>
                      name === m || name.startsWith((m.split(":")[0] ?? m) + ":") || name === (m.split(":")[0] ?? m),
                    ),
                  );
                  localModelsForPick = installed.length > 0 ? installed : preferred;
                } else if (preferred.length > 0) {
                  localModelsForPick = preferred;
                }
              }
            } catch {
              ollamaAvailableForPick = false;
            }
          }
          const modelSelection = {
            complexity: modelComplexity as "low" | "medium" | "high",
            preferStrong: callOptions?.preferStrongModel === true,
            remainingStageMs: remainingStageMsForPick,
            ollamaAvailable: ollamaAvailableForPick,
            localModels: localModelsForPick,
          };
          // F2: one exclusion union for both pool selection and the fallback
          // cascade. A cooldown that reaches only the pool is not a cooldown.
          const stageExclusions = stageLabel
            ? combinedStageExclusions(
              stageHealth,
              stageLabel,
              excludeModels,
              excludedModelKeys(),
              modelScorecard.unfitKeys(stageLabel),
            )
            : new Set<string>(excludeModels ?? []);
          if (!forcedTarget && stageLabel && cfg.orchestrator?.enabled) {
            try {
              // Trial counts come from the in-process scorecard, which is
              // seeded from model_attributions — so a model that already has
              // production history is graded immediately rather than
              // re-trialled on every restart.
              // M5: same scorecard supplies reliability/latency stats for
              // budget-aware refuse + success/latency ranking within tier.
              const pool = new AgentPool(await routableAgentsWithProviderHealth(cfg))
                .withTrialSampleCounts((agent, trialStage) =>
                  modelScorecard.sampleCount(trialStage, `${agent.provider}:${agent.model_id}`))
                .withReliabilityStats((agent, relStage) =>
                  modelScorecard.reliabilityEntry(relStage, `${agent.provider}:${agent.model_id}`));
              let agent: import("./orchestration/agent-pool").OrchestratorAgent | undefined;
              // Honor the empty-completion cascade-advance exclude set: a model
              // that just returned an empty 200 (or hit a 2-strike rate limit)
              // should never be re-selected by the pool — it would just repeat
              // the failure. The exclude set is built by the `callModel`
              // wrapper above when a user-visible stage returns no content.
              //
              // Also union in the cross-turn hard-failure memory (see
              // model-failure-memory.ts): a model that hard-failed (e.g. HTTP
              // 400) twice in a prior turn's cascade must not be re-picked as
              // THIS turn's pool default either — that was the live incident
              // (north-mini-code-free 400s every single turn because nothing
              // remembered the previous failure). Build a fresh union set so
              // the caller's `excludeModels` is never mutated.
              const poolExcludeModels = stageExclusions;
              if (cascadeTier) {
                const chain = pool.cascadeChain(stageLabel, orchestratorTaskType, poolExcludeModels);
                agent = cascadeTier === "cheap" ? chain[0] : chain[chain.length - 1];
              } else {
                agent = pool.pickFor(stageLabel, orchestratorTaskType, poolExcludeModels, modelSelection);
              }
              if (agent && (agent.provider === "ollama" || isHttpProviderId(agent.provider))) {
                poolModel = agent.model_id;
                poolProvider = agent.provider;
                poolResolvedAgent = agent;
                if (attemptRouteChoice !== "fallback") attemptRouteChoice = cascadeTier ? "cascade" : "pool";
                console.log(`[Jarvis Orchestrator] Pool resolved model ${agent.model_id} for stage=${stageLabel} cascadeTier=${cascadeTier ?? "none"} task=${orchestratorTaskType} agent=${agent.id} (provider=${agent.provider})`);
              }
            } catch (e: any) {
              console.warn(`[Jarvis Orchestrator] Pool resolution failed for stage=${stageLabel}: ${e.message}`);
            }
          }

          const resolvedOpenRouterModel = !forcedTarget && cfg.active_backend === "openrouter" && !poolProvider
            ? await resolveOpenRouterModel(cfg)
            : null;
          // A pool-selected "ollama" agent (e.g. a local reviewer lane) pins
          // this stage to ITS model_id, independent of the backend-wide
          // active_backend setting — that's what lets a stage route to a
          // local model even when the global default backend is openrouter.
          const isPoolOllama = forcedTarget?.provider === "ollama" || poolProvider === "ollama";
          const isOllama = isPoolOllama || (!forcedTarget && activeBackendIsOllama && !poolProvider);
          const isLlamaCpp = forcedTarget?.provider === "llama_cpp" || (!forcedTarget && activeBackendIsLlamaCpp && !poolProvider);
          const isLocalInference = isOllama || isLlamaCpp;
          const localTarget = isLlamaCpp
            ? { chatUrl: `${cfg.llama_cpp.base_url.replace(/\/+$/, "")}/chat/completions`, modelName: forcedTarget?.model ?? cfg.llama_cpp.model, tried: [cfg.llama_cpp.base_url], supportsNativeTools: true }
            : isOllama
            ? forcedTarget?.provider === "ollama"
              ? { chatUrl: `${cleanOllamaBaseUrl(cfg.ollama.base_url)}/v1/chat/completions`, modelName: forcedTarget.model, tried: [cfg.ollama.base_url], supportsNativeTools: true }
              : await resolveOllamaChatTarget(cfg, isPoolOllama ? poolModel ?? undefined : undefined)
            : null;

          const modelName = isLocalInference
            ? (forcedTarget?.model ?? localTarget?.modelName ?? (isPoolOllama ? poolModel! : isLlamaCpp ? cfg.llama_cpp.model : cfg.ollama.model))
            : forcedTarget?.model ?? poolModel ?? resolvedOpenRouterModel ?? cfg.openrouter.model;
          // The effective provider for the PRIMARY request. OpenCode providers
          // speak OpenAI-compatible /chat/completions but live on their own
          // base_url + key (resolveProviderTarget). OpenRouter is the default.
          const effectiveProvider = (forcedTarget && !isLocalInference ? forcedTarget.provider : poolProvider ?? "openrouter") as "openrouter" | "opencode_zen" | "opencode_go" | "vllm";
          attemptModel = modelName;
          attemptProvider = isLlamaCpp ? "llama_cpp" : isOllama ? "ollama" : effectiveProvider;
          attemptInitialModel = modelName;
          const isOpenCodeProvider = effectiveProvider === "opencode_zen" || effectiveProvider === "opencode_go";
          const providerTarget = !isLocalInference ? resolveProviderTarget(cfg, effectiveProvider) : null;
          // Only OpenRouter models are described by the OpenRouter catalog;
          // OpenCode and self-hosted vLLM use their own provider capabilities.
          const openRouterEffective = (!forcedTarget && !isLocalInference && effectiveProvider === "openrouter")
            ? await resolveEffectiveOpenRouterRequestConfig(cfg, modelName, messages, { surface })
            : null;
          const baseUrl = isLocalInference
            ? localTarget!.chatUrl
            : providerChatUrl(providerTarget!);

          const modelSupportsNativeTools = isLocalInference
            ? (localTarget?.supportsNativeTools ?? false)
            : isOpenCodeProvider
              ? supportsNativeToolsForProvider(effectiveProvider, modelName)
              : effectiveProvider === "vllm"
                ? providerSupportsNativeTools(providerTarget!.provider)
                : (openRouterEffective?.supports_tools ?? isOpenRouterModelSupportsTools(modelName));
          // Use text tool protocol if native tools are disabled/unsupported and tools are requested
          const useTextTools = !modelSupportsNativeTools && callOptions?.tools && callOptions.tools.length > 0;

          // M2 cache-stable assembly:
          //   [runtime facts] → [text tool instructions] → [stage system] → [history] → [turn]
          // First three blocks stay as stable as possible across mid-stage turns;
          // normalizeMessagesForLLM merges leading system messages into one prefix.
          const textInstructions = useTextTools
            ? buildTextToolInstructions(callOptions.tools)
            : "";
          // T3.2: optional per-agent system_prompt rides on the stage system block.
          const agentSystemPromptBlock = poolResolvedAgent?.system_prompt
            ? `${AGENT_SYSTEM_PROMPT_HEADER}\n${String(poolResolvedAgent.system_prompt).trim().slice(0, 4000)}`
            : undefined;
          const effectiveMessages = assembleCacheStableMessages({
            runtimeFacts: runtimeFactsSystemMessage(cfg),
            textToolInstructions: textInstructions,
            stageMessages: messages,
            agentSystemPromptBlock,
          });

          const normalizedMessages = normalizeMessagesForLLM(effectiveMessages);
          const requestBody: Record<string, any> = {
            model: modelName,
            messages: normalizedMessages,
            stream: true,
          };

          if (isLocalInference) {
            if (isLlamaCpp) {
              requestBody.max_tokens = normalizeLlamaOutputTokens(callOptions?.max_tokens ?? cfg.max_tokens);
              requestBody.temperature = callOptions?.temperature ?? cfg.temperature;
              if (cfg.top_p !== undefined) requestBody.top_p = cfg.top_p;
              requestBody.cache_prompt = true;
            } else {
            await applyOutputMaxTokens(requestBody, cfg, true, modelName, normalizedMessages, callOptions?.max_tokens);
            if (callOptions?.temperature !== undefined) {
              requestBody.temperature = callOptions.temperature;
            } else if (cfg.temperature !== undefined) {
              requestBody.temperature = cfg.temperature;
            }
            if (cfg.top_p !== undefined) requestBody.top_p = cfg.top_p;
            const activeProfile = cfg.profiles?.[cfg.active_profile];
            // NOTE: on Ollama `/v1`, the entire `options` block is silently
            // discarded (measured 0.32.6). Left in place for non-/v1 clients /
            // future Ollama builds; do not rely on num_ctx here for correctness.
            requestBody.options = {
              temperature: requestBody.temperature ?? 0.7,
              top_p: cfg.top_p ?? 0.95,
              num_ctx: activeProfile?.context_window ?? cfg.ollama.options?.num_ctx ?? 8192,
              num_gpu: activeProfile?.gpu_layers ?? cfg.ollama.options?.num_gpu ?? 31,
              num_thread: activeProfile?.num_threads ?? cfg.ollama.options?.num_thread ?? 8,
              num_batch: activeProfile?.batch_size ?? cfg.ollama.options?.num_batch ?? 256,
            };
            // Thinking models burn the completion budget in the reasoning
            // channel under /v1 (think:false is ignored). reasoning_effort is
            // the only switch that works there. Orchestrator stages only —
            // agent-loop path is deliberately not touched.
            if (cfg.orchestrator?.local_disable_thinking !== false) {
              requestBody.reasoning_effort = "none";
            }
            }
          } else if (isOpenCodeProvider || effectiveProvider === "vllm") {
            // OpenCode and self-hosted vLLM are OpenAI-compatible but outside
            // the OpenRouter catalog. Apply request settings directly.
            if (callOptions?.max_tokens !== undefined) requestBody.max_tokens = callOptions.max_tokens;
            else if (typeof cfg.max_tokens === "number" && cfg.max_tokens > 0) requestBody.max_tokens = cfg.max_tokens;
            if (callOptions?.temperature !== undefined) requestBody.temperature = callOptions.temperature;
            else if (cfg.temperature !== undefined) requestBody.temperature = cfg.temperature;
            if (cfg.top_p !== undefined) requestBody.top_p = cfg.top_p;
          } else if (forcedTarget) {
            // Explicit routes do not consult the live OpenRouter catalog. Keep
            // the request within the user-selected candidate sequence while
            // preserving the configured sampler and output budget.
            requestBody.max_tokens = callOptions?.max_tokens ?? cfg.max_tokens;
            requestBody.temperature = callOptions?.temperature ?? cfg.temperature;
            if (cfg.top_p !== undefined) requestBody.top_p = cfg.top_p;
            if (typeof cfg.top_k === "number" && cfg.top_k > 0) requestBody.top_k = cfg.top_k;
          } else {
            await applyOpenRouterRequestConfig(requestBody, cfg, modelName, normalizedMessages, {
              requestedMaxTokens: callOptions?.max_tokens,
              requestedTemperature: callOptions?.temperature,
              requestedTopP: cfg.top_p,
              surface,
            });
          }

          if (cfg.tools.enabled && !useTextTools && callOptions?.tools && callOptions.tools.length > 0) {
            requestBody.tools = toApiTools(callOptions.tools);
            if (!forcedTarget && !isLocalInference && effectiveProvider === "openrouter") {
              await applyOpenRouterRequestConfig(requestBody, cfg, modelName, normalizedMessages, {
                requestedMaxTokens: callOptions?.max_tokens,
                requestedTemperature: callOptions?.temperature,
                requestedTopP: cfg.top_p,
                surface,
              });
            }
          }

          applyComparisonGeneration(requestBody, cfg);
          const headers: Record<string, string> = isOllama
            ? { "Authorization": "Bearer ollama", "Content-Type": "application/json" }
            : isLlamaCpp
              ? { "Content-Type": "application/json" }
              : providerHeaders(cfg, providerTarget!);

          // Use the same fallback/retry pipeline as the main Agent Loop so the
          // orchestrator is not single-shot on the OpenRouter free tier (which
          // 429s frequently and 503s during provider outages). Without this
          // every orchestrator stage dies on the first transient error and the
          // user sees a silent stall.
          const useFallback = !forcedTarget && !isLocalInference && cfg.openrouter.enable_fallbacks;
          const requestTimeout = isLocalInference ? MODEL_REQUEST_TIMEOUT_MS : (cfg.openrouter.timeout_ms || MODEL_REQUEST_TIMEOUT_MS);
          const ctrl = new AbortController();
          // F3: distinguish true turn exhaustion from per-stage usage exhaustion
          // *before* arming inflight so a hard refuse does not consume usage.
          const reserveMs = stageLabel === "synthesizer" ? 0 : turnBudget.finalization_reserve_ms;
          if (stageLabel !== "synthesizer" && !turnBudget.canStart(stageLabel ?? "agent", Date.now())) {
            const stage = stageLabel ?? "orchestrator_request";
            const now = Date.now();
            if (turnBudget.remainingMs(now) <= turnBudget.finalization_reserve_ms) {
              throw new TurnDeadlineExceededError(stage, turnBudget.turn_ms);
            }
            const configured = turnBudget.stage_ms[stage] ?? 0;
            throw new StageBudgetExhaustedError(
              stage,
              turnBudget.stageUsedMs(stage, now),
              configured,
              turnBudget.remainingMs(now),
            );
          }
          // F2/T1.1: mark stage inflight so retries share usage until endStage
          // (paired in the request finally below). Idle between endStage calls
          // no longer drains the stage window.
          if (stageLabel) turnBudget.beginStage(stageLabel);
          // Re-read stage deadline after beginStage (executor may have extended via
          // extendStageOnProgress between attempts).
          const stageStreamDeadline = stageLabel
            ? turnBudget.stageStreamDeadlineAt(stageLabel)
            : undefined;
          const requestBudgetMs = computeBoundedRequestTimeoutMs(
            stageLabel ?? "agent",
            turnBudget,
            requestTimeout,
            reserveMs,
          );
          let turnDeadlineAbortedRequest = false;
          const transportBudgetMs = isLlamaCpp || forcedTarget?.provider === "llama_cpp"
            ? requestBudgetMs + LLAMA_WARMUP_BUDGET_MS
            : requestBudgetMs;
          const timeout = setTimeout(() => {
            turnDeadlineAbortedRequest = Date.now() >= turnBudget.deadlineAt;
            ctrl.abort();
          }, transportBudgetMs);
          const cleanupRequestAbort = registerAbortHandler(streamAbort.signal, () => ctrl.abort());
          // Stage-local cancellation (live-Conductor `abort_stage`). The stage
          // signal is separate from the turn-wide streamAbort, so stopping one
          // stage during M3 overlap must cancel this attempt's request without
          // touching the Session turn lease.
          const stageAbortLink = linkStageAbortToTransport({
            stage: stageLabel ?? "agent",
            stageAbort: callOptions?.stageAbort,
            request: ctrl,
          });

          // ── Ephemeral native memory at this stage's final provider boundary ──
          // The cascade path carries the reference and refits + attaches
          // independently per candidate; the single-provider path fits inline
          // against the fully assembled request (cache-stable prefix +
          // normalization already applied), reserving tool schemas and output.
          // `requestBody` itself stays memory-free as the clean base so a
          // candidate/retry never re-fits a list that already has memory.
          const providerContextWindow = isLlamaCpp
            ? cfg.llama_cpp.context_window
            : isOllama
              ? (cfg.profiles?.[cfg.active_profile]?.context_window ?? cfg.ollama.options?.num_ctx ?? 8192)
              : isOpenCodeProvider || effectiveProvider === "vllm"
                ? null
                : (openRouterEffective?.context_length ?? null);
          const stageContextCeiling = typeof callOptions?.contextCeilingTokens === "number"
            && callOptions.contextCeilingTokens > 0
            ? callOptions.contextCeilingTokens
            : null;
          // Unknown provider context resolves to the conservative floor FIRST,
          // then intersects any valid positive stage ceiling, so a larger
          // ceiling can never enlarge the unknown-model floor.
          const candidateContextWindow = stageContextCeiling == null
            ? providerContextWindow
            : Math.min(providerContextWindow ?? TURN_MEMORY_UNKNOWN_CONTEXT_TOKENS, stageContextCeiling);
          const orchestratorOutputReserve = typeof requestBody.max_tokens === "number"
            ? requestBody.max_tokens
            : typeof requestBody.max_completion_tokens === "number"
              ? requestBody.max_completion_tokens
              : cfg.max_tokens;
          const attemptMemoryFallback = turnMemoryEnvelope && useFallback
            ? {
                envelope: turnMemoryEnvelope,
                // Candidate catalog metadata wins inside the cascade; the stage
                // ceiling bounds it. No primary-model fallback is supplied, so
                // a candidate without metadata stays conservatively floored.
                contextCeilingTokens: stageContextCeiling,
                fallbackContextWindowFor: (): number | null => null,
                outputReserveTokens: orchestratorOutputReserve,
                onApplied: (observation: MemoryAppliedObservation) => observeTurnMemoryObservation(observation),
              }
            : undefined;
          if (turnMemoryEnvelope && !useFallback) {
            const attached = attachTurnMemory(turnMemoryEnvelope, normalizedMessages, requestBody.tools, candidateContextWindow, orchestratorOutputReserve);
            if (attached.applied) {
              requestBody.messages = attached.messages;
              observeTurnMemoryApplied(stageLabel ?? "orchestrator", attached.applied);
            }
          }

          let fetchRes: Response;
          let actualModelUsed = modelName;
          if (isLlamaCpp) {
            applyLlamaGenerationBounds(requestBody, providerContextWindow ?? cfg.llama_cpp.context_window, cfg.llama_cpp.reasoning_budget);
          }
          let actualProviderUsed: string = isLlamaCpp ? "llama_cpp" : isOllama ? "ollama" : effectiveProvider;
          try {
            if (useFallback) {
              const result = await chatCompletionWithFallback(cfg, requestBody, ctrl.signal, {
                stage: callOptions?.stageLabel,
                taskType: orchestratorTaskType,
                cascadeTier: callOptions?.cascadeTier,
                excludeModels: stageExclusions,
                deadlineAt: turnBudget.deadlineAt,
                turnBudgetMs: TOTAL_TURN_TIMEOUT_MS,
                memory: attemptMemoryFallback,
              });
              fetchRes = result.response;
              actualModelUsed = result.model_used;
              actualProviderUsed = result.provider_used;
              const cascadeTelemetry = resolveCascadeTelemetry(result, excludeModels?.size ?? 0);
              attemptFallbackRetries = cascadeTelemetry.attempts;
              attemptFallbackDepth = cascadeTelemetry.depth;
              attemptFallbackReason = cascadeTelemetry.reason;
              if (cascadeTelemetry.used) {
                orchFallbackRetryCount += cascadeTelemetry.attempts;
                orchFallbackEvents += 1;
                orchLastFallbackReason = cascadeTelemetry.reason;
                orchLastFallbackModel = result.model_used;
              }
              attemptModel = actualModelUsed;
              attemptProvider = actualProviderUsed;
              if (poolModel && actualModelUsed !== poolModel) {
                console.warn(
                  `[Jarvis Orchestrator] cascade override: pool resolved ${poolModel} but fallback served ` +
                  `${actualProviderUsed}:${actualModelUsed} for stage=${callOptions?.stageLabel ?? "agent"}`,
                );
              }
              if (result.retries > 0) {
                console.log(`[Jarvis Orchestrator] callModel used model ${result.model_used} after ${result.retries} retry attempt(s)`);
                await writer.write(encoder.encode(`data: ${JSON.stringify({
                  type: "fallback_notice",
                  model: result.model_used,
                  provider: result.provider_used,
                  retries: result.retries,
                  fallback_depth: result.fallback_depth,
                  reason: result.fallback_reason,
                  session_id: sessionId,
                })}\n\n`));
              }
            } else {
              fetchRes = forcedTarget
                ? await requestStageTarget(cfg, forcedTarget, requestBody, ctrl.signal, () => {
                    if (!llamaWarmupBudgetGranted) {
                      llamaWarmupBudgetGranted = true;
                      extendTurnForLlamaWarmup(turnBudget, stageLabel ?? "orchestrator", LLAMA_WARMUP_BUDGET_MS);
                    }
                    void streamWrite(`data: ${JSON.stringify({ type: "model_warming", session_id: sessionId })}\n\n`);
                  })
                : effectiveProvider === "vllm"
                ? await fetchVllmChat(cfg, providerTarget!, modelName, requestBody, { signal: ctrl.signal })
                : isLlamaCpp
                  ? await withLlamaWarmup(stageLabel ?? "orchestrator", ctrl.signal, () => fetch(baseUrl, { method: "POST", headers, body: JSON.stringify(requestBody), signal: ctrl.signal }))
                  : await fetch(baseUrl, { method: "POST", headers, body: JSON.stringify(requestBody), signal: ctrl.signal });
            }
          } catch (fetchErr: any) {
            clearTimeout(timeout);
            cleanupRequestAbort();
            stageAbortLink.cleanup();
            const abortCause = classifyCallAbort({
              stageAbort: callOptions?.stageAbort,
              turnAbort: streamAbort.signal,
              turnDeadlineReached: turnDeadlineAbortedRequest || Date.now() >= turnBudget.deadlineAt,
            });
            if (abortCause === "stage_aborted") {
              throw new StageAbortedError(stageLabel ?? callOptions?.stageLabel ?? "agent");
            }
            if (fetchErr.name === "AbortError" && streamAbort.signal.aborted) {
              await emitCancelled();
            }
            if (turnDeadlineAbortedRequest || Date.now() >= turnBudget.deadlineAt) {
              throw new TurnDeadlineExceededError(callOptions?.stageLabel ?? "orchestrator_request", turnBudget.turn_ms);
            }
            if (fetchErr.name === "AbortError") {
              throw new Error(requestTimeoutMessage(requestBudgetMs));
            }
            if (isLocalInference && (fetchErr.message?.includes("ECONNREFUSED") || fetchErr.message?.includes("fetch failed"))) {
              throw new Error(isLlamaCpp
                ? `Cannot connect to llama.cpp at ${baseUrl}. Make sure the local llama.cpp server is running.`
                : `Cannot connect to Ollama. Tried: ${localTarget?.tried.join("; ") || baseUrl}. Make sure Ollama is running and the model is pulled (ollama pull ${modelName}).`);
            }
            throw fetchErr;
          }

          // A returned HTTP response confirms which provider handled this
          // stage attempt. Publish that observation while the turn is live;
          // the terminal metrics frame remains for older clients and only
          // summarizes the final published stage.
          const stageRouteFrame = observedStageRouteSseFrame({
            response: fetchRes,
            stage: stageLabel,
            provider: actualProviderUsed,
            model: actualModelUsed,
            sessionId,
          });
          if (stageRouteFrame) await writer.write(encoder.encode(stageRouteFrame));

          if (!fetchRes.ok) {
            const errText = await fetchRes.text();
            if (
              isNativeToolProtocolUnsupportedError(fetchRes.status, errText)
              && requestBody.tools
              && actualProviderUsed === "opencode_zen"
            ) {
              markNativeToolProtocolUnsupported(actualProviderUsed, actualModelUsed);
              console.warn(`[Jarvis Orchestrator] Model ${actualModelUsed} does not support native tools. Retrying without tools...`);
              delete requestBody.tools;
              const instructions = buildTextToolInstructions(runtime.listTools());
              // Rebuild from the CLEAN base, add text-tool instructions, then
              // refit against the changed system/tool cost and attach exactly
              // one new carrier. Never re-fit a list that already has memory.
              const retryBase = normalizedMessages.map((m: any) => ({ ...m }));
              const retrySystemIndex = retryBase.findIndex((m: any) => m.role === "system");
              if (retrySystemIndex >= 0) {
                retryBase[retrySystemIndex] = {
                  ...retryBase[retrySystemIndex],
                  content: [retryBase[retrySystemIndex].content, instructions].filter(Boolean).join("\n\n"),
                };
              } else {
                retryBase.unshift({ role: "system", content: instructions });
              }
              if (turnMemoryEnvelope) {
                const retryOutputReserve = typeof requestBody.max_tokens === "number"
                  ? requestBody.max_tokens
                  : typeof requestBody.max_completion_tokens === "number"
                    ? requestBody.max_completion_tokens
                    : cfg.max_tokens;
                const retryAttached = attachTurnMemory(turnMemoryEnvelope, retryBase, undefined, null, retryOutputReserve);
                requestBody.messages = retryAttached.applied ? retryAttached.messages : retryBase;
                if (retryAttached.applied) {
                  observeTurnMemoryApplied(`${stageLabel ?? "orchestrator"}:retry`, retryAttached.applied);
                }
              } else {
                requestBody.messages = retryBase;
              }
              clearTimeout(timeout);
              cleanupRequestAbort();
              stageAbortLink.cleanup();
              const retryTarget = resolveProviderTarget(cfg, actualProviderUsed);
              const retryBudgetMs = computeBoundedRequestTimeoutMs(
                callOptions?.stageLabel ?? "orchestrator_request",
                turnBudget,
                requestTimeout,
                reserveMs,
              );
              const retryCtrl = new AbortController();
              const retryTimeout = setTimeout(() => retryCtrl.abort(), retryBudgetMs);
              const cleanupRetryAbort = registerAbortHandler(streamAbort.signal, () => retryCtrl.abort());
              const retryStageAbortLink = linkStageAbortToTransport({
                stage: callOptions?.stageLabel ?? "agent",
                stageAbort: callOptions?.stageAbort,
                request: retryCtrl,
              });
              try {
                const retryRequest = () => fetch(providerChatUrl(retryTarget, actualModelUsed), {
                  method: "POST",
                  headers: providerHeaders(cfg, retryTarget, actualModelUsed),
                  body: JSON.stringify(requestBody),
                  signal: retryCtrl.signal,
                });
                fetchRes = await retryRequest();
                if (!fetchRes.ok) {
                  const retryErrText = await fetchRes.text();
                  throw new Error(`API ${fetchRes.status}: ${retryErrText.slice(0, 300)}`);
                }
              } catch (retryErr: any) {
                if (classifyCallAbort({
                  stageAbort: callOptions?.stageAbort,
                  turnAbort: streamAbort.signal,
                  turnDeadlineReached: false,
                }) === "stage_aborted") {
                  throw new StageAbortedError(callOptions?.stageLabel ?? "agent");
                }
                if (retryErr.name === "AbortError" && streamAbort.signal.aborted) await emitCancelled();
                if (retryErr.name === "AbortError") throw new Error(requestTimeoutMessage(retryBudgetMs));
                throw retryErr;
              } finally {
                clearTimeout(retryTimeout);
                cleanupRetryAbort();
                retryStageAbortLink.cleanup();
              }
            } else {
              clearTimeout(timeout);
              cleanupRequestAbort();
              stageAbortLink.cleanup();
              throw new Error(`API ${fetchRes.status}: ${errText.slice(0, 300)}`);
            }
          }
          clearTimeout(timeout);

          const reader = fetchRes.body?.getReader();
          if (!reader) {
            cleanupRequestAbort();
            stageAbortLink.cleanup();
            throw new Error("No response body from API");
          }
          cleanupRequestAbort();
          stageAbortLink.cleanup();
          const cancelReader = createIdempotentReaderCancel(reader);
          const cleanupReaderAbort = registerAbortHandler(streamAbort.signal, () => {
            void cancelReader("Session turn cancelled");
          });
          // Headers are in: the request controller is spent, so the stage link
          // now owns only the body reader. A stage aborted mid-body must stop
          // the read instead of racing a TaskPlan the Conductor already moved on.
          linkStageAbortToTransport({
            stage: stageLabel ?? "agent",
            stageAbort: callOptions?.stageAbort,
            cancelReader,
          });

          const reasoningParser = new ReasoningParser(sessionId);
          const decoder = new TextDecoder();
          let buffer = "";
          // Raw text is retained for text-tool extraction and final
          // reasoning stripping. Visible text is tracked separately because
          // providers may deliver hidden <think> content through the same
          // content field before ReasoningParser classifies it.
          let fullTurnText = "";
          let visibleTurnText = "";
          let activeToolCalls: any[] = [];
          let firstTokenProgress: FirstTokenProgress | undefined;
          let firstTokenLatencyMs: number | undefined;
          // M2: optional provider cache measurement (non-blocking probe).
          let attemptCachedTokens: number | undefined;
          // Defense-in-depth: in case the request bypassed the
          // First-token watchdog (orchestrator). If the response body is open
          // but no `choice.delta.content` chunk has arrived before the per-model
          // window expires, abort the stream. Default is 30s; agents with a
          // `first_token_timeout_ms` override (e.g. Nemotron planner/synthesizer
          // at 55s) widen the window accordingly. CRITICAL: the override MUST
          // be applied to the `setTimeout` delay itself — a previous revision
          // only used the resolved value in the log message, so slow cold-starts
          // were still aborted at 30s despite the override being "in effect".
          // `firstTokenTimeoutFor` clamps to [1_000, 60_000] so this watchdog
          // can never fire after the outer 60s stream-stall watchdog would have.
          // Answer-stage affordability cap (2026-07-16 evening, session
          // livefire-throughput-c): the synthesizer's first candidate can
          // carry a 55s cold-start allowance; when the turn had exactly ~55s
          // left, the watchdog dutifully waited the whole allowance and the
          // deadline killed the stage with zero fallback opportunity. A
          // final-answer stage may never spend more than half its remaining
          // turn waiting for the FIRST token — the other half belongs to a
          // fallback candidate. Floor of 15s so healthy-but-slow models are
          // not cut absurdly short; no effect while budget is ample.
          //
          // Local-only attempts (2026-11-07, measured): with a local Inference
          // backend and cloud helpers off there is no other provider to fall
          // back to, so reserving half the turn for one only aborts a correct
          // local answer. A trivial "2 plus 2" on an RTX 4060 spent 23.4 s in
          // llama.cpp prefill (1,644 prompt tokens at ~70 tok/s) and was killed
          // by the 22.3 s cap a second before its first token. Prefill is real
          // progress, so a local-only attempt may use its whole request budget
          // for the first token; the outer stage/turn deadlines still apply.
          const localOnlyAttempt = isLocalInference && !cloudHelpersAllowed(cfg);
          const affordabilityCapMs = callOptions?.surfaceAsAnswer === true && !localOnlyAttempt
            ? Math.max(15_000, Math.floor(turnBudget.remainingMs(Date.now()) / 2))
            : Number.POSITIVE_INFINITY;
          const firstTokenMs = localOnlyAttempt
            ? requestBudgetMs
            : Math.min(requestBudgetMs, affordabilityCapMs, firstTokenTimeoutFor(
              agentPool,
              actualModelUsed,
              MODEL_FIRST_TOKEN_TIMEOUT_MS,
              60_000,
              actualProviderUsed,
            ));
          // First-token timeout flag. P0-B (2026-07-02): the previous
          // build called `streamAbort.abort("First-token timeout")` from
          // inside this timer, which is the SAME abort domain as the user
          // Stop button / `/chat/cancel`. A hung model was therefore
          // indistinguishable from a user cancellation — it emitted a
          // `cancelled` SSE frame, the UI had no `cancelled` handler, the
          // assistant bubble was finalized empty, and the user saw a silent
          // blank bubble.
          //
          // The watchdog now lives in its own abort domain: per-read-loop
          // `reader.cancel()` only, plus a flag that the read loop checks
          // after the next `read()` returns. The error is raised as
          // `FirstTokenTimeoutError` and surfaced to the client as a
          // structured `error` frame with `code: "first_token_timeout"`
          // (handled in the outer `streamJarvis` catch block).
          let firstTokenTimeoutFired = false;
          const firstTokenTimer = setTimeout(() => {
            if (!firstTokenProgress?.transportReceived && !streamAbort.signal.aborted) {
              firstTokenTimeoutFired = true;
              console.warn(`[Jarvis Orchestrator] First-token timeout (${firstTokenMs / 1000}s) on stage=${callOptions?.stageLabel ?? "agent"} model=${actualModelUsed} — aborting stream`);
              cancelReader("First-token timeout").catch(() => {});
            }
          }, firstTokenMs);
          let streamIdleTimeoutFired = false;
          let visibleProgressTimeoutFired = false;
          let turnDeadlineExceeded = false;
          let stageDeadlineExceeded = false;
          // Intra-stream degeneration guard (stream-degeneration.ts): every 16
          // content chunks, check whether the accumulated answer's tail has
          // collapsed into a repeating phrase/unit (decoding-loop failure).
          // Counted on content-bearing chunks only, not every SSE line/JSON
          // parse, so the check frequency tracks visible output growth.
          let degenerateCheckCounter = 0;
          let degenerateStreamDetected = false;
          const stageName = callOptions?.stageLabel ?? "agent";
          const localDisplay = actualProviderUsed === "llama_cpp" ? localTextDisplay(actualModelUsed) : undefined;
          const localReasoning = actualProviderUsed === "llama_cpp"
            ? createLocalReasoningGuard(requestBody.reasoning_budget_tokens) : undefined;
          let localReasoningLimitExceeded = false;
          const streamLiveness = createStreamLivenessTracker({
            interTokenMs: MODEL_INTER_TOKEN_TIMEOUT_MS,
            visibleMs: MODEL_VISIBLE_PROGRESS_TIMEOUT_MS,
            onTransportStall: () => {
              streamIdleTimeoutFired = true;
              console.warn(`[Jarvis Orchestrator] Inter-token timeout (${MODEL_INTER_TOKEN_TIMEOUT_MS / 1000}s) on stage=${stageName} model=${actualModelUsed} — cancelling reader`);
              cancelReader("Inter-token timeout").catch(() => {});
            },
            onVisibleStall: () => {
              visibleProgressTimeoutFired = true;
              console.warn(`[Jarvis Orchestrator] Visible-progress timeout (${MODEL_VISIBLE_PROGRESS_TIMEOUT_MS / 1000}s) on stage=${stageName} model=${actualModelUsed} — cancelling reader`);
              cancelReader("Visible-progress timeout").catch(() => {});
            },
          });
          const observeProgress = (kind: "transport" | "visible") => {
            const hadTransport = firstTokenProgress?.transportReceived === true;
            firstTokenProgress = observeFirstTokenProgress(
              firstTokenProgress,
              kind,
              Date.now() - stageAttemptStart,
            );
            firstTokenLatencyMs = firstTokenProgress.firstTokenMs;
            if (!hadTransport) clearTimeout(firstTokenTimer);
          };
          const markTransportProgress = () => {
            observeProgress("transport");
            streamLiveness.onTransportProgress();
          };
          const markVisibleProgress = () => {
            observeProgress("visible");
            streamLiveness.onVisibleProgress();
          };
          // T1.3: surfaceAsAnswer gets a grace window past deadlineAt so we
          // never hard-chop a streaming final answer mid-word. Non-final
          // stages still abort at deadlineAt. Grace is only armed once first
          // visible answer prose has accumulated and soft deadline fires with
          // tokens in flight. Hidden reasoning keeps transport watchdogs alive
          // but must not buy final-answer grace by itself.
          const isFinalAnswerStream = callOptions?.surfaceAsAnswer === true;
          let finalGraceTimer: ReturnType<typeof setTimeout> | null = null;
          const turnDeadlineTimer = setTimeout(() => {
            if (streamAbort.signal.aborted) return;
            if (shouldArmFinalGrace({ isFinalAnswerStream, visibleChars: visibleTurnText.length })) {
              // Soft deadline: keep streaming under the grace window.
              const graceMs = Math.max(0, turnBudget.finalStreamDeadlineAt() - Date.now());
              console.warn(
                `[Jarvis Orchestrator] finalizing under grace window stage=${stageName} model=${actualModelUsed} grace_ms=${graceMs}`,
              );
              void writer.write(encoder.encode(
                `data: ${JSON.stringify({ type: "agent_activity", stage: stageName, text: "finalizing under grace window", session_id: sessionId })}\n\n`,
              )).catch(() => {});
              finalGraceTimer = setTimeout(() => {
                if (!streamAbort.signal.aborted) {
                  turnDeadlineExceeded = true;
                  cancelReader("Turn deadline exceeded (grace)").catch(() => {});
                }
              }, graceMs);
              return;
            }
            turnDeadlineExceeded = true;
            cancelReader("Turn deadline exceeded").catch(() => {});
          }, Math.max(0, turnBudget.deadlineAt - Date.now()));
          // T1.1: per-stage STREAM deadline (elapsed-accounting). Coordinator
          // must not stream past its 15s budget even after headers arrive.
          // Re-read deadline when arming (extendStageOnProgress may have mutated).
          const liveStageDeadline = stageLabel
            ? turnBudget.stageStreamDeadlineAt(stageLabel)
            : stageStreamDeadline;
          const stageDeadlineTimer = liveStageDeadline !== undefined
            ? setTimeout(() => {
              if (!streamAbort.signal.aborted) {
                stageDeadlineExceeded = true;
                console.warn(
                  `[Jarvis Orchestrator] Stage deadline exceeded stage=${stageName} model=${actualModelUsed}`,
                );
                cancelReader("Stage deadline exceeded").catch(() => {});
              }
            }, Math.max(0, liveStageDeadline - Date.now()))
            : null;
          const textStreamSanitizer = createStageStreamSanitizer(Boolean(useTextTools));
          // T0.1: track provider finish_reason so truncated streams are not
          // labeled clean successes. settle() is called on the normal return
          // path; server-side cancels throw before settle and are mapped via
          // attemptOutcome in the catch block.
          const finishTracker = createStreamFinishTracker();
          const emitTextToken = async (text: string) => {
            if (forcedTarget) {
              forcedBufferedActivity.push(text);
              return;
            }
            if (callOptions?.surfaceAsAnswer) {
              await writer.write(encoder.encode(`data: ${JSON.stringify({ type: "stream_event", delta: { text }, session_id: sessionId })}\n\n`));
            } else if (!callOptions?.suppressActivity) {
              await writer.write(encoder.encode(`data: ${JSON.stringify({ type: "agent_activity", stage: callOptions?.stageLabel ?? "agent", text, session_id: sessionId })}\n\n`));
            }
          };
          const emitVisibleChunk = async (text: string) => {
            if (!text) return;
            visibleTurnText += text;
            callOptions?.onChunk?.(text);
            await emitTextToken(text);
          };

          try {
          while (true) {
            if (streamAbort.signal.aborted) {
              await emitCancelled();
            }
            // A stage the Conductor stopped must not keep streaming: settle
            // before the next read so no late chunk, activity row, or tool
            // dispatch can outlive the stage. This is stage-local — the Session
            // turn lease stays live and emitCancelled is never reached.
            if (callOptions?.stageAbort?.aborted) {
              throw new StageAbortedError(stageLabel ?? "agent");
            }
            const readResult = await reader.read();
            const { done, value } = readResult;
            // P0-B (2026-07-02): the first-token watchdog sets this flag
            // (and calls `reader.cancel()`) without touching `streamAbort`,
            // so a hung model is no longer conflated with user cancellation.
            // The flag is checked here, after the `reader.read()` that
            // follows `reader.cancel()` has resolved, and surfaces the
            // timeout as a structured error instead of silently dropping
            // the turn. The outer `streamJarvis` catch block converts
            // this into an `error` SSE frame with
            // `code: "first_token_timeout"`.
            const stopReason = resolveReadStopReason({
              firstTokenTimedOut: firstTokenTimeoutFired,
              streamIdleTimedOut: streamIdleTimeoutFired,
              visibleProgressTimedOut: visibleProgressTimeoutFired,
              turnDeadlineExceeded,
              stageDeadlineExceeded,
              degenerateStreamDetected,
              signal: streamAbort.signal,
            });
            if (stopReason === "first_token_timeout") {
              throw new FirstTokenTimeoutError(actualModelUsed, callOptions?.stageLabel ?? "agent", firstTokenMs, actualProviderUsed);
            }
            if (stopReason === "stream_idle_timeout") {
              throw new StreamIdleTimeoutError(actualModelUsed, stageName, MODEL_INTER_TOKEN_TIMEOUT_MS, actualProviderUsed);
            }
            if (stopReason === "degenerate_stream") {
              throw new DegenerateStreamError(actualModelUsed, stageName, actualProviderUsed);
            }
            if (stopReason === "turn_cancelled") await emitCancelled();
            if (stopReason === "stage_deadline_exceeded") {
              const budgetMs = stageLabel && turnBudget.stage_ms[stageLabel] !== undefined
                ? turnBudget.stage_ms[stageLabel]
                : turnBudget.turn_ms;
              throw new StageDeadlineExceededError(stageName, budgetMs);
            }
            if (stopReason === "turn_deadline_exceeded") {
              throw new TurnDeadlineExceededError(stageName, turnBudget.turn_ms);
            }
            if (stopReason === "visible_progress_timeout") {
              throw new VisibleProgressTimeoutError(actualModelUsed, stageName, MODEL_VISIBLE_PROGRESS_TIMEOUT_MS, actualProviderUsed);
            }
            if (localReasoningLimitExceeded) throw new LocalReasoningLimitError();
            if (done) break;
            buffer += decoder.decode(value, { stream: true });
            const lines = buffer.split("\n");
            buffer = lines.pop() || "";
            for (const line of lines) {
              const trimmed = line.trim();
              if (!trimmed.startsWith("data: ")) continue;
              const payload = trimmed.slice(6);
              if (payload === "[DONE]") continue;
              try {
                const parsed = JSON.parse(payload);
                // M2 probe: log provider-reported cached_tokens when present.
                if (parsed.usage) {
                  const probed = logCachedTokensProbe({
                    usage: parsed.usage,
                    stage: stageName,
                    model: actualModelUsed,
                    provider: actualProviderUsed,
                  });
                  if (probed !== undefined) attemptCachedTokens = probed;
                }
                const choice = parsed.choices?.[0];
                if (!choice) continue;
                // T0.1: record provider finish_reason (often null on deltas).
                finishTracker.observe(choice);

                if (choice.delta?.tool_calls?.length) {
                  markVisibleProgress();
                  for (const tc of choice.delta.tool_calls) {
                    const idx = tc.index ?? 0;
                    const active = ensureActiveToolCall(activeToolCalls, idx);
                    if (tc.id) active.id = tc.id;
                    if (tc.function?.name) active.name += tc.function.name;
                    if (tc.function?.arguments) active.arguments += tc.function.arguments;
                  }
                }

                const deltaText = extractDeltaText(choice);
                if (deltaText.reasoning) {
                  markTransportProgress();
                  if (localReasoning) {
                    await localDisplay?.push("reasoning", deltaText.reasoning);
                    const status = localReasoning.push(deltaText.reasoning);
                    if (status === "repeating" || status === "over_budget") {
                      degenerateStreamDetected = status === "repeating";
                      localReasoningLimitExceeded = status === "over_budget";
                      void cancelReader("Local reasoning guard stopped generation");
                      break;
                    }
                    // Local reasoning has both a token bound and a stage deadline.
                    // Keep visible-first-token telemetry tied to answer/tool output.
                    streamLiveness.onBoundedReasoningProgress();
                    if (status === "started") {
                      await streamWrite(`data: ${JSON.stringify({ type: "agent_activity", stage: "local_reasoning", text: "Local model is reasoning", session_id: sessionId })}\n\n`);
                    }
                  }
                }
                if (deltaText.visible || choice.delta?.tool_calls?.length) {
                  localReasoning?.finishPhase();
                  await localDisplay?.flush();
                }
                let chunkText = deltaText.visible;
                if (chunkText) {
                  chunkText = chunkText.replace(/<\|im_start\|>|<\|im_end\|>|<\|endoftext\|>|<\|im_sep\|>/g, "");
                  if (chunkText) {
                    markTransportProgress();
                    fullTurnText += chunkText;
                    degenerateCheckCounter++;
                    if (!degenerateStreamDetected && degenerateCheckCounter % 16 === 0 && detectDegenerateTail(fullTurnText)) {
                      degenerateStreamDetected = true;
                      console.warn(`[Jarvis Orchestrator] degenerate stream detected model=${actualModelUsed} stage=${stageName} — cancelling reader`);
                      cancelReader("Degenerate stream detected").catch(() => {});
                    }
                    if (reasoningParser) {
                      for (const re of reasoningParser.processChunk(chunkText)) {
                        const visibleText = visibleTextFromReasoningEvent(re);
                        if (!visibleText) continue;
                        if (re.type === "reasoning_step") {
                          if (cfg.reasoning.enabled) {
                            await writer.write(encoder.encode(`data: ${JSON.stringify({ type: "reasoning_step", step: re.step, session_id: sessionId })}\n\n`));
                          }
                        } else if (re.type === "reasoning_chunk") {
                          if (cfg.reasoning.enabled) {
                            await writer.write(encoder.encode(`data: ${JSON.stringify({ type: "reasoning_chunk", text: visibleText, session_id: sessionId })}\n\n`));
                          }
                        } else {
                          markVisibleProgress();
                          const sanitized = textStreamSanitizer.push(visibleText);
                          if (sanitized) {
                            await emitVisibleChunk(sanitized);
                          }
                        }
                      }
                    } else {
                      markVisibleProgress();
                      const sanitized = textStreamSanitizer.push(chunkText);
                      if (sanitized) {
                        await emitVisibleChunk(sanitized);
                      }
                    }
                  }
                }
              } catch {
                // Ignore incomplete chunks JSON parse errors
              }
            }
          }

          // Always clear the first-token timer when the read loop exits,
          // whether normally (done), via abort, or via the watchdog.
          clearTimeout(firstTokenTimer);

          if (reasoningParser) {
            for (const re of reasoningParser.flush()) {
              const visibleText = visibleTextFromReasoningEvent(re);
              if (!visibleText) continue;
              if (re.type === "reasoning_step") {
                if (cfg.reasoning.enabled) {
                  await writer.write(encoder.encode(`data: ${JSON.stringify({ type: "reasoning_step", step: re.step, session_id: sessionId })}\n\n`));
                }
              } else if (re.type === "reasoning_chunk") {
                if (cfg.reasoning.enabled) {
                  await writer.write(encoder.encode(`data: ${JSON.stringify({ type: "reasoning_chunk", text: visibleText, session_id: sessionId })}\n\n`));
                }
              } else {
                markVisibleProgress();
                const sanitized = textStreamSanitizer.push(visibleText);
                if (sanitized) {
                  await emitVisibleChunk(sanitized);
                }
              }
            }
            if (cfg.reasoning.enabled) {
              const trace = reasoningParser.finalize();
              await writer.write(encoder.encode(`data: ${JSON.stringify({ type: "reasoning_complete", trace, session_id: sessionId })}\n\n`));
            }
          }

          const remaining = textStreamSanitizer.flush();
          if (remaining) {
            await emitVisibleChunk(remaining);
          }

          // Normalize the stream-assembled tool-call slots into a dispatchable
          // list. The old code here silently coerced non-JSON `arguments` to
          // `{}` and emitted a tool call with an undefined `name` whenever the
          // model streamed arguments chunks but no function.name delta — both
          // failure modes are real per the 2026-06-26 live diagnosis (Priority
          // 3: "executor/provider compatibility is unstable and produces
          // malformed-tool-message failures during fallback"). The
          // agent-loop path at line 2041 already filters name-less slots; the
          // orchestrator path now does the same and additionally surfaces a
          // one-line `[Jarvis]` warning per malformed entry so the operator
          // can attribute the failure to a specific model output.
          const normalizeCtx = `model=${forcedTarget?.model ?? poolModel ?? "<unknown>"} provider=${forcedTarget?.provider ?? poolProvider ?? "<unknown>"} stage=${stageLabel ?? "<none>"}`;
          const normalized = normalizeStreamedToolCalls(activeToolCalls);
          for (const w of normalized.warnings) {
            console.warn(`[Jarvis] malformed streamed tool_call (${w.kind}) ${normalizeCtx}: ${w.message}`);
          }
          // W3.1: native tool_calls first; if zero native calls + non-empty
          // content + tools offered, always run the tolerant text parser even
          // when useTextTools is false (DSML/bare dialects otherwise become
          // executor_no_tool). Helper keeps this testable outside the loop.
          const resolvedTools = resolveToolCallsFromTurn({
            nativeCalls: normalized.calls,
            fullText: fullTurnText,
            tools: callOptions?.tools,
            useTextTools: Boolean(useTextTools),
            // W3.3: per-model tool-format observation for later prompt selection.
            modelId: forcedTarget?.model ?? poolModel ?? null,
          });
          let parsedToolCalls = resolvedTools.calls;
          let toolParseFlags = resolvedTools.toolParseFlags;
          if (resolvedTools.textParseAttempted && parsedToolCalls.length === 0) {
            console.warn(
              `[Jarvis] text-tool parse produced zero calls ${normalizeCtx}: model may have written prose instead of tool protocol`,
            );
          }

          const reasoningStripped = cfg.reasoning.enabled ? stripReasoningFromText(fullTurnText) : fullTurnText;
          // Defense-in-depth: a stage that was never offered `tools` (e.g.
          // synthesizer, planner, reviewer, coordinator) has no legitimate
          // reason to emit <tool_call> syntax — but a free-tier model can
          // still hallucinate it from prior context (e.g. the synthesizer
          // echoing the executor's tool-heavy activity summary verbatim,
          // 2026-07-01 live incident: synthesizer answer was literally just
          // `<tool_call>{"name":"list_directory",...}</tool_call>`). Stages
          // that DO use the text-tool protocol (or the native-empty text
          // fallback) already run extractTextToolCalls to parse+execute
          // genuine calls; a stage with no tools never does, so any such tag
          // it emits would otherwise leak straight into the user-visible
          // answer verbatim. extractTextToolCalls with an empty tools list
          // can never match/execute anything (normalizeToolName requires the
          // name to be in the offered tools), it only performs the cleanup —
          // so this is safe even when nothing was actually a real tool call.
          // Text-tool / fallback stages first remove genuine call blocks
          // (real tools list), then EVERY stage gets the empty-list cosmetic
          // pass.
          const toolAwareCleaned = resolvedTools.textParseAttempted && callOptions?.tools?.length
            ? extractTextToolCalls(reasoningStripped, callOptions.tools).cleanedText
            : reasoningStripped;
          const cleanContent = extractTextToolCalls(toolAwareCleaned, []).cleanedText;
          attemptModel = actualModelUsed;
          attemptProvider = actualProviderUsed;
          attemptFirstTokenMs = firstTokenLatencyMs;
          // Settle once, here, while the read loop's own stage guard can no
          // longer see the signal. That guard only runs at the top of an
          // iteration, so an abort that landed during the final `reader.read()`
          // and resolved it as a clean `done` breaks the loop with the stage
          // signal already fired, and everything below would credit a model for
          // an answer the pipeline is about to discard.
          attemptSettlement = settleStageAttempt({
            stageAbort: callOptions?.stageAbort,
            turnAbort: streamAbort.signal,
          });
          // T0.1: settle finish_reason once. Missing finish_reason ⇒ truncated
          // only for surfaceAsAnswer stages (some providers omit it elsewhere).
          const isAnswerStage = callOptions?.surfaceAsAnswer === true;
          const finishSettle = finishTracker.settle({
            treatMissingAsTruncated: isAnswerStage,
          });
          {
            const hasContent = typeof cleanContent === "string" && cleanContent.trim().length > 0;
            const hasToolCalls = parsedToolCalls.length > 0;
            if (isAnswerStage) {
              if (!hasContent) attemptOutcome = "empty_completion";
              else if (finishSettle.truncated) attemptOutcome = "truncated";
              else attemptOutcome = "success";
            } else {
              attemptOutcome = hasContent || hasToolCalls ? "success" : "empty_completion";
            }
          }
          // What this attempt is allowed to say about itself, now that its
          // outcome is known. The self-tuning attribution below is the one
          // remaining write that ran on a stage-aborted attempt: it is inside
          // the success path, so the `finally`'s guard could not reach it.
          const publication = decideStageOutcomePublication({
            stage: stageLabel ?? "agent",
            settlement: attemptSettlement,
            attemptSucceeded: attemptOutcome === "success" || attemptOutcome === "truncated",
          });
          // Capture the actual provider/model used by this attempt so the
          // orchestrator's `recordInference` error/empty paths can attribute
          // the turn to the real backend (not the user's selected
          // `cfg.active_backend`). The orchestrator's pool routinely routes
          // through opencode_zen / opencode_go for planner/executor/synthesizer
          // defaults — without this, all of those turns would be misattributed
          // to "openrouter" in `/health/inference`. A stage the Conductor
          // stopped never speaks for the turn: the pipeline discards its answer,
          // so naming it here would attribute the turn — and the coordinator
          // row, and the routing-parse strike — to work nobody received.
          if (publication.publishTurnModel) {
            orchLastModel = actualModelUsed;
            orchLastProvider = actualProviderUsed;
            orchLastFirstTokenMs = firstTokenLatencyMs;
          }
          if (
            orchestratorAgentRunId &&
            stageLabel &&
            cfg.orchestrator?.conductor_learning?.enabled &&
            actualModelUsed &&
            actualProviderUsed
          ) {
            // Phase 6 (tool normalization warning): if the model emitted a tool
            // call whose name is not in the offered tools list, log a one-line
            // warning so operators can attribute the failure to a specific model
            // output. The native path already filters unknown names via
            // `normalizeToolName` (returns null for unknown names); the text-tool
            // path already filters via `normalizeToolName` in `callsFromValue`.
            // This warning is purely diagnostic — it does not change behavior.
            if (parsedToolCalls.length > 0 && callOptions?.tools) {
              const offeredNames = new Set(
                (callOptions.tools as Array<{ function?: { name?: string }; name?: string }>).map(
                  (t) => t.function?.name ?? t.name,
                ),
              );
              for (const call of parsedToolCalls) {
                if (call.name && !offeredNames.has(call.name)) {
                  console.warn(
                    `[Jarvis Orchestrator] Stage ${stageLabel ?? "<none>"} emitted tool call "${call.name}" not in offered tools list — possible model hallucination. model=${actualModelUsed ?? "<unknown>"} provider=${actualProviderUsed ?? "<unknown>"}`,
                  );
                }
              }
            }

            const hasContent = typeof cleanContent === "string" && cleanContent.trim().length > 0;
            const hasToolCalls = parsedToolCalls.length > 0;
            // A user-visible stage (surfaceAsAnswer, i.e. the synthesizer) must
            // produce actual prose to count as a success — 2026-07-03 session
            // 1d4727cf / run_81091960: the synthesizer emitted tool-call JSON as
            // its "answer", cleanContent stripped it to empty, but the reward
            // signal here still counted `hasToolCalls` as success, so the tuning
            // loop BOOSTED the capability score of the model that leaked the
            // JSON. Non-answer stages (executor, etc.) legitimately succeed via
            // tool calls with no prose, so they keep the original OR logic.
            // Truncation on an answer stage is not a clean success for learning.
            // F10: empty_completion must never be rewarded even if a prior
            // branch mis-set attemptOutcome.
            const emptyCompletion =
              attemptOutcome === "empty_completion" || (!hasContent && !hasToolCalls);
            const answerOk = emptyCompletion
              ? false
              : isAnswerStage
                ? (hasContent && !finishSettle.truncated)
                : (hasContent || hasToolCalls);
            // F10: persist only a measured visible first-token/tool latency.
            // A missing observation stays NULL; substituting total stage
            // duration made TTFT indistinguishable from completion latency.
            const firstTokenMs = firstTokenLatencyMs;
            // A stage the Conductor stopped records nothing: its answer is
            // discarded, so a `was_successful` row would credit a model for
            // work the operator was told had been stopped.
            if (publication.recordStageAttribution) {
              conductorLearning.recordStageModel({
                agentRunId: orchestratorAgentRunId,
                stageId: stageLabel,
                stageRunId: typeof callOptions?.stageRunId === "string" ? callOptions.stageRunId : undefined,
                agentId: poolResolvedAgent?.id,
                provider: actualProviderUsed,
                modelId: actualModelUsed,
                durationMs: Date.now() - stageAttemptStart,
                firstTokenMs,
                fallbackUsed: attemptFallbackRetries > 0,
                wasSuccessful: answerOk,
                hadError: !answerOk,
              });
            }
          }
          if (
            callOptions?.surfaceAsAnswer === true &&
            finishSettle.truncated &&
            typeof cleanContent === "string" &&
            cleanContent.trim().length > 0
          ) {
            // Per-model counter log (T0.1): surface missing-finish / length cuts
            // before we extend treatMissingAsTruncated beyond answer stages.
            console.warn(
              `[Jarvis Orchestrator] stream truncated model=${actualModelUsed} stage=${stageLabel ?? "agent"} ` +
              `finish_reason=${finishSettle.finish_reason ?? "null"} stop_reason=${finishSettle.stop_reason}`,
            );
          }
          if (forcedTarget && (cleanContent.trim() || parsedToolCalls.length > 0)) {
            for (const text of forcedBufferedActivity) {
              visibleTurnText += text;
              callOptions?.onChunk?.(text);
              await writer.write(encoder.encode(`data: ${JSON.stringify(callOptions?.surfaceAsAnswer
                ? { type: "stream_event", delta: { text }, session_id: sessionId }
                : { type: "agent_activity", stage: callOptions?.stageLabel ?? "agent", text, session_id: sessionId })}\n\n`));
            }
          }
          return {
            content: cleanContent,
            tool_calls: parsedToolCalls.length > 0 ? parsedToolCalls : undefined,
            // Wrapper-only metadata so callModel can exclude this model on an
            // empty-completion retry. Not part of the CallModelFn contract.
            _modelUsed: actualModelUsed,
            _provider: actualProviderUsed,
            _finishReason: finishSettle.finish_reason,
            _stopReason: finishSettle.stop_reason,
            _truncated: finishSettle.truncated,
            _fallbackRetries: attemptFallbackRetries,
            _fallbackDepth: attemptFallbackDepth,
            _fallbackReason: attemptFallbackReason,
            // M2: optional cache hit tokens when the provider reported them.
            ...(attemptCachedTokens !== undefined ? { _cachedTokens: attemptCachedTokens } : {}),
            // Present only on text-tool turns; pipeline may persist on no-tool turns.
            ...toolParseFlags,
          };
          } finally {
            clearTimeout(firstTokenTimer);
            clearTimeout(turnDeadlineTimer);
            if (finalGraceTimer) clearTimeout(finalGraceTimer);
            if (stageDeadlineTimer) clearTimeout(stageDeadlineTimer);
            streamLiveness.stop();
            cleanupReaderAbort();
            cleanupRequestAbort();
          }
          } catch (error) {
            attemptError = error;
            const name = String((error as { name?: unknown })?.name ?? "");
            if (
              name === "StageBudgetExhaustedError" ||
              name === "StageDeadlineExceededError" ||
              name === "TurnDeadlineExceededError"
            ) {
              runtimeStarvation = true;
            }
            attemptOutcome = name === "FirstTokenTimeoutError"
              ? "first_token_timeout"
              : name === "StreamIdleTimeoutError"
                ? "stream_idle_timeout"
                : name === "VisibleProgressTimeoutError"
                  ? "visible_progress_timeout"
                  : name === "DegenerateStreamError"
                    ? "degenerate_stream"
                    : name === "StageDeadlineExceededError" || name === "StageBudgetExhaustedError"
                      ? "http_error" // stage budget is a hard fail for this attempt
                      : "http_error";
            const failure = error as { model?: unknown; provider?: unknown };
            if (typeof failure?.model === "string") attemptModel = failure.model;
            if (typeof failure?.provider === "string") attemptProvider = failure.provider;
            throw error;
          } finally {
            // F2: close inflight usage window for this attempt (idle after this
            // is free until the next beginStage).
            if (callOptions?.stageLabel) {
              turnBudget.endStage(callOptions.stageLabel as string);
            }
            // One settlement decides, for every consumer below, whether this
            // attempt was a model outcome at all. A stage the Conductor ordered
            // stopped never was: the old gate consulted only the turn-wide
            // signal, so the transport's own StageAbortedError fell through as
            // `http_error` and was recorded against a model that never had the
            // chance to fail. The success path already settled the same attempt
            // (without an error, because there was none); reuse that decision so
            // the two halves cannot disagree.
            const settlement = attemptSettlement ?? settleStageAttempt({
              stageAbort: callOptions?.stageAbort,
              turnAbort: streamAbort.signal,
              error: attemptError,
            });
            const attemptSucceeded = attemptOutcome === "success" || attemptOutcome === "truncated";
            // One bounded line per stopped attempt, whether the pipeline
            // discarded a completed answer or never got one.
            const publication = decideStageOutcomePublication({
              stage: attemptStage ?? callOptions?.stageLabel ?? "agent",
              settlement,
              attemptSucceeded,
            });
            if (publication.warning) {
              console.warn(`[Jarvis Orchestrator] ${publication.warning}`);
            }
            // Runtime starvation is not model failure — do not poison scorecard.
            if (
              attemptStage &&
              attemptModel &&
              attemptProvider &&
              settlement.mayRecordModelAttribution &&
              !runtimeStarvation
            ) {
              const trackedScorecardAttempt = modelScorecard.record(attemptStage, `${attemptProvider}:${attemptModel}`, {
                ok: attemptSucceeded,
                firstTokenMs: attemptFirstTokenMs,
              });
              if (attemptStage === "coordinator") orchLastScorecardAttempt = trackedScorecardAttempt;
              recordInferenceAttempt({
                ts: Date.now(),
                session_id: sessionId,
                run_id: orchestratorAgentRunId,
                stage: attemptStage,
                provider: backendForProvider(attemptProvider, cfg.active_backend),
                model: attemptModel,
                outcome: attemptOutcome,
                latency_ms: Date.now() - stageAttemptStart,
                first_token_ms: attemptFirstTokenMs,
                fallback_attempt: attemptFallbackRetries,
              });
            }
            // Route plan: every settled attempt, including failures, timeouts
            // and stopped stages, so no hop is invisible. A cascade inside
            // the HTTP helper that answered with a different model than the
            // one first picked is a fallback, whatever chose the first.
            const routeAttempt = routePlan.add({
              stage: attemptStage ?? callOptions?.stageLabel ?? "agent",
              provider: attemptProvider ?? "",
              model: attemptModel ?? "",
              choice: attemptInitialModel && attemptModel && attemptModel !== attemptInitialModel
                ? "fallback"
                : attemptRouteChoice,
              outcome: settlement.mayRecordModelAttribution ? attemptOutcome : "stopped",
              answered: attemptSucceeded && settlement.mayRecordModelAttribution,
              duration_ms: Date.now() - stageAttemptStart,
              first_token_ms: attemptFirstTokenMs,
              fallback_reason: attemptFallbackReason,
              error: attemptSucceeded ? undefined : attemptError instanceof Error ? attemptError.message : undefined,
            });
            if (routeAttempt) {
              try {
                await writer.write(encoder.encode(routeAttemptSseFrame(sessionId, routeAttempt)));
              } catch {
                // A closed stream cannot carry the live frame; the terminal
                // summary (or the absence of one) still reflects the plan.
              }
            }
          }
        };

        // CallModelFn seen by the coordinator + pipeline. Adds a bounded
        // empty-completion retry: if a USER-VISIBLE stage (synthesizer) returns a
        // semantically-empty 200 (no content + no tool calls) and we have a
        // fallback cascade, advance PAST that model and try the next one. A model
        // that just returned empty will almost always return empty again, so
        // retrying the same model is pointless — we exclude it. Bounded to one
        // extra advance to cap latency; if both come back empty the pipeline
        // records `empty_completion` and the user gets the friendly retry notice.
        const callModel = async (messages: any[], callOptions?: any) => {
          const routeStage = callOptions?.stageLabel as import("./orchestration/stage-route-policy").RoutingStage | undefined;
          if (routeStage && hasStageRouteOverride(cfg, routeStage)) {
            const excludedModels = new Set<string>(callOptions?.excludeModels ?? []);
            const stageExclusions = combinedStageExclusions(
              stageHealth,
              routeStage,
              excludedModels,
              excludedModelKeys(),
              modelScorecard.unfitKeys(routeStage),
            );
            const primarySetting = cfg.orchestrator.stage_models?.[routeStage];
            const fallbackSetting = cfg.orchestrator.fallback_chains?.[routeStage];
            const needsAutomaticPrimary = primarySetting === undefined || primarySetting === "automatic";
            const needsAutomaticFallbacks = fallbackSetting === undefined || fallbackSetting === "automatic";
            const automatic: { primary?: StageTarget; fallbacks: StageTarget[] } = { fallbacks: [] };

            if (needsAutomaticPrimary || needsAutomaticFallbacks) {
              try {
                const candidates = await routableAgentsWithProviderHealth(cfg);
                const automaticPool = new AgentPool(candidates)
                  .withTrialSampleCounts((agent, trialStage) => modelScorecard.sampleCount(trialStage, `${agent.provider}:${agent.model_id}`))
                  .withReliabilityStats((agent, reliabilityStage) => modelScorecard.reliabilityEntry(reliabilityStage, `${agent.provider}:${agent.model_id}`));
                const cascadeTier = callOptions?.cascadeTier as "cheap" | "strong" | undefined;
                const chain = cascadeTier
                  ? automaticPool.cascadeChain(routeStage, orchestratorTaskType, stageExclusions)
                  : undefined;
                let ollamaAvailable = false;
                let localModels: string[] | undefined;
                if (preferLocalForStage(routeStage)) {
                  try {
                    const health = await checkOllamaHealth(cfg.ollama);
                    ollamaAvailable = health.running;
                    if (ollamaAvailable) {
                      const preferred = [cfg.orchestrator?.conductor?.model, cfg.orchestrator?.conductor?.fallback_model]
                        .filter((model): model is string => typeof model === "string" && model.trim().length > 0);
                      if (preferred.length > 0) {
                        const installed = preferred.filter((model) => health.models.some((name) =>
                          name === model || name.startsWith(`${model.split(":")[0]}:`) || name === model.split(":")[0],
                        ));
                        localModels = installed.length > 0 ? installed : preferred;
                      }
                    }
                  } catch {
                    ollamaAvailable = false;
                  }
                }
                const selected = chain
                  ? (cascadeTier === "cheap" ? chain[0] : chain[chain.length - 1])
                  : automaticPool.pickFor(routeStage, orchestratorTaskType, stageExclusions, {
                      complexity: callOptions?.complexity ?? activeTaskRun.estimatedComplexity ?? "medium",
                      preferStrong: callOptions?.preferStrongModel === true,
                      remainingStageMs: turnBudget.stageRemainingMs(routeStage, Date.now()),
                      ollamaAvailable,
                      localModels,
                    });
                const targetForAgent = (agent: import("./orchestration/agent-pool").OrchestratorAgent | undefined): StageTarget | undefined => {
                  if (!agent) return undefined;
                  if (agent.provider === "ollama" || isHttpProviderId(agent.provider)) {
                    return { provider: agent.provider, model: agent.model_id } as StageTarget;
                  }
                  return undefined;
                };
                automatic.primary = targetForAgent(selected);
                const autoChain = selected
                  ? automaticPool.fallbackChain(selected, routeStage, orchestratorTaskType)
                  : [];
                automatic.fallbacks = autoChain.slice(1)
                  .map(targetForAgent)
                  .filter((candidate): candidate is StageTarget => Boolean(candidate));
              } catch (error) {
                console.warn(`[Jarvis Orchestrator] Automatic stage route selection failed for ${routeStage}: ${error instanceof Error ? error.message : String(error)}`);
              }
              if (needsAutomaticPrimary && !automatic.primary) {
                automatic.primary = cfg.active_backend === "llama_cpp"
                  ? { provider: "llama_cpp", model: cfg.llama_cpp.model }
                  : cfg.active_backend === "ollama"
                    ? { provider: "ollama", model: cfg.ollama.model }
                    : { provider: "openrouter", model: cfg.openrouter.model || "openrouter/free" };
              }
            }

            const routeExclusions = new Set<string>();
            for (const key of stageExclusions) {
              const splitAt = key.indexOf(":");
              if (splitAt <= 0) continue;
              const provider = key.slice(0, splitAt);
              const model = key.slice(splitAt + 1);
              for (const target of [automatic.primary, ...automatic.fallbacks]) {
                if (target && (key === `${target.provider}:${target.model}` || (model === "*" && target.provider === provider))) {
                  routeExclusions.add(stageTargetKey(target));
                }
              }
            }
            const candidates = resolveStageRoute(cfg, routeStage, automatic, routeExclusions)
              .filter((candidate) =>
                !stageExclusions.has(`${candidate.provider}:${candidate.model}`)
                && !stageExclusions.has(`${candidate.provider}:*`),
              );
            let attemptIndex = 0;
            let fallbackReason: string | undefined;
            const routeSignal = callOptions?.stageAbort
              ? AbortSignal.any([streamAbort.signal, callOptions.stageAbort])
              : streamAbort.signal;
            return runStageRoute(candidates, {
              cfg,
              signal: routeSignal,
              deadline: turnBudget.stageStreamDeadlineAt(routeStage, Date.now()) ?? turnBudget.deadlineAt,
              onRejected: (candidate, reason) => {
                attemptIndex += 1;
                fallbackReason = reason;
                const rejection = routePlan.reject(candidate, reason, routeStage);
                if (rejection) {
                  void writer.write(encoder.encode(`data: ${JSON.stringify({ type: "route_rejected", ...rejection, session_id: sessionId })}\n\n`)).catch(() => {});
                }
              },
            }, async (candidate) => {
              const currentAttempt = attemptIndex++;
              try {
                const result = await callModelAttempt(messages, callOptions, new Set(), candidate, currentAttempt, fallbackReason);
                const usable = Boolean(result.content?.trim()) || Boolean(result.tool_calls?.length);
                if (!usable) {
                  fallbackReason = "empty_completion";
                  return { usable: false, reason: "empty_completion" };
                }
                return { usable: true, value: result };
              } catch (error) {
                if (routeSignal.aborted || error instanceof LlamaWarmupError || error instanceof StageDeadlineExceededError || error instanceof StageBudgetExhaustedError || error instanceof TurnDeadlineExceededError) {
                  throw error;
                }
                fallbackReason = error instanceof Error ? error.message : String(error);
                return { usable: false, reason: fallbackReason };
              }
            });
          }
          const canRetryStage = Boolean(callOptions?.stageLabel) && cfg.active_backend !== "ollama" && cfg.active_backend !== "llama_cpp" && cfg.openrouter.enable_fallbacks;
          const canAdvanceEmpty = (callOptions?.surfaceAsAnswer === true || callOptions?.advanceOnEmpty === true) && canRetryStage;
          const exclude = new Set<string>(callOptions?.excludeModels ?? []);
          let last: any;
          for (let retry = 0; ; retry++) {
            try {
              last = await callModelAttempt(messages, callOptions, exclude);
              break;
            } catch (error) {
              // T1.1 / F3: stage budget is a hard stop — do not re-arm the cascade.
              // Burning more candidates after the stage window is gone only adds latency.
              if (
                error instanceof StageDeadlineExceededError ||
                error instanceof StageBudgetExhaustedError
              ) {
                throw error;
              }
              const failure = recoverableStageFailure(error);
              // A stage the Conductor ordered to stop is not a recoverable model
              // failure: advancing the cascade would spend another candidate's
              // turn on work that was already cancelled. An ordinary transport
              // failure settles as in_flight and stays exactly as eligible as it
              // was before.
              const settlement = settleStageAttempt({
                stageAbort: callOptions?.stageAbort,
                turnAbort: streamAbort.signal,
                error,
              });
              if (!failure || !settlement.mayAdvanceFallback || !canRetryStage || retry >= turnBudget.max_stage_attempts - 1 || Date.now() + 5_000 >= turnBudget.deadlineAt) {
                throw error;
              }
              exclude.add(`${failure.provider}:${failure.modelId}`);
              stageHealth.recordFailure(failure);
              console.warn(
                `[Jarvis Orchestrator] ${failure.kind} on ${failure.provider}:${failure.modelId} ` +
                `stage=${failure.stage}; advancing to a different candidate (attempt=${retry + 2})`,
              );
            }
          }
          if (!canAdvanceEmpty) return last;
          // Bounded empty-completion cascade-advance: if a user-visible stage
          // returned a semantically-empty 200 (no content + no tool calls) and
          // we have a fallback cascade, advance PAST that model and try the
          // next one. The loop — its bound, its prompt nudge, its pool/budget
          // stops, and now its stage-settlement stops — lives in
          // `orchestration/empty-cascade-advance.ts`.
          //
          // Final-answer stages may walk more of the pool than internal
          // stages: the 2026-07-16 PM incident (session f458849c) gave up
          // after one advance with ~78s of turn budget left and shipped
          // nothing. The wall-clock guard keeps this from overrunning.
          const maxEmptyAdvances = callOptions?.surfaceAsAnswer === true
            ? 3
            : turnBudget.max_stage_attempts - 1;
          return runEmptyCompletionCascade({
            messages,
            surfaceAsAnswer: callOptions?.surfaceAsAnswer === true,
            stage: callOptions?.stageLabel ?? "agent",
            exclude,
            maxAdvances: maxEmptyAdvances,
            attempt: (nudgedMessages) => callModelAttempt(nudgedMessages, callOptions, exclude),
            stageHealth,
            // Re-read per pass: `abort_stage` can land while an attempt awaits.
            settlement: () =>
              settleStageAttempt({ stageAbort: callOptions?.stageAbort, turnAbort: streamAbort.signal }).settlement,
            budgetExhausted: () => Date.now() + 15_000 >= turnBudget.deadlineAt,
            warn: (message) => console.warn(`[Jarvis Orchestrator] ${message}`),
          }, last);
        };

        // Route the user request through the Fugu-style coordinator. The
        // current executor still consumes a concrete stage list, so null skips
        // and re-entry directives are materialized at the activation boundary.
        // Deterministic capability classification of the RAW current message —
        // NOT `contextMessage` (which prepends history and would let a prior
        // file-read contaminate a follow-up greeting). This is the authoritative
        // signal; the coordinator model's route is advisory.
        // M8: shortCircuit / continuation / advisory / model + attachOwnedPlanning
        // live in coordinator-route-entry (seam extract).
        const activePlanItem = getActivePlanItem(activeTaskRun);
        // T1.7: emit one conductor_health frame when local is enabled but we fall back.
        let conductorHealthEmitted = false;
        const onLocalUnavailable = async (info: { reason: string; sessionId: string }) => {
          if (conductorHealthEmitted) return;
          conductorHealthEmitted = true;
          const health = await persistentConductor.describeHealth();
          console.warn(
            `[Jarvis Orchestrator] local conductor unavailable session=${info.sessionId} reason=${info.reason} ` +
            `available=${health.available} model=${health.model}`,
          );
          await writer.write(encoder.encode(`data: ${JSON.stringify({
            type: "conductor_health",
            available: false,
            enabled: health.enabled,
            reason: info.reason,
            model: health.model,
            session_id: sessionId,
          })}\n\n`));
        };
        const coordinator = new Coordinator(callModel, persistentConductor, onLocalUnavailable, {
          preferPersistentConductor: !hasStageRouteOverride(cfg, "coordinator"),
        });
        const grantedRootsHint = activeTaskRun.sessionGrants?.length
          ? ` Session-granted filesystem roots: ${activeTaskRun.sessionGrants.join(", ")}.`
          : "";
        const workspaceRootHint = `Active filesystem workspace root: ${activeWorkspacePath}. Resolve relative filesystem paths against the ordered allowed roots.${grantedRootsHint}`;
        const memoryHints = mergeSharedContextHints(
          sessionMemory.toSharedContextHints(sessionId, activeWorkspacePath, {
            freshWorkspaceReads: memoryRevalidationPolicy.requires_fresh_workspace_reads,
          }),
          { relevant_memories: [workspaceRootHint] },
        );
        // M8: route-entry owns the decision tree; wall-clock still starts here so
        // run duration includes model-backed coordinator time.
        const coordinatorStartedAt = Date.now();
        const {
          turnReq,
          shortCircuit,
          activePlanPipeline,
          useActivePlanContinuation,
          route: entryRoute,
          coordinatorDurationMs,
          routeSource,
        } = await resolveCoordinatorRouteEntry({
          // Route/turnRequirement must be classified from the SAME effective
          // task as the budget above: a native goal control routes on the
          // accepted goal, and only a matching resume inherits the prior
          // requirement. Ordinary turns pass the raw message unchanged.
          // A matching resume with an INTACT surviving plan hands the route
          // seam an internal continuation cue so it reuses the active TaskPlan
          // as an explicit continuation instead of re-authoring one from the
          // long accepted goal. The cue is routing metadata only: coordinator
          // callbacks/context and every provider input still use the accepted
          // goal via `contextMessage`/`effectiveUserMessage`. A neutral
          // reconstruction-required plan is never routed through active reuse.
          message: matchingResume && activeTaskRun.reconstruction === "none"
            ? "continue"
            : effectiveUserMessage,
          priorRequirement: continuityMode === undefined
            ? (activeTaskRun.requirement ?? continuationRequirements.get(sessionId))
            : matchingResume
              ? (priorTaskRun?.requirement ?? activeTaskRun.requirement)
              : undefined,
          taskRunLive: continuityMode === undefined
            ? !["completed", "failed", "cancelled"].includes(activeTaskRun.status)
            : matchingResume,
          taskRunStatus: activeTaskRun.status,
          taskRunTurnCount: activeTaskRun.turnCount,
          continuationCarry: {
            items: unfinishedPlanItemInputs(activeTaskRun),
            lastWriteTargets: activeTaskRun.lastWriteTargets ?? [],
          },
          activePlanItem: activePlanItem
            ? { acceptanceChecks: activePlanItem.acceptanceChecks }
            : null,
          activePlanItemId: activePlanItem?.id,
          estimatedComplexity: activeTaskRun.estimatedComplexity,
          turnAbort: streamAbort.signal,
          routeViaModel: () =>
            coordinator.route(contextMessage, {
               sessionId,
               rawMessage: effectiveUserMessage,
               history: turnHistory,
               lastOutcome: sessionMemory.getLastOutcome(sessionId),
               sessionMemoryHints: memoryHints,
               signal: streamAbort.signal,
             }),
         });
         let route = entryRoute;
         if (!streamLease.isCurrent() || streamAbort.signal.aborted) await emitCancelled();


        // T1.6: record parse_failure strike so next turn's pickFor / exclude
        // set demotes the pinned coordinator default after one strike.
        if (route.routing_parse_fallback && orchLastModel && orchLastProvider) {
          stageHealth.recordFailure({
            provider: orchLastProvider,
            modelId: orchLastModel,
            stage: "coordinator",
            kind: "parse_failure",
          });
          if (orchLastScorecardAttempt) {
            modelScorecard.revise(orchLastScorecardAttempt, { ok: false });
          } else {
            modelScorecard.record("coordinator", `${orchLastProvider}:${orchLastModel}`, {
              ok: false,
              firstTokenMs: orchLastFirstTokenMs,
            });
          }
          console.warn(
            `[Jarvis Orchestrator] coordinator parse_failure strike ` +
            `${orchLastProvider}:${orchLastModel} — excluded for 5min cooldown`,
          );
        }

        // F5: force-deep-read overrides topology to the research route
        // (executor→synthesizer) so planner/reviewer/supervision tax cannot
        // re-starve. Applied before normalize for telemetry, then re-asserted
        // after normalize because full_execution invariants re-add reviewer.
        if (effectiveForcedDeepRead && !shortCircuit && !useActivePlanContinuation) {
          route = applyForcedDeepReadRoute(route);
          console.log(
            `[Jarvis Orchestrator] forced deep read: direct executor route with extended budget ` +
            `(turn_ms=${turnBudget.turn_ms} executor_ms=${turnBudget.stage_ms.executor ?? "n/a"})`,
          );
        }
        // Throughput: continuation turns of an in-progress deep task with
        // prior evidence skip planner+reviewer ceremony (the plan already
        // exists; ceremony cost 30-60s/turn live and starved synthesis).
        // Active-plan continuation already chose executor[+reviewer]→synthesizer.
        const leanContinuation = !shortCircuit
          && !effectiveForcedDeepRead
          && !useActivePlanContinuation
          && activeTaskRun.depth === "deep"
          && activeTaskRun.turnCount > 1
          && activeTaskRun.evidenceCount > 0;
        if (leanContinuation) {
          route = applyContinuationLeanRoute(route);
          console.log(
            `[Jarvis Orchestrator] continuation lean route: executor→synthesizer ` +
            `(task_turn=${activeTaskRun.turnCount} evidence=${activeTaskRun.evidenceCount})`,
          );
        }
        orchestratorTaskType = route.task_type;
         const normalized = normalizeRoute(
           route,
           turnReq.requirement,
           routeSource,
         );
         if (!streamLease.isCurrent() || streamAbort.signal.aborted) await emitCancelled();
         if (!turnInvalidated() && !continuityLocalTaskRun) {
           sessionMemory.updateTaskRun(sessionId, {
            estimatedComplexity: route.context.estimated_complexity,
          });
         }
        // Owned-runtime-loop (Task 5): seed TaskPlan from intake planning.
        // Simple (low): Conductor-authored items land only when ledger is empty
        // or unusable — never wipe verified/blocked progress on continuation.
        // Complex: brief only — ledger filled after Planner validate in pipeline.
        // Active-plan continuation must not reseed — plan is already expanded.
        // A preserve/resume side turn never seeds durable planning: the seed
        // applies to the ephemeral contract for this turn only.
        if (route.plan_authorship && !useActivePlanContinuation && !turnInvalidated()) {
          const priorPlanItems = activeTaskRun.plan?.items?.length ?? 0;
          const seeded = continuityLocalTaskRun
            ? sessionMemory.beginTaskRunLocalPlanning(activeTaskRun, {
                plan_authorship: route.plan_authorship,
                plan_items: route.plan_items ?? [],
                plan_brief: route.plan_brief,
              })
            : sessionMemory.applyOwnedPlanning(sessionId, {
                plan_authorship: route.plan_authorship,
                plan_items: route.plan_items ?? [],
                plan_brief: route.plan_brief,
              });
          if (seeded) {
            activeTaskRun = seeded;
            const itemCount = seeded.plan?.items.length ?? 0;
            const preserved = route.plan_authorship === "conductor_direct"
              && priorPlanItems > 0
              && itemCount === priorPlanItems
              && seeded.plan?.items.some((i) => i.status === "verified" || i.status === "blocked"
                || (i.repairCycleCount ?? 0) > 0);
            console.log(
              `[Jarvis Orchestrator] TaskPlan ${route.plan_authorship}` +
              (route.plan_authorship === "conductor_direct"
                ? (preserved
                  ? ` preserved ${itemCount} item(s) (continuation — no reseed)`
                  : ` seeded ${itemCount} item(s)`)
                : " brief ready for planner"),
            );
          }
        }
        // Re-assert active-plan / deep-read / lean pipelines after normalize
        // because full_execution invariants re-add reviewer/planner.
        const forcedPipeline = useActivePlanContinuation && activePlanPipeline && !shortCircuit
          ? activePlanPipeline
          : (effectiveForcedDeepRead || leanContinuation) && !shortCircuit
            ? (["executor", "synthesizer"] as StageName[])
            : normalized.pipeline;
        const reconciled = reconcileRouteWithBudget(
          forcedPipeline,
          turnBudget.turn_ms,
          turnBudget.finalization_reserve_ms,
          coordinatorDurationMs,
        );
        if (reconciled.dropped.length > 0) {
          console.warn(
            `[Jarvis Orchestrator] route_budget_reconciled: dropped ${reconciled.dropped.join(",")} ` +
            `(requirement=${turnReq.requirement} turn_ms=${turnBudget.turn_ms})`,
          );
        }
        extendForLocalInference(turnBudget, cfg.active_backend);
        const executablePipeline = reconciled.pipeline;
        const executableRoute = { ...route, pipeline: executablePipeline as typeof route.pipeline };
        const executionProfile: ExecutionProfile = normalized.profile;
        // The cached continuation requirement belongs to the STORED task. A
        // preserve side question must not overwrite it with its own
        // classification; a clear removes the old continuation boundary so a
        // later ordinary continue cannot resurrect the cleared task.
        if (continuityMode === "clear") {
          continuationRequirements.delete(sessionId);
        } else if (continuityMode !== "preserve" && shouldRememberRequirement(shortCircuit)) {
          rememberContinuationRequirement(sessionId, turnReq.requirement);
        }
        console.log(
          `[Jarvis Orchestrator] task_type=${route.task_type} model_route=${route.pipeline.map((s) => s ?? "skip").join("->")}/${route.topology}; ` +
          `requirement=${turnReq.requirement} [${turnReq.signals.join(",")}]; ` +
          `normalized=${executablePipeline.join("->")}/${normalized.topology} profile=${executionProfile} source=${normalized.route_source}`,
        );
        if (normalized.override_reason) {
          console.warn(`[Jarvis Orchestrator] route override: ${normalized.override_reason}`);
        }

        const agentRunId = `run_${crypto.randomUUID()}`;
        orchestratorAgentRunId = agentRunId;
        // Bind the stable Bun run identity to the consumed Goal binding tombstone
        // exactly once so native can verify the terminal association. A binding
        // already attached to a different run is refused (no run).
        if (consumedGoalBinding) {
          const attached = goalRunRegistry.attachRunIdentity(
            consumedGoalBinding.binding_id,
            agentRunId,
          );
          if (!attached) {
            console.warn(
              `[Jarvis] goal binding ${consumedGoalBinding.binding_id} could not attach run identity`,
            );
          }
        }
        selfTuningProposer.initializeTunedConfigs();
        const runFinalizer = new RunFinalizer({
          agentRunId,
          sessionId,
          userRequest: effectiveUserMessage,
          taskType: route.task_type,
          pipeline: executablePipeline as string[],
          route,
          normalizedPipeline: executablePipeline as string[],
          routeSource: normalized.route_source,
          conductorSource: route.conductor_source ?? "api",
          conductorModel: route.conductor_model,
          latencyMs: coordinatorDurationMs,
          requirement: turnReq.requirement,
          store: outcomeCollector.store,
          collector: outcomeCollector,
          learning: conductorLearning,
        });
        orchestratorRunFinalizer = runFinalizer;
        runFinalizer.start();
        const conductorRunId = runFinalizer.runConductorId;
        if (effectiveWorkspaceReadScope) {
          await writer.write(encoder.encode(`data: ${JSON.stringify({
            type: "scope_notice",
            mode: "explicit_allowlist",
            workspace_root: effectiveWorkspaceReadScope.workspaceRoot,
            allowed_paths: effectiveWorkspaceReadScope.allowedPaths,
            allow_root_listing: effectiveWorkspaceReadScope.allowRootListing,
            shell: effectiveWorkspaceReadScope.denyShell ? "denied" : "unchanged",
            network: effectiveWorkspaceReadScope.denyNetwork ? "denied" : "unchanged",
            session_id: sessionId,
            run_id: agentRunId,
          })}\n\n`));
        }
        if (route.routing_parse_fallback) {
          await writer.write(encoder.encode(`data: ${JSON.stringify({
            type: "fallback_notice",
            stage: "coordinator",
            reason: "routing_parse_fallback",
            model: route.conductor_model,
            source: route.conductor_source,
            session_id: sessionId,
            run_id: agentRunId,
          })}\n\n`));
        }
        await writer.write(encoder.encode(`data: ${JSON.stringify({
          type: "conductor_info",
          source: route.conductor_source ?? "api",
          model: route.conductor_model,
          latency_ms: coordinatorDurationMs,
          session_id: sessionId,
          run_id: agentRunId,
        })}\n\n`));
        if (!shortCircuit) {
          const coordinatorSucceeded = !route.routing_parse_fallback;
          // Generate stage-run id before attribution so both rows join.
          const coordinatorStageRunId = `stage_${crypto.randomUUID()}`;
          outcomeCollector.recordStageRun({
            id: coordinatorStageRunId,
            agent_run_id: agentRunId,
            mode_id: "coordinator",
            turn_number: 1,
            input_tokens: countTokens(contextMessage),
            tool_calls_json: "[]",
            duration_ms: coordinatorDurationMs,
            was_successful: coordinatorSucceeded ? 1 : 0,
            had_error: coordinatorSucceeded ? 0 : 1,
            error_message: coordinatorSucceeded ? undefined : "routing_parse_fallback",
          });
          if (orchLastModel && orchLastProvider) {
            conductorLearning.recordStageModel({
              agentRunId,
              stageId: "coordinator",
              stageRunId: coordinatorStageRunId,
              provider: orchLastProvider,
              modelId: orchLastModel,
              durationMs: coordinatorDurationMs,
              firstTokenMs: orchLastFirstTokenMs,
              wasSuccessful: coordinatorSucceeded,
              hadError: !coordinatorSucceeded,
            });
          }
        }
        const instructionSelection = conductorLearning.selectInstructionVariants(
          route.worker_instructions,
          route.task_type,
        );
        runFinalizer.setInstructionVariants(instructionSelection);
        const resolvedSkills = resolveSkillsForTurn(effectiveUserMessage, route.task_type);
        // Staged policy canary arm: ~10% of turns while a canary is active use
        // request-scoped overlay for routing/budget reads (global maps stay production).
        const policyCanaryTurn = conductorLearning.shouldRouteToCanaryPolicy();
        // The canonical run duration must include model-backed routing now that
        // coordinator time is a first-class stage. Starting this clock after
        // route selection would make child stage totals exceed their parent
        // run and corrupt latency/reward feedback.
        const runStartTime = coordinatorStartedAt;

        // Execute the pipeline
        const mergedSharedContext = mergeSharedContextHints(
          mergeSharedContextHints(route.shared_context, memoryHints),
          {
            relevant_memories: [
              `Active filesystem workspace root: ${activeWorkspacePath}. Resolve relative filesystem paths against this root.`,
            ],
          },
        );
        // Request-scoped conductor wiring (Task 11). A fresh bus + live conductor
        // per turn guarantees isolation: a timeout/abort in one request can never
        // leak handlers or abort handles into another request.
        const conductorBus = new ConductorBus();
        const localSupervisor = async (messages: any[]) => {
          if (hasStageRouteOverride(cfg, "coordinator")) {
            const result = await callModel(messages, {
              stageLabel: "coordinator",
              temperature: 0.1,
              max_tokens: 4096,
              suppressActivity: true,
            });
            return {
              content: result.content,
              _provider: result._provider,
              _modelUsed: result._modelUsed,
              _fallbackUsed: result._fallbackUsed,
            };
          }
          const timeoutMs = Math.max(
            1_000,
            cfg.orchestrator.conductor.supervision.supervision_timeout_ms - 250,
          );
          const result = await persistentConductor.supervise(messages, timeoutMs);
          return {
            content: result.content,
            _provider: "ollama",
            _modelUsed: result.model,
            _fallbackUsed: result.fallbackUsed,
          };
        };
        const liveConductor = new LiveConductor(
          callModel,
          conductorBus,
          agentPool,
          cfg.orchestrator.conductor.supervision,
          localSupervisor,
          (attr) => {
            // F7/F10a: make ~20s/run of supervision visible in model_attributions.
            // Single write path (collector) — do not also call recordStageModel
            // or rows would double-insert.
            outcomeCollector.recordModelAttribution({
              id: `attr_${crypto.randomUUID()}`,
              agent_run_id: attr.agentRunId,
              stage_id: "conductor_supervision",
              agent_id: "live_conductor",
              provider: attr.provider ?? "conductor",
              model_id: attr.modelId ?? "supervision",
              was_successful: attr.wasSuccessful ? 1 : 0,
              had_error: attr.hadError ? 1 : 0,
              duration_ms: attr.durationMs,
              fallback_used: attr.fallbackUsed ? 1 : 0,
              escalation_id: attr.escalationId,
            });
          },
        );
        liveConductor.setContext(
          route.task_type,
          route.context.estimated_complexity,
          agentRunId,
        );
        // Bind TaskPlan ledger for per-item grading in afterStage. A
        // preserve/resume side turn binds its ephemeral contract, never the
        // stored task/plan it must not change.
        liveConductor.setPlanContext(
          continuityLocalTaskRun
            ? activeTaskRun
            : sessionMemory.getTaskRun(sessionId) ?? activeTaskRun,
        );
        const executor = new PipelineExecutor(
          callModel,
          runtime,
          ctx,
          {
            bus: conductorBus,
            live: liveConductor,
            reWarmLocalConductor: () => {
              void persistentConductor.warmUp().catch((error) => {
                console.warn(
                  `[Pipeline] post-delegate conductor re-warm failed: ${
                    error instanceof Error ? error.message : String(error)
                  }`,
                );
              });
            },
          },
          // Claude's autonomous executor can run its own tools without the
          // Sessions approval UI. Never take that bypass in interactive chat.
          !ctx.interactive && process.env.JARVIS_ALLOW_UNATTENDED_CLAUDE_TOOLS === "1"
            ? productionExecutorDelegateRuntime
            : undefined,
        );
        const stageStartedAt = new Map<string, number>();
        const onOrchestratorStateChange = async (state: PipelineProgressState) => {
          const now = Date.now();
          if (state.status === "running" && !stageStartedAt.has(state.stage)) {
            stageStartedAt.set(state.stage, now);
          }
          const elapsedMs = Math.max(0, now - (stageStartedAt.get(state.stage) ?? now));
          if (["completed", "done", "failed", "timed_out", "cancelled", "partial"].includes(state.status)) {
            stageStartedAt.delete(state.stage);
          }
          // Stream stage progress back to client — "conductor_replan" (B-02)
          // rides the same event type as an internal, non-user-facing status.
          await writer.write(encoder.encode(`data: ${JSON.stringify({
            type: "orchestrator_stage",
            stage: state.stage,
            status: state.status,
            ...(state.detail ? { detail: state.detail } : {}),
            elapsed_ms: elapsedMs,
            session_id: sessionId
          })}\n\n`));
        };
        const pipelineOptions = {
          topology: normalized.topology,
          executionProfile,
          rawMessage: effectiveUserMessage,
          turnRequirement: turnReq.requirement,
          estimatedComplexity: route.context.estimated_complexity,
          taskRunDepth: activeTaskRun.depth,
          // 2026-07-18: sticky write intent — "re-execute"/"continue" during
          // an implementation task keep the write contract, visibility caps,
          // and effect gate armed even though the follow-up names no mutation.
          taskRunWriteIntent: activeTaskRun.writeIntent === true,
          // Owned-runtime-loop: TaskPlan ledger + planning ownership for this turn.
          // A preserve/resume side turn uses its ephemeral contract so saved plan
          // progress cannot advance from side-question evidence.
          taskRunContract: continuityLocalTaskRun
            ? activeTaskRun
            : sessionMemory.getTaskRun(sessionId) ?? activeTaskRun,
          ownedPlanning: route.plan_authorship
            ? {
                plan_authorship: route.plan_authorship,
                plan_items: route.plan_items ?? [],
                plan_brief: route.plan_brief,
              }
            : undefined,
           onTaskPlanUpdate: (contract: TaskRunContract) => {
             if (!ownsSessionState() || turnInvalidated()) return;
             // Goal-linked runs record a durable checkpoint stage/state so a
             // restart can resume the exact plan position without replaying
             // ambiguous effects. Ordinary goal-less runs are unchanged.
             const withCheckpoint = contract.goal
               ? recordCheckpointStage(
                   contract,
                   getActivePlanItem(contract)?.id ?? contract.checkpoint?.stage ?? null,
                   resolveGoalExecutionState(contract),
                 )
               : contract;
             if (continuityLocalTaskRun) {
               // Side turn: keep the plan mutation ephemeral; never persist it
               // over the stored task run.
               activeTaskRun = withCheckpoint;
               liveConductor.setPlanContext(withCheckpoint);
               return;
             }
             sessionMemory.setTaskRunContract(sessionId, withCheckpoint);
             liveConductor.setPlanContext(withCheckpoint);
           },
          workspaceReadScope: effectiveWorkspaceReadScope,
          turnAbort: streamAbort.signal,
          workerInstructions: instructionSelection.instructions,
          sharedContext: mergedSharedContext,
          sessionMemory: sessionMemory,
          // Phase 4.3: bypass the workspace read-result cache for this turn when
          // a descriptive/unknown project fact requires current source.
          memoryRevalidation: memoryRevalidationPolicy,
          // Phase 4.3 fail-closed synthesis gate. Resolved at the pipeline's
          // pre-synthesis boundary against the ACTUAL applied-selected IDs from
          // the authenticated native registry plus this turn's trusted runtime
          // evidence. A required-but-unvalidated applied selection stops final
          // synthesis rather than letting the final answer rest on it.
          memorySynthesisGate: activeTurnMemory
            ? () => {
                let receipt: ReturnType<typeof nativeMemoryRegistry.receipt> = null;
                try {
                  receipt = nativeMemoryRegistry.receipt(activeTurnMemory.preparationId);
                } catch {
                  receipt = null;
                }
                // Missing/invalid authenticated receipt: the actual applied
                // subset is unknowable. If the prepared turn required current
                // source for relevant project memory we cannot prove it was
                // satisfied, so fail closed. No fallback identity (prepared
                // ids, wildcard, or another turn) is substituted. Ordinary
                // turns without such a prepared selection are unaffected.
                if (!receipt) {
                  if (!memoryRevalidationPolicy.requires_fresh_workspace_reads) return null;
                  return {
                    blocked: true as const,
                    error: memorySynthesisGateError,
                    error_code: "memory_revalidation_unavailable",
                  };
                }
                const appliedPolicy = appliedRevalidationPolicy(
                  memoryRevalidationPolicy,
                  receipt.applied_selected_ids,
                );
                if (!appliedPolicy.requires_fresh_workspace_reads) return null;
                let assessment: MemoryRevalidationResult;
                if (memoryRevalidationUntrusted) {
                  assessment = unavailableForUntrustedTransport(appliedPolicy);
                } else {
                  try {
                    assessment = assessMemoryRevalidation(
                      appliedPolicy,
                      observedToolCallRecords,
                      receipt.runtime_evidence,
                      message,
                      activeWorkspacePath,
                    );
                  } catch {
                    assessment = {
                      state: "unavailable",
                      memory_ids: appliedPolicy.memory_ids,
                      evidence_tool_call_ids: [],
                      reason_code: "unsupported_evidence_path",
                    };
                  }
                }
                if (assessment.state === "fresh_evidence") return null;
                return {
                  blocked: true as const,
                  error: memorySynthesisGateError,
                  error_code: "memory_revalidation_unavailable",
                };
              }
            : undefined,
          sessionGrants: activeTaskRun.sessionGrants,
          workspaceRoot: activeWorkspacePath,
          // F6 latency: a low-complexity turn's synthesis does not need the
          // strongest (slowest) synthesizer — route it to the cheap/fast tier
          // like trivial short-circuits and workspace reads already do. Medium/
          // high complexity keep the strong model.
          preferFastSynthesizer: routeSource === "trivial_short_circuit"
            || Boolean(effectiveWorkspaceReadScope)
            || route.context.estimated_complexity === "low",
          distilledSkillsBlock: resolvedSkills.promptBlock,
          // Ephemeral recall snapshot rides only to the delegate's final CLI
          // boundary (and is refit there); never TaskRun/contextMessage/caches.
          // The delegate is an external CLI that runs its own tools, so
          // freshness-required project memory is excluded fail-closed.
          turnMemory: untrustedEligibleEnvelope ?? undefined,
          onMemoryApplied: (observation: MemoryAppliedObservation) => observeTurnMemoryObservation(observation),
          maxRecursionDepth: cfg.orchestrator.max_recursion_depth,
          maxReviewRepairRounds: cfg.orchestrator.max_review_repair_rounds,
          // Task 2.4: the executor reports evidence progress into the live
          // budget so a progressing deep read earns more time (bounded).
          // All deadline readers below use turnBudget.deadlineAt directly,
          // so extensions propagate to subsequent stage calls.
          turnBudget,
          onRecursion: async (event: PipelineRecursionEvent) => {
            await writer.write(encoder.encode(`data: ${JSON.stringify({
              type: "orchestrator_recursion",
              depth: event.depth,
              status: event.status,
              reenter_stage: event.reenter_stage,
              critique: event.critique,
              session_id: sessionId
            })}\n\n`));
          },
          onDirective: async (directive: ConductorDirective, stage: StageName) => {
            recordConductorDirective({
              ts: Date.now(),
              session_id: sessionId,
              stage,
              directive_type: directive.type,
              reason: "reason" in directive ? directive.reason : undefined,
              new_remaining: directive.type === "reroute" ? directive.newRemaining : undefined,
              inject_for_stage: directive.type === "inject_context" ? directive.forStage : undefined,
            });
            await writer.write(encoder.encode(`data: ${JSON.stringify({
              type: "conductor_directive",
              directive,
              stage,
              session_id: sessionId,
            })}\n\n`));
          },
        };

        // T2.4: route ALL orchestrator turns through runPipelineWithReplanning.
        // Trigger-free turns take the first-iteration no-op path: normalize →
        // executeSegment → finalize. Pre-declaration gate removed so mid-run
        // triggers (evidence / executor / reviewer) can fire.
        // Canary arm wraps the pipeline so agent-pool score/timeout reads prefer
        // activeSnapshotForArm("canary") without permanently mutating global maps.
        let pipelineResult;
        try {
          pipelineResult = await conductorLearning.runTurnWithPolicyArm(
            policyCanaryTurn ? "canary" : "production",
            () =>
              runPipelineWithReplanning({
                contextMessage,
                initialDecision: executableRoute,
                turnRequirement: turnReq.requirement,
                coordinator,
                routeOptions: {
                  sessionId,
                  rawMessage: effectiveUserMessage,
                  history: turnHistory,
                   lastOutcome: sessionMemory.getLastOutcome(sessionId),
                   sessionMemoryHints: memoryHints,
                   signal: streamAbort.signal,
                 },
                executor,
                agentRunId,
                onStateChange: onOrchestratorStateChange,
                baseOptions: pipelineOptions,
                maxReplans: cfg.orchestrator.max_conductor_replans,
                // B-04: hand the per-session counter the session id so the
                // loop can enforce the per-session cap and persist a
                // `replan_events` row per re-invocation.
                sessionCounter: replanCounter,
                sessionId,
                // A replan can replace the instruction set the A/B selector
                // chose. Record what the remaining workers were actually sent
                // so completion attribution never claims the route's original
                // text was executed.
                onInstructionsRevised: (report) => runFinalizer.setExecutedInstructions(report),
              }),
          );
        } finally {
          // Always tear down the request-scoped conductor wiring so subscribers
          // and abort handles cannot leak across turns/requests.
          conductorBus.clear();
        }
        const result = pipelineResult;
        if (result.cancelled) {
          await emitCancelled();
        }

        // Audit item 2 latency diagnosis: monotonic timings for the work that
        // runs after the answer streamed and before the terminal SSE frame.
        // Diagnostic only — ordering and outcome semantics below are unchanged.
        const turnTiming = createTurnTiming(agentRunId);

        // Record metrics and propose tuning options
        const duration = Date.now() - runStartTime;
        let turnMetrics = {
          tokens_in: 0,
          tokens_out: 0,
          tokens_total: 0,
          tool_calls: 0,
          stage_duration_ms: 0,
          failed_attempts: 0,
          fallback_successes: 0,
        };
        let stageRuns: ReturnType<typeof outcomeCollector["store"]["getStageRuns"]> = [];
        let modelAttributions: ReturnType<typeof outcomeCollector["store"]["getModelAttributions"]> = [];
        try {
          stageRuns = outcomeCollector["store"].getStageRuns(agentRunId);
          modelAttributions = outcomeCollector["store"].getModelAttributions(agentRunId);
          turnMetrics = summarizeTurnMetrics({ stages: stageRuns, attributions: modelAttributions });
        } catch {}

        // Truthful run outcome. An empty/degraded run must NOT be recorded as a
        // success — that poisons the self-tuning signal. `completed:1` only means
        // the run finished; `outcome` records whether it actually succeeded.
        const terminalPipelineFailure = isTerminalPipelineErrorCode(result.error_code);
        // A no-write effect-gate failure is terminal. Any nonempty answer on
        // that result predates the fence (typically planner prose), so it is
        // neither retained as the run's final answer nor exposed over SSE.
        const trimmedAnswer = terminalPipelineFailure ? "" : (result.answer?.trim() || "");

        // Cross-turn no-progress verdict (Task 1.3), computed BEFORE the
        // outcome is persisted: the incident's non-answer turns were recorded
        // as `success` in agent_runs (confirmed in self-tuning.db — runs
        // run_5ed78a81/run_931c0741, 2026-07-12T13:40-13:41Z), so the
        // self-tuner was actively rewarding the repetition loop. A repeated
        // turn is recorded as `degraded`, which also keeps it out of skill
        // distillation (success-gated below).
        const evidenceBearing = turnReq.requirement === "workspace_read" || turnReq.requirement === "full_execution";
        const evidenceKeys = (result.toolCalls ?? [])
          .filter((c) => !c.is_error)
          .map((c) => `${c.name}:${JSON.stringify(c.arguments)}`);
        const repetitionVerdict = evidenceBearing && trimmedAnswer && !result.error
          ? assessRepetition(repetitionStore.lastSignature(sessionId), trimmedAnswer, evidenceKeys)
          : { repeated: false, similarity: 0, newEvidence: false };

        // T0.2: persist truthful outcome including `partial` (truncated stream,
        // stage timeout, token cap). Learning/reward keeps a 3-way vocabulary
        // and maps partial→degraded only at the reward boundary below.
        const pipelineOutcome: "success" | "degraded" | "failed" | "partial" =
          result.verifiedAtLimit
            ? "success"
            : result.outcome ?? (result.error || !trimmedAnswer ? "failed" : "success");
        const successfulToolCalls = (result.toolCalls ?? [])
          .filter((call) => !call.is_error && call.output.trim().length > 0);
        // Task acceptance must use the same evidence semantics as the
        // executor's pre-synthesis fence: deep workspace work requires
        // distinct source-content targets, while full execution can count a
        // successful mutation/tool result as progress. Listings and repeated
        // metadata calls must never satisfy a deep-read contract.
        const evidenceAssessment = assessWorkspaceEvidence(
          result.toolCalls,
          activeTaskRun.depth === "deep" ? `${message}\ncomprehensive deep-read continuation` : message,
          activeWorkspacePath,
        );
        // 2026-08-04 (run_085afdac / addendum B2): this scored 0 for any
        // requirement outside workspace_read / full_execution. The deterministic
        // answer_only fallback therefore recorded a turn with 30 successful tool
        // calls as zero-evidence, F9's pause did not apply, the contract went
        // terminal, and the next "continue please" minted a fresh run with
        // writeIntent false. Evidence is what the turn DID, not how it was classified.
        const distinctSuccessful = new Set(
          successfulToolCalls.map((call) => `${call.name}:${JSON.stringify(call.arguments)}`),
        ).size;
        const evidenceCount = turnReq.requirement === "workspace_read"
          ? (activeTaskRun.depth === "deep"
            ? evidenceAssessment.contentReads
            : evidenceAssessment.contentReads + evidenceAssessment.listings)
          : distinctSuccessful;
        // 2026-08-04: carry what this turn actually mutated into the contract so
        // the next continuation turn can re-read it instead of rediscovering.
        const turnWriteTargets = successfulToolCalls
          .filter((call) => TURN_WRITE_TOOLS.has(call.name))
          .flatMap((call) => collectToolPathTargets(call.arguments));
         if (ownsSessionState() && !turnInvalidated() && turnWriteTargets.length > 0 && !continuityLocalTaskRun) {
           sessionMemory.updateTaskRun(sessionId, {
            lastWriteTargets: recordWriteTargets(
              sessionMemory.getTaskRun(sessionId) ?? activeTaskRun,
              turnWriteTargets,
            ).lastWriteTargets,
          });
        }
        const taskAcceptance = assessTaskRunAcceptance({
          requirement: turnReq.requirement,
          depth: activeTaskRun.depth,
          pipelineOutcome,
          answer: trimmedAnswer,
          evidenceCount,
        });
        // Prefer the post-pipeline TaskPlan ledger over turn-level acceptance:
        // synthesizer prose must not mark multi-item plans completed while
        // items remain pending/blocked. Latest contract may have mid-turn
        // plan mutations via onTaskPlanUpdate.
         const latestTaskRun = continuityLocalTaskRun
           ? activeTaskRun
           : ownsSessionState()
             ? sessionMemory.getTaskRun(sessionId) ?? activeTaskRun
             : activeTaskRun;
        const reconciledStatus = reconcileTaskRunStatus({
          contract: latestTaskRun,
          turnAcceptanceStatus: taskAcceptance.status,
          forcePaused: repetitionVerdict.repeated,
        });
        // Single fail-closed completion decision: TaskPlan openness, sticky
        // write intent, repetition, and verification gate must all agree
        // before a write run can persist as completed/success.
        const writeIntent = latestTaskRun.writeIntent === true;
        // 2026-08-05: `writeIntent` alone let a lost contract wave a write turn
        // through as success with check_tier="none" (Perihelion run_0c34370a —
        // 21 writes, never compiled). Landed writes and the turn's own
        // requirement are ground truth the contract cannot erase.
        const wroteCode = successfulToolCalls.some((call) => TURN_WRITE_TOOLS.has(call.name));
        const decision = decideCompletion({
          pipelineOutcome,
          reconciledStatus,
          writeIntent,
          wroteCode,
          requirement: turnReq.requirement,
          repeated: repetitionVerdict.repeated,
          checkResult: result.checkResult,
          readBackVerified: dataFileReadBackVerified(successfulToolCalls),
        });
        // Task 5.3: verification-gated reward floor. Apply only when the floor
        // is *stricter* than decideCompletion — never promote partial
        // (write_unverified / open plan / pipeline_partial) to success.
        const reward = result.checkResult
          ? mapCheckToReward(
              result.checkResult,
              cfg.orchestrator.verification?.tier_reward ?? {
                existing: 1,
                builtin: 1,
                synth: 0.5,
                none: 0,
              },
              result.reviewerAccepted === true,
            )
          : null;
        // A weaker check still lowers a verified-at-limit result.
        const verifiedRunOutcome = applyStricterOutcomeFloor(
          result.verifiedAtLimit ? "success" : decision.runOutcome,
          reward?.outcomeFloor,
        );
         if (ownsSessionState() && !turnInvalidated() && !continuityLocalTaskRun) {
           sessionMemory.updateTaskRun(sessionId, {
             status: decision.taskStatus,
             evidenceCount,
             lastOutcome: verifiedRunOutcome,
             lastTurnId: agentRunId,
           });
         }
        // Reward boundary: partial folds to degraded so reward math / conductor
        // learning stay on the historical 3-way vocabulary.
        const rewardOutcome: "success" | "degraded" | "failed" =
          verifiedRunOutcome === "partial" ? "degraded" : verifiedRunOutcome;
        // Phase B: scalar ground-truth reward (B1–B3). Offline-replayable from
        // the stored snapshot embedded in reward_json. No model-judged terms.
        const writeRequiredForReward =
          writeIntent
          || wroteCode
          || turnReq.requirement === "full_execution";
        const rewardTargetPaths = resolveTaskTargetPaths({
          request: message,
          planTexts: [
            latestTaskRun.objective ?? "",
            ...(latestTaskRun.plan?.items ?? []).map(
              (item) => `${item.title ?? ""} ${item.description ?? ""}`,
            ),
          ],
          // 2026-08-06: widen with files the executor demonstrably read this
          // run — see resolveTaskTargetPaths's readPaths doc. Fixes tier2b
          // pkg_discount/pkg_auth scoring zero for a correct hidden-dependency
          // fix the plan never named in advance.
          readPaths: collectReadToolPaths(result.toolCalls ?? []),
        });
        const runRewardSnapshot = buildStoredRunRewardSnapshot({
          writeRequired: writeRequiredForReward,
          // Prefer real content-fingerprint diffs when the pipeline threaded
          // write_effects; fall back to tool-call success only when empty.
          effects: result.writeEffects ?? [],
          toolCalls: result.toolCalls ?? [],
          targetPaths: rewardTargetPaths,
          workspaceRoot: activeWorkspacePath,
          check: result.checkResult
            ? {
              tier: result.checkResult.tier,
              ran: result.checkResult.ran,
              passed: result.checkResult.passed,
            }
            : null,
          plan: planEvidenceFromItems(latestTaskRun.plan?.items),
          declaredOutcome: verifiedRunOutcome,
        });
        const runReward = computeRunRewardFromStored(runRewardSnapshot);
        const runRewardJson = JSON.stringify({
          snapshot: runRewardSnapshot,
          breakdown: JSON.parse(serializeRunRewardBreakdown(runReward)),
        });
        const finalOutputForLog = trimmedAnswer || result.error || `(no output: ${result.error_code ?? "empty_completion"})`;
         if (ownsSessionState() && !turnInvalidated() && !continuityLocalTaskRun) {
           sessionMemory.recordPipelineOutcome(sessionId, {
             outcome: rewardOutcome,
             errorCode: result.error_code,
             error: result.error,
             answer: trimmedAnswer,
             completion_reason: decision.reason,
           });
         }
        const terminalStatus = turnTiming.measure("run_finalize", () => runFinalizer.finalize({
          finalOutput: finalOutputForLog,
          durationMs: duration,
          toolCallsCount: turnMetrics.tool_calls,
          tokenCount: turnMetrics.tokens_total,
          outcome: verifiedRunOutcome,
          verifiedVia: reward?.verifiedVia,
          checkTier: reward?.checkTier,
          checkDeclinedReason: result.checkResult?.declinedReason,
          rewardScore: runReward.score,
          rewardJson: runRewardJson,
          stageRuns,
          modelAttributions,
          instructionVariants: instructionSelection,
        }));
        if (conductorRunId && terminalStatus === "claimed") {
          // Staged policy lifecycle on the live request path:
          // - canary arm → noteCanaryPolicyOutcome (may auto-promote/rollback)
          // - candidate/shadow → noteEligiblePolicyOutcome with live-turn
          //   provenance; only candidate executions or replay receipts qualify
          // Instruction A/B + capability deltas stay immediate in optimizeAndApply.
          const policySuccess = rewardOutcome === "success";
          const policyStore = getPolicyVersionStore();
          const policyCandidate = policyStore.candidate;
          const livePolicyEvidence: PolicyEvidence | undefined = policyCandidate
            ? {
                evidenceId: `turn_${agentRunId}`,
                policyId: policyCandidate.id,
                policyVersion: policyCandidate.version,
                patch: policyCandidate.patch,
                source: "live_turn",
                arm: policyCanaryTurn ? "canary" : "production",
                runId: agentRunId,
                sessionId,
                taskType: route.task_type,
                outcome: rewardOutcome,
              }
            : undefined;
          if (policyStore.canary?.stage === "canary") {
            const arm = policyCanaryTurn ? "canary" : "production";
            const transition = conductorLearning.noteCanaryPolicyOutcome(arm, policySuccess);
            if (transition.action === "promoted" || transition.action === "rolled_back") {
              console.log(
                `[Jarvis Orchestrator] Staged policy ${transition.action}: ${transition.reason} ` +
                `(version=${transition.version?.id ?? "none"})`,
              );
            }
          } else if (
            policyStore.candidate &&
            (policyStore.candidate.stage === "candidate" || policyStore.candidate.stage === "shadow")
          ) {
            const transition = conductorLearning.noteEligiblePolicyOutcome(
              rewardOutcome,
              livePolicyEvidence,
            );
            if (
              transition.action === "entered_shadow" ||
              transition.action === "entered_canary" ||
              transition.action === "rejected"
            ) {
              console.log(
                `[Jarvis Orchestrator] Staged policy ${transition.action}: ${transition.reason} ` +
                `(version=${transition.version?.id ?? "none"})`,
              );
            }
          }
          const heuristic = await turnTiming.measureAsync("optimize_and_apply", () =>
            conductorLearning.optimizeAndApply(
              agentRunId,
              route.task_type,
              cfg.orchestrator.agents ?? [],
            ),
          );
          if (heuristic.proposals.length > 0) {
            console.log(
              `[Jarvis Orchestrator] Phase 4 heuristics applied: ${heuristic.proposals.length} proposals, ` +
              `${heuristic.agentsAdjusted} agent adjustments, ${heuristic.fallbackBoostsApplied} fallback boosts`,
            );
          }
        }
        const distillCfg = cfg.orchestrator.skill_distillation;
        if (terminalStatus === "claimed" && distillCfg?.enabled && verifiedRunOutcome === "success" && taskAcceptance.accepted && !repetitionVerdict.repeated) {
          const stageRunsForDistill = stageRuns;
          const candidate = distillSkillCandidate({
            agentRunId,
            sessionId,
            taskType: route.task_type,
            userRequest: effectiveUserMessage,
            workerInstructions: route.worker_instructions,
            stageRuns: stageRunsForDistill,
            runOutcome: rewardOutcome,
            taskRunAccepted: taskAcceptance.accepted,
            turnRequirement: turnReq.requirement,
          }, distillCfg);
          if (candidate) {
            if (distillCfg.auto_promote) {
              // Fail closed: a candidate produced here has no user-authorized
              // accepted proof attached, so we must not auto-promote it. Leave
              // the just-created candidate unchanged and surface an explicit
              // evidence_required state awaiting accepted proof. No model or
              // judge call is made from this path.
              console.log(
                `[Jarvis Orchestrator] Distilled skill candidate ${candidate.id} (confidence=${candidate.confidence.toFixed(2)}); ` +
                `auto_promote skipped: evidence_required, awaiting accepted proof`,
              );
            } else {
              // Default (organism loop v1 safety fix): heuristic screen only.
              // Junk is rejected immediately via the same 6 gates as before;
              // candidates that clear them stay in "candidate" status and
              // wait for an explicit operator Promote action
              // (POST /skills/candidates/:id/promote), which adds the
              // semantic judge gate before anything can inject into prompts.
              const heuristic = evaluateSkillPromotion(candidate, distillCfg);
              if (!heuristic.promote && candidate.status === "candidate") {
                updateSkillCandidateStatus(candidate.id, "rejected", heuristic.score, heuristic.reason, heuristic.detail);
              }
              console.log(
                `[Jarvis Orchestrator] Distilled skill candidate ${candidate.id} (confidence=${candidate.confidence.toFixed(2)}); ` +
                `heuristic screen: ${heuristic.promote ? "passed, awaiting operator promote" : `rejected (${heuristic.reason})`}`,
              );
            }
          }
        }
        if (terminalStatus === "claimed") {
          await turnTiming.measureAsync("self_tuning_proposals", () =>
            selfTuningProposer.proposeAndApply(agentRunId, route.task_type, {
              learningEnabled: cfg.orchestrator.conductor_learning?.enabled !== false,
            }),
          );
        }

        // Write final done messages
        await turnTiming.measureAsync("pre_terminal_frames", async () => {
        await writer.write(encoder.encode(`data: ${JSON.stringify({
          type: "orchestration_metrics",
          run_id: agentRunId,
          ...actualInferenceRouteTelemetry({
            provider: orchLastProvider,
            model: orchLastModel,
            firstVisibleTokenMs: orchLastFirstTokenMs,
          }),
          duration_ms: duration,
          stage_duration_ms: turnMetrics.stage_duration_ms,
          tokens_in: turnMetrics.tokens_in,
          tokens_out: turnMetrics.tokens_out,
          tokens_total: turnMetrics.tokens_total,
          tool_calls: (result.toolCalls ?? []).length,
          fallback_retries: orchFallbackRetryCount,
          fallback_events: orchFallbackEvents,
          fallback_reason: orchLastFallbackReason,
          fallback_model: orchLastFallbackModel,
          scope_mode: effectiveWorkspaceReadScope ? "explicit_allowlist" : "inferred",
          scope_compliant: effectiveWorkspaceReadScope
            ? (result.toolCalls ?? []).every((call) => call.error_code !== "policy_denied")
            : undefined,
          executed_tools: (result.toolCalls ?? [])
            .filter((call) => call.error_code !== "policy_denied")
            .slice(0, 25)
            .map((call) => ({
              name: call.name,
              path: typeof call.arguments?.path === "string" ? call.arguments.path : undefined,
              ok: !call.is_error,
              error_code: call.error_code,
            })),
          session_id: sessionId,
        })}\n\n`));
        await writer.write(encoder.encode(`data: ${JSON.stringify({ type: "agent_run_id", agent_run_id: agentRunId, session_id: sessionId })}\n\n`));
        });
        // `tail_before_terminal` is pipeline-return → immediately before the
        // branch-specific terminal work below (inference bookkeeping,
        // recordMemoryTerminal, terminal send). It is NOT last-token →
        // terminal: the answer streamed during the synthesizer stage, inside
        // the recorded run duration, before this timing started.
        turnTiming.markTotal("tail_before_terminal");
        if (terminalPipelineFailure) {
          console.error(`[Jarvis Orchestrator] session=${sessionId} failed: ${result.error_code}`);
          recordInference({
            ts: Date.now(),
            backend: backendForProvider(orchLastProvider, cfg.active_backend),
            model: orchLastModel ?? (cfg.active_backend === "openrouter"
              ? (cfg.openrouter.model ?? "openrouter/free")
              : cfg.ollama.model),
            ok: false,
            latency_ms: duration,
            tokens_in: turnMetrics.tokens_in,
            tokens_out: turnMetrics.tokens_out,
            fallback_used: orchFallbackEvents > 0,
            retry_count: orchFallbackRetryCount,
            fallback_model: orchLastFallbackModel,
            error: result.error_code,
          });
          repetitionStore.recordOutcome(sessionId, message, result.error_code);
          recordMemoryTerminal("failed", result.error_code ?? null);
          await turnTiming.measureAsync("terminal_send", () => finishWithRunOutcome(session, {
            result: "",
            outcome: "failed",
            errorCode: result.error_code,
            repeated: false,
            reason: decision.reason,
            route: routePlan.summary(),
            isError: true,
          }));
        } else if (result.error) {
          // Turn-fatal failure (e.g. auth rejected on every stage): surface a
          // real error frame so the UI shows a banner instead of dropping the
          // failure text into the chat bubble as if it were an answer.
          console.error(`[Jarvis Orchestrator] session=${sessionId} failed: ${result.error}`);
          recordInference({
            ts: Date.now(),
            // Attribute the failure to the actual provider the orchestrator
            // routed through, not the user's `cfg.active_backend`. The pool
            // can route planner/executor/synthesizer defaults through
            // opencode_zen / opencode_go, and those backends are otherwise
            // invisible to `/health/inference` (Backend type previously only
            // listed ollama / openrouter / claude_cli).
            backend: backendForProvider(orchLastProvider, cfg.active_backend),
            model: orchLastModel ?? (cfg.active_backend === "openrouter"
              ? (cfg.openrouter.model ?? "openrouter/free")
              : cfg.ollama.model),
            ok: false,
            latency_ms: duration,
            tokens_in: turnMetrics.tokens_in,
            tokens_out: turnMetrics.tokens_out,
            fallback_used: orchFallbackEvents > 0,
            retry_count: orchFallbackRetryCount,
            fallback_model: orchLastFallbackModel,
            error: result.error.slice(0, 200),
          });
          // Task 3.3: remember what failed and why, so a near-identical
          // retry can be short-circuited instead of re-run.
          repetitionStore.recordOutcome(sessionId, message, result.error_code ?? "stage_error");
          // 2026-07-13 live-benchmark finding: this frame previously carried
          // no `code`, so a client (or this repo's own benchmark script)
          // could see a turn failed but never WHY — the same information
          // the short-circuit memo already tracks server-side.
          recordMemoryTerminal("failed", result.error_code ?? null);
          const errorText = result.error;
          await turnTiming.measureAsync("terminal_send", () => finishWithRunOutcome(session, {
            result: errorText,
            outcome: verifiedRunOutcome === "success" ? "failed" : verifiedRunOutcome,
            errorCode: result.error_code,
            repeated: false,
            reason: decision.reason,
            route: routePlan.summary(),
            isError: true,
          }));
        } else if (!trimmedAnswer) {
          // Empty (non-fatal) completion: show the friendly retry notice, but
          // record the inference as a FAILURE so telemetry is truthful (the run
          // outcome above is already `failed`/`empty_completion`).
          console.warn(`[Jarvis Orchestrator] Pipeline returned empty answer session=${sessionId} (outcome=${verifiedRunOutcome}, code=${result.error_code ?? "empty_completion"}) — surfacing fallback`);
          recordInference({
            ts: Date.now(),
            // See note above: attribute to the actual provider so the
            // empty-completion failure is correctly bucketed.
            backend: backendForProvider(orchLastProvider, cfg.active_backend),
            model: orchLastModel ?? (cfg.active_backend === "openrouter"
              ? (cfg.openrouter.model ?? "openrouter/free")
              : cfg.ollama.model),
            ok: false,
            latency_ms: duration,
            tokens_in: turnMetrics.tokens_in,
            tokens_out: turnMetrics.tokens_out,
            fallback_used: orchFallbackEvents > 0,
            retry_count: orchFallbackRetryCount,
            fallback_model: orchLastFallbackModel,
            error: result.error_code ?? "empty_completion",
          });
          repetitionStore.recordOutcome(sessionId, message, result.error_code ?? "empty_completion");
          // With the evidence-digest salvage in runSynthesizerStage, reaching
          // this branch means the run gathered NO usable evidence either. Be
          // honest about the cause instead of always blaming a transient
          // model issue (the 2026-07-16 PM incident showed this exact notice
          // three turns in a row while deadline exhaustion was the cause).
          const noOutputNotice = result.error_code === "turn_deadline" || result.error_code === "stage_window_exhausted"
            ? "The turn ran out of time before producing an answer, and no workspace evidence was gathered to summarize. A narrower request (name a specific file or directory) fits the budget better."
            : "The orchestrator completed but produced no output. This may be a transient model issue. Try your request again.";
          recordMemoryTerminal(terminalStatusForRunOutcome(verifiedRunOutcome), result.error_code ?? null);
          // The notice stays in the result text, but the frame must not say
          // success. The 2026-11-07 re-run of "2+2" hit this branch and the
          // client received subtype success with no reason and no route.
          await turnTiming.measureAsync("terminal_send", () => finishWithRunOutcome(session, {
            result: noOutputNotice,
            outcome: verifiedRunOutcome,
            errorCode: result.error_code ?? "empty_completion",
            repeated: repetitionVerdict.repeated,
            reason: decision.reason,
            route: routePlan.summary(),
          }));
        } else {
          // Success path. The orchestrator runs many model calls per user
          // turn (planner, executor, reviewer, synthesizer, recursion_critique,
          // etc.); the per-stage tokens are already tracked in the
          // self-tuning collector (`stage_runs` table). The record below
          // is a per-TURN summary for `/health/inference` — it tells the
          // operator that "yes, the orchestrator answered a question, and
          // the final answer came from this provider." Without it the
          // success path was invisible to the inference observability layer,
          // so a healthy turn left the metrics window at the previous
          // failure's stale data.
          recordInference({
            ts: Date.now(),
            // Same mapping as the error/empty paths — attribute to the
            // actual provider the orchestrator routed through, not the
            // user's `cfg.active_backend`.
            backend: backendForProvider(orchLastProvider, cfg.active_backend),
            model: orchLastModel ?? (cfg.active_backend === "openrouter"
              ? (cfg.openrouter.model ?? "openrouter/free")
              : cfg.ollama.model),
            ok: verifiedRunOutcome === "success",
            latency_ms: duration,
            tokens_in: turnMetrics.tokens_in,
            tokens_out: turnMetrics.tokens_out,
            fallback_used: orchFallbackEvents > 0,
            retry_count: orchFallbackRetryCount,
            fallback_model: orchLastFallbackModel,
          });

          // Cross-turn no-progress guard (2026-07-12 incident, Task 1.3):
          // a turn that produced a real answer can still be a no-progress
          // repeat of the last turn — same non-answer text, zero new
          // evidence gathered. The verdict was computed above (before
          // outcome persistence, so a repeat is durably `degraded`); this
          // branch acts on it. Only evidence-bearing turn types are checked;
          // conversational/answer_only turns never gather tool evidence and
          // are exempt by design.
          let finalAnswer = trimmedAnswer || result.answer;
          if (repetitionVerdict.repeated) {
            console.warn(`[Jarvis Orchestrator] no-progress repetition detected session=${sessionId} similarity=${repetitionVerdict.similarity.toFixed(2)} — refusing to re-emit`);
            finalAnswer =
              "I produced essentially the same answer as last turn without gathering any new evidence, so repeating it would waste your time. " +
              "The underlying problem: the execution stage did not read the files it needed. " +
              "Tell me a specific file or directory to start from, or say 'force deep read' to retry with extended budgets.";
          } else if (evidenceBearing) {
            // Only record on the non-repeated path, and only for
            // evidence-bearing turn types: the stored signature must always
            // reflect the last DISTINCT evidence-bearing answer actually
            // shown to the user — never the canned refusal message above
            // (or a third consecutive distinct-but-still-looping answer
            // would be compared against the refusal text instead of the
            // real prior answer), and never a conversational/answer_only
            // turn's unrelated text (or a chatty aside between two
            // workspace_read attempts would silently reset the comparison
            // baseline and defeat detection across the gap).
            repetitionStore.record(sessionId, trimmedAnswer, evidenceKeys);
          }

          // Task 3.3: a repeated turn records its failure code so the NEXT
          // identical retry short-circuits before the pipeline; a genuine
          // success clears the memo (errorCode undefined).
          repetitionStore.recordOutcome(sessionId, message, repetitionVerdict.repeated ? "no_progress_repetition" : undefined);

          // Tag priority: a no-progress repeat always wins the SSE
          // subtype/code, even when `result.outcome` is independently
          // "partial" (e.g. a rewriter-stage timeout on a turn that also
          // happens to be a repeat) — `finalAnswer` was already replaced
          // with the refusal text above, so the tag must match.
          recordMemoryTerminal(
            terminalStatusForRunOutcome(verifiedRunOutcome),
            repetitionVerdict.repeated ? "no_progress_repetition" : (result.error_code ?? null),
          );
          // Audit item 2: keep the run's real reason on every non-success
          // terminal. Previously only `partial` forwarded `result.error_code`,
          // so a `degraded` run emitted `subtype: "partial"` with no code and
          // the client invented `inference_partial`. `success` still reports
          // no code and an unreported reason is still reported as unreported.
          await turnTiming.measureAsync("terminal_send", () => finishWithRunOutcome(session, {
            result: finalAnswer,
            outcome: verifiedRunOutcome,
            errorCode: result.error_code,
            repeated: repetitionVerdict.repeated,
            reason: verifiedRunOutcome === "success" ? null : decision.reason,
            route: routePlan.summary(),
          }));
        }
        return;
      }

      // ── Ollama / OpenRouter path ─────────────────────────────────
      // The direct loop needs the same local-model window as the orchestrator.
      extendForLocalInference(turnBudget, cfg.active_backend);
      const originalHistory = [...turnHistory];
      let activeHistory = [...turnHistory];
      // DD-042 / DD-T2: this turn's ask and tool results are appended only to
      // activeHistory (never originalHistory), so the cached pre-turn rebuild
      // must run no later than the first loop iteration of the turn.
      let inTurnHistoryAppended = false;
      let currentPrompt = message;
      const mainModelName = isOllama ? ollamaTarget!.modelName : resolvedOpenRouterModel ?? cfg.openrouter.model;
      const openRouterEffective = !isOllama
        ? await resolveEffectiveOpenRouterRequestConfig(cfg, mainModelName, [], { surface })
        : null;
      let turnCount = 0;
      let loopDone = false;
      let fullText = "";
      const modelSupportsNativeTools = isOllama
        ? (ollamaTarget?.supportsNativeTools ?? false)
        : openRouterEffective?.supports_tools ?? isOpenRouterModelSupportsTools(mainModelName);
      let useTextToolProtocol = !modelSupportsNativeTools;
      let forcedWebSearchDone = false;
      let forcedLocalInspectionDone = false;
      let emptyFinalAnswerRetryDone = false;
      let forceFinalAnswerOnly = false;
      let verifiedWebSearchDone = false;
      let toolExecutionCount = 0;
      let lengthRecoveryUsed = false;
      let inspectionRedirectUsed = false;
      let previousRequestRedundantInspection = false;
      const workRequest = isArtifactRequest(message) || isSelectorWork(message);
      const seenReads: Array<{ path: string; start: number; end: number }> = [];
      const seenInspectionCalls = new Set<string>();
      const repeatedReadRange = (path: string, start: number, end: number): boolean => {
        const repeated = repeatedReadRedirect({ path, start, end, seen: seenReads, missing: [], used: false }).redirect;
        seenReads.push({ path, start, end });
        return repeated;
      };
      const redirectAfterInspectionRequests = (statuses: boolean[]): string => {
        const currentRequestRedundant = statuses.length > 0 && statuses.every(Boolean);
        const decision = repeatedInspectionRedirect({
          previousRequestRedundant: previousRequestRedundantInspection,
          currentRequestRedundant,
          missing: workRequest && !ctx.write_effects?.some((effect) => effect.changed)
            ? ["the change you were asked to make"] : [],
          used: inspectionRedirectUsed,
        });
        previousRequestRedundantInspection = currentRequestRedundant;
        if (decision.redirect) inspectionRedirectUsed = true;
        return decision.note;
      };
      // DD-088: `<tool_call>` blocks the model emitted that could not be
      // parsed. They never execute, but they are reported and stop a turn
      // with no other calls from settling as a clean success.
      let rejectedTextCallCount = 0;
      sessionCostInfo = null;
      let prevToolCallCount = 0;  // Track tools called in previous turn for nudge logic
      lastFallbackRetries = 0;
      lastFallbackModel = undefined;
      const requiresVerifiedWebSearch = cfg.tools.enabled && hasExplicitWebSearchIntent(message);
      const requiresLocalToolUse = cfg.tools.enabled && hasLocalWorkspaceToolIntent(message);
      if (isLlamaCpp) extendForLocalInference(turnBudget, cfg.active_backend);

       const cachedTextToolInstructions = cfg.tools.enabled && useTextToolProtocol
        ? buildTextToolInstructions(runtime.listTools())
        : "";

      while (!loopDone && turnCount < MAX_TOOL_EXECUTION_TURNS) {
        ensureTurnBudget("agent_loop");
        turnCount++;
        _turnStart = Date.now();
        const baseUrl = isOllama
          ? ollamaTarget!.chatUrl
          : `${cfg.openrouter.base_url}/chat/completions`;
        const modelName = mainModelName;

        const textToolInstructions = !forceFinalAnswerOnly ? cachedTextToolInstructions : "";
        const effectiveSystemPrompt = [systemPrompt, textToolInstructions].filter(Boolean).join("\n\n");
        const messages: Array<any> = [];
        const compactProfile = cfg.profiles?.[cfg.active_profile];
        // ── Auto-compaction: summarize when context is filling up ──
        try {
        const compactCtx = cfg.llama_cpp.context_window ?? compactProfile?.context_window ?? cfg.ollama?.options?.num_ctx ?? 16384;
          // First, check if we can apply cached compaction on originalHistory
          const cached = compactionCache.get(sessionId);
          const cachedApply = applyCachedCompaction({
            activeHistory,
            originalHistory,
            cached,
            inTurnHistoryAppended,
          });
          if (cachedApply.applied) {
            activeHistory = cachedApply.history;
            console.log(`[Jarvis] Applied cached compaction for session ${sessionId}, history reduced to ${activeHistory.length} messages`);
          }

          const totalChars = activeHistory.reduce((sum, m) => sum + (m.content?.length ?? 0), 0);
          const estimatedTokens = Math.ceil(totalChars / 4);
          if (estimatedTokens > compactCtx * 0.8) {
            console.warn(`[Jarvis] Context at ~${estimatedTokens}/${compactCtx} tokens, compacting history (${activeHistory.length} messages)`);
            const keepRecent = 20;

            let uncompactedCountToCompact = activeHistory.length - keepRecent;
            if (cached && originalHistory.length >= cached.originalLength && getMessagesHash(originalHistory.slice(0, cached.originalLength)) === cached.prefixHash) {
              uncompactedCountToCompact = cached.originalLength + (activeHistory.length - keepRecent - 1);
            }

            const prefixToCompact = originalHistory.slice(0, uncompactedCountToCompact);
            const prefixHash = getMessagesHash(prefixToCompact);

            activeHistory = await compactHistory(
              activeHistory, cfg, isOllama && !isLlamaCpp, isLlamaCpp, ollamaTarget, resolvedOpenRouterModel,
              keepRecent,
              streamAbort.signal,
              () => {
                if (!llamaWarmupBudgetGranted) {
                  llamaWarmupBudgetGranted = true;
                  extendTurnForLlamaWarmup(turnBudget, "agent_loop", LLAMA_WARMUP_BUDGET_MS);
                }
                void streamWrite(`data: ${JSON.stringify({ type: "model_warming", session_id: sessionId })}\n\n`);
              },
            );

            // Store the new compaction result in the cache
            if (activeHistory[0]?.role === "system" && activeHistory[0]?.content?.startsWith("[Previous conversation summary]")) {
              compactionCache.set(sessionId, {
                originalLength: uncompactedCountToCompact,
                prefixHash,
                summary: activeHistory[0],
              });
            }

            console.log(`[Jarvis] Compacted to ${activeHistory.length} messages`);
          }
        } catch (compactionErr: any) {
          if (compactionErr instanceof LlamaWarmupError) throw compactionErr;
          console.warn(`[Jarvis] Compaction failed, continuing without: ${compactionErr.message}`);
        }

        const num_ctx = isOllama
          ? (isLlamaCpp ? cfg.llama_cpp.context_window : compactProfile?.context_window ?? cfg.ollama?.options?.num_ctx ?? 16384)
          : (openRouterEffective?.context_length ?? 16384);
        const previousLength = activeHistory.length;
        // DD-102: the fitted result carries the turn being answered, so pass
        // `currentPrompt` (what is actually about to be sent), not the original
        // `message` (which is already in activeHistory on later loop passes).
        const fitted = optimizeContextWindow(activeHistory, effectiveSystemPrompt, currentPrompt, num_ctx);
        if (!fitted.ok) {
          // Fail closed with a visible reason instead of sending a request
          // whose only content is system text.
          throw new ContextTooSmallError(fitted);
        }
        activeHistory = fitted.messages;
        // The current turn now lives in activeHistory; the loop must not append
        // it a second time, and later branches re-read it from history.
        currentPrompt = "";
        if (activeHistory.length < previousLength) {
          console.warn(`[Jarvis] Optimizing context: truncated history from ${previousLength} to ${activeHistory.length} messages (context window: ${num_ctx})`);
        }
        // M2 cache-stable prompt assembly (stable prefix order):
        //   [runtime facts] → [tool text instructions] → [stage/identity system + sandbox]
        //     → [history] → [turn]
        // Only the tail changes between turns → prompt cache stays warm for the prefix.
        {
          const effectiveTextTools = !forceFinalAnswerOnly ? cachedTextToolInstructions : "";
          const sandboxBlock = buildSandboxPermissions(cfg, activeWorkspacePath);
          const stageSystem = [cfg.system_prompt, sandboxBlock].filter(Boolean).join("\n\n");
          const staticPrefix = [
            runtimeFactsSystemMessage(cfg),
            effectiveTextTools,
            stageSystem,
          ].filter(Boolean).join("\n\n");
          messages.push({ role: "system", content: staticPrefix });
          // Preserve compaction summaries and memory system messages from history unchanged
          for (const msg of activeHistory) {
            if (msg.role === "system") {
              messages.push(msg);
            }
          }
          // Non-system history
          messages.push(...activeHistory.filter(m => m.role !== "system"));
        }
        // DD-102: the current turn was already placed in activeHistory by
        // optimizeContextWindow (and `currentPrompt` cleared), so it is part of
        // the non-system history pushed above — never append it twice and never
        // send a request without it.

        // ── Silent tool nudge: if previous turn called tools but stopped
        // without completing the task, inject a reminder to continue.
        if (!forceFinalAnswerOnly && turnCount > 1 && prevToolCallCount > 0 && !loopDone) {
          // Check if the most recent assistant message had tool calls
          const lastAssistant = [...activeHistory].reverse().find((m: any) => m.role === "assistant");
          const lastHadTools = lastAssistant && (lastAssistant as any).tool_calls && (lastAssistant as any).tool_calls.length > 0;
          // Check if that assistant message also had text (incomplete response)
          const lastHadText = lastAssistant && (lastAssistant as any).content && (lastAssistant as any).content.trim().length > 0;
          if (lastHadTools && lastHadText) {
            messages.push({
              role: "system",
              content: "[Reminder: You started calling tools but the task is not complete. Continue with the next required tool call. Do not summarize — just execute the remaining tools.]",
            });
            console.log(`[Jarvis] Injected tool continuation nudge session=${sessionId} turn=${turnCount}`);
          }
        }

        const normalizedMessages = normalizeMessagesForLLM(messages);
        const requestBody: Record<string, any> = { model: modelName, messages: normalizedMessages, stream: true };
        if (isOllama) {
          if (isLlamaCpp) {
            requestBody.max_tokens = normalizeLlamaOutputTokens(cfg.max_tokens);
            requestBody.temperature = effectiveTemp;
            if (cfg.top_p !== undefined) requestBody.top_p = cfg.top_p;
            requestBody.cache_prompt = true;
          } else {
            await applyOutputMaxTokens(requestBody, cfg, true, modelName, normalizedMessages);
            requestBody.temperature = effectiveTemp;
            if (cfg.top_p !== undefined) requestBody.top_p = cfg.top_p;
            const activeProfile = cfg.profiles?.[cfg.active_profile];
            requestBody.options = {
              temperature: effectiveTemp,
              top_p: cfg.top_p ?? 0.95,
              num_ctx: activeProfile?.context_window ?? cfg.ollama.options?.num_ctx ?? 8192,
            };
          }
        } else {
          await applyOpenRouterRequestConfig(requestBody, cfg, modelName, normalizedMessages, {
            requestedTemperature: effectiveTemp,
            requestedTopP: cfg.top_p,
            surface,
          });
        }

        // Pass API-safe native schemas until a backend proves it needs text fallback.
        if (cfg.tools.enabled && !useTextToolProtocol && !forceFinalAnswerOnly) {
          requestBody.tools = toApiTools(runtime.listTools());
          if (!isOllama) {
            await applyOpenRouterRequestConfig(requestBody, cfg, modelName, normalizedMessages, {
              requestedTemperature: effectiveTemp,
              requestedTopP: cfg.top_p,
              surface,
            });
          }
        }

        applyComparisonGeneration(requestBody, cfg);
        // ── Ephemeral native memory at the final direct-provider boundary ──
        // Injected after compaction, context optimization, and normalization.
        // The cascade path refits + attaches independently per candidate; the
        // single-provider path fits inline. `requestBody` stays memory-free as
        // the clean base so a candidate/retry never re-fits a list already
        // carrying memory. activeHistory/originalHistory stay untouched.
        const directUseFallback = !isOllama && cfg.openrouter.enable_fallbacks;
        const directOutputReserve = typeof requestBody.max_tokens === "number"
          ? requestBody.max_tokens
          : typeof requestBody.max_completion_tokens === "number"
            ? requestBody.max_completion_tokens
            : cfg.max_tokens;
        // Phase 4.3: only attach project descriptive/unknown memory that is
        // already supported by THIS turn's authenticated canonical reads. The
        // filtered envelope removes unsupported selections before they can
        // reach the provider, so a streamed answer can never rest on them.
        const directEligibleEnvelope = trustedEligibleEnvelope();
        const directMemoryFallback = directEligibleEnvelope && directUseFallback
          ? {
              envelope: directEligibleEnvelope,
              // No stage ceiling and no primary-model fallback: each candidate
              // uses its own catalog context, otherwise the conservative floor.
              contextCeilingTokens: null,
              fallbackContextWindowFor: (): number | null => null,
              outputReserveTokens: directOutputReserve,
              onApplied: (observation: MemoryAppliedObservation) => observeTurnMemoryObservation(observation),
            }
          : undefined;
        if (directEligibleEnvelope && !directUseFallback) {
          const attached = attachTurnMemory(directEligibleEnvelope, normalizedMessages, requestBody.tools, num_ctx, directOutputReserve);
          if (attached.applied) {
            requestBody.messages = attached.messages;
            observeTurnMemoryApplied("agent_loop", attached.applied);
          }
        }

        const headers: Record<string, string> = { "Content-Type": "application/json" };
        if (isOllama && !isLlamaCpp) headers.Authorization = "Bearer ollama";
        else if (!isLlamaCpp) headers.Authorization = `Bearer ${cfg.openrouter.api_key}`;
        if (!isOllama) {
          headers["HTTP-Referer"] = cfg.openrouter.site_url || "http://localhost:19877";
          headers["X-Title"] = cfg.openrouter.site_name || "Jarvis";
        }

        const useFallback = directUseFallback;
        const requestTimeout = isOllama ? MODEL_REQUEST_TIMEOUT_MS : (cfg.openrouter.timeout_ms || MODEL_REQUEST_TIMEOUT_MS);
        const directAttemptStartedAt = Date.now();
        let directFallbackObserved = false;
        let directPhysicalAttemptIndex = 0;
        let directPreviousFailure: string | undefined;
        const ctrl = new AbortController();
        const requestBudgetMs = computeBoundedRequestTimeoutMs("agent_loop", turnBudget, requestTimeout);
        let turnDeadlineAbortedRequest = false;
        const transportBudgetMs = isLlamaCpp
          ? directLocalPrefillRemainingMs(directAttemptStartedAt, requestBudgetMs, turnBudget.deadlineAt, Date.now())
          : requestBudgetMs;
        const timeout = setTimeout(() => {
          turnDeadlineAbortedRequest = Date.now() >= turnBudget.deadlineAt;
          ctrl.abort();
        }, transportBudgetMs);
        const cleanupRequestAbort = registerAbortHandler(streamAbort.signal, () => ctrl.abort());

        let fetchRes: Response;
        let actualModelUsed = modelName;
        // Mirror to the outer-scope hoisted variable so the catch block can
        // read the actual model used when the turn errored. The `let` above
        // is block-scoped to the `while` body and invisible to the catch.
        lastActualModelUsed = actualModelUsed;

        try {
          if (useFallback) {
            ensureTurnBudget("agent_loop_fallback");
            const result = await chatCompletionWithFallback(cfg, requestBody, ctrl.signal, {
              stage: "agent_loop",
              deadlineAt: turnBudget.deadlineAt,
              turnBudgetMs: TOTAL_TURN_TIMEOUT_MS,
              memory: directMemoryFallback,
              onAttempt: (observation) => {
                directFallbackObserved = true;
                const choice: RouteChoice = directPhysicalAttemptIndex++ === 0 ? "configured" : "fallback";
                if (observation.outcome === "response") {
                  pendingDirectRoute = {
                    provider: observation.provider,
                    model: observation.model,
                    choice,
                    startedAt: Date.now() - observation.duration_ms,
                  };
                  return;
                }
                directPreviousFailure = observation.error ?? observation.outcome;
                const attempt = routePlan.add({
                  stage: "agent_loop",
                  provider: observation.provider,
                  model: observation.model,
                  choice,
                  outcome: observation.outcome,
                  duration_ms: observation.duration_ms,
                  fallback_reason: choice === "fallback" ? directPreviousFailure : undefined,
                  error: observation.error,
                });
                if (attempt) void writer.write(encoder.encode(routeAttemptSseFrame(sessionId, attempt))).catch(() => {});
              },
            });
            fetchRes = result.response;
            actualModelUsed = result.model_used;
            lastActualModelUsed = result.model_used;
            // Track the actual provider the cascade engaged so the per-turn
            // `recordInference` call can attribute the request correctly. The
            // cascade can hop providers (openrouter → opencode_zen → opencode_go
            // via the 2026-06-24 cross-provider fallback), and `cfg.active_backend`
            // alone would mis-bucket every non-openrouter turn.
            lastProviderUsed = result.provider_used;
            lastFallbackRetries = result.retries;
            if (result.retries > 0) {
              lastFallbackModel = result.model_used;
              console.log(`[OpenRouter] Used model ${result.model_used} (provider=${result.provider_used}) after ${result.retries} retry attempt(s)`);
              await writer.write(encoder.encode(`data: ${JSON.stringify({ type: "fallback_notice", model: result.model_used, provider: result.provider_used, retries: result.retries, session_id: sessionId })}\n\n`));
            }
          } else {
            // Non-fallback path: still record the provider we targeted. For
            // ollama that's "ollama"; for openrouter it's "openrouter". This
            // covers the case where fallbacks are disabled in config but the
            // request still happens (recordInference needs SOMETHING to bucket
            // the turn under).
            lastProviderUsed = isLlamaCpp ? "llama_cpp" : isOllama ? "ollama" : "openrouter";
            if (isLlamaCpp) {
              applyLlamaGenerationBounds(requestBody, cfg.llama_cpp.context_window, cfg.llama_cpp.reasoning_budget);
            }
            const directRequest = () => fetch(baseUrl, { method: "POST", headers, body: JSON.stringify(requestBody), signal: ctrl.signal });
            fetchRes = isLlamaCpp
              ? await withLlamaWarmup("agent_loop", ctrl.signal, directRequest)
              : await directRequest();
            pendingDirectRoute = {
              provider: lastProviderUsed,
              model: actualModelUsed,
              choice: "configured",
              startedAt: directAttemptStartedAt,
            };
          }
        } catch (fetchErr: any) {
          clearTimeout(timeout);
          cleanupRequestAbort();
          if (!useFallback && !directFallbackObserved && !pendingDirectRoute && lastProviderUsed && actualModelUsed) {
            const attempt = routePlan.add({
              stage: "agent_loop",
              provider: lastProviderUsed,
              model: actualModelUsed,
              choice: directPhysicalAttemptIndex++ === 0 ? "configured" : "fallback",
              outcome: streamAbort.signal.aborted ? "cancelled" : "http_error",
              duration_ms: Date.now() - directAttemptStartedAt,
              fallback_reason: directPreviousFailure,
              error: fetchErr instanceof Error ? fetchErr.message : String(fetchErr),
            });
            if (attempt) void writer.write(encoder.encode(routeAttemptSseFrame(sessionId, attempt))).catch(() => {});
          }
          if (fetchErr.name === "AbortError" && streamAbort.signal.aborted) {
            await emitCancelled();
          }
          if (turnDeadlineAbortedRequest || Date.now() >= turnBudget.deadlineAt) {
            throw new TurnDeadlineExceededError("agent_loop_request", TOTAL_TURN_TIMEOUT_MS);
          }
          if (fetchErr.name === "AbortError") {
            const cause = classifyBodyAbort({
              cancelled: false,
              turnBudget: false,
              semanticSeen: false,
            });
            if (isLlamaCpp && cause === "stalled") {
              throw new FirstTokenTimeoutError(modelName, "agent_loop", transportBudgetMs, lastProviderUsed);
            }
            throw new Error(requestTimeoutMessage(requestBudgetMs));
          }
          if (isOllama && (fetchErr.message?.includes("ECONNREFUSED") || fetchErr.message?.includes("fetch failed"))) {
            throw new Error(isLlamaCpp
              ? `Cannot connect to llama.cpp at ${baseUrl}. Make sure the local llama.cpp server is running.`
              : `Cannot connect to Ollama. Tried: ${ollamaTarget?.tried.join("; ") || baseUrl}. Make sure Ollama is running and the model is pulled (ollama pull ${modelName}).`);
          }
          throw fetchErr;
        }

        if (!fetchRes.ok) {
          const errText = await fetchRes.text();
          clearTimeout(timeout);
          
          if (isNativeToolProtocolUnsupportedError(fetchRes.status, errText) && requestBody.tools) {
            cleanupRequestAbort();
            if (pendingDirectRoute) {
              const attempt = routePlan.add({
                stage: "agent_loop",
                provider: pendingDirectRoute.provider,
                model: pendingDirectRoute.model,
                choice: pendingDirectRoute.choice,
                outcome: "http_error",
                duration_ms: Date.now() - pendingDirectRoute.startedAt,
                error: `HTTP ${fetchRes.status}: ${errText.slice(0, 200)}`,
              });
              if (attempt) void writer.write(encoder.encode(routeAttemptSseFrame(sessionId, attempt))).catch(() => {});
              pendingDirectRoute = undefined;
            }
            markNativeToolProtocolUnsupported(
              isLlamaCpp ? "llama_cpp" : isOllama ? "ollama" : "openrouter",
              actualModelUsed,
            );
            console.warn(`[Jarvis] Model ${actualModelUsed} does not support native tools. Retrying without tools...`);
            delete requestBody.tools;
            useTextToolProtocol = true;
            const instructions = buildTextToolInstructions(runtime.listTools());
            // Rebuild from the CLEAN base, add text-tool instructions, then
            // refit against the changed system/tool cost and attach exactly one
            // new carrier. Never reuse the initial applied IDs.
            const retryBase = normalizedMessages.map((m: any) => ({ ...m }));
            const retrySystemIndex = retryBase.findIndex((m: any) => m.role === "system");
            if (retrySystemIndex >= 0) {
              retryBase[retrySystemIndex] = {
                ...retryBase[retrySystemIndex],
                content: [retryBase[retrySystemIndex].content, instructions].filter(Boolean).join("\n\n"),
              };
            } else {
              retryBase.unshift({ role: "system", content: instructions });
            }
            const retryOutputReserve = typeof requestBody.max_tokens === "number"
              ? requestBody.max_tokens
              : typeof requestBody.max_completion_tokens === "number"
                ? requestBody.max_completion_tokens
                : cfg.max_tokens;
            const retryAttached = attachTurnMemory(trustedEligibleEnvelope(), retryBase, undefined, num_ctx, retryOutputReserve);
            requestBody.messages = retryAttached.applied ? retryAttached.messages : retryBase;
            if (retryAttached.applied) {
              observeTurnMemoryApplied("agent_loop:retry", retryAttached.applied);
            }
            const retryCtrl = new AbortController();
            // Recompute immediately before the fallback fetch. Time consumed by
            // the first request must not be re-granted to this retry.
            const retryRequestBudgetMs = computeBoundedRequestTimeoutMs("agent_loop", turnBudget, requestTimeout);
            const retryTimeout = setTimeout(() => retryCtrl.abort(), retryRequestBudgetMs);
            const cleanupRetryAbort = registerAbortHandler(streamAbort.signal, () => retryCtrl.abort());
            try {
              pendingDirectRoute = {
                provider: lastProviderUsed ?? (isLlamaCpp ? "llama_cpp" : isOllama ? "ollama" : "openrouter"),
                model: actualModelUsed,
                choice: "fallback",
                startedAt: Date.now(),
              };
              if (isLlamaCpp) {
                applyLlamaGenerationBounds(requestBody, cfg.llama_cpp.context_window, cfg.llama_cpp.reasoning_budget);
              }
              const retryRequest = () => fetch(baseUrl, { method: "POST", headers, body: JSON.stringify(requestBody), signal: retryCtrl.signal });
              fetchRes = isLlamaCpp
                ? await withLlamaWarmup("agent_loop", retryCtrl.signal, retryRequest)
                : await retryRequest();
              if (!fetchRes.ok) {
                const retryErrText = await fetchRes.text();
                clearTimeout(retryTimeout);
                cleanupRetryAbort();
                throw new Error(`API ${fetchRes.status}: ${retryErrText.slice(0, 300)}`);
              }
              clearTimeout(retryTimeout);
              cleanupRetryAbort();
            } catch (retryErr: any) {
              clearTimeout(retryTimeout);
              cleanupRetryAbort();
              if (retryErr.name === "AbortError" && streamAbort.signal.aborted) {
                await emitCancelled();
              }
              if (retryErr.name === "AbortError") {
                throw new Error(requestTimeoutMessage(retryRequestBudgetMs));
              }
              throw retryErr;
            }
          } else {
            cleanupRequestAbort();
            if (!useFallback && pendingDirectRoute) {
              const attempt = routePlan.add({
                stage: "agent_loop",
                provider: pendingDirectRoute.provider,
                model: pendingDirectRoute.model,
                choice: pendingDirectRoute.choice,
                outcome: "http_error",
                duration_ms: Date.now() - pendingDirectRoute.startedAt,
                error: `HTTP ${fetchRes.status}: ${errText.slice(0, 200)}`,
              });
              if (attempt) void writer.write(encoder.encode(routeAttemptSseFrame(sessionId, attempt))).catch(() => {});
              pendingDirectRoute = undefined;
            }
            if (fetchRes.status === 404 && isOllama) throw new Error(`Model "${modelName}" not found in Ollama. Run: ollama pull ${modelName}`);
            if (fetchRes.status === 401) throw new Error(`Authentication failed. ${isOllama ? "Ollama accepts any key." : "Check your OpenRouter API key."}`);
            if (fetchRes.status === 429) throw new Error(`Rate limited by ${isOllama ? "Ollama" : "OpenRouter"}. ${useFallback ? "All fallback models also exhausted." : "Enable fallback models in settings."}`);
            if (fetchRes.status === 503) throw new Error(`${isOllama ? "Ollama" : "OpenRouter"} is overloaded. ${useFallback ? "All fallback models also unavailable." : "Try again shortly."}`);
            throw new Error(`API ${fetchRes.status}: ${errText.slice(0, 300)}`);
          }
        }

        const reader = fetchRes.body?.getReader();
        if (!reader) {
          cleanupRequestAbort();
          throw new Error("No response body from API");
        }
        cleanupRequestAbort();
        clearTimeout(timeout);
        const cancelReader = createIdempotentReaderCancel(reader);
        const cleanupReaderAbort = registerAbortHandler(streamAbort.signal, () => {
          void cancelReader("Session turn cancelled");
        });

        const textPipe = session.newTextPipe(cfg.reasoning.enabled);
        const decoder = new TextDecoder();
        let buffer = "";
        let turnText = "";
        let firstTokenReceived = false;
        // Agent Loop first-token watchdog. The Agent Loop fetches
        // directly (bypassing chatCompletionWithFallback), so the
        // cascade-advance logic in openrouter.ts does not cover this
        // path. Aborting on the per-model first-token window of
        // silence from the response body surfaces a clear error to
        // the caller instead of the pre-fix silent 5-min stall.
        //
        // Apply the per-model first-token override (planner/synthesizer
        // defaults get 55s; the rest stay on the global 30s). The
        // override MUST be applied to the `setTimeout` delay itself —
        // a previous revision only used the resolved value in the log
        // message, so slow cold-starts were still aborted at 30s
        // despite the override being "in effect". `firstTokenTimeoutFor`
        // clamps to [1_000, 60_000] so this watchdog can never fire
        // after the outer 60s stream-stall watchdog would have.
        const firstTokenMs = isLlamaCpp
          ? directLocalPrefillRemainingMs(directAttemptStartedAt, requestBudgetMs, turnBudget.deadlineAt, Date.now())
          : firstTokenTimeoutFor(
            new AgentPool(await routableAgentsWithProviderHealth(cfg)),
            modelName,
            MODEL_FIRST_TOKEN_TIMEOUT_MS,
            60_000,
            lastProviderUsed,
          );
        // P0-B (2026-07-02): see FirstTokenTimeoutError in this file.
        // The previous build called `streamAbort.abort("First-token timeout")`
        // from inside this timer — same abort domain as the user Stop
        // button. A hung model therefore emitted `cancelled`, the UI
        // dropped it (no handler), and the user saw a silent blank bubble.
        // The watchdog now lives in its own abort domain
        // (per-read-loop `reader.cancel()` only); the read loop checks the
        // flag below and throws FirstTokenTimeoutError, which the outer
        // `streamJarvis` catch block surfaces as a structured
        // `error` frame with `code: "first_token_timeout"`.
        let firstTokenTimeoutFired = false;
        let turnDeadlineExceeded = false;
        const firstTokenTimer = setTimeout(() => {
          if (!firstTokenReceived && !streamAbort.signal.aborted) {
            if (isLlamaCpp && Date.now() >= turnBudget.deadlineAt) turnDeadlineExceeded = true;
            else firstTokenTimeoutFired = true;
            console.warn(`[Jarvis Agent Loop] First-token timeout (${firstTokenMs / 1000}s) on model=${modelName} — aborting stream`);
            cancelReader("First-token timeout").catch(() => {});
          }
        }, firstTokenMs);
        let streamIdleTimeoutFired = false;
        // Intra-stream degeneration guard (stream-degeneration.ts): see the
        // matching comment in the orchestrator callModel read loop above.
        let degenerateCheckCounter = 0;
        let degenerateStreamDetected = false;
        let visibleProgressTimeoutFired = false;
        let localReasoningLimitExceeded = false;
        let localFinishReason: string | undefined;
        const localDisplay = isLlamaCpp ? localTextDisplay(actualModelUsed) : undefined;
        const localReasoning = isLlamaCpp ? createLocalReasoningGuard(requestBody.reasoning_budget_tokens) : undefined;
        const streamLiveness = createStreamLivenessTracker({
          interTokenMs: MODEL_INTER_TOKEN_TIMEOUT_MS,
          visibleMs: MODEL_VISIBLE_PROGRESS_TIMEOUT_MS,
          watchVisible: isLlamaCpp,
          onTransportStall: () => {
            streamIdleTimeoutFired = true;
            void cancelReader("Inter-token timeout");
          },
          onVisibleStall: () => {
            visibleProgressTimeoutFired = true;
            void cancelReader("Visible-progress timeout");
          },
        });
        const markSemanticProgress = (visible = true) => {
          if (!firstTokenReceived) {
            firstTokenReceived = true;
            clearTimeout(firstTokenTimer);
          }
          if (visible) streamLiveness.onVisibleProgress();
          else streamLiveness.onTransportProgress();
        };
        const generationDeadlineAt = isLlamaCpp
          ? turnBudget.deadlineAt - turnBudget.finalization_reserve_ms
          : turnBudget.deadlineAt;
        const turnDeadlineTimer = setTimeout(() => {
          if (!streamAbort.signal.aborted) {
            turnDeadlineExceeded = true;
            cancelReader("Turn deadline exceeded").catch(() => {});
          }
        }, Math.max(0, generationDeadlineAt - Date.now()));
        let activeToolCalls: any[] = [];
        const holdVisibleText = !forceFinalAnswerOnly
          && ((requiresVerifiedWebSearch && !verifiedWebSearchDone)
            || (requiresLocalToolUse && toolExecutionCount === 0));
        const emitVisibleText = async (text: string) => {
          if (!text) return;
          await textPipe.push(text);
        };
        const completeReasoning = async () => {
          await textPipe.finish();
        };

        try {
          while (true) {
            if (streamAbort.signal.aborted) {
              await emitCancelled();
            }
            let readResult: ReadableStreamReadResult<Uint8Array>;
            try {
              readResult = await reader.read();
            } catch (readErr: any) {
              const aborted = readErr?.name === "AbortError" || /aborted/i.test(String(readErr?.message ?? ""));
              if (!aborted) throw readErr;
              const cause = classifyBodyAbort({
                cancelled: streamAbort.signal.aborted,
                turnBudget: turnDeadlineExceeded || Date.now() >= generationDeadlineAt,
                semanticSeen: firstTokenReceived,
              });
              if (cause === "cancelled") await emitCancelled();
              if (cause === "turn_budget") throw new TurnDeadlineExceededError("agent_loop", turnBudget.turn_ms);
              if (firstTokenReceived) {
                throw new StreamIdleTimeoutError(modelName, "agent_loop", MODEL_INTER_TOKEN_TIMEOUT_MS, lastProviderUsed ?? "llama_cpp");
              }
              throw new FirstTokenTimeoutError(modelName, "agent_loop", firstTokenMs, lastProviderUsed ?? "llama_cpp");
            }
            const { done, value } = readResult;
            // P0-B (2026-07-02): the first-token watchdog sets the flag
            // (and calls `reader.cancel()`) without touching `streamAbort`.
            // Check it here, after the cancelled `reader.read()` has
            // resolved, and surface the timeout as a structured error
            // instead of silently dropping the turn.
            const stopReason = resolveReadStopReason({
              firstTokenTimedOut: firstTokenTimeoutFired,
              streamIdleTimedOut: streamIdleTimeoutFired,
              visibleProgressTimedOut: visibleProgressTimeoutFired,
              turnDeadlineExceeded,
              degenerateStreamDetected,
              signal: streamAbort.signal,
            });
            if (stopReason === "first_token_timeout") {
              throw new FirstTokenTimeoutError(modelName, "agent_loop", firstTokenMs, lastProviderUsed);
            }
            if (stopReason === "stream_idle_timeout") {
              throw new StreamIdleTimeoutError(actualModelUsed, "agent_loop", MODEL_INTER_TOKEN_TIMEOUT_MS, lastProviderUsed);
            }
            if (stopReason === "degenerate_stream") {
              throw new DegenerateStreamError(actualModelUsed, "agent_loop", lastProviderUsed);
            }
            if (stopReason === "turn_cancelled") await emitCancelled();
            if (stopReason === "turn_deadline_exceeded") {
              throw new TurnDeadlineExceededError("agent_loop", turnBudget.turn_ms);
            }
            if (stopReason === "visible_progress_timeout") {
              throw new VisibleProgressTimeoutError(actualModelUsed, "agent_loop", MODEL_VISIBLE_PROGRESS_TIMEOUT_MS, lastProviderUsed);
            }
            if (localReasoningLimitExceeded) throw new LocalReasoningLimitError();
            if (done) break;
            buffer += decoder.decode(value, { stream: true });
            const lines = buffer.split("\n");
            buffer = lines.pop() || "";
            for (const line of lines) {
              const trimmed = line.trim();
              if (!trimmed.startsWith("data: ")) continue;
              const payload = trimmed.slice(6);
              if (payload === "[DONE]") continue;
              try {
                const json = JSON.parse(payload);

                // Parse streaming tool calls
                const toolCalls = json.choices?.[0]?.delta?.tool_calls;
                if (toolCalls && toolCalls.length > 0) {
                  markSemanticProgress();
                  for (const tc of toolCalls) {
                    const idx = tc.index ?? 0;
                    if (!activeToolCalls[idx]) {
                      activeToolCalls[idx] = { id: tc.id || "", name: "", arguments: "" };
                    }
                    const active = activeToolCalls[idx];
                    if (tc.id) active.id = tc.id;
                    if (tc.function?.name) active.name += tc.function.name;
                    if (tc.function?.arguments) active.arguments += tc.function.arguments;
                  }
                }

                const choice = json.choices?.[0];
                if (isLlamaCpp && choice?.finish_reason) localFinishReason = choice.finish_reason;
                const agentDelta = extractDeltaText(choice);
                if (agentDelta.reasoning) {
                  markSemanticProgress(false);
                  if (localReasoning) {
                    await localDisplay?.push("reasoning", agentDelta.reasoning);
                    const status = localReasoning.push(agentDelta.reasoning);
                    if (status === "repeating" || status === "over_budget") {
                      degenerateStreamDetected = status === "repeating";
                      localReasoningLimitExceeded = status === "over_budget";
                      void cancelReader("Local reasoning guard stopped generation");
                      break;
                    }
                    streamLiveness.onBoundedReasoningProgress();
                    if (status === "started") {
                      await writer.write(encoder.encode(`data: ${JSON.stringify({ type: "agent_activity", stage: "local_reasoning", text: "Local model is reasoning", session_id: sessionId })}\n\n`));
                    }
                  }
                }
                if (agentDelta.visible || choice?.delta?.tool_calls?.length) {
                  localReasoning?.finishPhase();
                  await localDisplay?.flush();
                }
                let content: string | undefined = agentDelta.visible || undefined;
                if (content) {
                  // Strip ChatML leakage tokens
                  content = content.replace(/<\|im_start\|>|<\|im_end\|>|<\|endoftext\|>|<\|im_sep\|>/g, "");
                  if (content) {
                    markSemanticProgress();
                    turnText += content;
                    fullText += content;
                    degenerateCheckCounter++;
                    if (!degenerateStreamDetected && degenerateCheckCounter % 16 === 0 && detectDegenerateTail(turnText)) {
                      degenerateStreamDetected = true;
                      console.warn(`[Jarvis Agent Loop] degenerate stream detected model=${actualModelUsed} stage=agent_loop — cancelling reader`);
                      cancelReader("Degenerate stream detected").catch(() => {});
                    }
                    if (!holdVisibleText) await emitVisibleText(content);
                  }
                }

                if (json.usage && (!isOllama || isLlamaCpp)) {
                  // M2 probe: optional provider cache signal (non-blocking).
                  const cachedTokens = logCachedTokensProbe({
                    usage: json.usage,
                    stage: "agent_loop",
                    model: actualModelUsed,
                    provider: lastProviderUsed,
                  });
                  sessionCostInfo = {
                    prompt_tokens: json.usage.prompt_tokens || 0,
                    completion_tokens: json.usage.completion_tokens || 0,
                    total_tokens: json.usage.total_tokens || 0,
                    total_cost_usd: json.or_cost ?? 0,
                    generation_id: json.or_id ?? json.id ?? "",
                    model: json.model ?? actualModelUsed,
                    ...(cachedTokens !== undefined ? { cached_tokens: cachedTokens } : {}),
                  };
                }
              } catch { /* skip bad JSON */ }
            }
          }
        } finally {
          clearTimeout(timeout);
          clearTimeout(firstTokenTimer);
          clearTimeout(turnDeadlineTimer);
          streamLiveness.stop();
          cleanupReaderAbort();
          cleanupRequestAbort();
        }

        if (localFinishReason === "length") {
          previousRequestRedundantInspection = false;
          const complete = activeToolCalls.length > 0 && activeToolCalls.every((call) =>
            Boolean(call?.name) && toolArgumentsComplete(call?.arguments ?? ""),
          );
          if (!complete) {
            // A truncated tool call must never execute. One smaller edit may follow.
            if (holdVisibleText && turnText.trim() && !activeToolCalls.some((call) => call?.name)) {
              await emitVisibleText(turnText);
            }
            await completeReasoning();
            const latestWrite = ctx.write_effects?.findLast((effect) => effect.changed && effect.after.sha256);
            const sha256 = latestWrite?.after.sha256;
            const recovery = lengthLimitRecovery({
              argumentsText: activeToolCalls.map((call) => call?.arguments ?? "").join(""),
              ...(latestWrite && sha256 ? { lastConfirmedEffect: {
                path: relative(activeWorkspacePath, latestWrite.path).replace(/\\/g, "/"),
                sha256,
              } } : {}),
              used: lengthRecoveryUsed,
            });
            if (recovery.retry) {
              lengthRecoveryUsed = true;
              currentPrompt = recovery.message;
              continue;
            }
            throw new LocalReasoningLimitError(recovery.message);
          }
        }

        if (pendingDirectRoute) {
          const hasUsableOutput = Boolean(turnText.trim()) || activeToolCalls.some((call) => call?.name);
          const attempt = routePlan.add({
            stage: "agent_loop",
            provider: pendingDirectRoute.provider,
            model: pendingDirectRoute.model,
            choice: pendingDirectRoute.choice,
            outcome: hasUsableOutput ? "success" : "empty_completion",
            answered: Boolean(turnText.trim()),
            duration_ms: Date.now() - pendingDirectRoute.startedAt,
            fallback_reason: pendingDirectRoute.choice === "fallback" ? directPreviousFailure : undefined,
          });
          if (attempt) void writer.write(encoder.encode(routeAttemptSseFrame(sessionId, attempt))).catch(() => {});
          pendingDirectRoute = undefined;
          directFallbackObserved = false;
          directPhysicalAttemptIndex = 0;
          directPreviousFailure = undefined;
        }

        // Filter activeToolCalls to only contain valid tool calls
        const validCalls = activeToolCalls.filter(call => call && call.name);
        const textExtraction = validCalls.length === 0 && cfg.tools.enabled
          ? extractTextToolCalls(turnText, runtime.listTools())
          : { cleanedText: turnText, calls: [], rejected: [] };
        const runnableTextCalls = forceFinalAnswerOnly ? [] : textExtraction.calls;
        const inspectionStatuses: boolean[] = [];
        const fullTextBeforeTurn = fullText.slice(0, Math.max(0, fullText.length - turnText.length));
        fullText = `${fullTextBeforeTurn}${textExtraction.cleanedText}`;
        const shouldForceWebSearch = validCalls.length === 0
          && runnableTextCalls.length === 0
          && !forceFinalAnswerOnly
          && requiresVerifiedWebSearch
          && !verifiedWebSearchDone
          && !forcedWebSearchDone;
        const shouldForceLocalInspection = validCalls.length === 0
          && runnableTextCalls.length === 0
          && !forceFinalAnswerOnly
          && requiresLocalToolUse
          && toolExecutionCount === 0
          && !forcedLocalInspectionDone;
        if (holdVisibleText && validCalls.length === 0 && runnableTextCalls.length === 0 && !shouldForceWebSearch && !shouldForceLocalInspection) {
          await emitVisibleText(textExtraction.cleanedText);
        }
        await completeReasoning();

        // DD-088: a `<tool_call>` block the model emitted but the text parser
        // could not turn into a call is never silently dropped. Report it
        // through the same rejected-call envelope the native path uses
        // (DD-047): a `tool_use` attempt and an `is_error` `tool_result`, both
        // carrying the reason. Nothing executes and nothing counts as work.
        if (textExtraction.rejected.length > 0) {
          for (const rejected of textExtraction.rejected) {
            const rejectedResult = rejectedTextToolCallResult(rejected);
            console.warn(
              `[Jarvis] Rejected text tool call session=${sessionId} name=${rejectedResult.name} range=${rejected.start}-${rejected.end}: ${rejected.reason}`,
            );

            await writer.write(encoder.encode(`data: ${JSON.stringify({
              type: "tool_use",
              id: rejectedResult.call_id,
              name: rejectedResult.name,
              input: {},
              is_error: true,
              error: rejected.reason,
              session_id: sessionId
            })}\n\n`));

            await writer.write(encoder.encode(`data: ${JSON.stringify({
              type: "tool_result",
              call_id: rejectedResult.call_id,
              name: rejectedResult.name,
              output: rejected.reason,
              is_error: true,
              session_id: sessionId
            })}\n\n`));

            rejectedTextCallCount++;
          }
        }

        // Record per-turn inference for resilience observability (per-backend retry/fallback telemetry)
        const _cfgTurn = resolveConfig(options.config);
        recordInference({
          ts: Date.now(),
          // Attribute the turn to the actual provider the cascade engaged, not
          // the user's `cfg.active_backend`. The cascade can route through
          // opencode_zen / opencode_go (cross-provider fallback) and without
          // this all non-openrouter turns would be silently bucketed as
          // "openrouter" in `/health/inference`.
          backend: backendForProvider(lastProviderUsed, _cfgTurn.active_backend),
          model: lastFallbackModel ?? (lastActualModelUsed !== undefined ? lastActualModelUsed : (_cfgTurn.active_backend === "openrouter"
            ? (_cfgTurn.openrouter.model ?? "openrouter/free")
            : _cfgTurn.active_backend === "claude_cli"
              ? (_cfgTurn.claude_cli.model ?? "claude_cli")
              : _cfgTurn.ollama.model)),
          ok: true,
          latency_ms: Date.now() - _turnStart,
          tokens_in: sessionCostInfo?.prompt_tokens ?? 0,
          tokens_out: sessionCostInfo?.completion_tokens ?? 0,
          fallback_used: lastFallbackRetries > 0,
          retry_count: lastFallbackRetries,
          fallback_model: lastFallbackModel,
        });

        if (shouldForceWebSearch) {
          previousRequestRedundantInspection = false;
          fullText = fullTextBeforeTurn;
          inTurnHistoryAppended = true;
          if (currentPrompt) {
            activeHistory.push({ role: "user", content: currentPrompt });
            currentPrompt = "";
          }

          const call = {
            id: `forced_web_${crypto.randomUUID().slice(0, 8)}`,
            name: "web_search",
            arguments: { query: webSearchQueryFromPrompt(message) },
          };
          await writer.write(encoder.encode(`data: ${JSON.stringify({
            type: "tool_use",
            id: call.id,
            name: call.name,
            input: call.arguments,
            session_id: sessionId
          })}\n\n`));

          console.warn(`[Jarvis] Enforcing explicit web search for session=${sessionId} model=${modelName}`);
          const toolResult = await runtime.execute(call, ctx);
          const toolOutput = toolResult.is_error ? (toolResult.error || toolResult.output) : toolResult.output;
          await writer.write(encoder.encode(`data: ${JSON.stringify({
            type: "tool_result",
            call_id: call.id,
            name: call.name,
            output: toolOutput,
            is_error: toolResult.is_error,
            session_id: sessionId
          })}\n\n`));

          // DD-048: the forced attempt stays bounded by forcedWebSearchDone —
          // it is consumed whether the search succeeds or fails, so a failed
          // forced search cannot loop. Only a successful result is recorded as
          // verified evidence.
          forcedWebSearchDone = true;
          if (nextVerifiedWebSearchState(verifiedWebSearchDone, call.name, toolResult)) {
            verifiedWebSearchDone = true;
          }
          toolExecutionCount++;
          currentPrompt = textToolResultsPrompt([toolResult]);
          useTextToolProtocol = true;
          continue;
        }

        if (shouldForceLocalInspection) {
          previousRequestRedundantInspection = false;
          fullText = fullTextBeforeTurn;
          inTurnHistoryAppended = true;
          if (currentPrompt) {
            activeHistory.push({ role: "user", content: currentPrompt });
            currentPrompt = "";
          }

          const call = {
            id: `forced_local_${crypto.randomUUID().slice(0, 8)}`,
            name: "list_directory",
            arguments: { path: "." },
          };
          await writer.write(encoder.encode(`data: ${JSON.stringify({
            type: "tool_use",
            id: call.id,
            name: call.name,
            input: call.arguments,
            session_id: sessionId
          })}\n\n`));

          console.warn(`[Jarvis] Enforcing local workspace inspection for session=${sessionId} model=${modelName}`);
          const toolResult = await runtime.execute(call, ctx);
          const toolOutput = toolResult.is_error ? (toolResult.error || toolResult.output) : toolResult.output;
          await writer.write(encoder.encode(`data: ${JSON.stringify({
            type: "tool_result",
            call_id: call.id,
            name: call.name,
            output: toolOutput,
            is_error: toolResult.is_error,
            session_id: sessionId
          })}\n\n`));

          forcedLocalInspectionDone = true;
          toolExecutionCount++;
          currentPrompt = `${textToolResultsPrompt([toolResult])}\n\nContinue the user's task using the tool result above. If more inspection is needed, emit another <tool_call>{...}</tool_call> block. Otherwise provide the final answer.`;
          useTextToolProtocol = true;
          continue;
        }

        if (runnableTextCalls.length > 0) {
          inTurnHistoryAppended = true;
          if (currentPrompt) {
            activeHistory.push({ role: "user", content: currentPrompt });
          }
          if (turnText) {
            activeHistory.push({ role: "assistant", content: turnText });
          }

          const toolResults = [];
          for (const call of runnableTextCalls) {
            let redundantInspection = repeatedInspectionCall({ name: call.name, args: call.arguments, seen: seenInspectionCalls });
            await writer.write(encoder.encode(`data: ${JSON.stringify({
              type: "tool_use",
              id: call.id,
              name: call.name,
              input: call.arguments,
              session_id: sessionId
            })}\n\n`));

            console.log(`[Jarvis] Executing text-fallback tool ${call.name} with args:`, call.arguments);
            const toolResult = await runtime.execute(
              { id: call.id, name: call.name, arguments: call.arguments },
              ctx,
            );
            const toolOutput = toolResult.is_error ? (toolResult.error || toolResult.output) : toolResult.output;
            toolResults.push(toolResult);
            toolExecutionCount++;
            if (call.name === "read_file" && !toolResult.is_error) {
              const numbers = [...toolOutput.matchAll(/^\s*(\d+)\s\|/gm)].map((match) => Number(match[1]));
              const readPath = typeof call.arguments.path === "string" ? call.arguments.path : "";
              if (readPath && numbers.length > 0) {
                redundantInspection = repeatedReadRange(readPath, numbers[0]!, numbers[numbers.length - 1]!);
              }
            }
            inspectionStatuses.push(redundantInspection);
            // DD-048: a text-fallback web_search only counts as verified when
            // the runtime result succeeded; prior success stays sticky.
            if (nextVerifiedWebSearchState(verifiedWebSearchDone, call.name, toolResult)) {
              verifiedWebSearchDone = true;
            }

            await writer.write(encoder.encode(`data: ${JSON.stringify({
              type: "tool_result",
              call_id: call.id,
              name: call.name,
              output: toolOutput,
              is_error: toolResult.is_error,
              session_id: sessionId
            })}\n\n`));

            // If the user was asked a question, stop the loop and wait for their response.
            if (call.name === "ask_user_question") {
              recordMemoryTerminal("completed");
              await session.finish(toolOutput, { route: routePlan.summary() });
              loopDone = true;
              break;
            }
          }

          if (loopDone) break;
          currentPrompt = textToolResultsPrompt(toolResults);
          const inspectionRedirect = redirectAfterInspectionRequests(inspectionStatuses);
          if (inspectionRedirect) currentPrompt += `\n\n${inspectionRedirect}`;
          useTextToolProtocol = true;
          continue;
        }

        if (validCalls.length === 0) {
          // No tools called — this turn is complete!
          const finalTurnResultText = cfg.reasoning.enabled
            ? stripReasoningFromText(textExtraction.cleanedText)
            : textExtraction.cleanedText;
          let resultText = toolExecutionCount > 0
            ? finalTurnResultText
            : (cfg.reasoning.enabled ? stripReasoningFromText(fullText) : fullText);

          // Retry once if the model returned empty content — covers both
          // the tool-execution case (tools ran but no final answer) and
          // the no-tool case (model returned nothing at all). Some
          // providers/models transiently return empty on the first attempt
          // due to rate-limiting, timing, or model-specific edge cases.
          if (resultText.trim().length === 0 && !emptyFinalAnswerRetryDone) {
            previousRequestRedundantInspection = false;
            fullText = fullTextBeforeTurn;
            const retryPrompt = toolExecutionCount > 0
              ? "Tool use is complete. Do not call tools or emit <tool_call> blocks. Write the final visible answer now using the tool results already provided. If the requested app or file is not present, say that plainly. Do not emit hidden reasoning tags."
              : "Your previous response was empty. Write a final answer now. Do not call tools or emit <tool_call> blocks. If you have no specific result to report, tell the user what you found or why you couldn't complete the request.";
            currentPrompt = [currentPrompt, retryPrompt].filter(Boolean).join("\n\n");
            emptyFinalAnswerRetryDone = true;
            forceFinalAnswerOnly = true;
            useTextToolProtocol = false;
            prevToolCallCount = 0;
            console.warn(`[Jarvis] Empty response retry session=${sessionId} after ${toolExecutionCount} tool execution(s)`);
            continue;
          }

          if (sessionCostInfo) {
            logOpenRouterCost(sessionCostInfo);
            await writer.write(encoder.encode(`data: ${JSON.stringify({ type: "cost_info", ...sessionCostInfo, tool_count: toolExecutionCount, session_id: sessionId })}\n\n`));
          }
          // DD-045: an empty answer after the single retry must not settle as a
          // success. Fallback text, the terminal SSE subtype/code and the
          // memory receipt all come from one classification so they cannot
          // disagree; previously this branch recorded `completed` even when
          // both the attempt and the final-answer-only retry returned nothing.
          // Tool work that already streamed stays visible in either outcome.
          const completion = await finishSinglePassCompletion({
            answer: resultText,
            toolExecutionCount,
            rejectedToolCallCount: rejectedTextCallCount,
            session,
            recordMemoryTerminal,
            route: routePlan.summary(),
          });
          if (completion.empty) {
            console.warn(
              `[Jarvis] Empty final answer after retry session=${sessionId} tools=${toolExecutionCount} terminal=${completion.subtype}/${completion.code ?? "no_code"} memory=${completion.memoryStatus}`,
            );
          }
          loopDone = true;
        } else {
          // Model called tools!
          inTurnHistoryAppended = true;
          // 1. Add user prompt to history if it was passed as a separate string
          if (currentPrompt) {
            activeHistory.push({ role: "user", content: currentPrompt });
            currentPrompt = ""; // Clear so we don't repeat it
          }

          // 2. Add assistant message containing the tool calls to history
          const formattedToolCalls = validCalls.map(c => ({
            id: c.id || `call_${crypto.randomUUID().slice(0, 8)}`,
            type: "function" as const,
            function: { name: c.name, arguments: c.arguments }
          }));

          activeHistory.push({
            role: "assistant",
            content: turnText || null,
            tool_calls: formattedToolCalls
          });

          // 3. Execute each tool call and stream events + append results to history
          for (const tc of formattedToolCalls) {
            // DD-047: classify the streamed arguments once. Unparseable
            // arguments are a rejected call — nothing executes, nothing is
            // counted as tool work, and no verified-search flag is set. The
            // history and stream record the error instead of a normal result.
            const toolArgs = classifySinglePassToolArgs(tc.function.arguments);
            if (!toolArgs.ok) {
              inspectionStatuses.push(false);
              console.warn(`[Jarvis] Rejected tool ${tc.function.name}: ${toolArgs.error} raw=${toolArgs.raw}`);

              // Show the attempt so the client can surface the rejection,
              // but never run the empty/invalid call.
              await writer.write(encoder.encode(`data: ${JSON.stringify({
                type: "tool_use",
                id: tc.id,
                name: tc.function.name,
                input: {},
                is_error: true,
                error: toolArgs.error,
                session_id: sessionId
              })}\n\n`));

              await writer.write(encoder.encode(`data: ${JSON.stringify({
                type: "tool_result",
                call_id: tc.id,
                name: tc.function.name,
                output: toolArgs.error,
                is_error: true,
                session_id: sessionId
              })}\n\n`));

              // The assistant message above still names this tool_call, so the
              // provider needs a matching tool response. It carries the error,
              // never a successful execution.
              activeHistory.push({
                role: "tool",
                tool_call_id: tc.id,
                content: toolArgs.error
              });
              continue;
            }

            const parsedArgs = toolArgs.args;
            let redundantInspection = repeatedInspectionCall({ name: tc.function.name, args: parsedArgs, seen: seenInspectionCalls });

            // Stream tool call event to client
            await writer.write(encoder.encode(`data: ${JSON.stringify({
              type: "tool_use",
              id: tc.id,
              name: tc.function.name,
              input: parsedArgs,
              session_id: sessionId
            })}\n\n`));

            // Execute the tool in Bun server through the canonical ToolRuntime
            console.log(`[Jarvis] Executing tool ${tc.function.name} with args:`, parsedArgs);
            const toolResult = await runtime.execute(
              { id: tc.id, name: tc.function.name, arguments: parsedArgs },
              ctx,
            );
            const toolOutput = toolResult.is_error ? (toolResult.error || toolResult.output) : toolResult.output;
            let modelToolOutput = tc.function.name === "read_file" && !toolResult.is_error
              ? readFileContext(toolOutput, MAX_TOOL_RESULT_CHARS)
              : toolOutput;
            if (tc.function.name === "read_file" && !toolResult.is_error) {
              const numbers = [...toolOutput.matchAll(/^\s*(\d+)\s\|/gm)].map((match) => Number(match[1]));
              const readPath = typeof parsedArgs.path === "string" ? parsedArgs.path : "";
              if (readPath && numbers.length > 0) {
                redundantInspection = repeatedReadRange(readPath, numbers[0]!, numbers[numbers.length - 1]!);
              }
            }
            inspectionStatuses.push(redundantInspection);
            const preparedToolResult = prepareToolResultForContext(modelToolOutput, MAX_TOOL_RESULT_CHARS);
            toolExecutionCount++;
            // DD-048: a native web_search only counts as verified when the
            // runtime result succeeded; prior success stays sticky.
            if (nextVerifiedWebSearchState(verifiedWebSearchDone, tc.function.name, toolResult)) {
              verifiedWebSearchDone = true;
            }

            // Stream tool result event to client
            await writer.write(encoder.encode(`data: ${JSON.stringify({
              type: "tool_result",
              call_id: tc.id,
              name: tc.function.name,
              output: toolOutput,
              is_error: toolResult.is_error,
              context_truncation: preparedToolResult.metadata.truncated
                ? preparedToolResult.metadata
                : undefined,
              session_id: sessionId
            })}\n\n`));

            // Add tool response to history (truncated to protect context)
            activeHistory.push({
              role: "tool",
              tool_call_id: tc.id,
              content: preparedToolResult.context
            });

            // If the user was asked a question, stop the loop and wait for their response.
            if (tc.function.name === "ask_user_question") {
              recordMemoryTerminal("completed");
              await session.finish("Waiting for user response to question.", { route: routePlan.summary() });
              loopDone = true;
              break;
            }
          }

          // Track tool calls this turn for nudge logic
          prevToolCallCount = formattedToolCalls.length;
          if (!loopDone) {
            const inspectionRedirect = redirectAfterInspectionRequests(inspectionStatuses);
            if (inspectionRedirect) activeHistory.push({ role: "user", content: inspectionRedirect });
          }

          // Continue the loop to get assistant's next turn with tool results!
        }
      }

      if (turnCount >= MAX_TOOL_EXECUTION_TURNS && !loopDone) {
        throw new Error(`Maximum tool execution turns (${MAX_TOOL_EXECUTION_TURNS}) exceeded to prevent infinite looping.`);
      }

      console.log(`[Jarvis] Stream complete session=${sessionId} turns=${turnCount} verified_web_search=${verifiedWebSearchDone}`);

    } catch (error: any) {
      if (error?.name === "StreamCancelledError") {
        if (orchestratorRunFinalizer) {
          try {
            orchestratorRunFinalizer.finalize({
              finalOutput: "Stream cancelled before the orchestration run reached a terminal answer.",
              durationMs: Date.now() - _turnStart,
              outcome: "cancelled",
            });
          } catch (finalizationError) {
            console.warn("[Jarvis Orchestrator] cancellation telemetry failed:", finalizationError);
          }
        }
        return;
      }
      const errMsg = error?.message || String(error);
      if (pendingDirectRoute) {
        const outcome = streamAbort.signal.aborted
          ? "cancelled"
          : error?.name === "FirstTokenTimeoutError" || error?.name === "StreamIdleTimeoutError" || error?.name === "VisibleProgressTimeoutError"
            ? "timeout"
            : "http_error";
        const attempt = routePlan.add({
          stage: "agent_loop",
          provider: pendingDirectRoute.provider,
          model: pendingDirectRoute.model,
          choice: pendingDirectRoute.choice,
          outcome,
          answered: false,
          duration_ms: Date.now() - pendingDirectRoute.startedAt,
          error: errMsg,
        });
        if (attempt) void writer.write(encoder.encode(routeAttemptSseFrame(sessionId, attempt))).catch(() => {});
        pendingDirectRoute = undefined;
      }
      // P0-B (2026-07-02): a first-token timeout is a HUNG MODEL, not a
      // user cancellation. The watchdog (orchestrator + Agent Loop) no
      // longer touches `streamAbort`, so we are guaranteed to land here
      // for a timeout — surface it as a structured `error` frame with
      // `code: "first_token_timeout"` so the UI can show a real "model
      // timed out" message (or attempt a retry / switch backend) instead
      // of dropping the frame and finalizing an empty assistant bubble.
      // `cancelled` is reserved for genuine user / `/chat/cancel` aborts
      // (handled by `StreamCancelledError` above).
      const isFirstTokenTimeout = error?.name === "FirstTokenTimeoutError";
      const isStreamIdleTimeout = error?.name === "StreamIdleTimeoutError";
      const isVisibleProgressTimeout = error?.name === "VisibleProgressTimeoutError";
      const isTurnDeadlineExceeded = error?.name === "TurnDeadlineExceededError";
      const isDegenerateStream = error?.name === "DegenerateStreamError";
      const isLocalReasoningLimit = error instanceof LocalReasoningLimitError;
      // DD-102: the fitter refused to build a request it could not make valid.
      const isContextTooSmall = error?.name === "ContextTooSmallError";
      const isLlamaWarmupFailure = error instanceof LlamaWarmupError || error?.code === "llama_model_unavailable";
      const errorCode = isFirstTokenTimeout
        ? "first_token_timeout"
        : isStreamIdleTimeout
          ? "stream_idle_timeout"
          : isVisibleProgressTimeout
            ? "visible_progress_timeout"
            : isTurnDeadlineExceeded
              ? "turn_deadline_exceeded"
              : isDegenerateStream
                ? "degenerate_stream"
                : isContextTooSmall
                  ? CONTEXT_TOO_SMALL
                  : isLocalReasoningLimit
                    ? "local_generation_limit"
                    : isLlamaWarmupFailure
                    ? "llama_model_unavailable"
          : undefined;
      const userFacingMsg = isLlamaWarmupFailure
        ? LLAMA_UNAVAILABLE_MESSAGE
        : isFirstTokenTimeout
        ? `The model did not produce any output within the per-model first-token window. ` +
          `This usually means the model is loading, overloaded, or the configured backend is unreachable. ` +
          `Try again, or switch backend in Settings. (${error?.model ?? "unknown model"}, stage=${error?.stage ?? "unknown"}, window=${error?.windowMs ?? "?"}ms)`
        : isStreamIdleTimeout
          ? `The model stopped producing semantic output during the stream. ` +
            `Jarvis ended the stalled attempt instead of waiting indefinitely. ` +
            `Try again, or switch backend in Settings. (${error?.model ?? "unknown model"}, stage=${error?.stage ?? "unknown"}, window=${error?.windowMs ?? "?"}ms)`
        : isVisibleProgressTimeout
          ? `The model kept producing hidden reasoning but made no visible answer or tool-call progress. ` +
            `Jarvis stopped the stalled stage instead of waiting indefinitely. ` +
            `Try again, or switch backend in Settings. (${error?.model ?? "unknown model"}, stage=${error?.stage ?? "unknown"}, window=${error?.windowMs ?? "?"}ms)`
        : isTurnDeadlineExceeded
          ? `The total server turn deadline expired before Jarvis finished. ` +
            `The turn was stopped cleanly instead of stalling indefinitely. ` +
            `(stage=${error?.stage ?? "unknown"}, budget=${error?.budgetMs ?? TOTAL_TURN_TIMEOUT_MS}ms)`
        : isDegenerateStream
          ? `The model got stuck repeating the same phrase over and over instead of producing a real answer. ` +
            `Jarvis stopped the stalled generation instead of streaming the loop to you. ` +
            `Try again — the router will pick a different model. (${error?.model ?? "unknown model"}, stage=${error?.stage ?? "unknown"})`
        : isContextTooSmall
          ? `This turn was not sent: the model's context window is too small to hold the system prompt ` +
            `plus your current message. Jarvis failed closed instead of sending a request with no user turn. ` +
            `Raise the model's context window (num_ctx) or send a shorter message. (${error?.detail ?? errMsg})`
        : errMsg;
      console.error(`[Jarvis] Stream error session=${sessionId} code=${errorCode ?? "<generic>"}:`, userFacingMsg);
      if (orchestratorRunFinalizer) {
        try {
          orchestratorRunFinalizer.finalize({
            finalOutput: userFacingMsg,
            durationMs: Date.now() - _turnStart,
            outcome: "failed",
          });
        } catch (finalizationError) {
          console.warn("[Jarvis Orchestrator] failure telemetry failed:", finalizationError);
        }
      }
      const _cfg3 = resolveConfig(options.config);
      recordInference({
        ts: Date.now(),
        // Attribute the error to the actual provider the cascade engaged, not
        // the user's `cfg.active_backend`. The cascade can route through
        // opencode_zen / opencode_go and without this every cross-provider
        // failure would be silently mis-bucketed as "openrouter".
        backend: backendForProvider(lastProviderUsed, _cfg3.active_backend),
        model: lastFallbackModel ?? (lastActualModelUsed !== undefined ? lastActualModelUsed : _cfg3.active_backend === "openrouter"
          ? (_cfg3.openrouter.model ?? "openrouter/free")
          : _cfg3.active_backend === "claude_cli"
            ? (_cfg3.claude_cli.model ?? "claude_cli")
            : _cfg3.ollama.model),
        ok: false,
        latency_ms: Date.now() - _turnStart,
        tokens_in: sessionCostInfo?.prompt_tokens ?? 0,
        tokens_out: sessionCostInfo?.completion_tokens ?? 0,
        error: userFacingMsg.slice(0, 200),
        fallback_used: lastFallbackRetries > 0,
        retry_count: lastFallbackRetries,
        fallback_model: lastFallbackModel,
      });
      recordMemoryTerminal("failed", errorCode ?? null);
      try {
        await session.error(userFacingMsg, errorCode, routePlan.summary());
      } catch {}
    } finally {
      releaseLocalSlot?.();
      releaseLocalSlot = undefined;
      if (orchestratorRunFinalizer && !orchestratorRunFinalizer.isFinalized()) {
        try {
          orchestratorRunFinalizer.finalize({
            finalOutput: "The orchestration run ended before a terminal result was recorded.",
            durationMs: Date.now() - _turnStart,
            outcome: "failed",
          });
        } catch (finalizationError) {
          console.warn("[Jarvis Orchestrator] finalization fallback failed:", finalizationError);
        }
      }
      stopHeartbeat();
      admissionLease?.release();
      cleanupRequestAbort();
      cleanupExternalAbort();
      streamLease.release();
      // Last authoritative terminal, recorded BEFORE any terminal SSE that
      // ensureTerminal may still emit, so native final sync always finds it.
      if (!memoryTerminalRecorded) {
        recordMemoryTerminal(
          clientDisconnected ? "unterminated" : streamAbort.signal.aborted ? "cancelled" : "unterminated",
        );
      }
      try {
        await session.ensureTerminal();
      } catch {}
      try { await writer.close(); } catch {}
      notifyCompletion();
    }
  })();

  return new Response(readable, {
    headers: {
      "Content-Type": "text/event-stream",
      "Cache-Control": "no-cache",
      Connection: "keep-alive",
    },
  });
}

// ═══════════════════════════════════════════════════════════════
// ── TCP Bridge (port 19876) ──
// ═══════════════════════════════════════════════════════════════
let bridgeProcess: ReturnType<typeof spawn> | null = null;

async function isBridgeListening(): Promise<boolean> {
  try {
    const { connect } = await import("net");
    return await new Promise<boolean>((resolve) => {
      const socket = connect({ host: "127.0.0.1", port: BRIDGE_PORT, timeout: 1000 }, () => {
        socket.destroy();
        resolve(true);
      });
      socket.on("error", () => resolve(false));
    });
  } catch {
    return false;
  }
}

async function waitForBridgeState(expected: boolean, timeoutMs = 5000): Promise<boolean> {
  const deadline = Date.now() + timeoutMs;
  while (Date.now() < deadline) {
    if ((await isBridgeListening()) === expected) return true;
    await Bun.sleep(150);
  }
  return (await isBridgeListening()) === expected;
}

function bindBridgeLifecycle(child: ReturnType<typeof spawn>): void {
  child.once("exit", (code, signal) => {
    if (bridgeProcess === child) bridgeProcess = null;
    console.warn(`[Bridge] Process exited${code !== null ? ` with code ${code}` : ""}${signal ? ` (signal ${signal})` : ""}`);
  });
  child.once("error", (error) => {
    if (bridgeProcess === child) bridgeProcess = null;
    console.error("[Bridge] Process error:", error);
  });
}

async function startBridge(): Promise<boolean> {
  if (bridgeProcess) {
    const running = await isBridgeListening();
    if (running && bridgeProcess.exitCode == null && !bridgeProcess.killed) {
      return true;
    }
    try { bridgeProcess.kill(); } catch {}
    bridgeProcess = null;
    await waitForBridgeState(false, 1500);
  }
  try {
    const bunPath = process.execPath || "bun";
    const child = spawn(bunPath, ["run", join(__dirname, "bridge.ts")], {
      detached: true, stdio: "ignore", env: { ...process.env, [SERVER_TOKEN_ENV]: serverLaunchToken },
    });
    bindBridgeLifecycle(child);
    bridgeProcess = child;
    child.unref();
    return await waitForBridgeState(true, 5000);
  } catch (e) { console.error("[Bridge] Failed:", e); return false; }
}

async function stopBridge(): Promise<boolean> {
  const child = bridgeProcess;
  if (!child) {
    return !(await isBridgeListening());
  }

  try {
    child.kill();
  } catch (e) {
    console.error("[Bridge] Failed to stop:", e);
  }

  const stopped = await waitForBridgeState(false, 5000);
  if (bridgeProcess === child) bridgeProcess = null;
  return stopped;
}



async function checkStatus(configOverride?: Partial<JarvisConfig> | null) {
  const cfg = resolveConfig(configOverride);

  const ollamaHealth = await checkOllamaHealth(cfg.ollama);
  const vllmHealth = await checkVllmHealth(cfg.vllm);
  let llamaCppRunning = false;
  let llamaCppModelAvailable = false;
  let llamaCppLatencyMs = 0;
  if (cfg.active_backend === "llama_cpp") {
    const probeStartedAt = Date.now();
    try {
      const response = await fetch(`${cfg.llama_cpp.base_url.replace(/\/+$/, "")}/models`, { signal: AbortSignal.timeout(3000) });
      llamaCppLatencyMs = Date.now() - probeStartedAt;
      llamaCppRunning = response.ok;
      if (response.ok) {
        const body = await response.json();
        const models = Array.isArray(body.data) ? body.data : [];
        llamaCppModelAvailable = models.length === 0 || models.some((model: any) => !model.id || model.id === cfg.llama_cpp.model);
      }
    } catch {
      llamaCppLatencyMs = Date.now() - probeStartedAt;
    }
  }

  let openrouterOk = false;
  let openrouterLatencyMs = 0;
  const hasApiKey = cfg.openrouter.api_key && cfg.openrouter.api_key.length > 5 && cfg.openrouter.api_key !== "ollama";
  if (hasApiKey) {
    try {
      const health = await checkOpenRouterHealth(cfg);
      openrouterOk = health.ok;
      openrouterLatencyMs = health.latencyMs;
    } catch (e: any) {
      console.warn("[Jarvis] OpenRouter health check failed:", e.message);
    }
  }

  let claudeCliAvailable = false;
  try {
    claudeCliAvailable = await isClaudeCliAvailable(
      cfg.claude_cli.path || "claude",
      cfg.claude_cli.auth_mode,
    );
  } catch { /* false */ }

  const bridgeActive = await isBridgeListening();

  let bunAvailable = false;
  try {
    bunAvailable = existsSync(process.execPath) || process.execPath.includes("bun");
    if (!bunAvailable) {
      const paths = ["/root/.bun/bin/bun", `${process.env.HOME}/.bun/bin/bun`, "/usr/local/bin/bun"];
      bunAvailable = paths.some((p) => existsSync(p));
    }
  } catch {
    bunAvailable = true;
  }

  const configWarnings: string[] = [];
  if (cfg.active_backend === "ollama" && !ollamaHealth.running) {
    configWarnings.push("Ollama is not running. Start Ollama on Windows (ollama serve).");
  } else if (cfg.active_backend === "ollama" && !ollamaHealth.modelAvailable) {
    configWarnings.push(`Model "${cfg.ollama.model}" not found in Ollama. Run: ollama pull ${cfg.ollama.model}`);
  }
  if (cfg.active_backend === "llama_cpp" && !llamaCppRunning) {
    configWarnings.push(`llama.cpp is not responding at ${cfg.llama_cpp.base_url}. Start the local llama.cpp server.`);
  } else if (cfg.active_backend === "llama_cpp" && !llamaCppModelAvailable) {
    configWarnings.push(`Model "${cfg.llama_cpp.model}" is not served by llama.cpp.`);
  }
  // /v1 discards per-request options.num_ctx; production local stages need the
  // daemon default (OLLAMA_CONTEXT_LENGTH) raised. Warn when a loaded model
  // reports context_length under the 16k floor via /api/ps.
  if (ollamaHealth.running) {
    try {
      const { readOllamaLoadedContextLength, LOCAL_CONTEXT_LENGTH_FLOOR } = await import(
        "./self-tuning/rollout/ollama-local-transport"
      );
      for (const baseUrl of ollamaBaseUrlCandidates(cfg.ollama)) {
        const ctxLen = await readOllamaLoadedContextLength(baseUrl);
        if (ctxLen !== null && ctxLen < LOCAL_CONTEXT_LENGTH_FLOOR) {
          configWarnings.push(
            `Ollama loaded context_length=${ctxLen} is below ${LOCAL_CONTEXT_LENGTH_FLOOR}. ` +
              `Set OLLAMA_CONTEXT_LENGTH=${LOCAL_CONTEXT_LENGTH_FLOOR} on the Ollama service and restart ` +
              `( /v1 ignores per-request options.num_ctx ).`,
          );
          break;
        }
        if (ctxLen !== null) break;
      }
    } catch {
      /* non-fatal: status path must not throw */
    }
  }
  if (cfg.active_backend === "openrouter" && !hasApiKey) {
    configWarnings.push("OpenRouter API key not configured. Add your key in the Config tab.");
  } else if (cfg.active_backend === "openrouter" && !openrouterOk) {
    configWarnings.push("Cannot reach OpenRouter API. Check your API key.");
  }
  if (cfg.active_backend === "claude_cli" && !claudeCliAvailable) {
    configWarnings.push(`Claude CLI not found at '${cfg.claude_cli.path || "claude"}'. Make sure 'claude' is on PATH.`);
  }

  return {
    ollama_running: ollamaHealth.running,
    ollama_model_available: ollamaHealth.modelAvailable,
    ollama_latency_ms: ollamaHealth.latencyMs,
    ollama_models: ollamaHealth.models,
    llama_cpp_running: llamaCppRunning,
    llama_cpp_model_available: llamaCppModelAvailable,
    llama_cpp_latency_ms: llamaCppLatencyMs,
    openrouter_ok: openrouterOk,
    openrouter_latency_ms: openrouterLatencyMs,
    vllm_enabled: vllmHealth.enabled,
    vllm_reachable: vllmHealth.reachable,
    vllm_latency_ms: vllmHealth.latency_ms,
    vllm_models: vllmHealth.models,
    vllm_error: vllmHealth.error,
    claude_cli_available: claudeCliAvailable,
    bridge_active: bridgeActive,
    bridge_port: BRIDGE_PORT,
    bun_available: bunAvailable,
    jarvis_version: JARVIS_VERSION,
    uptime_seconds: Math.floor((Date.now() - startTime) / 1000),
    total_requests: totalRequests,
    active_sessions: activeStreams.size,
    active_backend: cfg.active_backend,
    backend: cfg.active_backend,
    model: cfg.active_backend === "openrouter" ? cfg.openrouter.model : cfg.active_backend === "llama_cpp" ? cfg.llama_cpp.model : cfg.active_backend === "claude_cli" ? (cfg.claude_cli.model ?? "") : cfg.ollama.model,
    config_valid: configWarnings.length === 0,
    config_errors: [] as string[],
    config_warnings: configWarnings,
  };
}

async function searchDuckDuckGo(query: string): Promise<Record<string, any>> {
  try {
    return await searchWeb(query);
  } catch (e: any) {
    return { error: e.message || String(e), query };
  }
}

const protectedFetch = protectLocalApi(serverLaunchToken, routeBaseRequest);

/**
 * DD-080 (server half): the single request entrypoint. Routing is untouched;
 * every response is handed to the failure observer, which logs one error line
 * for a 5xx — including on the otherwise-quiet /status, /health and
 * /health/readiness probes — and returns the response unchanged. Routine
 * success on those paths stays silent.
 */
export async function baseFetch(req: Request): Promise<Response> {
  const requestStart = performance.now();
  const path = new URL(req.url).pathname;
  const response = await protectedFetch(req, path);
  return observeRequestFailure({
    method: req.method,
    path,
    response,
    elapsedMs: performance.now() - requestStart,
  });
}

/**
 * DD-150: the server's harness execution boundaries. Built on the first harness
 * request so importing this module performs no filesystem work, and memoized so
 * background admission stays one server-wide lane instead of one per request.
 * The maker reuses the orchestration single-stage executor
 * (`productionExecutorDelegateRuntime` → `runClaudeDelegate`) for one tool-loop
 * turn in the manifest's project root; the delegate result reaches the maker
 * turn seam through `makerTurnFromDelegateResult`, which forwards the observed
 * tool-call count and the reported spend into the round's `round_metrics` while
 * spend accounting stays a single charge, and invents no token counts the
 * delegate never reports; the checker is a single model call
 * pinned to the agent resolved from the manifest id through the orchestration
 * pool (executor / reviewer for the templates' generic ids), not a fixed role.
 * The harness resolves "auto" to a concrete, available delegate model before
 * that runtime launches, so the CLI never receives `--model auto`.
 * Binding Inkling as the maker is DD-151.
 */
let harnessExecution: HarnessExecution | undefined;
function serverHarnessExecution(): HarnessExecution {
  if (harnessExecution) return harnessExecution;
  harnessExecution = createHarnessExecution({
    store: new HarnessStore(),
    helperLibrary: openHelperLibrary,
    agents: normalizeConfig(loadConfig()).orchestrator.agents,
    makerDelegate: {
      // Fresh per turn, matching the old per-turn load. An "auto" delegate
      // model is resolved to a concrete, available id inside the harness.
      config: () => normalizeConfig(loadConfig()),
      isAvailable: (config) =>
        productionExecutorDelegateRuntime.availability.isAvailable(config),
    },
    // Launches the agent the manifest resolved, not the config's old delegate
    // pin: createDelegateMakerTurn pins that agent's model and fails the turn
    // when its lane cannot serve it.
    runMakerTurn: createDelegateMakerTurn(productionExecutorDelegateRuntime),
    callModel: async ({ prompt, agent, signal, excludeFamilies }) =>
      createCheckerModelCall(normalizeConfig(loadConfig()), agent, { excludeFamilies })({ prompt, agent, signal }),
  });
  return harnessExecution;
}

async function routeBaseRequest(req: Request, path: string): Promise<Response> {
  // The Native surface additionally authenticates with its own capability.
  const internalMemory = await handleNativeMemoryRequest(
    req,
    nativeMemoryRegistry,
    invalidateMemoryDerivedState,
    goalRunRegistry,
  );
  if (internalMemory) return internalMemory;

  try {
    if (path === "/" && req.method === "GET") {
      return Response.json({ ok: true, name: "Jarvis", version: JARVIS_VERSION });
    }
    if (path === "/health") {
      // LIVENESS ONLY. The Rust supervisor / ensure_jarvis_server_started probe
      // has a 2s budget. Prior code awaited resolveOllamaChatTarget (up to 4×3s)
      // and describeHealth (isAvailable + isWarm 2.5s) on every probe. Under load
      // those awaits exceeded the budget → probe failed → ensure killed and
      // respawned the Bun process mid-turn → competing spawns logged EADDRINUSE
      // and left :19877 in a ghost LISTEN state (live 2026-08-05/06 session logs).
      // Deep diagnostics live on /health/inference and /health/conductor-*.
      const hcfg = loadConfig();
      const model = hcfg.active_backend === "openrouter" ? hcfg.openrouter.model
        : hcfg.active_backend === "llama_cpp" ? hcfg.llama_cpp.model
        : hcfg.active_backend === "claude_cli" ? (hcfg.claude_cli.model ?? "")
        : hcfg.ollama.model;
      const configured_model = hcfg.active_backend === "ollama" ? hcfg.ollama.model
        : hcfg.active_backend === "llama_cpp" ? hcfg.llama_cpp.model
        : undefined;
      return Response.json({
        ok: true,
        bind_host: BIND_TARGET.hostname,
        bind_port: BIND_TARGET.port,
        uptime: process.uptime(),
        version: JARVIS_VERSION,
        backend: hcfg.active_backend,
        model,
        configured_model,
        // Configured model is reported as-is; live Ollama resolution is not a
        // liveness concern and must not block this endpoint.
        model_resolved: true,
        git_sha: JARVIS_GIT_SHA,
        built_at: JARVIS_BUILT_AT,
        git_dirty: JARVIS_GIT_DIRTY,
        source_tree_sha256: JARVIS_SOURCE_TREE_SHA256,
      });
    }
    if (path === "/health/readiness" && req.method === "GET") {
      // Cached orchestration readiness is separate from Bun liveness. This
      // snapshot never contacts Ollama, so native health polling cannot trigger
      // model discovery or a service restart.
      return Response.json({ conductor: persistentConductor.readinessSnapshot() });
    }
    if (path === "/health/inference") {
      // Task 3.4: pool composition is part of inference health. A
      // provider_diversity of 1 is the monoculture that amplified the
      // 2026-07-11 latency incident (every stage on one slow provider).
      let pool_coverage: ReturnType<AgentPool["coverage"]> | undefined;
      let live_model_catalog = latestLiveModelCatalogSnapshot();
      try {
        const healthCfg = loadConfig();
        live_model_catalog = await discoverLiveOrchestratorAgents(healthCfg);
        healthCfg.orchestrator.agents = live_model_catalog.agents;
        pool_coverage = new AgentPool(await routableAgentsWithProviderHealth(healthCfg)).coverage();
      } catch {}
      return Response.json({
        ...inferenceMetricsSnapshot(),
        runtime: runtimePerformanceMonitor.snapshot({ reset: false }),
        pool_coverage,
        live_model_catalog: live_model_catalog ? {
          discovered_at: live_model_catalog.discovered_at,
          catalogs: live_model_catalog.catalogs,
          free_models: live_model_catalog.agents.filter((agent) => orchestrationRoutingTier(agent) === 0).length,
          go_models: live_model_catalog.agents.filter((agent) => agent.provider === "opencode_go").length,
        } : undefined,
      });
    }
    if (path === "/performance/runtime" && req.method === "GET") {
      return Response.json(runtimePerformanceMonitor
        ? { enabled: true, snapshot: runtimePerformanceMonitor.snapshot({ reset: false }) }
        : { enabled: false });
    }
    if (path === "/diagnostics/log" && req.method === "GET") {
      // Read the bounded tail of the log this process owns; failures remain non-2xx.
      return logReadResponse(readLogTail(selfLogPath(), new URL(req.url).searchParams.get("limit")));
    }
    if (path === "/health/conductor-cache") {
      return Response.json(conductorCacheSnapshot());
    }
    if (path === "/health/conductor-directives") {
      return Response.json(conductorDirectiveSnapshot());
    }
    if (path === "/channels/discord/receipts" && req.method === "GET") {
      return Response.json({ receipts: discordReceiptStore.list() });
    }
    if (path === "/channels/discord/send" && req.method === "POST") {
      return discordSendHandler(req);
    }
    if (path === "/skills/candidates" && req.method === "GET") {
      const status = new URL(req.url).searchParams.get("status") as "candidate" | "promoted" | "rejected" | null;
      return Response.json({ candidates: listSkillCandidates(status ?? undefined) });
    }
    if (path === "/skills/promote" && req.method === "POST") {
      const parsedBody = await req.json().catch(() => undefined);
      let requests: ReturnType<typeof decodeBulkSkillPromotionRequest>;
      try {
        requests = decodeBulkSkillPromotionRequest(parsedBody);
      } catch (e) {
        if (e instanceof PromoteRequestInvalidError) {
          return Response.json({ ok: false, error: "invalid_promotion_request", detail: e.message }, { status: 400 });
        }
        throw e;
      }

      const cfg = loadConfig();
      const distillCfg = cfg.orchestrator.skill_distillation;
      if (!distillCfg?.enabled) {
        return Response.json({ ok: true, decisions: [] });
      }
      try {
        const decisions = await promoteCandidates(
          requests,
          makeCallModel(cfg, "orchestrator"),
          distillCfg,
        );
        const allPromoted =
          decisions.length > 0 && decisions.every((decision) => decision.decision === "promote");
        if (!allPromoted) {
          return Response.json({ ok: false, decisions }, { status: 409 });
        }
        return Response.json({ ok: true, decisions });
      } catch (e) {
        const message = e instanceof Error ? e.message : String(e);
        if (message.startsWith("promotion_request_invalid:")) {
          return Response.json({ ok: false, error: "invalid_promotion_request", detail: message }, { status: 400 });
        }
        return Response.json({ ok: false, error: "promotion_failed", detail: message }, { status: 503 });
      }
    }

    const candidateLifecycleResponse = await handleSkillCandidateRequest(req, {
      loadDistillationConfig: () => loadConfig().orchestrator.skill_distillation,
      makeCallModel: (config) => makeCallModel(loadConfig(), "orchestrator"),
    });
    if (candidateLifecycleResponse) return candidateLifecycleResponse;

    const candidatePerformanceMatch = path.match(/^\/skills\/candidates\/([^/]+)\/performance$/);
    if (candidatePerformanceMatch && req.method === "GET") {
      const id = decodeURIComponent(candidatePerformanceMatch[1]);
      const read = readSkillCandidate(id);
      if (!read.ok) {
        if (read.error === "invalid_candidate_record") {
          return Response.json({ error: read.error, reason: read.error }, { status: 422 });
        }
        return Response.json({ error: read.error }, { status: 404 });
      }
      const candidate = read.candidate;
      if (candidate.status !== "promoted") {
        return Response.json({ error: "wrong_status", detail: `status is ${candidate.status}` }, { status: 409 });
      }
      const store = new SelfTuningStore();
      const perf = computeCandidatePerformance(candidate, (taskTypes, start, end) =>
        store.getAgentRunsForTaskTypesInWindow(taskTypes, start, end),
      );
      return Response.json(perf);
    }
    if (isAgentRoute(path)) {
      const agentsLifecycle = currentAgentLifecycle();
      // The live /agents read builds the lifecycle once and reuses that scan for
      // both the root report and the list; other agent routes scan in the
      // handler. Unrelated routes never pay a root scan.
      const isList = req.method === "GET" && path === "/agents";
      const scan = isList ? agentsLifecycle.service.scan() : undefined;
      const root = isList
        ? reportAgentsRoot(
            agentsLifecycle.service,
            agentsLifecycle.resolved_path,
            agentsLifecycle.declared,
            scan,
          )
        : undefined;
      const agentResponse = await handleAgentRequest(req, agentsLifecycle.service, root, scan);
      if (agentResponse) {
        return agentResponse;
      }
    }
    if (path === "/agents/pool" && req.method === "GET") {
      const poolCfg = loadConfig();
      const liveCatalog = await discoverLiveOrchestratorAgents(poolCfg);
      poolCfg.orchestrator.agents = liveCatalog.agents;
      const pool = new AgentPool(await routableAgentsWithProviderHealth(poolCfg));
      return Response.json({
        pool: pool.list(),
        coverage: pool.coverage(),
        live_model_catalog: liveCatalog.catalogs,
        max_recursion_depth: poolCfg.orchestrator?.max_recursion_depth ?? 2,
        dynamic_agents: poolCfg.orchestrator?.dynamic_agents ?? { enabled: false, max_dynamic_agents: 4 },
      });
    }
    // T3.3: guarded define_agent seam (flagged OFF by default).
    if (path === "/agents/pool/define" && req.method === "POST") {
      const body = await req.json().catch(() => ({}));
      const outcome = defineAgent(body as import("./orchestration/agent-pool").OrchestratorAgent);
      if (!outcome.ok) {
        return Response.json(
          { ok: false, error: outcome.error, details: outcome.details },
          { status: outcome.status },
        );
      }
      return Response.json({ ok: true, agent: outcome.agent, pool_size: outcome.pool_size });
    }
    if (path === "/tool/decision" && req.method === "POST") {
      const { call_id, approved } = await req.json() as { call_id: string; approved: boolean };
      const resolved = approvalRegistry.resolve(call_id, Boolean(approved));
      return Response.json({ ok: resolved, call_id });
    }
    if (path === "/config" && req.method === "GET") return Response.json(loadConfig());
    if (path === "/config" && req.method === "POST") {
      const body = await req.json().catch(() => ({}));
      // P1-N: validate before write. A partial config that omits the
      // active backend's required fields (e.g. a blanked openrouter.api_key)
      // is rejected with a structured 400 so the Control Center can surface
      // the error rather than silently persisting a config that breaks
      // chat on the next turn.
      try {
        const { config, validation } = saveConfigWithValidation(body);
        return Response.json({ ok: true, config, validation });
      } catch (err) {
        if (err instanceof InvalidConfigError) {
          console.warn(`[Jarvis] Rejected invalid config save: ${err.validation.errors.join("; ")}`);
          return Response.json(
            { ok: false, error: err.message, validation: err.validation },
            { status: 400 },
          );
        }
        throw err;
      }
    }
    if (path === "/cron/run" && req.method === "POST") {
      const body = await req.json().catch(() => ({}));
      return handleCronRunRequest(body as Record<string, unknown>, {
        stream: async (prompt, sessionId, options) => {
          let resolveCompletion!: () => void;
          const completion = new Promise<void>((resolve) => { resolveCompletion = resolve; });
          const response = await streamJarvis(prompt, sessionId, {
            ...options,
            onComplete: resolveCompletion,
          });
          return { response, completion };
        },
        validateProjection: (snapshot) => validateLifecycleSnapshot(currentAgentLifecycle().service, snapshot as LifecycleSnapshot),
        refreshInferenceFeedback,
        feedbackJobId: INFERENCE_FEEDBACK_CRON_JOB_ID,
      }, {
        signal: req.signal,
        deadlineMs: CRON_EXECUTION_DEADLINE_MS,
      });
    }
    if (path === "/chat/stream" && req.method === "POST") {
      const response = await handleChatStreamRequest(req, {
        stream: (message, sessionId, options) => streamJarvis(message, sessionId, {
          ...options,
          // At this point any browser Origin is already Tauri-allowlisted.
          canRequestApproval: req.headers.has("Origin") || req.headers.get("X-Jarvis-Approval-UI") === "1",
        }),
      });
      if (response) return response;
    }
    if (path === "/chat/cancel" && req.method === "POST") {
      const body = await req.json();
      const sid = body.session_id;
      if (!sid) return Response.json({ ok: false, error: "session_id required" }, { status: 400 });
      if (activeStreams.cancel(sid)) {
        console.log(`[Jarvis] Stream cancelled for session=${sid}`);
        return Response.json({ ok: true, cancelled: true });
      }
      return Response.json({ ok: true, cancelled: false });
    }
    if (path === "/sessions" && (req.method === "GET" || req.method === "POST")) {
      return deprecatedSessionsPostResponse();
    }
    if (path === "/sessions/delete" && req.method === "POST") {
      return deprecatedSessionsPostResponse();
    }
    if (path === "/bridge/start" && req.method === "GET") return Response.json({ ok: await startBridge() });
    if (path === "/bridge/stop" && req.method === "GET") return Response.json({ ok: await stopBridge() });
    if (path === "/status" && (req.method === "GET" || req.method === "POST")) {
      const body = req.method === "POST" ? await req.json().catch(() => ({})) : {};
      return Response.json(await checkStatus(body.config));
    }
    // P5.3d: "what did this session open?" had no answer surface — session
    // grants (absolute filesystem roots granted from a raw message,
    // workspace-grants.ts) persisted in the task-run contract but were never
    // exposed. Read + narrow revoke (does not touch other session memory).
    if (path === "/session/grants" && req.method === "GET") {
      const sessionId = new URL(req.url).searchParams.get("session_id");
      if (!sessionId) return Response.json({ error: "session_id required" }, { status: 400 });
      return Response.json({ session_id: sessionId, grants: sessionMemory.getSessionGrants(sessionId) });
    }
    if (path === "/session/grants/revoke" && req.method === "POST") {
      const body = await req.json().catch(() => ({}));
      const sessionId = typeof body.session_id === "string" ? body.session_id : "";
      const root = typeof body.root === "string" ? body.root : "";
      if (!sessionId || !root) {
        return Response.json({ error: "session_id and root are required" }, { status: 400 });
      }
      const grants = sessionMemory.revokeSessionGrant(sessionId, root);
      return Response.json({ session_id: sessionId, grants });
    }
    if (path === "/skills" && req.method === "GET") return Response.json(loadSkills());
    if (path === "/tools" && req.method === "GET") return Response.json(loadTools());
    if (path === "/models" && (req.method === "GET" || req.method === "POST")) {
      const body = req.method === "POST" ? await req.json().catch(() => ({})) : {};
      return Response.json(await discoverModels(body.config));
    }
    if (path === "/test" && (req.method === "GET" || req.method === "POST")) {
      const body = req.method === "POST" ? await req.json().catch(() => ({})) : {};
      return Response.json(await testConnection(body.config));
    }
    if (path === "/companion" && req.method === "GET") {
      const cfg = loadConfig();
      const comp = loadCompanionState(cfg);
      if (!comp || !comp.enabled) return Response.json({ enabled: false });
      const now = Date.now();
      const lastInteraction = comp.last_interaction ? new Date(comp.last_interaction).getTime() : now;
      const minutesSinceInteraction = Math.floor((now - lastInteraction) / 60000);
      const happinessDecay = Math.min(minutesSinceInteraction / 30, 20);
      const energyDecay = Math.min(minutesSinceInteraction / 60, 15);
      const currentHappiness = Math.max(0, (comp.happiness || 85) - happinessDecay);
      const currentEnergy = Math.max(0, (comp.energy || 92) - energyDecay);
      let mood = "idle";
      if (currentEnergy < 20) mood = "sleeping";
      else if (currentHappiness > 80) mood = "happy";
      else if (currentHappiness > 50) mood = "content";
      else if (currentHappiness > 25) mood = "sad";
      else mood = "distressed";
      return Response.json({
        ...comp,
        happiness: Math.round(currentHappiness),
        energy: Math.round(currentEnergy),
        mood,
        minutes_since_interaction: minutesSinceInteraction,
      });
    }
    if (path === "/companion" && req.method === "POST") {
      const body = await req.json().catch(() => ({}));
      const cfg = loadConfig();
      const comp = loadCompanionState(cfg);
      if (!comp || !comp.enabled) return Response.json({ error: "Companion not configured or disabled" }, { status: 400 });
      const action = body.action || body.type || "talk";
      switch (action) {
        case "feed":
          comp.energy = Math.min(100, (comp.energy || 92) + 15);
          comp.happiness = Math.min(100, (comp.happiness || 85) + 5);
          comp.mood = "happy";
          break;
        case "sleep":
          comp.energy = Math.min(100, (comp.energy || 92) + 30);
          comp.happiness = Math.min(100, (comp.happiness || 85) + 2);
          comp.mood = "sleeping";
          break;
        case "train":
          comp.energy = Math.max(0, (comp.energy || 92) - 10);
          comp.happiness = Math.min(100, (comp.happiness || 85) + 8);
          comp.mood = "excited";
          break;
        case "evolve":
          if ((comp.level || 1) < 10) {
            comp.level = (comp.level || 1) + 1;
            comp.xp = 0;
            comp.xp_to_next = ((comp.xp_to_next || 100) + 50);
            comp.mood = "excited";
          }
          break;
        case "talk":
        default:
          comp.happiness = Math.min(100, (comp.happiness || 85) + 3);
          comp.energy = Math.max(0, (comp.energy || 92) - 2);
          comp.mood = "excited";
          break;
      }
      comp.interactions_total = (comp.interactions_total || 0) + 1;
      comp.last_interaction = new Date().toISOString();
      saveCompanionState(comp);
      return Response.json({ ok: true, companion: comp });
    }
    if (path === "/skills/invoke" && req.method === "POST") {
      const body = await req.json();
      const sks = loadSkills();
      const skill = sks.find((s) => s.name === body.name);
      if (!skill) return Response.json({ error: "Skill not found" }, { status: 404 });
      const { readable, writable } = new TransformStream();
      const writer = writable.getWriter();
      const encoder = new TextEncoder();
      const sid = crypto.randomUUID();
      (async () => {
        try {
          await writer.write(encoder.encode(`data: ${JSON.stringify({ type: "init", session_id: sid, skill: skill.name })}\n\n`));
          const text = `Skill "${skill.name}" invoked.\n${skill.description}\n\nArgs: ${JSON.stringify(body.args || {}, null, 2)}`;
          for (const char of text) {
            await writer.write(encoder.encode(`data: ${JSON.stringify({ type: "stream_event", delta: { text: char }, session_id: sid })}\n\n`));
            await new Promise((r) => setTimeout(r, 10));
          }
          await writer.write(encoder.encode(`data: ${JSON.stringify({ type: "message_stop", session_id: sid })}\n\n`));
        } catch (e: any) {
          try { await writer.write(encoder.encode(`data: ${JSON.stringify({ type: "error", error: e.message, session_id: sid })}\n\n`)); } catch {}
        } finally {
          try { await writer.close(); } catch {}
        }
      })();
      return new Response(readable, { headers: { "Content-Type": "text/event-stream", "Cache-Control": "no-cache", Connection: "keep-alive" } });
    }

    const interactionMatch = path.match(/^\/sessions\/([^/]+)\/interaction$/);
    if (interactionMatch && req.method === "GET") {
      const sid = interactionMatch[1];
      const st = getSessionState(sid);
      return Response.json({ session_id: sid, state: st });
    }
    if (interactionMatch && req.method === "POST") {
      const body = await req.json();
      const sid = interactionMatch[1];
      clearSessionState(sid);
      persistentConductor.clearSession(sid);
      sessionMemory.clearSession(sid);
      continuationRequirements.delete(sid);
      workspaceAffinity.clear(sid);
      // B-04: reset the per-session replan counter so a user-initiated
      // "new session" frees up the replan budget. Without this, a fresh
      // session inheriting the same id would inherit a depleted counter.
      replanCounter.clearSession(sid);
      return Response.json({ ok: true, session_id: sid, state: body.state || null });
    }

    const tuningResponse = await handleTuningProposalsRequest(req, new SelfTuningStore());
    if (tuningResponse) return tuningResponse;

    const harnessResponse = await handleHarnessRequest(req, {
      execution: serverHarnessExecution(),
      resolveKnownProjectRoot: (root) => {
        // App-known roots: the workspace plus every persistent configured root.
        const cfg = normalizeConfig(loadConfig());
        return createKnownProjectRootResolver([cfg.jarvis_path, ...cfg.tools.allowed_roots])(root);
      },
    });
    if (harnessResponse) return harnessResponse;

    return Response.json({ error: `Not found: ${req.method} ${path}` }, { status: 404 });
  } catch (err: any) {
    // Body and status are unchanged. The 500 is returned rather than logged
    // here: baseFetch routes every >=500 response through the failure observer,
    // so a quiet health path can no longer fail with no line in the log.
    return Response.json({ error: err.message || String(err) }, { status: 500 });
  }
}

// ═══════════════════════════════════════════════════════════════
// ── HTTP Server ──
// ═══════════════════════════════════════════════════════════════
// DD-035 / DS-31: `serve()` throws synchronously at bind time, so a taken port
// used to kill the process with a raw stack — the competing-spawn / ghost-socket
// state recorded in the /health comment above. The guard names the host and port
// and exits 1 on EADDRINUSE, and rethrows every other bind failure untouched.
// The listener stays on loopback even if a wider host is requested.
// The health payload and serve() use this same effective target.
// DD-064: the port is the fixed `SERVER_PORT` constant (19877) the native probe
// targets. There is no env override any more: a user-set port was honoured here
// while every native probe and hard-coded client stayed on 19877, so the app was
// silently pointed at a port nothing listened on.
const BIND_TARGET = resolveBindTarget(SERVER_PORT, process.env.JARVIS_SERVER_HOST);
if (!serverLaunchToken) {
  console.warn("[Jarvis API] No JARVIS_SERVER_TOKEN supplied; only /livez is available.");
}

// Ensure the jarvis workspace directory exists before the server starts
// loadConfig() returns defaultConfig() untouched when no config file exists, and
// its jarvis_path is blank; normalizeConfig gives the path a first run resolves to.
ensureWorkspaceDirectory(normalizeConfig(loadConfig()).jarvis_path, mkdirSync);

guardServerBind(
  () => serve({
    hostname: BIND_TARGET.hostname,
    port: SERVER_PORT,
    // Disable Bun's idle-connection timeout (default 10s). Chat is a long-lived
    // SSE stream: during a single model call the server sends no frames, and a
    // slow local/free model can idle well past 10s — Bun would close the socket
    // mid-turn and the user would see a silent stall. Bun's max finite idleTimeout
    // is 255s, which is still under MODEL_REQUEST_TIMEOUT_MS (300s), so the only
    // safe choice is to disable it here and rely on the per-request abort timeout
    // (300s) and the Rust relay's own 900s ceiling to bound a genuinely hung turn.
    idleTimeout: 0,
    fetch: baseFetch,
  }),
  BIND_TARGET,
);

console.log(`[Jarvis API] Listening on http://localhost:${SERVER_PORT}`);

// Warm the resident conductor in the background. Native startup launches the
// model server asynchronously, so Bun can bind before llama.cpp finishes
// loading. Retry transient startup failures until the configured conductor is
// ready; otherwise it would remain cold forever after a single early miss.
async function warmPersistentConductorUntilReady(): Promise<void> {
  let attempt = 0;
  while (loadConfig().orchestrator.conductor.enabled && loadConfig().orchestrator.conductor.keep_warm) {
    try {
      const llamaCpp = loadConfig().orchestrator.conductor.kv_backend === "llama_cpp";
      const { model, latencyMs } = llamaCpp
        ? await persistentConductor.ensureModelLoaded()
        : await persistentConductor.warmUp();
      console.log(`[PersistentConductor] ${llamaCpp ? "model loaded" : "warm"} model=${model} latency_ms=${latencyMs}${llamaCpp ? " prefill=deferred" : ""}`);
      persistentConductor.startKeepWarm();
      return;
    } catch (error) {
      if (!loadConfig().orchestrator.conductor.enabled || !loadConfig().orchestrator.conductor.keep_warm) return;
      attempt += 1;
      const retryMs = Math.min(30_000, 1_000 * 2 ** Math.min(attempt - 1, 5));
      console.warn(
        `[PersistentConductor] warm-up attempt=${attempt} failed; retry_ms=${retryMs}: ${error instanceof Error ? error.message : String(error)}`,
      );
      await new Promise((resolve) => setTimeout(resolve, retryMs));
    }
  }
}

void warmPersistentConductorUntilReady();
