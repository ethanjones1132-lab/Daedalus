/** Bounded retry for llama.cpp's model-loading response and spawn gap. */
export const LLAMA_WARMUP_BUDGET_MS = 180_000;
export const LLAMA_UNAVAILABLE_MESSAGE = "The local model did not become ready in time. Check that llama.cpp is running and the model path is correct, then try again.";

export class LlamaWarmupError extends Error {
  readonly code = "llama_model_unavailable";
  constructor() {
    super(LLAMA_UNAVAILABLE_MESSAGE);
    this.name = "LlamaWarmupError";
  }
}

function isConnectionRefused(error: unknown): boolean {
  const seen = new Set<unknown>();
  let current: unknown = error;
  while (current && !seen.has(current)) {
    seen.add(current);
    if (typeof current === "object") {
      const value = current as { code?: unknown; cause?: unknown; message?: unknown };
      if (value.code === "ECONNREFUSED" || value.code === "ConnectionRefused") return true;
      if (typeof value.message === "string" && /connection refused|econnrefused/i.test(value.message)) return true;
      current = value.cause;
    } else break;
  }
  return false;
}

export async function requestLlamaCppWhileWarming(
  request: () => Promise<Response>,
  options: { signal: AbortSignal; onWarming?: () => void; budgetMs?: number },
): Promise<Response> {
  const budgetMs = options.budgetMs ?? LLAMA_WARMUP_BUDGET_MS;
  const deadline = Date.now() + budgetMs;
  let announced = false;
  let heartbeat: ReturnType<typeof setInterval> | undefined;
  const announce = () => {
    if (!announced) {
      announced = true;
      options.onWarming?.();
      if (options.onWarming) heartbeat = setInterval(options.onWarming, 20_000);
    }
  };

  try {
    while (true) {
      if (options.signal.aborted) throw options.signal.reason ?? new DOMException("Aborted", "AbortError");
      let response: Response | undefined;
      let retry = false;
      try {
        response = await request();
      } catch (error) {
        if (options.signal.aborted) throw options.signal.reason ?? error;
        if (!isConnectionRefused(error)) throw error;
        announce();
        retry = true;
      }
      if (response) {
        if (response.status !== 503) return response;
        // A 503 loading response is an explicit pre-generation refusal. Consume
        // its body before retrying so no response stream or output is repeated.
        const body = await response.clone().text().catch(() => "");
        if (!/loading\s+model/i.test(`${response.statusText} ${body}`)) return response;
        await response.body?.cancel().catch(() => {});
        announce();
        retry = true;
      }
      if (!retry) throw new Error("llama.cpp request did not produce a response");
      const remaining = deadline - Date.now();
      if (remaining <= 0) throw new LlamaWarmupError();
      await new Promise<void>((resolve, reject) => {
        const timer = setTimeout(done, Math.min(500, remaining));
        function done() {
          options.signal.removeEventListener("abort", abort);
          resolve();
        }
        function abort() {
          clearTimeout(timer);
          options.signal.removeEventListener("abort", abort);
          reject(options.signal.reason ?? new DOMException("Aborted", "AbortError"));
        }
        options.signal.addEventListener("abort", abort, { once: true });
        if (options.signal.aborted) abort();
      });
    }
  } finally {
    if (heartbeat) clearInterval(heartbeat);
  }
}

/** Grant matching time to an in-flight stage and the enclosing turn. */
export function extendTurnForLlamaWarmup(
  budget: { extendForLocalModelWarmup(stage: string, ms: number): void },
  stage: string,
  ms: number,
): void {
  budget.extendForLocalModelWarmup(stage, ms);
}
