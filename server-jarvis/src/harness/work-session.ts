import {
  acceptReview,
  parseSegmentReview,
  type ReviewGate,
  type SegmentReview,
} from "./segment-review";
import { USER_BLOCKING_STOPS, type SelectorLoopResult } from "./selector-loop";
import {
  formatWorkMetrics,
  ledgerProgress,
  recordBlocker,
  renderStateCard,
  setRefusal,
  type StateCardBudget,
  type WorkLedger,
  type WorkMetrics,
  workMetrics,
} from "./work-ledger";
import type { WorkSessionLimits } from "./work-session-limits";

export type WorkSessionCode = "gate_passed" | "user_blocked" | "no_progress" | "delivered_partial" | "session_budget" | "cancelled";

export interface WorkSegmentFrame {
  type: "work_segment";
  segment: number;
  phase: "start" | "review" | "end";
  reason?: string;
  next?: string;
  needs_user?: string;
  session_ms_left: number;
}

/** Emitted once per work session, before the final `end` frame. */
export interface WorkMetricsFrame extends WorkMetrics {
  type: "work_metrics";
  segments: number;
  code: WorkSessionCode;
}

export type WorkSessionFrame = WorkSegmentFrame | WorkMetricsFrame;

export interface WorkSessionInput {
  ledger: WorkLedger;
  engine?: "selector" | "stage";
  /** Newly passing criterion ids for a stage-engine segment. */
  stageProgress?: (before: WorkLedger, after: WorkLedger) => Promise<string[]>;
  /** True when the ledger came from a resumed or recovered turn: such a session never offers `answer`. */
  resumed?: boolean;
  limits: WorkSessionLimits;
  signal: AbortSignal;
  now?: () => number;
  /** Approval wait time to add to the session wall; absent keeps the fixed deadline. */
  approvalWaitMs?: () => number;
  runSegment(input: {
    ledger: WorkLedger;
    segment: number;
    deadlineAt: number;
    signal: AbortSignal;
    allowAnswer: boolean;
    cardBudget: StateCardBudget;
    sessionDeadlineAt: number;
  }): Promise<{ result: SelectorLoopResult; ledger: WorkLedger }>;
  review(input: { card: string; gate: string; segment: number; deadlineAt: number; signal: AbortSignal }): Promise<string>;
  gate(ledger: WorkLedger): Promise<ReviewGate>;
  saveLedger(ledger: WorkLedger): void;
  onFrame?(frame: WorkSessionFrame): Promise<void> | void;
  superseded?(): boolean;
}

export type WorkSessionResult =
  | { kind: "direct" }
  | { kind: "done"; subtype: "success" | "partial"; code: WorkSessionCode; text: string; ledger: WorkLedger };

function isBackendOutage(result: SelectorLoopResult, before: WorkLedger, after: WorkLedger, segment: number): boolean {
  const boundary = `s${segment}·`;
  const countCurrentBackendBlockers = (ledger: WorkLedger) => ledger.blockers.filter((blocker) => blocker.kind === "backend_unavailable"
    && blocker.boundary.startsWith(boundary)).length;
  const gainedBackendBlocker = countCurrentBackendBlockers(after) > countCurrentBackendBlockers(before);
  const reportedUnavailable = [result.code, result.reason]
    .some((value) => value?.toLowerCase().includes("llama_cpp_unavailable"));
  return gainedBackendBlocker || reportedUnavailable;
}

function sessionBudget(input: WorkSessionInput, segmentsRun: number, sessionMsLeft: number): StateCardBudget {
  return {
    segmentsLeft: Math.max(0, input.limits.maxSegments - segmentsRun),
    segmentMsLeft: Math.max(0, Math.min(input.limits.segmentMs, sessionMsLeft)),
    sessionMsLeft,
  };
}

function isCancelled(input: WorkSessionInput): boolean {
  return input.signal.aborted || input.superseded?.() === true;
}

async function requestReview(
  input: WorkSessionInput,
  request: Parameters<WorkSessionInput["review"]>[0],
  now: () => number,
): Promise<{ review: SegmentReview | undefined; requests: number }> {
  const { deadlineAt, gate } = request;
  let requests = 0;
  try {
    requests += 1;
    const raw = await input.review(request);
    if (isCancelled(input) || now() >= deadlineAt) return { review: undefined, requests };
    const parsed = parseSegmentReview(raw);
    if (parsed) return { review: parsed, requests };

    const correction = `${gate}\n\nYour previous reply was not valid JSON for the schema.`;
    requests += 1;
    const corrected = await input.review({ ...request, gate: correction });
    return { review: now() >= deadlineAt ? undefined : parseSegmentReview(corrected), requests };
  } catch {
    return { review: undefined, requests };
  }
}

