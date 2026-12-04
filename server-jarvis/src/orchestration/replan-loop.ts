// server-jarvis/src/orchestration/replan-loop.ts
// ═══════════════════════════════════════════════════════════════
// B-02 (Track B, Conductor Recursive Self-Selection): runs a pipeline
// that contains one or more `conductor_replan` meta-decisions.
// B-04: persists per-replan telemetry and enforces a per-session
// cumulative cap alongside the existing per-turn cap. See
// docs/issues/post-phase-4-conductor-evolution.md B-02 / B-04.
// ═══════════════════════════════════════════════════════════════

import type { Coordinator, CoordinatorResult, CoordinatorRouteOptions, StageName } from "./coordinator";
import type { PipelineExecuteOptions, PipelineExecutor, PipelineOutcome, PipelineProgressState, PipelineResult, PipelineSegmentResult } from "./pipeline";
import type { TurnRequirement } from "./turn-requirements";
import { normalizeRoute } from "./route-normalization";
import { splitPipelineAtReplan, buildReplanRequest } from "./replan";
import type { PipelineStageState } from "./stage-output";
import { composeLimitAnswer, hasVerifiedWriteAtLimit } from "./pipeline";
import type { SessionReplanCounter, ReplanCapKind } from "./replan-telemetry";
import { segmentOutcomeFromCarry } from "./replan-telemetry";
import {
  resolveSegmentInstructions,
  type InstructionRevisionReport,
} from "./instruction-binding";
import { applyEffectGate, evaluateEffectGate, isTerminalNoWriteEffect } from "./effect-gate";
import { applyCheckHonestyGate } from "./check-runner";

/**
 * A stage counts as "completed" once its carry-state slot is populated by an
 * earlier segment. `synthesizer` has no carry-state slot (it's terminal, and
 * `executeSegment` only runs it when explicitly requested), so it is never
 * treated as already completed.
 */
function isStageCompleted(stage: StageName, carry: PipelineStageState): boolean {
  switch (stage) {
    case "planner":
      return carry.plan !== undefined;
    case "executor":
      return carry.executor !== undefined;
    case "reviewer":
      return carry.reviewer !== undefined;
    case "rewriter":
      return carry.rewriter !== undefined;
    case "synthesizer":
      return false;
    default:
      return false;
  }
}

const FORCE_EXECUTOR_REPLAN_TRIGGERS = new Set([
  "evidence_insufficient",
  "executor_hard_failure",
  "reviewer_reject",
]);

export interface ReplanLoopArgs {
  contextMessage: string;
  initialDecision: CoordinatorResult;
  turnRequirement: TurnRequirement;
  coordinator: Coordinator;
  routeOptions: CoordinatorRouteOptions;
  executor: PipelineExecutor;
  agentRunId: string;
  onStateChange: (state: PipelineProgressState) => void;
  baseOptions: PipelineExecuteOptions;
  maxReplans: number;
  /**
   * B-04: session-scoped counter for per-session replan caps and
   * persistent telemetry. Optional — when omitted the loop falls
   * back to the B-02 per-turn cap alone (no session cap, no DB
   * writes). Pass `null` explicitly to skip the per-session cap
   * but still allow `sessionId` to be omitted (no telemetry).
   */
  sessionCounter?: SessionReplanCounter | null;
  /** B-04: session id for the per-session cap and telemetry. Required
   *  when `sessionCounter` is supplied. */
  sessionId?: string;
  /**
   * Reports the instruction set a replan actually changed the workers to, so
   * the turn's self-tuning attribution can record the prompt that was sent
   * instead of the route the turn started from. Called at most once per turn,
   * only when a revised decision supplied instructions the A/B selector never
   * arbitrated.
   */
  onInstructionsRevised?: (report: InstructionRevisionReport) => void;
}

