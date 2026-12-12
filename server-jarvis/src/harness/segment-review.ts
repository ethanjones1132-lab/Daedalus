import { startInferenceAttempt } from "../inference-metrics";
import { StopCauseError, stopCauseFrom, type StopCause } from "../orchestration/turn-budget";
import {
  createHarnessRequestSignal,
  HARNESS_NON_STREAM_RESPONSE_WINDOW_MS,
  LOCAL_HARNESS_PREFIX,
  type ChoiceRequest,
} from "./selector-model";
import { setModelNext, type WorkLedger } from "./work-ledger";

export type SegmentReview =
  | { decision: "continue"; next: string; why: string }
  | { decision: "done"; evidence: string[] }
  | { decision: "blocked"; kind: "approval" | "missing_tool" | "ambiguous_request" | "external"; needs_user: string };

export type AcceptedReview =
  | { action: "deliver" }
  | { action: "continue"; next: string; refusal?: string }
  | { action: "stop_blocked"; needs_user: string; kind: string };

export type ReviewGate = { ok: true } | { ok: false; refusal: string };

export const SEGMENT_REVIEW_SYSTEM = [
  LOCAL_HARNESS_PREFIX,
  "You are reviewing your own unfinished work. Read the state card and the gate verdict. Reply with one JSON object: continue with one concrete next action, done with the evidence lines, or blocked only when the user must act.",
].join(" ");

export interface SegmentReviewRequest {
  url: string;
  model: string;
  card: string;
  standards?: string;
  gate: string;
  signal: AbortSignal;
  fetch?: typeof fetch;
  session_id?: string;
  run_id?: string;
  onUsage?: ChoiceRequest["onUsage"];
  deadlineAt?: number;
}

const SEGMENT_REVIEW_SCHEMA = {
  oneOf: [
    {
      type: "object",
      properties: {
        decision: { const: "continue" },
        next: { type: "string", minLength: 1, maxLength: 300 },
        why: { type: "string", minLength: 1, maxLength: 300 },
      },
      required: ["decision", "next", "why"],
      additionalProperties: false,
    },
    {
      type: "object",
      properties: {
        decision: { const: "done" },
        evidence: {
          type: "array",
          minItems: 1,
          maxItems: 12,
          items: { type: "string", minLength: 1, maxLength: 200 },
        },
      },
      required: ["decision", "evidence"],
      additionalProperties: false,
    },
    {
      type: "object",
      properties: {
        decision: { const: "blocked" },
        kind: { type: "string", enum: ["approval", "missing_tool", "ambiguous_request", "external"] },
        needs_user: { type: "string", minLength: 1, maxLength: 400 },
      },
      required: ["decision", "kind", "needs_user"],
      additionalProperties: false,
    },
  ],
};

export async function requestSegmentReview(input: SegmentReviewRequest): Promise<string> {
  const fetchImpl = input.fetch ?? fetch;
  const finishAttempt = startInferenceAttempt({
    ...(input.session_id ? { session_id: input.session_id } : {}),
    ...(input.run_id ? { run_id: input.run_id } : {}),
    stage: "segment_review",
    provider: "llama_cpp",
    model: input.model,
  });
  let deadlines: ReturnType<typeof createHarnessRequestSignal> | undefined;
  try {
    deadlines = createHarnessRequestSignal(
      { ...input, connectWindowMs: HARNESS_NON_STREAM_RESPONSE_WINDOW_MS },
      input.signal,
    );
    const initialCause = deadlines.cause();
    if (initialCause) throw new StopCauseError(initialCause);
    const response = await fetchImpl(input.url, {
      method: "POST",
      headers: { "Content-Type": "application/json" },
      signal: deadlines.signal,
      redirect: "error",
      body: JSON.stringify({
        model: input.model,
        messages: [
          { role: "system", content: input.standards ? SEGMENT_REVIEW_SYSTEM + "\n\n" + input.standards : SEGMENT_REVIEW_SYSTEM },
          { role: "user", content: `State card:\n${input.card}\n\nGate verdict:\n${input.gate}` },
        ],
        response_format: {
          type: "json_schema",
          json_schema: {
            name: "segment_review",
            strict: true,
            schema: SEGMENT_REVIEW_SCHEMA,
          },
        },
        stream: false,
        cache_prompt: true,
        max_tokens: 400,
        chat_template_kwargs: { enable_thinking: false },
        temperature: 0,
      }),
    });
    deadlines.headersReceived();
    if (!response.ok) {
      finishAttempt("http_error");
      const errText = await response.text().catch(() => "");
      const cause = deadlines.cause();
      if (cause) throw new StopCauseError(cause, errText);
      const detail = errText.replace(/\s+/g, " ").trim().slice(0, 300);
      throw new Error(detail
        ? `llama.cpp returned HTTP ${response.status}: ${detail}`
        : `llama.cpp returned HTTP ${response.status}`);
    }
    let body: {
      choices?: Array<{ finish_reason?: string; message?: { content?: string } }>;
      usage?: unknown;
    } | null;
    try {
      body = await response.json() as typeof body;
    } catch (error) {
      const cause = deadlines.cause() ?? (error instanceof Error && error.name === "TimeoutError" ? "stalled_model" : undefined);
      if (cause) throw new StopCauseError(cause, error instanceof Error ? error.message : String(error));
      throw error;
    }
    deadlines.semanticProgress();
    const cause = deadlines.cause();
    if (cause) throw new StopCauseError(cause);
    const choice = body?.choices?.[0];
    const content = choice?.message?.content;
    finishAttempt(choice?.finish_reason === "length"
      ? "truncated"
      : typeof content === "string" && content.length > 0
        ? "success"
        : "empty_completion");
    if (input.onUsage) {
      const usage = body?.usage as { prompt_tokens?: number; completion_tokens?: number } | undefined;
      await input.onUsage({ prompt: usage?.prompt_tokens ?? null, completion: usage?.completion_tokens ?? null });
    }
    if (choice?.finish_reason === "length") return "";
    return typeof content === "string" ? content : "";
  } catch (error) {
    const cause: StopCause | undefined = deadlines?.cause()
      ?? stopCauseFrom(error)
      ?? (error instanceof Error && error.name === "TimeoutError" ? "stalled_model" : undefined);
    if (cause) {
      finishAttempt(cause === "user_cancelled" ? "cancelled" : "request_timeout");
      throw new StopCauseError(cause, error instanceof Error ? error.message : String(error));
    }
    finishAttempt(input.signal.aborted ? "cancelled" : "network_error");
    throw error;
  } finally {
    deadlines?.dispose();
  }
}

