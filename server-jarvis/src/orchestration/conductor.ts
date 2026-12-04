import { loadPrompt } from "./prompt-loader";
import { ConductorBus, type ConductorDirective, type StageEvent } from "./conductor-bus";
import { extractJson } from "./json";
import type { CallModelFn, Complexity } from "./coordinator";
import { AgentPool } from "./agent-pool";
import type { StageName } from "./coordinator";
import type { EvidenceAssessment } from "./evidence-sufficiency";
import { assessWorkspaceEvidence, isDeepReadRequest } from "./evidence-sufficiency";
import { EVIDENCE_CAPABLE_STAGES } from "./reroute-policy";
import { WRITE_EFFECT_TOOLS } from "./effect-gate";
import type { ToolCallRecord } from "./stage-output";
import type { TaskPlanItem, TaskRunContract } from "./task-run";
import { getActivePlanItem } from "./task-run";
import {
  buildAutomaticRepairChainStages,
  decideRepairChain,
  gradeViaDirectDiff,
  mergeRepairChainIntoRemaining,
  shouldEscalateToReviewer,
  DEFAULT_MAX_CONSECUTIVE_FAILURES,
  DEFAULT_MAX_REPAIR_CYCLES,
} from "./runtime-loop";
import { parseReviewerVerdict } from "./stage-output";
import { decideVerificationDirective } from "./verification-decision";
import { buildTaskPlanGrounding, type TaskPlanEvidenceGrounding } from "./task-plan-evidence";
import { DeadToolTracker } from "./dead-tool-suppression";
import {
  classifyMidLoopEscalation,
  decideMidLoopIntervention,
  formatMidLoopEscalationContext,
  maySpendMidLoopEscalation,
  MAX_MID_LOOP_ESCALATIONS,
  resolveResidentMidLoopDirective,
  type LoopIntervention,
  type MidLoopSignal,
} from "./mid-loop-intervention";

export interface ConductorStageEvidence {
  toolCalls?: ToolCallRecord[];
  request?: string;
  workerInstruction?: string;
  workspaceRoot?: string;
  workspaceRoots?: string[];
  /**
   * 2026-07-18: sticky/derived write intent for the turn. Without it the
   * conductor was WRITE-BLIND — a change-request executor stage that
   * completed with zero mutations had no failure, no tool errors, and no
   * read-evidence gap, so supervision returned a free "continue" (every
   * directive in the incident DB was "continue").
   */
  writeIntent?: boolean;
  /**
   * Owned-runtime-loop: active plan item id for per-item grading. When set
   * with planItem (or resolved via setPlanContext), afterStage can emit
   * mark_verified / escalate_reviewer / start_repair_chain.
   */
  planItemId?: string;
  planItem?: TaskPlanItem;
  /** Evidence pointer ref when marking verified (defaults to runId:stage). */
  evidenceRef?: string;
  /** 2026-07-24: deterministic verification result for this change turn. */
  checkResult?: import("./check-runner").CheckResult;
  /** Request-wide Stop/disconnect signal; never used as stage-local abort. */
  turnAbort?: AbortSignal;
}

interface SupervisionDigest {
  stage: StageName;
  outcome: "completed" | "failed";
  outputSummary: string;  // first 500 chars of stage output or error
  recentToolErrors: string[];  // last N isError tool results
  toolCallCounts: Record<string, number>;
  toolErrorCount: number;
  /** Only set for evidence-capable stages (executor/rewriter). */
  evidenceAssessment?: EvidenceAssessment;
  requestSummary: string;
  workerInstruction: string;
  remainingQueue: StageName[];
  /** 2026-07-18: write contract visibility for the supervisor model. */
  writeIntent: boolean;
  successfulWrites: number;
  /** 2026-07-24: executed verification result, when this was a change turn. */
  checkResult?: import("./check-runner").CheckResult;
}

/**
 * F7: supervise only when there is something to supervise — failures, tool
 * errors, or evidence gaps on evidence-capable stages. Clean planner/reviewer
 * completions are free (deterministic continue). Cap at 4 inferences/run.
 */