/**
 * Executes up to the first `conductor_replan` marker, re-invokes the
 * conductor with summarized stage outputs, and continues with the revised
 * route — bounded by `maxReplans`. Once the budget is exhausted, runs the
 * remaining normalized pipeline to completion instead of replanning again,
 * so a turn can never hang on an unbounded replan loop.
 *
 * `turnRequirement` is fixed for the whole turn (it's derived from the raw
 * user message, which doesn't change mid-turn), so re-deriving the execution
 * profile from it on every iteration guarantees a `read_only` turn can never
 * escalate to `full` no matter what the replanned decision asks for.
 *
 * B-04: when `sessionCounter` + `sessionId` are supplied, the effective
 * per-turn cap is `min(callerMaxReplans, sessionCounter.remaining(sessionId))`
 * and every successful re-invocation is recorded as a `ReplanEvent`. When
 * the session cap is the binding constraint, the final `PipelineResult`
 * carries `error_code: "session_replan_cap_exceeded"` so the failure mode
 * is observable in metrics even though the turn still returns an answer
 * (graceful degradation — never an aborted turn).
 */
export async function runPipelineWithReplanning(args: ReplanLoopArgs): Promise<PipelineResult> {
  const isCancelled = () => args.routeOptions.signal?.aborted === true;
  const cancelledResult = (): PipelineResult => ({
    answer: "",
    cancelled: true,
    outcome: "failed",
    error_code: "turn_cancelled",
  });
  let decision = args.initialDecision;
  let carry: PipelineStageState = {};
  let replans = 0;
  // B-04: track the per-turn and per-session caps independently so we can
  // tag the final result with the right `error_code` when the session cap
  // is the binding constraint.
  let perTurnCap = args.maxReplans;
  let sessionCapHit = false;
  const forceStages = new Set<StageName>();
  // False until the conductor re-routes. The initial decision's own
  // `worker_instructions` were already arbitrated by the A/B selector before
  // this loop ran, so they are not authoritative for the first pass; only a
  // revised decision carries instructions the selector has not seen.
  let decisionRevised = false;

  const segmentInstructions = (): InstructionRevisionReport => {
    const resolved = resolveSegmentInstructions({
      decisionInstructions: decision.worker_instructions,
      selectedInstructions: args.baseOptions.workerInstructions,
      decisionRevised,
    });
    if (resolved.revised) args.onInstructionsRevised?.(resolved);
    return resolved;
  };

  while (true) {
    if (isCancelled()) return cancelledResult();
    const normalized = normalizeRoute(decision, args.turnRequirement, "model");
    const hasReplanMarker = decision.pipeline.includes("conductor_replan");
    // B-04: when a session counter is in play, the per-turn cap is the
    // min of the caller's per-turn cap and the session's remaining budget.
    // Recomputed every iteration so an earlier loop in the same turn
    // (or a parallel turn on the same session) can never leak capacity.
    if (args.sessionCounter && args.sessionId) {
      perTurnCap = args.sessionCounter.effectivePerTurnCap(args.sessionId, args.maxReplans);
    }
    const perTurnExhausted = replans >= perTurnCap;
    // B-04: a session-cap hit that beats the per-turn cap is recorded for
    // the final result tag, but the loop still continues normally to run
    // the remaining pipeline. The session cap is checked here in
    // addition to the per-turn cap so a turn that re-runs the loop body
    // (a re-plan that returns another re-plan) is bounded by it.
    if (args.sessionCounter && args.sessionId && args.sessionCounter.remaining(args.sessionId) === 0) {
      sessionCapHit = true;
    }
    const budgetExhausted = perTurnExhausted || sessionCapHit;

    if (!hasReplanMarker || budgetExhausted) {
      // `normalizeRoute` assumes it is normalizing a FRESH pipeline (its
      // required-stage invariants, e.g. "workspace_read always includes
      // executor", exist to stop the very first route from collapsing to
      // synthesizer-only). Mid-loop, a stage in `normalized.pipeline` may
      // already have run in an earlier segment and be sitting in `carry` —
      // re-running it here would silently overwrite that carried state and
      // double-invoke the stage. Drop anything already completed so each
      // stage in the whole replan run executes at most once — UNLESS the
      // post-replan decision explicitly re-requested that stage (plainly or
      // via `re-enter:<stage>`), e.g. the coordinator decided the earlier
      // executor pass was wrong and wants it redone with new instructions.
      // Explicit presence in the model's own decision always wins over
      // carry-presence; only a stage that's both already-done AND never
      // asked for again gets filtered as a spurious `normalizeRoute`
      // re-injection.
      const explicitlyRequested = new Set(splitPipelineAtReplan(decision.pipeline).flat());
      const remainingPipeline = normalized.pipeline.filter(
        (stage) => forceStages.has(stage) || explicitlyRequested.has(stage) || !isStageCompleted(stage, carry),
      );
      for (const stage of remainingPipeline) forceStages.delete(stage);
      const instructions = segmentInstructions();
      const segment = await args.executor.executeSegment(
        args.contextMessage,
        remainingPipeline,
        args.agentRunId,
        args.onStateChange,
        {
          ...args.baseOptions,
          topology: normalized.topology,
          executionProfile: normalized.profile,
          workerInstructions: instructions.instructions,
          sharedContext: decision.shared_context ?? args.baseOptions.sharedContext,
          allowMidRunReplan: !budgetExhausted,
          allowEffectGateReplan: replans === 0,
        },
        carry,
      );
      if (isCancelled()) return cancelledResult();
      // T2.4: mid-run replan trigger. When caps remain, re-route and continue.
      if (segment.replanRequested && !budgetExhausted) {
        carry = segment.state;
        if (FORCE_EXECUTOR_REPLAN_TRIGGERS.has(segment.replanRequested.trigger)) {
          forceStages.add("executor");
        }
        const budget = args.baseOptions.turnBudget;
        if (budget && !budget.canStart("coordinator", Date.now())) {
          console.warn(`[replan-loop] skipping mid-run replan — finalization reserve`);
          const finalSegment = await args.executor.executeSegment(
            args.contextMessage,
            ["synthesizer"],
            args.agentRunId,
            args.onStateChange,
            { ...args.baseOptions, allowMidRunReplan: false },
            carry,
          );
          if (isCancelled()) return cancelledResult();
          return finalizeSegment(finalSegment, sessionCapHit);
        }
        args.onStateChange({
          stage: "conductor_replan",
          status: "running",
          output: `Mid-run replan (${segment.replanRequested.trigger}): ${segment.replanRequested.detail.slice(0, 200)}`,
        });
        const replanRequestText = buildReplanRequest(
          args.contextMessage,
          carry,
          remainingPipeline.filter((s) => s !== "synthesizer"),
        );
        // 2026-07-17 incident (run_cce0482e): an unguarded route() throw
        // (coordinator stage deadline) aborted the whole turn and shipped
        // the raw "Stage deadline exceeded" string as the user's answer.
        // A replan-coordinator failure degrades to "skip the replan and
        // synthesize honestly from the gathered state" — never an abort.
        let replanDecision: CoordinatorResult | undefined;
        try {
          replanDecision = await args.coordinator.route(replanRequestText, args.routeOptions);
        } catch (routeErr) {
          if (isCancelled()) return cancelledResult();
          console.warn(
            `[replan-loop] mid-run replan coordinator failed (${(routeErr as Error)?.message ?? routeErr}) — finishing without replan`,
          );
        }
        if (isCancelled()) return cancelledResult();
        if (!replanDecision) {
          const finalSegment = await args.executor.executeSegment(
            args.contextMessage,
            ["synthesizer"],
            args.agentRunId,
            args.onStateChange,
            { ...args.baseOptions, allowMidRunReplan: false },
            carry,
          );
          if (isCancelled()) return cancelledResult();
          return finalizeSegment(finalSegment, sessionCapHit);
        }
        decision = replanDecision;
        decisionRevised = true;
        if (args.sessionCounter && args.sessionId) {
          const capTag: ReplanCapKind = replans + 1 >= args.maxReplans ? "per_turn" : "";
          args.sessionCounter.record({
            sessionId: args.sessionId,
            agentRunId: args.agentRunId,
            replanIndex: 0,
            rationale: decision.coordinator_rationale ?? segment.replanRequested.detail,
            revised: decision,
            segmentOutcome: segmentOutcomeFromCarry(segment.state),
            cap: capTag,
          });
        }
        replans += 1;
        args.onStateChange({ stage: "conductor_replan", status: "done", output: decision.coordinator_rationale });
        continue;
      }
      return finalizeSegment(segment, sessionCapHit);
    }

    const segments = splitPipelineAtReplan(decision.pipeline);
    const firstSegmentStages = segments[0] ?? [];
    args.onStateChange({ stage: "conductor_replan", status: "running", output: "Re-planning remaining stages…" });

    const instructions = segmentInstructions();
    const segment = await args.executor.executeSegment(
      args.contextMessage,
      firstSegmentStages,
      args.agentRunId,
      args.onStateChange,
      {
        ...args.baseOptions,
        topology: "linear",
        executionProfile: normalized.profile,
        workerInstructions: instructions.instructions,
        sharedContext: decision.shared_context ?? args.baseOptions.sharedContext,
      },
      carry,
    );
    if (isCancelled()) return cancelledResult();
    carry = segment.state;

    // The executor exhausted its bounded failed-write recovery and already
    // reached the terminal honesty fence. Do not spend an explicit conductor
    // replan marker or any reviewer/rewriter work after that typed outcome.
    if (segment.effectGate && isTerminalNoWriteEffect(segment.effectGate)) {
      return finalizeSegment(segment, sessionCapHit);
    }

    const remainingStagesHint = segments.slice(1).flat();
    const replanRequestText = buildReplanRequest(args.contextMessage, carry, remainingStagesHint);
    // Same guard as the mid-run branch: a coordinator failure at the
    // conductor_replan marker continues with the originally planned remaining
    // stages instead of aborting the turn. The next loop iteration sees no
    // replan marker and runs the remainder to completion.
    try {
      decision = await args.coordinator.route(replanRequestText, args.routeOptions);
      if (isCancelled()) return cancelledResult();
      decisionRevised = true;
    } catch (routeErr) {
      if (isCancelled()) return cancelledResult();
      console.warn(
        `[replan-loop] conductor_replan coordinator failed (${(routeErr as Error)?.message ?? routeErr}) — continuing with planned stages`,
      );
      // splitPipelineAtReplan already strips the markers, so the hint holds
      // only concrete stages; normalizeRoute dedupes the trailing synthesizer.
      decision = {
        ...decision,
        pipeline: [...remainingStagesHint, "synthesizer"],
        coordinator_rationale: "Replan coordinator unavailable — continuing with the remaining planned stages.",
      };
      continue;
    }

    // B-04: record this replan BEFORE incrementing the local counter so
    // the recorded `replan_index` matches the value the counter just
    // produced. `record()` returns that new index; we also bump the local
    // `replans` counter to drive the loop's per-turn guard. The cap tag
    // we pass is "" (no cap hit) here — we only tag "per_turn" /
    // "per_session" when the loop actually terminates because of that
    // cap on a FUTURE iteration (or the final-result path that runs
    // through `finalizeSegment`).
    if (args.sessionCounter && args.sessionId) {
      const capTag: ReplanCapKind = replans + 1 >= args.maxReplans ? "per_turn" : "";
      args.sessionCounter.record({
        sessionId: args.sessionId,
        agentRunId: args.agentRunId,
        replanIndex: 0, // overwritten by counter with the real index
        rationale: decision.coordinator_rationale ?? "",
        revised: decision,
        segmentOutcome: segmentOutcomeFromCarry(segment.state),
        cap: capTag,
      });
    }
    replans += 1;
    args.onStateChange({ stage: "conductor_replan", status: "done", output: decision.coordinator_rationale });
  }
}