export async function runWorkSession(input: WorkSessionInput): Promise<WorkSessionResult> {
  const now = input.now ?? Date.now;
  const sessionStart = now();
  const sessionDeadline = () => sessionStart + input.limits.maxWallMs + (input.approvalWaitMs?.() ?? 0);
  const sessionMsLeft = () => Math.max(0, sessionDeadline() - now());
  let ledger = input.ledger;
  let lastText = "";
  let segmentsRun = 0;
  let noProgress = 0;
  let consecutiveOutages = 0;
  let currentSegment = ledger.segment;
  let segmentPending = false;
  let modelNeedsUser: string | undefined;

  const saveSegment = (subtype: "success" | "partial"): void => {
    if (!segmentPending) return;
    segmentPending = false;
    ledger = {
      ...ledger,
      terminalSubtype: subtype,
      ...(subtype === "success" ? { nextAction: "Review the completed result." } : {}),
    };
    input.saveLedger(ledger);
  };

  const end = async (code: WorkSessionCode, subtype: "success" | "partial"): Promise<WorkSessionResult> => {
    saveSegment(subtype);
    const budget = sessionBudget(input, segmentsRun, sessionMsLeft());
    const card = subtype === "partial" ? renderStateCard(ledger, { audience: "review", budget }) : "";
    const metrics = workMetrics(ledger);
    const metricsLine = subtype === "partial" ? formatWorkMetrics(metrics) : "";
    const needsUserLine = modelNeedsUser ? `Needs you (model's words): ${modelNeedsUser}` : "";
    const text = [lastText, card, metricsLine, needsUserLine, `Stop: ${code}`].filter((part) => part.length > 0).join("\n\n");
    await input.onFrame?.({ type: "work_metrics", ...metrics, segments: segmentsRun, code });
    await input.onFrame?.({
      type: "work_segment", segment: currentSegment, phase: "end", reason: code, session_ms_left: sessionMsLeft(),
      ...(modelNeedsUser ? { needs_user: modelNeedsUser } : {}),
    });
    return { kind: "done", subtype, code, text, ledger };
  };

  for (;;) {
    if (isCancelled(input)) return await end("cancelled", "partial");
    if (segmentsRun >= input.limits.maxSegments || now() >= sessionDeadline()) {
      return await end("session_budget", "partial");
    }

    const before = ledger;
    // Only the first segment of a brand-new session may hand a plain question to the Direct loop.
    const freshFirstSegment = before.segment === 0 && input.resumed !== true;
    ledger = { ...ledger, segment: ledger.segment + 1 };
    currentSegment = ledger.segment;
    segmentPending = true;
    const segmentDeadline = Math.min(now() + input.limits.segmentMs, sessionDeadline());
    await input.onFrame?.({ type: "work_segment", segment: currentSegment, phase: "start", session_ms_left: sessionMsLeft() });
    if (isCancelled(input)) return await end("cancelled", "partial");

    let segmentResult: Awaited<ReturnType<WorkSessionInput["runSegment"]>>;
    try {
      segmentResult = await input.runSegment({
        ledger,
        segment: currentSegment,
        deadlineAt: segmentDeadline,
        signal: input.signal,
        allowAnswer: freshFirstSegment,
        cardBudget: sessionBudget(input, segmentsRun, sessionMsLeft()),
        sessionDeadlineAt: sessionDeadline(),
      });
    } catch (error) {
      if (isCancelled(input)) return await end("cancelled", "partial");
      throw error;
    }
    const { result, ledger: afterSegment } = segmentResult;
    if (result.kind === "direct" && !isCancelled(input)) {
      if (freshFirstSegment) return { kind: "direct" };
      ledger = afterSegment;
      segmentsRun += 1;
      return await end("no_progress", "partial");
    }
    ledger = afterSegment;
    segmentsRun += 1;
    lastText = result.text;
    if (isCancelled(input)) return await end("cancelled", "partial");

    if (result.code === "cancelled") return await end("cancelled", "partial");
    if (result.code && USER_BLOCKING_STOPS.has(result.code)) return await end("user_blocked", "partial");

    if (input.engine === "stage" && result.final !== undefined) {
      if (result.final) {
        if (result.code === "user_blocked") return await end("user_blocked", "partial");
        return result.subtype === "success"
          ? await end("gate_passed", "success")
          : await end("delivered_partial", "partial");
      }

      const newlyPassing = await input.stageProgress?.(before, ledger) ?? [];
      if (isCancelled(input)) return await end("cancelled", "partial");
      noProgress = newlyPassing.length > 0 ? 0 : noProgress + 1;
      const tokenUsage = (ledger.usage.promptTokens ?? 0) + (ledger.usage.completionTokens ?? 0);
      if (input.limits.maxTokens !== null && tokenUsage > input.limits.maxTokens) return await end("session_budget", "partial");
      if (now() >= sessionDeadline()) return await end("session_budget", "partial");
      if (noProgress >= input.limits.noProgressSegments) return await end("delivered_partial", "partial");
      saveSegment("partial");
      continue;
    }

    const gate = await input.gate(ledger);
    if (isCancelled(input)) return await end("cancelled", "partial");
    if (gate.ok) return await end("gate_passed", "success");
    if (result.subtype === "success" && ledger.refusal !== gate.refusal) {
      ledger = setRefusal(ledger, gate.refusal);
    }

    const tokenUsage = (ledger.usage.promptTokens ?? 0) + (ledger.usage.completionTokens ?? 0);
    if (input.limits.maxTokens !== null && tokenUsage > input.limits.maxTokens) return await end("session_budget", "partial");

    const outage = isBackendOutage(result, before, ledger, currentSegment);
    if (outage) {
      consecutiveOutages += 1;
      const currentBoundary = `s${currentSegment}·`;
      if (!ledger.blockers.some((blocker) => blocker.kind === "backend_unavailable" && blocker.boundary.startsWith(currentBoundary))) {
        ledger = recordBlocker(ledger, { kind: "backend_unavailable", detail: "llama.cpp backend is unavailable." });
      }
      if (consecutiveOutages >= 2) return await end("user_blocked", "partial");
      const progress = ledgerProgress(before, ledger);
      noProgress = progress.progressed ? 0 : noProgress + 1;
      saveSegment("partial");
      continue;
    }
    consecutiveOutages = 0;

    const progress = ledgerProgress(before, ledger);
    noProgress = progress.progressed ? 0 : noProgress + 1;
    if (now() >= sessionDeadline()) return await end("session_budget", "partial");
    if (noProgress >= input.limits.noProgressSegments) return await end("no_progress", "partial");

    const budget = sessionBudget(input, segmentsRun, sessionMsLeft());
    const card = renderStateCard(ledger, { audience: "review", budget });
    const reviewDeadline = Math.min(now() + 60_000, sessionDeadline());
    const reviewResult = await requestReview(input, {
      card, gate: `Gate not passed: ${gate.refusal}`, segment: currentSegment, deadlineAt: reviewDeadline, signal: input.signal,
    }, now);
    if (reviewResult.requests > 0) {
      ledger = {
        ...ledger,
        usage: { ...ledger.usage, requests: ledger.usage.requests + reviewResult.requests },
      };
    }
    const parsed = reviewResult.review;
    if (isCancelled(input)) return await end("cancelled", "partial");

    // A done claim gets a fresh gate verdict before it can be accepted.
    const reviewedGate = parsed?.decision === "done" ? await input.gate(ledger) : gate;
    if (isCancelled(input)) return await end("cancelled", "partial");

    const currentSegmentLedger = {
      ...ledger,
      blockers: ledger.blockers.filter((blocker) => blocker.boundary.startsWith(`s${currentSegment}·`)),
    };
    const { decision, ledger: reviewedLedger } = acceptReview(parsed, currentSegmentLedger, reviewedGate);
    // acceptReview leaves blockers unchanged. Keep the full record from all segments.
    ledger = { ...reviewedLedger, blockers: ledger.blockers };
    const reviewFrame: WorkSegmentFrame = {
      type: "work_segment",
      segment: currentSegment,
      phase: "review",
      reason: decision.action,
      session_ms_left: sessionMsLeft(),
    };
    if (decision.action === "continue") reviewFrame.next = decision.next;
    if (decision.action === "stop_blocked") {
      reviewFrame.needs_user = decision.needs_user;
      modelNeedsUser = decision.needs_user;
    }
    await input.onFrame?.(reviewFrame);
    if (isCancelled(input)) return await end("cancelled", "partial");

    if (decision.action === "deliver") return await end("gate_passed", "success");
    if (decision.action === "stop_blocked") return await end("user_blocked", "partial");
    saveSegment("partial");
  }
}