export function shouldSuperviseStage(args: {
  supervisionEnabled: boolean;
  outcome: "completed" | "failed";
  stage: StageName | string;
  remainingQueue: StageName[];
  consecutiveToolErrors: number;
  evidenceGap: boolean;
  supervisionCallsUsed: number;
}): boolean {
  if (!args.supervisionEnabled || args.remainingQueue.length === 0) return false;
  if (args.supervisionCallsUsed >= 4) return false;
  if (args.outcome === "failed") return true;
  if (args.consecutiveToolErrors > 0) return true;
  return EVIDENCE_CAPABLE_STAGES.has(args.stage) && args.evidenceGap;
}

export interface SupervisionAttribution {
  agentRunId: string;
  durationMs: number;
  wasSuccessful: boolean;
  hadError: boolean;
  provider?: string;
  modelId?: string;
  fallbackUsed?: boolean;
  escalationId?: string;
}

export class LiveConductor {
  private supervision: "on" | "off" = "on";
  private taskType = "general";
  private complexity: Complexity = "medium";
  private consecutiveToolErrors = 0;
  private recentToolErrors: string[] = [];
  private runId = "";
  private deepReadEvidenceRerouteUsed = false;
  /** 2026-07-18: one deterministic write-effect reroute per run (mirrors deep-read). */
  private writeEffectRerouteUsed = false;
  /** F7: per-run supervision inference counter (reset in setContext). */
  private supervisionCallsUsed = 0;
  /** Rung 2: per-run cap on mid-loop resident-model escalations. */
  private midLoopEscalationsUsed = 0;
  /** Early-exploration spends only; priority (post-write/endgame/reroute) uses any remaining. */
  private midLoopEarlyEscalationsUsed = 0;
  /** Owned-runtime-loop: optional TaskPlan contract for per-item grading. */
  private planContract: TaskRunContract | undefined;
  /** Max repair cycles per item (from cfg or default). */
  private maxRepairCycles = DEFAULT_MAX_REPAIR_CYCLES;
  /** Side-channel: last verification decision asked pipeline to drop reviewer. */
  lastVerificationDroppedReviewer = false;
  /**
   * Side-channel: green existing/builtin check marked verified — pipeline may
   * route remaining work straight to synthesizer (achieved-effect early-stop).
   * Thrift gate (`verification.thrift.achieved_effect_early_stop`) is applied
   * by the pipeline when honoring this flag.
   */
  lastVerificationEarlyStop = false;
  /** Thrift: structural dead-tool failures — suppress further calls this turn. */
  private deadTools = new DeadToolTracker();

  constructor(
    private callModel: CallModelFn,
    private bus: ConductorBus,
    private pool: AgentPool,
    private cfg: {
      supervision_timeout_ms: number;
      max_tool_errors_before_reroute: number;
      supervise_low_complexity: boolean;
      /** Optional override for automatic repair-chain cycles. */
      max_repair_cycles?: number;
    },
    /** Local supervisor path; defaults to callModel for backwards compatibility. */
    private supervisorModel: CallModelFn = callModel,
    /** F7/F10a: optional attribution sink for conductor_supervision rows. */
    private onSupervisionAttributed?: (row: SupervisionAttribution) => void,
  ) {
    if (typeof cfg.max_repair_cycles === "number" && Number.isFinite(cfg.max_repair_cycles)) {
      this.maxRepairCycles = Math.max(0, Math.floor(cfg.max_repair_cycles));
    }
  }

  setContext(taskType: string, complexity: "low" | "medium" | "high", runId: string): void {
    this.taskType = taskType;
    this.complexity = complexity;
    this.runId = runId;
    this.deepReadEvidenceRerouteUsed = false;
    this.writeEffectRerouteUsed = false;
    this.supervisionCallsUsed = 0;
    this.midLoopEscalationsUsed = 0;
    this.midLoopEarlyEscalationsUsed = 0;
    this.lastVerificationDroppedReviewer = false;
    this.lastVerificationEarlyStop = false;
    this.deadTools.reset();
    this.supervision = !this.cfg.supervise_low_complexity && complexity === "low" ? "off" : "on";
  }

