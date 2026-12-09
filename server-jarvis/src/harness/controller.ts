import type { OrchestratorAgent } from "../orchestration/agent-pool";
import type { ContentFingerprint } from "../orchestration/content-fingerprint";
import { runEngine, type EngineControl } from "./engine";
import type { HarnessManifest } from "./manifest";
import type { RunBudget } from "./module";
import type { HarnessRoundInput, HarnessStore } from "./store";
import type { HarnessMakerConversation, HarnessMakerTool } from "./inkling-maker";
import type { StageDecision } from "./stages/types";

export { MAX_DEADLINE_MS } from "./engine";

export type HarnessStopReason = "passed" | "max_rounds" | "cancelled" | "approval_denied" | "write_denied" | "no_progress" | "maker_failed" |
  "checker_rejected" | "deadline" | "run_failed" | "budget_exceeded" | "run_budget" | "harness_stop" | "switch_limit";

export interface HarnessRunResult {
  run_id: string;
  stop_reason: HarnessStopReason;
  rounds: number;
  /** True when an aborted step outlived the bounded settle wait. */
  abandoned?: boolean;
  /** Switch the module suggested. A single-attachment run records it and does not apply it. */
  suggestion?: { id: string; why: string };
  /** Sensor batch from the attachment's last round, when that round ran sensors. */
  sensors?: HarnessSensorBatch;
  /** Maker reports from this attachment, in round order. */
  narrative?: string;
  /** Workspace-relative paths this attachment wrote or edited. */
  written_paths?: string[];
  /** The last round narrowed sensors. That batch cannot certify the request. */
  focused?: boolean;
  /** Planner boundary: the module finished without a command batch. */
  skipped_sensors?: boolean;
  /** A chat write the turn cannot resolve. Sensors and another role do not run. */
  write_block?: WriteBlock;
  /** The maker's failure details when the attachment stopped on a failed reply. */
  maker_failure?: HarnessMakerFailure;
  /** Basenames successfully read during this attachment. */
  reads?: string[];
  /** Structured decision returned by a stage-enabled maker finish. */
  decision?: StageDecision;
}

/** A mutating chat tool the turn cannot retry through another role. */
export interface WriteBlock {
  code: "approval_required" | "approval_unavailable" | "approval_rejected" | "policy_denied";
  path: string;
  reason: string;
}

export interface HarnessSensorBatch {
  counter_vector: HarnessRoundInput["counter_vector"];
  /**
   * Spend the sensor pass itself reported, when it knows a real amount. The
   * engine charges it to the run's own ledger like any other model call, so a
   * harness whose sensors cost money cannot run past `max_cost_usd`.
   */
  cost_usd?: number;
  sensors: Array<{
    sensor_id: string;
    status: "zero" | "nonzero" | "failed" | "not_applicable" | "unapproved";
    counter: number | null;
    exit_code?: number | null;
    stdout?: string;
    stderr?: string;
  }>;
}

export interface HarnessAdmission {
  acquire(input: { workClass: "background"; signal: AbortSignal; deadlineAt: number }): Promise<{ release(): void }>;
}

/** The per-run values that fill a manifest's brief template. */
export type HarnessBriefValues = Record<string, string>;

