import { startInferenceAttempt } from "../../inference-metrics";
import { StopCauseError, stopCauseFrom, type StopCause } from "../../orchestration/turn-budget";
import {
  createHarnessRequestSignal,
  HARNESS_NON_STREAM_RESPONSE_WINDOW_MS,
  LOCAL_HARNESS_PREFIX,
  type ChoiceRequest,
} from "../selector-model";

export interface StructuredRequest {
  url: string;
  model: string;
  system: string;
  user: string;
  schemaName: string;
  schema: object;
  maxTokens: number;
  stage: string;
  signal: AbortSignal;
  fetch?: typeof fetch;
  session_id?: string;
  run_id?: string;
  onUsage?: ChoiceRequest["onUsage"];
  deadlineAt?: number;
  /** Injectable timer scheduler for deterministic window tests. */
  scheduler?: ChoiceRequest["scheduler"];
}

export async function requestStructured(input: StructuredRequest): Promise<{ content: string; truncated: boolean }> {
  const fetchImpl = input.fetch ?? fetch;
  const finishAttempt = startInferenceAttempt({
    ...(input.session_id ? { session_id: input.session_id } : {}),
    ...(input.run_id ? { run_id: input.run_id } : {}),
    stage: input.stage,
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
          { role: "system", content: `${LOCAL_HARNESS_PREFIX} ${input.system}` },
          { role: "user", content: input.user },
        ],
        response_format: {
          type: "json_schema",
          json_schema: {
            name: input.schemaName,
            strict: true,
            schema: input.schema,
          },
        },
        stream: false,
        cache_prompt: true,
        max_tokens: input.maxTokens,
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
    const truncated = choice?.finish_reason === "length";
    finishAttempt(truncated
      ? "truncated"
      : typeof content === "string" && content.length > 0
        ? "success"
        : "empty_completion");
    if (input.onUsage) {
      const usage = body?.usage as { prompt_tokens?: number; completion_tokens?: number } | undefined;
      await input.onUsage({ prompt: usage?.prompt_tokens ?? null, completion: usage?.completion_tokens ?? null });
    }
    return {
      content: truncated || typeof content !== "string" ? "" : content,
      truncated,
    };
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