  /**
   * Bind the current TaskPlan ledger for per-item grading in afterStage.
   * Pass undefined to clear (e.g. end of turn).
   */
  setPlanContext(contract: TaskRunContract | undefined): void {
    this.planContract = contract;
  }

  getPlanContext(): TaskRunContract | undefined {
    return this.planContract;
  }

  /** Expose consecutive tool-error count for runtime-loop backstop reuse. */
  getConsecutiveToolErrors(): number {
    return this.consecutiveToolErrors;
  }

  // Called from the executor/rewriter tool loop for each tool result
  onToolResult(stage: StageName, name: string, isError: boolean, summary: string): void {
    if (isError) {
      this.consecutiveToolErrors++;
      this.recentToolErrors.push(`${name}: ${summary.slice(0, 240)}`);
      this.recentToolErrors = this.recentToolErrors.slice(-3);
    } else {
      this.consecutiveToolErrors = 0;
    }
    this.deadTools.record(name, isError, summary);
    this.bus.publish({ type: "tool_result", stage, name, isError, summary });
  }

  /** Thrift: whether a tool has structurally failed enough to stop calling it. */
  toolIsSuppressed(name: string): boolean { return this.deadTools.isSuppressed(name); }
  toolRedirectNote(name: string): string { return this.deadTools.redirectNote(name); }

  /**
   * Rung 2: real-time in-turn ownership. Deterministic reflexes handle the
   * unambiguous cases with zero inference; only the ambiguous middle (some
   * signal, but not enough to trust a reflex) escalates to the resident
   * conductor, bounded per run so cost stays predictable.
   */
  async checkMidLoop(signal: MidLoopSignal): Promise<LoopIntervention> {
    if (signal.turnAbort?.aborted) return { kind: "continue", decisionSource: "no_signal" };
    const reflex = decideMidLoopIntervention(signal);
    if (reflex.kind !== "continue") {
      return { ...reflex, decisionSource: "deterministic_reflex" };
    }

    // Escalate on pre-write ambiguity OR post-write / endgame / post-reroute.
    const classification = classifyMidLoopEscalation(signal);
    if (!classification) {
      return { kind: "continue", decisionSource: "no_signal" };
    }
    if (this.supervisionCallsUsed >= 4) {
      return { kind: "continue", decisionSource: "cap_exhausted" };
    }
    // #5: early exploration cannot burn the reserved priority slot.
    if (
      !maySpendMidLoopEscalation({
        classification,
        used: this.midLoopEscalationsUsed,
        earlyUsed: this.midLoopEarlyEscalationsUsed,
        max: MAX_MID_LOOP_ESCALATIONS,
      })
    ) {
      return {
        kind: "continue",
        decisionSource:
          this.midLoopEscalationsUsed >= MAX_MID_LOOP_ESCALATIONS
            ? "cap_exhausted"
            : "escalation_reserved",
      };
    }
    this.midLoopEscalationsUsed += 1;
    if (classification === "early_exploration") {
      this.midLoopEarlyEscalationsUsed += 1;
    }
    this.supervisionCallsUsed += 1;
    const escalationId = `mid_${crypto.randomUUID()}`;

    const startedAt = Date.now();
    try {
      const userContent = formatMidLoopEscalationContext(signal);
      const conductorPrompt = loadPrompt("conductor.md");
      let timeoutHandle: ReturnType<typeof setTimeout> | undefined;
      let abortListener: (() => void) | undefined;
      const timeoutPromise = new Promise<never>((_, reject) => {
        timeoutHandle = setTimeout(
          () => reject(new Error("mid-loop escalation timeout")),
          this.cfg.supervision_timeout_ms,
        );
      });
      let result: Awaited<ReturnType<typeof this.supervisorModel>>;
      try {
        const turnAbort = signal.turnAbort;
        const abortPromise = turnAbort
          ? new Promise<never>((_, reject) => {
              const onAbort = () => reject(new Error("Turn cancelled"));
              abortListener = onAbort;
              if (turnAbort.aborted) onAbort();
              else turnAbort.addEventListener("abort", onAbort, { once: true });
            })
          : new Promise<never>(() => {});
        result = await Promise.race([
          this.supervisorModel(
            [{ role: "system", content: conductorPrompt }, { role: "user", content: userContent }],
            {
              temperature: 0.1,
              max_tokens: 180,
              stageLabel: "coordinator",
              suppressActivity: true,
              stageAbort: signal.turnAbort,
            },
          ),
          abortPromise,
          timeoutPromise,
        ]);
      } finally {
        if (timeoutHandle) clearTimeout(timeoutHandle);
        if (signal.turnAbort && abortListener) signal.turnAbort.removeEventListener("abort", abortListener);
      }
      if (signal.turnAbort?.aborted) return { kind: "continue", decisionSource: "no_signal" };
      const parsed = extractJson<{
        directive: string;
        reason?: string;
        progress_evidence?: string;
        quality_evidence?: string;
      }>(result.content);
      this.emitAttribution(Date.now() - startedAt, true, false, result, escalationId);
      // #4: continue must cite concrete progress; bare continue is inverted.
      return {
        ...resolveResidentMidLoopDirective(parsed, signal),
        escalationId,
      };
    } catch {
      if (signal.turnAbort?.aborted) {
        return { kind: "continue", decisionSource: "no_signal" };
      }
      this.emitAttribution(Date.now() - startedAt, false, true, undefined, escalationId);
      return {
        kind: "continue",
        decisionSource: "resident_error",
        escalationId,
      }; // fail-open: escalation must never abort a turn
    }
  }

