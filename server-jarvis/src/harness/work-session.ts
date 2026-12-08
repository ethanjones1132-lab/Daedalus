import {
  acceptReview,
  parseSegmentReview,
  type AcceptedReview,
  type ReviewGate,
  type SegmentReview,
} from "./segment-review";
import type { SelectorLoopResult } from "./selector-loop";
import { USER_BLOCKING_STOPS } from "./selector-loop";
import {
  ledgerProgress,
  recordBlocker,
  renderStateCard,
  type StateCardBudget,
  type WorkLedger,
} from "./work-ledger";
import type { WorkSessionLimits } from "./work-session-limits";

export type WorkSessionCode = "gate_passed" | "user_blocked" | "no_progress" | "session_budget" | "cancelled";

export interface WorkSegmentFrame {
  type: "work_segment";
  segment: number;
  phase: "start" | "review" | "end";
  reason?: string;
  next?: string;
  session_ms_left: number;
}

export interface WorkSessionInput {
  ledger: WorkLedger;
  limits: WorkSessionLimits;
  signal: AbortSignal;
  now?: () => number;
  runSegment(input: { ledger: WorkLedger; segment: number; deadlineAt: number }): Promise<{ result: SelectorLoopResult; ledger: WorkLedger }>;
  review(input: { card: string; gate: string; deadlineAt: number }): Promise<string>;
  gate(ledger: WorkLedger): Promise<ReviewGate>;
  saveLedger(ledger: WorkLedger): void;
  onFrame?(frame: WorkSegmentFrame): Promise<void> | void;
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
  const reportedUnavailable = [result.code, result.reason, result.text]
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

function reviewGateText(gate: ReviewGate): string {
  return gate.ok ? "Gate passed." : `Gate not passed: ${gate.refusal}`;
}

function timeoutAt(now: () => number, sessionDeadline: number): number {
  return Math.min(now() + 60_000, sessionDeadline);
}

async function requestReview(input: WorkSessionInput, card: string, gate: string, deadlineAt: number, now: () => number): Promise<SegmentReview | undefined> {
  let raw: string;
  try {
    raw = await input.review({ card, gate, deadlineAt });
  } catch {
    return undefined;
  }
  if (now() >= deadlineAt) return undefined;
  const parsed = parseSegmentReview(raw);
  if (parsed) return parsed;

  try {
    const correction = `${gate}\n\nYour previous reply was not valid JSON for the schema.`;
    raw = await input.review({ card, gate: correction, deadlineAt });
  } catch {
    return undefined;
  }
  if (now() >= deadlineAt) return undefined;
  return parseSegmentReview(raw);
}

export async function runWorkSession(input: WorkSessionInput): Promise<WorkSessionResult> {
  const now = input.now ?? Date.now;
  const sessionStart = now();
  const sessionDeadline = sessionStart + input.limits.maxWallMs;
  const sessionMsLeft = () => Math.max(0, sessionDeadline - now());
  let ledger = input.ledger;
  let lastText = "";
  let segmentsRun = 0;
  let noProgress = 0;
  let consecutiveOutages = 0;
  let currentSegment = ledger.segment;

  const end = async (code: WorkSessionCode, subtype: "success" | "partial"): Promise<WorkSessionResult> => {
    const budget = sessionBudget(input, segmentsRun, sessionMsLeft());
    const card = subtype === "partial" ? renderStateCard(ledger, { audience: "review", budget }) : "";
    const text = [lastText, `Stop: ${code}`, ...(card ? [card] : [])].filter((part) => part.length > 0).join("\n\n");
    await input.onFrame?.({ type: "work_segment", segment: currentSegment, phase: "end", reason: code, session_ms_left: sessionMsLeft() });
    return { kind: "done", subtype, code, text, ledger };
  };

  const saveAndCancel = async (): Promise<WorkSessionResult> => {
    input.saveLedger(ledger);
    return end("cancelled", "partial");
  };

  for (;;) {
    if (input.superseded?.()) return await saveAndCancel();
    if (input.signal.aborted) return await saveAndCancel();
    if (segmentsRun >= input.limits.maxSegments || now() >= sessionDeadline) {
      return await end("session_budget", "partial");
    }

    const before = ledger;
    ledger = { ...ledger, segment: ledger.segment + 1 };
    currentSegment = ledger.segment;
    const segmentDeadline = Math.min(now() + input.limits.segmentMs, sessionDeadline);
    await input.onFrame?.({ type: "work_segment", segment: currentSegment, phase: "start", session_ms_left: sessionMsLeft() });

    const { result, ledger: afterSegment } = await input.runSegment({ ledger, segment: currentSegment, deadlineAt: segmentDeadline });
    if (result.kind === "direct") return { kind: "direct" };
    ledger = afterSegment;
    segmentsRun += 1;
    lastText = result.text;
    input.saveLedger(ledger);

    if (input.superseded?.()) return await saveAndCancel();
    if (input.signal.aborted) return await saveAndCancel();

    if (result.code === "cancelled") return await end("cancelled", "partial");
    if (result.code && USER_BLOCKING_STOPS.has(result.code)) return await end("user_blocked", "partial");

    const tokenUsage = (ledger.usage.promptTokens ?? 0) + (ledger.usage.completionTokens ?? 0);
    if (input.limits.maxTokens !== null && tokenUsage > input.limits.maxTokens) return await end("session_budget", "partial");

    const outage = isBackendOutage(result, before, ledger, currentSegment);
    if (outage) {
      consecutiveOutages += 1;
      const currentBoundary = `s${currentSegment}·`;
      if (!ledger.blockers.some((blocker) => blocker.kind === "backend_unavailable" && blocker.boundary.startsWith(currentBoundary))) {
        ledger = recordBlocker(ledger, { kind: "backend_unavailable", detail: "llama.cpp backend is unavailable." });
        input.saveLedger(ledger);
      }
      if (consecutiveOutages >= 2) return await end("user_blocked", "partial");
      const progress = ledgerProgress(before, ledger);
      noProgress = progress.progressed ? 0 : noProgress + 1;
      continue;
    }
    consecutiveOutages = 0;

    if (result.subtype === "success") return await end("gate_passed", "success");

    const gate = await input.gate(ledger);
    if (input.superseded?.()) return await saveAndCancel();
    if (input.signal.aborted) return await saveAndCancel();
    if (gate.ok) return await end("gate_passed", "success");

    const progress = ledgerProgress(before, ledger);
    noProgress = progress.progressed ? 0 : noProgress + 1;
    if (now() >= sessionDeadline) return await end("session_budget", "partial");
    if (noProgress >= input.limits.noProgressSegments) return await end("no_progress", "partial");

    const budget = sessionBudget(input, segmentsRun, sessionMsLeft());
    const card = renderStateCard(ledger, { audience: "review", budget });
    const reviewDeadline = timeoutAt(now, sessionDeadline);
    const parsed = await requestReview(input, card, reviewGateText(gate), reviewDeadline, now);
    if (input.superseded?.()) return await saveAndCancel();
    if (input.signal.aborted) return await saveAndCancel();

    const currentSegmentLedger = {
      ...ledger,
      blockers: ledger.blockers.filter((blocker) => blocker.boundary.startsWith(`s${currentSegment}·`)),
    };
    const accepted = acceptReview(parsed, currentSegmentLedger, gate);
    ledger = { ...accepted.ledger, blockers: ledger.blockers };
    input.saveLedger(ledger);
    const reviewFrame: WorkSegmentFrame = {
      type: "work_segment",
      segment: currentSegment,
      phase: "review",
      reason: accepted.decision.action,
      session_ms_left: sessionMsLeft(),
    };
    if (accepted.decision.action === "continue") reviewFrame.next = accepted.decision.next;
    await input.onFrame?.(reviewFrame);

    const decision: AcceptedReview = accepted.decision;
    if (decision.action === "deliver") return await end("gate_passed", "success");
    if (decision.action === "stop_blocked") return await end("user_blocked", "partial");
  }
}