export interface HarnessMakerInput {
  manifest: HarnessManifest;
  round: number;
  signal: AbortSignal;
  /** Current work-ledger state rendered for this maker round. */
  stateCard?: string;
  /** One local maker conversation, scoped by the chat selector to one attachment. */
  continueConversation?: boolean;
  conversation?: HarnessMakerConversation;
  /**
   * Values this run's brief is filled from, owned by the run rather than the
   * execution boundary, so concurrent runs never share a brief.
   */
  briefValues?: HarnessBriefValues;
  /** The attached module's policy for this round, when it has one. */
  instructions?: string;
  /**
   * The attached module declares read-only workspace authority. The execution
   * boundary must expose only read tools and must not fall back to a
   * workspace-mutating delegate.
   */
  read_only?: boolean;
  /** A report of observed defects and later changes, with no workspace writes. */
  audit?: boolean;
  /** Opt into the stage-specific structured finish contract. */
  stageFinish?: boolean;
  /** Called once for each accepted model action. */
  onAction?: (action: { kind: "tool_call"; tool: string } | { kind: "finish" }) => void;
  /**
   * Chat selector turns use the session's own tool authority. Harness-page
   * runs leave this unset and keep the pre-authorized maker gate.
   */
  chat_authority?: boolean;
  /** Per-run rollout switch for the sandboxed code-mode wrapper. */
  codeMode?: boolean;
  /** Opt-in mid-work checks; the app does not run all checks only after this turn. */
  midWorkChecks?: boolean;
  /** Per-run Phase 0 quick fixes, including the paged-read edit unlock. */
  quickFixes?: boolean;
  /** The selector's own check runner, so a mid-work run is recorded as a check. */
  runSensors?: HarnessControllerInput["sensors"];
  onModelOutput?: (snapshot: import("./inkling-maker").LocalModelOutput) => void | Promise<void>;
  onActivity?: (event: import("./inkling-maker").HarnessMakerActivityEvent) => void | Promise<void>;
  /** Browser-build feedback after a changed index.html settles, before the next maker request. */
  browserWriteFeedback?: import("./inkling-maker").BrowserWriteFeedback;
  /** Latest confirmed ledger write for cut-off recovery. */
  lastConfirmedEffect?: () => string | undefined;
  /** Whether a file page is covered by a current-hash seen range. */
  alreadySeen?: (path: string, from: number, to: number, sha256: string) => boolean;
  /** Open requirement descriptions, ordered by the work ledger. */
  openRequirements?: () => string[];
  /** Scoped tool receipts used for artifact read-back in a chat turn. */
  onFileEvidence?: (kind: "read" | "write", file: ContentFingerprint) => void;
  onWriteIntent?: import("../tool-runtime").ExecutionContext["onWriteIntent"];
  onWriteSettled?: import("../tool-runtime").ExecutionContext["onWriteSettled"];
  /** Durable work identity used to suppress a matching write after resume. */
  resumeWork?: { workId: string; dbPath?: string };
  /** Record a conflict when a write path is already owned by another work. */
  onResumeWriteConflict?: (path: string) => void;
  /** Hold one effective template mode for this maker trajectory. */
  stableCache?: boolean;
  /** Offer the scoped multi-file read. */
  readBundle?: boolean;
  /** Optional tools supplied by an opt-in harness stage. */
  extraTools?: HarnessMakerTool[];
  /** Enable the stage-specific filesystem tool set. */
  stageTools?: boolean;
  /** Stop admitting another model reply after a write once this time is reached. */
  workDeadlineAt?: number | (() => number);
  /** Chat approval hook. Present only when this turn can prompt the user. */
  requestApproval?: (req: {
    call_id: string;
    name: string;
    arguments: Record<string, unknown>;
    policy_source: string;
  }) => Promise<boolean>;
  /**
   * The run's remaining budget when this turn was requested, including its
   * remaining cloud dollars. A boundary that would launch a paid/cloud call
   * must refuse it when the remaining budget cannot cover it — at minimum when
   * `max_cloud_usd` is 0 — so a zero-cloud run never spends before the engine
   * sees the spend. Absent means the caller reported no budget, and the
   * boundary stays unrestricted.
   */
  budget_left?: RunBudget;
}

export interface HarnessCheckerInput {
  manifest: HarnessManifest;
  signal: AbortSignal;
  /** This run's brief values, paired with the maker turn's for the same run. */
  briefValues?: HarnessBriefValues;
  /**
   * The run's remaining budget when the verdict was requested. A cloud
   * checker call must be refused when `max_cloud_usd` is 0 rather than bought
   * and charged after the fact.
   */
  budget_left?: RunBudget;
}

/**
 * Why a failed maker turn stopped. Carried with the turn result so a
 * `maker_failed` stop records the delegate's real cause instead of only the
 * stop reason. Every field is optional: a turn that fails without a known
 * cause, and every successful turn, records exactly what it did before.
 */
export interface HarnessMakerFailure {
  /** Stable delegate failure code, e.g. `delegate_timeout`. */
  errorCode?: string;
  /** The delegate's terminal status, e.g. `timed_out`. */
  terminalStatus?: string;
  /** Bounded exception/detail text for the failure. */
  failureDetail?: string;
}

/**
 * Usage a maker turn measured about itself. Every field is optional and is
 * mirrored verbatim into the round's `round_metrics` event: a turn that
 * reported no usage still records its round, and a count the turn never
 * observed stays absent instead of becoming a zero a reader would take for a
 * measurement. The event never changes what the run was charged — spend stays
 * in the engine's single `addRunCost` call.
 */
export interface HarnessMakerUsage {
  /** Tool calls the turn dispatched, when its own loop counted them. */
  tool_calls?: number;
}

/**
 * Who actually produced a checker verdict. The checker's cascade can advance
 * past the pinned agent, so this is the model that answered, not the one the
 * manifest requested. Every field is optional: a boundary that cannot know
 * records nothing rather than inventing a model name.
 */