  // Called after each stage completes or fails. NEVER throws - always returns a directive.
  async afterStage(
    stage: StageName,
    outcome: "completed" | "failed",
    output: string,
    remainingQueue: StageName[],
    evidence: ConductorStageEvidence = {},
  ): Promise<ConductorDirective> {
    try {
      if (evidence.turnAbort?.aborted) return { type: "continue" };
      // Reset verification side-channels each afterStage so stale flags do not leak.
      this.lastVerificationDroppedReviewer = false;
      this.lastVerificationEarlyStop = false;

      // Cheap heuristic pre-filter: if tool errors hit threshold, reroute immediately
      // without spending a supervisory inference call.
      // Reuses consecutiveToolErrors as the sole no-progress / backstop signal
      // (owned-runtime-loop model §9 — do not invent a parallel counter).
      if (this.cfg.max_tool_errors_before_reroute > 0 && this.consecutiveToolErrors >= this.cfg.max_tool_errors_before_reroute) {
        this.consecutiveToolErrors = 0;
        this.recentToolErrors = [];
        return {
          type: "reroute",
          newRemaining: ["re-enter:planner" as StageName, "executor" as StageName, "synthesizer" as StageName],
          reason: "consecutive tool errors reached threshold — re-entering planner",
        };
      }

      const successfulWrites = (evidence.toolCalls ?? []).filter(
        (call) => !call.is_error && WRITE_EFFECT_TOOLS.has(call.name),
      ).length;

      // 2026-07-18 / Task 5 review: write-effect fence MUST run before
      // runtime-loop escalate_reviewer. Otherwise medium/high complexity + plan
      // item returns escalate and skips the one free executor re-enter that
      // actually applies the mutation. Prefer fence first when
      // writeIntent && successfulWrites===0.
      if (
        stage === "executor" &&
        outcome === "completed" &&
        evidence.writeIntent === true &&
        successfulWrites === 0 &&
        remainingQueue.length > 0 &&
        !this.writeEffectRerouteUsed
      ) {
        this.writeEffectRerouteUsed = true;
        return {
          type: "reroute",
          newRemaining: ["re-enter:executor" as StageName, ...remainingQueue],
          reason: "write-intent executor stage completed with zero successful mutations; re-entering executor once to APPLY the change with write_file/edit_file before continuing",
        };
      }

      // 2026-07-24 verification gate: a deterministic executed check decides
      // completion for the unambiguous cases (green trustworthy tier → verify;
      // red → repair). synth/none/ambiguous fall through to runtime-loop +
      // resident supervision below.
      if (stage === "executor" && outcome === "completed" && evidence.checkResult) {
        const item = this.resolvePlanItem(evidence);
        if (item) {
          const decision = decideVerificationDirective({
            check: evidence.checkResult,
            item,
            runId: this.runId,
            remainingQueue,
            toolCalls: evidence.toolCalls,
            writeIntent: evidence.writeIntent === true,
            workspaceEvidenceRequired: Boolean(
              evidence.request && isDeepReadRequest(evidence.request),
            ),
          });
          if (decision.kind === "directive") {
            this.lastVerificationDroppedReviewer = decision.dropReviewer === true;
            // Green existing/builtin → mark_verified; start_repair_chain must not early-stop.
            this.lastVerificationEarlyStop = decision.directive.type === "mark_verified";
            return decision.directive;
          }
        }
      }

      // Owned-runtime-loop: per-item completion / repair directives (deterministic
      // first — no supervisory model call). Runs after write-effect fence so
      // escalate_reviewer cannot skip a needed write re-enter.
      const runtimeDirective = this.runtimeLoopDirective(stage, outcome, output, remainingQueue, evidence);
      if (runtimeDirective) return runtimeDirective;

      // F1: only evidence-capable stages get a workspace-evidence rubric.
      // Planner/reviewer/synthesizer digests must not claim "sufficient:false".
      const evidenceAssessment = EVIDENCE_CAPABLE_STAGES.has(stage)
        ? assessWorkspaceEvidence(
          evidence.toolCalls,
          evidence.request ?? "",
          evidence.workspaceRoots ?? evidence.workspaceRoot,
        )
        : undefined;
      if (
        stage === "executor" &&
        outcome === "completed" &&
        evidence.request &&
        isDeepReadRequest(evidence.request) &&
        evidenceAssessment &&
        !evidenceAssessment.sufficient &&
        !this.deepReadEvidenceRerouteUsed
      ) {
        this.deepReadEvidenceRerouteUsed = true;
        return {
          type: "reroute",
          newRemaining: ["re-enter:executor" as StageName, ...remainingQueue],
          reason: `deep-read evidence insufficient after completed executor stage: ${evidenceAssessment.reason}; re-entering executor once before continuing`,
        };
      }

      const writeGap = evidence.writeIntent === true && successfulWrites === 0;
      const evidenceGap = Boolean(
        evidenceAssessment && !evidenceAssessment.sufficient,
      ) || writeGap;
      if (!shouldSuperviseStage({
        supervisionEnabled: this.supervision === "on",
        outcome,
        stage,
        remainingQueue,
        consecutiveToolErrors: this.consecutiveToolErrors,
        evidenceGap,
        supervisionCallsUsed: this.supervisionCallsUsed,
      })) return { type: "continue" };

      const evidenceErrors = evidence.toolCalls === undefined
        ? undefined
        : recentToolErrorsFromEvidence(evidence.toolCalls);
      const digest: SupervisionDigest = {
        stage,
        outcome,
        outputSummary: output.slice(0, 500),
        recentToolErrors: evidenceErrors ?? [...this.recentToolErrors],
        toolCallCounts: toolCallCountsByName(evidence.toolCalls),
        toolErrorCount: evidence.toolCalls
          ? evidence.toolCalls.filter((call) => call.is_error).length
          : this.recentToolErrors.length,
        evidenceAssessment,
        requestSummary: (evidence.request ?? "").slice(0, 300),
        workerInstruction: evidence.workerInstruction ?? "",
        remainingQueue,
        writeIntent: evidence.writeIntent === true,
        successfulWrites,
        checkResult: evidence.checkResult,
      };

      this.supervisionCallsUsed += 1;
      const directive = await this.supervise(digest, evidence.turnAbort);
      if (evidence.turnAbort?.aborted) return { type: "continue" };
      this.recentToolErrors = [];
      // Admission is enforced in pipeline.afterConductorStage (rejectReroute)
      // so illegal model directives are audited as directive_type=reroute_rejected.
      return directive;
    } catch {
      return { type: "continue" };
    }
  }