function finalizeSegment(segment: PipelineSegmentResult, sessionCapHit: boolean): PipelineResult {
  // Task 5.3: thread verification fields from the segment so index.ts reward
  // mapping (`result.checkResult` → mapCheckToReward → verified_via/check_tier)
  // works on the production replan-loop path (not only PipelineExecutor.execute).
  const checkFields = {
    checkResult: segment.checkResult,
    reviewerAccepted: segment.reviewerAccepted,
    writeEffects: segment.writeEffects,
  };

  if (segment.state.executor?.terminalStatus === "cancelled") {
    return {
      answer: "",
      cancelled: true,
      outcome: "failed",
      error_code: segment.state.executor.errorCode ?? "delegate_aborted",
      toolCalls: segment.state.executor.toolCalls,
      ...checkFields,
    };
  }
  if (segment.state.executor?.errorCode === "delegate_cleanup_unconfirmed") {
    return {
      answer: "",
      error: segment.state.executor.narrative || "Claude delegate cleanup could not be confirmed.",
      outcome: "failed",
      error_code: "delegate_cleanup_unconfirmed",
      toolCalls: segment.state.executor.toolCalls,
      ...checkFields,
    };
  }
  const upstreamDegraded = Boolean(
    (segment.state.plan && !segment.state.plan.ok) || (segment.state.executor && !segment.state.executor.ok),
  );
  // T2.4: propagate partialStage so truncation honesty does not regress when
  // all turns flow through the replan wrapper.
  const partialErrorCode = segment.partialStage?.errorCode;

  const limitCode = partialErrorCode === "turn_deadline" || partialErrorCode === "stage_window_exhausted"
    ? partialErrorCode
    : undefined;
  if (limitCode) {
    const verifiedAtLimit =
      !segment.synthesizerFatalError &&
      segment.checkResult?.passed !== false &&
      segment.state.reviewer?.hasIssues !== true &&
      hasVerifiedWriteAtLimit(segment.state.executor?.toolCalls ?? []) &&
      // The same write gate a finished turn passes: a status note is not the fix.
      applyEffectGate("success", undefined, segment.effectGate ?? evaluateEffectGate({
        profile: "full",
        executor: segment.state.executor,
        rewriter: segment.state.rewriter,
      })).outcome === "success";
    return {
      // A streamed or finished answer is never replaced by the status text.
      answer: segment.synthesizerAnswer?.trim()
        ? segment.synthesizerAnswer
        : composeLimitAnswer(segment.state, limitCode),
      error: segment.synthesizerFatalError,
      outcome: verifiedAtLimit ? "success" : "partial",
      error_code: verifiedAtLimit ? undefined : limitCode,
      verifiedAtLimit,
      toolCalls: segment.state.executor?.toolCalls,
      replanRequested: segment.replanRequested,
      ...checkFields,
    };
  }

  if (segment.synthesizerAnswer === undefined) {
    let gated = applyEffectGate(
      upstreamDegraded ? "degraded" : "success",
      upstreamDegraded ? "upstream_stage_failed" : undefined,
      segment.effectGate ?? evaluateEffectGate({
        profile: "full",
        executor: segment.state.executor,
        rewriter: segment.state.rewriter,
      }),
    );
    gated = applyCheckHonestyGate(gated.outcome, gated.errorCode, segment.checkResult);
    return {
      answer: segment.state.plan ? segment.state.plan.narrative : "No planning stage executed.",
      recursion_depth: 0,
      outcome: partialErrorCode ? "partial" : gated.outcome,
      error_code: partialErrorCode ?? gated.errorCode,
      toolCalls: segment.state.executor?.toolCalls,
      replanRequested: segment.replanRequested,
      ...checkFields,
    };
  }

  let outcome: PipelineOutcome;
  let errorCode: string | undefined;
  if (segment.synthesizerFatalError) {
    outcome = "failed";
    errorCode = segment.fatalErrorCode ?? "stage_error";
  } else if (segment.synthesizerEmptyCompletion) {
    outcome = "failed";
    errorCode = "empty_completion";
  } else if (partialErrorCode) {
    outcome = "partial";
    errorCode = partialErrorCode;
  } else if (upstreamDegraded) {
    outcome = "degraded";
    errorCode = "upstream_stage_failed";
  } else {
    outcome = "success";
  }

  // applyEffectGate keeps the historical 3-way vocabulary; partial stays partial.
  if (outcome !== "partial") {
    ({ outcome, errorCode } = applyEffectGate(
      outcome as "success" | "degraded" | "failed",
      errorCode,
      segment.effectGate ?? evaluateEffectGate({
        profile: "full",
        executor: segment.state.executor,
        rewriter: segment.state.rewriter,
      }),
    ));
    if (outcome === "success") {
      ({ outcome, errorCode } = applyCheckHonestyGate(outcome, errorCode, segment.checkResult));
    }
  }

  // B-04: a session-cap exhaustion is a soft signal, not a stage failure.
  // It only adds the `session_replan_cap_exceeded` tag if the rest of the
  // pipeline produced a real answer — a degenerate synthesizer answer
  // keeps its own `error_code` (empty_completion / stage_error / etc.) so
  // we don't double-tag or mask a real failure.
  if (sessionCapHit && !errorCode) {
    errorCode = "session_replan_cap_exceeded";
  }

  return {
    answer: segment.synthesizerEmptyCompletion ? "" : (segment.synthesizerAnswer as string),
    error: segment.synthesizerFatalError,
    recursion_depth: 0,
    outcome,
    error_code: errorCode,
    toolCalls: segment.state.executor?.toolCalls,
    replanRequested: segment.replanRequested,
    ...checkFields,
  };
}