export interface HarnessCheckerModel {
  /** The cascade entry's model id that answered the call. */
  model_id?: string;
  /** The provider that served it. */
  provider?: string;
  /** True when the cascade replaced the requested checker model. */
  fallback_used?: boolean;
}

export interface HarnessCheckerVerdict {
  /** The verdict. The only decision field. */
  passed: boolean;
  /** The model that reviewed, when the boundary can report it. */
  model?: HarnessCheckerModel;
  /**
   * The checker model call's actual reported spend, in US dollars. Optional
   * because a boundary that cannot report a real amount must not invent one;
   * the engine charges it to the run's own ledger and re-checks the cap.
   */
  cost_usd?: number;
}

export interface HarnessControllerInput {
  manifest: HarnessManifest;
  store: Pick<HarnessStore, "createRun" | "appendRound" | "appendSensorResult" | "appendEvent" | "addRunCost">;
  sensors: (input: { manifest: HarnessManifest; signal: AbortSignal }) => Promise<HarnessSensorBatch>;
  runMaker: (input: HarnessMakerInput) =>
    Promise<({
      failed?: boolean;
      continue?: boolean;
      cost_usd?: number;
      narrative?: string;
      written_paths?: string[];
      write_block?: WriteBlock;
      decision?: StageDecision;
    } & HarnessMakerUsage & HarnessMakerFailure) | void>;
  /** The actual model for a maker that runs outside the delegate pool. */
  localMakerModel?: (input: { manifest: HarnessManifest; signal: AbortSignal }) => string | undefined;
  runChecker: (input: HarnessCheckerInput) => Promise<HarnessCheckerVerdict>;
  /** Agent pool used to resolve the maker/checker model families. Defaults to the shipped pool. */
  agents?: readonly OrchestratorAgent[];
  /** Pre-generated run id so a caller can address the run before the loop settles. */
  run_id?: string;
  /** Opt into the stage finish action shape for every maker round. */
  stageFinish?: boolean;
  /** Observer for accepted maker actions; used by stage coordination. */
  onAction?: HarnessMakerInput["onAction"];
  /** Values for this run's brief template, threaded into its maker and checker prompts. */
  briefValues?: HarnessBriefValues;
  /**
   * This run's budget. The start route always supplies one, defaulting to
   * DEFAULT_RUN_BUDGET; `max_cloud_usd` lowers the manifest's own
   * `max_cost_usd` and never raises it. A supplied budget does not enable the
   * control seam: the fixed worker keeps its shipped rounds and deadline rule.
   */
  budget?: Partial<RunBudget>;
  /**
   * The control seam. A caller that supplies it leaves the fixed-worker loop
   * (DD-207), which is what makes the escalation ladder and the planner/retry
   * handoff reachable for the run.
   */
  onControl?: (control: EngineControl) => void;
  /**
   * Opt into the stuck-signal escalation ladder after each round's sensors.
   * The ladder only exists on a control-aware run, so this flag has no effect
   * when `onControl` is absent: those runs keep the shipped fixed-worker stop
   * reasons exactly as before.
   */
  escalation?: boolean;
  /** Whether an optional consultant call is allowed by the current local/cloud policy. */
  consultationAllowed?: () => boolean;
  signal?: AbortSignal;
  now?: () => number;
  /** Maximum total elapsed time, including admission wait. Defaults to 30 minutes; clamped to MAX_DEADLINE_MS. */
  deadline_ms?: number;
  /**
   * Bounded wait for a step that was abandoned by an abort, before its lease is
   * released and the stop event is written. Defaults to 2000ms; never unbounded.
   */
  abandon_wait_ms?: number;
  admission: HarnessAdmission;
}

/**
 * Live control handles for control-aware runs, keyed by run id. Supplying
 * `onControl` is what leaves the fixed-worker loop, so registering the handle
 * there is also what makes a run that is already in flight steerable (attach or
 * switch between rounds) rather than only choosable before it starts.
 */
const liveControls = new Map<string, EngineControl>();

/** Register a run's live control for as long as that run is active. */
export function registerHarnessControl(control: EngineControl): void {
  liveControls.set(control.state().run_id, control);
}

/** The live control for a run, or undefined before it starts and after it settles. */
export function harnessControlFor(runId: string): EngineControl | undefined {
  return liveControls.get(runId);
}

/** Drop a settled run's control handle, so its id can never reach it again. */
export function releaseHarnessControl(runId: string): void {
  liveControls.delete(runId);
}

/** Start on the fixed worker; opt out of legacy mode only for control-aware callers. */
export function runHarness(input: HarnessControllerInput): Promise<HarnessRunResult> {
  return runEngine({
    ...input,
    initial: { id: "worker" },
    legacyWorker: input.onControl === undefined,
  });
}