  /**
   * Owned-runtime-loop verdict path (Task 5).
   * - Executor completed + low complexity → direct-diff grade → mark_verified or continue
   * - Executor completed + medium/high (or reviewer_pass checks) → escalate_reviewer
   * - Reviewer completed + explicit accept → mark_verified (reviewer_mediated)
   * - Reviewer completed + reject or no verdict → start_repair_chain (deterministic; no model)
   * - Backstop via consecutiveToolErrors / repairCycleCount → block_item
   *
   * Returns null when the runtime-loop has nothing to say (fall through to
   * existing evidence fences + supervision).
   */
  private runtimeLoopDirective(
    stage: StageName,
    outcome: "completed" | "failed",
    output: string,
    remainingQueue: StageName[],
    evidence: ConductorStageEvidence,
  ): ConductorDirective | null {
    const item = this.resolvePlanItem(evidence);
    if (!item) return null;

    // --- Reviewer stage: explicit ACCEPT → verify; anything else → repair chain ---
    if (stage === "reviewer" && outcome === "completed") {
      const verdict = parseReviewerVerdict(output);
      if (verdict === "accept") {
        return {
          type: "mark_verified",
          itemId: item.id,
          evidenceRef: evidence.evidenceRef ?? `${this.runId || "run"}:reviewer:${item.id}`,
          evidenceSummary: output.slice(0, 240),
          grounding: this.buildStageGrounding(evidence, true),
          gradingMode: "reviewer_mediated",
          reason: "reviewer accepted — mark verified and advance",
        };
      }

      // DD-198: only an explicit ACCEPT verifies an item. A REJECT *or* an
      // answer that names no verdict at all is insufficient — absence of issue
      // words is not an approval. Both take the deterministic repair chain.
      const decision = decideRepairChain({
        reviewerHasIssues: true,
        writeIntent: evidence.writeIntent === true,
        repairCycleCount: item.repairCycleCount,
        maxRepairCycles: this.maxRepairCycles,
        consecutiveFailures: this.consecutiveToolErrors,
        maxConsecutiveFailures:
          this.cfg.max_tool_errors_before_reroute > 0
            ? this.cfg.max_tool_errors_before_reroute
            : DEFAULT_MAX_CONSECUTIVE_FAILURES,
      });

      const verdictGap =
        verdict === "unknown"
          ? "reviewer answer named no verdict — an explicit ACCEPT is required"
          : "reviewer rejected the work";

      if (decision.backstop) {
        return {
          type: "block_item",
          itemId: item.id,
          reason: `${verdictGap}; ${decision.reason}`,
        };
      }
      if (decision.fire) {
        return {
          type: "start_repair_chain",
          itemId: item.id,
          reason: `${verdictGap}; ${decision.reason}`,
          flaggedIssues: output.slice(0, 400),
          newRemaining: mergeRepairChainIntoRemaining(
            remainingQueue,
            buildAutomaticRepairChainStages(),
          ),
        };
      }
      return null;
    }

    // --- Executor stage: direct-diff grade or escalate to reviewer ---
    if (stage === "executor" && outcome === "completed") {
      const localGrade = gradeViaDirectDiff({
        item,
        output,
        toolCalls: evidence.toolCalls,
        writeIntent: evidence.writeIntent,
      });

      if (
        shouldEscalateToReviewer({
          complexity: this.complexity,
          item,
          localGrade,
        })
      ) {
        // Only emit escalate when reviewer is not already queued (avoid noise).
        if (!remainingQueue.includes("reviewer")) {
          return {
            type: "escalate_reviewer",
            itemId: item.id,
            reason: localGrade.sufficient
              ? `complexity=${this.complexity} requires reviewer mediation`
              : localGrade.reason,
            newRemaining: ["reviewer", ...remainingQueue.filter((s) => s !== "reviewer")],
          };
        }
        return null;
      }

      if (localGrade.sufficient) {
        return {
          type: "mark_verified",
          itemId: item.id,
          evidenceRef: evidence.evidenceRef ?? `${this.runId || "run"}:executor:${item.id}`,
          evidenceSummary: localGrade.reason,
          grounding: this.buildStageGrounding(evidence, false),
          gradingMode: "conductor_direct_diff",
          reason: localGrade.reason,
        };
      }
    }

    return null;
  }