function truncateCodePoints(text: string, limit: number): string {
  return Array.from(text).slice(0, limit).join("");
}

export function parseSegmentReview(raw: string): SegmentReview | undefined {
  try {
    let json = raw.trim();
    if (json.startsWith("```")) {
      const match = json.match(/^```json[ \t]*\r?\n([\s\S]*?)\r?\n```$/);
      if (!match) return undefined;
      json = match[1]!.trim();
    }
    const value = JSON.parse(json) as unknown;
    if (!value || typeof value !== "object" || Array.isArray(value)) return undefined;
    const record = value as Record<string, unknown>;
    const nonEmpty = (text: unknown): text is string => typeof text === "string" && text.trim().length > 0;
    const hasKeys = (...keys: string[]) => {
      const actual = Object.keys(record);
      return actual.length === keys.length && keys.every((key) => Object.hasOwn(record, key));
    };

    if (record.decision === "continue" && hasKeys("decision", "next", "why")
      && nonEmpty(record.next) && nonEmpty(record.why)) {
      return { decision: "continue", next: truncateCodePoints(record.next, 300), why: truncateCodePoints(record.why, 300) };
    }
    if (record.decision === "done" && hasKeys("decision", "evidence")
      && Array.isArray(record.evidence) && record.evidence.length > 0 && record.evidence.every(nonEmpty)) {
      return { decision: "done", evidence: record.evidence.slice(0, 12).map((line) => truncateCodePoints(line, 200)) };
    }
    if (record.decision === "blocked" && hasKeys("decision", "kind", "needs_user")
      && (record.kind === "approval" || record.kind === "missing_tool" || record.kind === "ambiguous_request" || record.kind === "external")
      && nonEmpty(record.needs_user)) {
      return { decision: "blocked", kind: record.kind, needs_user: truncateCodePoints(record.needs_user, 400) };
    }
    return undefined;
  } catch {
    return undefined;
  }
}

function fallbackNext(ledger: WorkLedger): string {
  if (ledger.nextAction !== null) return ledger.nextAction;
  const unresolved = ledger.requirements.find((requirement) => requirement.state !== "verified");
  return unresolved ? `Resolve ${unresolved.id}: ${unresolved.text}` : "Continue the objective.";
}

const requiredBlocker: Record<"approval" | "missing_tool" | "external", WorkLedger["blockers"][number]["kind"]> = {
  approval: "approval_denied",
  missing_tool: "tool_unavailable",
  external: "backend_unavailable",
};

const missingBlockerRefusal: Record<keyof typeof requiredBlocker, string> = {
  approval: "No denied approval is recorded, so this is not blocked on you.",
  missing_tool: "No unavailable tool is recorded, so this is not blocked on you.",
  external: "No unavailable backend is recorded, so this is not blocked on you.",
};

export function acceptReview(
  review: SegmentReview | undefined,
  ledger: WorkLedger,
  gate: ReviewGate,
): { decision: AcceptedReview; ledger: WorkLedger } {
  if (!review) {
    return { decision: { action: "continue", next: fallbackNext(ledger) }, ledger };
  }

  if (review.decision === "continue") {
    return {
      decision: { action: "continue", next: review.next },
      ledger: setModelNext(ledger, review.next),
    };
  }

  if (review.decision === "done") {
    if (gate.ok) return { decision: { action: "deliver" }, ledger };
    return {
      decision: { action: "continue", next: fallbackNext(ledger), refusal: gate.refusal },
      ledger,
    };
  }

  if (review.kind === "ambiguous_request") {
    if (ledger.ambiguousClaims === 0 && !ledger.requirements.some((requirement) => requirement.state === "verified")) {
      return {
        decision: { action: "stop_blocked", needs_user: review.needs_user, kind: review.kind },
        ledger: { ...ledger, ambiguousClaims: ledger.ambiguousClaims + 1 },
      };
    }
    const refusal = ledger.ambiguousClaims > 0
      ? "An ambiguity claim was already accepted, so this is not blocked on you."
      : "A requirement is already verified, so this is not blocked on you.";
    return {
      decision: { action: "continue", next: fallbackNext(ledger), refusal },
      ledger,
    };
  }

  const blockerKind = requiredBlocker[review.kind];
  if (ledger.blockers.some((blocker) => blocker.kind === blockerKind)) {
    return {
      decision: { action: "stop_blocked", needs_user: review.needs_user, kind: review.kind },
      ledger,
    };
  }
  return {
    decision: {
      action: "continue",
      next: fallbackNext(ledger),
      refusal: missingBlockerRefusal[review.kind],
    },
    ledger,
  };
}