  private buildStageGrounding(
    evidence: ConductorStageEvidence,
    reviewerAccepted: boolean,
  ): TaskPlanEvidenceGrounding {
    return buildTaskPlanGrounding({
      writeIntent: evidence.writeIntent === true,
      workspaceEvidenceRequired: Boolean(
        evidence.request && isDeepReadRequest(evidence.request),
      ),
      reviewerAccepted,
      toolCalls: evidence.toolCalls ?? [],
      checkResult: evidence.checkResult,
    });
  }

  private resolvePlanItem(evidence: ConductorStageEvidence): TaskPlanItem | undefined {
    if (evidence.planItem) return evidence.planItem;
    if (evidence.planItemId && this.planContract?.plan) {
      return this.planContract.plan.items.find((i) => i.id === evidence.planItemId);
    }
    if (this.planContract) return getActivePlanItem(this.planContract);
    return undefined;
  }

  private async supervise(digest: SupervisionDigest, signal?: AbortSignal): Promise<ConductorDirective> {
    const startedAt = Date.now();
    let parseOk = false;
    if (signal?.aborted) return { type: "continue" };
    try {
      const conductorPrompt = loadPrompt("conductor.md");
      const userContent = [
        `Stage: ${digest.stage} — ${digest.outcome}`,
        `Output summary: ${digest.outputSummary || "(empty)"}`,
        `Tool call counts: ${formatToolCallCounts(digest.toolCallCounts)}`,
        `Tool error count: ${digest.toolErrorCount}`,
        digest.recentToolErrors.length > 0
          ? `Recent tool errors: ${digest.recentToolErrors.join("; ")}`
          : "Recent tool errors: none",
        digest.evidenceAssessment
          ? `Evidence assessment: ${JSON.stringify(digest.evidenceAssessment)}`
          : `Evidence assessment: not applicable — the ${digest.stage} stage produces no tool calls by design`,
        `Write intent: ${digest.writeIntent ? `TRUE — successful mutations so far: ${digest.successfulWrites}` : "no"}`,
        digest.checkResult
          ? `Executed check (authoritative — do NOT contradict): tier=${digest.checkResult.tier} ran=${digest.checkResult.ran} passed=${digest.checkResult.passed}${digest.checkResult.detail ? ` detail=${digest.checkResult.detail.slice(0, 200)}` : ""}`
          : "Executed check: none",
        `Request (300 chars): ${digest.requestSummary || "(not provided)"}`,
        `Worker instruction: ${digest.workerInstruction || "(not provided)"}`,
        `Remaining queue: ${digest.remainingQueue.length > 0 ? digest.remainingQueue.join(" → ") : "(none)"}`,
      ].join("\n");

      // Race: supervisory inference vs timeout or the request-wide Stop signal.
      let timeoutHandle: ReturnType<typeof setTimeout> | undefined;
      const timeoutPromise = new Promise<never>((_, reject) => {
        timeoutHandle = setTimeout(() => reject(new Error("Supervision timeout")), this.cfg.supervision_timeout_ms);
      });
      let abortListener: (() => void) | undefined;
      const abortPromise = signal
        ? new Promise<never>((_, reject) => {
            const onAbort = () => reject(new Error("Turn cancelled"));
            abortListener = onAbort;
            if (signal.aborted) onAbort();
            else signal.addEventListener("abort", onAbort, { once: true });
          })
        : new Promise<never>(() => {});
      let result: Awaited<ReturnType<typeof this.callModel>>;
      try {
        result = await Promise.race([
          this.supervisorModel(
            [
              { role: "system", content: conductorPrompt },
              { role: "user", content: userContent },
            ],
            {
              temperature: 0.1,
              max_tokens: 200,
              stageLabel: "coordinator",
              suppressActivity: true,
              stageAbort: signal,
            }
          ),
          timeoutPromise,
          abortPromise,
        ]);
      } catch (error) {
        throw error;
      } finally {
        clearTimeout(timeoutHandle);
        if (signal && abortListener) signal.removeEventListener("abort", abortListener);
      }
      if (signal?.aborted) return { type: "continue" };

      let parsed: {
        directive: string;
        newRemaining?: string[];
        forStage?: string;
        note?: string;
        stage?: string;
        reason?: string;
      };
      try {
        parsed = extractJson<{
          directive: string;
          newRemaining?: string[];
          forStage?: string;
          note?: string;
          stage?: string;
          reason?: string;
        }>(result.content);
        parseOk = Boolean(parsed.directive);
      } catch {
        parseOk = false;
        parsed = { directive: "continue" };
      }

      console.log(
        `[LiveConductor] supervised run=${this.runId} stage=${digest.stage} ` +
        `outcome=${digest.outcome} directive=${parsed.directive || "continue"} latency_ms=${Date.now() - startedAt}`,
      );

      this.emitAttribution(Date.now() - startedAt, parseOk, !parseOk, result);

      if (parsed.directive === "reroute" && Array.isArray(parsed.newRemaining)) {
        return {
          type: "reroute",
          newRemaining: parsed.newRemaining as StageName[],
          reason: parsed.reason ?? "",
        };
      }
      if (parsed.directive === "inject_context" && parsed.forStage && parsed.note) {
        return {
          type: "inject_context",
          forStage: parsed.forStage as StageName,
          note: parsed.note,
          reason: parsed.reason ?? "",
        };
      }
      if (parsed.directive === "abort_stage" && parsed.stage) {
        return {
          type: "abort_stage",
          stage: parsed.stage as StageName,
          reason: parsed.reason ?? "",
        };
      }
      // Default: continue (includes explicit "continue" directive)
      return { type: "continue" };
    } catch (error) {
      if (signal?.aborted) return { type: "continue" };
      // Any error (timeout, parse failure, model error) → safe default
      console.warn(
        `[LiveConductor] supervision fallback run=${this.runId} stage=${digest.stage} ` +
        `latency_ms=${Date.now() - startedAt} error=${error instanceof Error ? error.message : String(error)}`,
      );
      this.emitAttribution(Date.now() - startedAt, false, true);
      return { type: "continue" };
    }
  }

  private emitAttribution(
    durationMs: number,
    wasSuccessful: boolean,
    hadError: boolean,
    result?: Awaited<ReturnType<CallModelFn>>,
    escalationId?: string,
  ): void {
    if (!this.onSupervisionAttributed || !this.runId) return;
    try {
      this.onSupervisionAttributed({
        agentRunId: this.runId,
        durationMs,
        wasSuccessful,
        hadError,
        provider: result?._provider ?? "conductor",
        modelId: result?._modelUsed ?? result?.model ?? "supervision",
        fallbackUsed: result?._fallbackUsed === true,
        escalationId,
      });
    } catch (e) {
      console.warn(
        `[LiveConductor] supervision attribution failed run=${this.runId}: ` +
        `${e instanceof Error ? e.message : String(e)}`,
      );
    }
  }
}

function toolCallCountsByName(toolCalls: ToolCallRecord[] | undefined): Record<string, number> {
  const counts: Record<string, number> = {};
  for (const call of toolCalls ?? []) {
    counts[call.name] = (counts[call.name] ?? 0) + 1;
  }
  return Object.fromEntries(Object.entries(counts).sort(([a], [b]) => a.localeCompare(b)));
}

function formatToolCallCounts(counts: Record<string, number>): string {
  const entries = Object.entries(counts);
  if (entries.length === 0) return "none";
  return entries.map(([name, count]) => `${name}=${count}`).join(", ");
}

function recentToolErrorsFromEvidence(toolCalls: ToolCallRecord[] | undefined): string[] {
  return (toolCalls ?? [])
    .filter((call) => call.is_error)
    .map((call) => `${call.name}: ${(call.output || "").slice(0, 240)}`)
    .slice(-3);
}
