import { describe, expect, it } from "bun:test";
import { inferenceMetricsSnapshot } from "../inference-metrics";
import { StopCauseError } from "../orchestration/turn-budget";
import { requestHarnessChoice } from "./selector-model";

class VirtualClock {
  now = 0;
  private nextId = 1;
  private readonly tasks = new Map<number, { at: number; callback: () => void }>();
  setTimeout(callback: () => void, delayMs: number): number {
    const id = this.nextId++;
    this.tasks.set(id, { at: this.now + Math.max(0, delayMs), callback });
    return id;
  }
  clearTimeout(handle: unknown): void { this.tasks.delete(Number(handle)); }
  advanceBy(ms: number): void {
    const target = this.now + ms;
    for (;;) {
      const next = [...this.tasks.entries()].sort((a, b) => a[1].at - b[1].at)[0];
      if (!next || next[1].at > target) break;
      this.now = next[1].at;
      this.tasks.delete(next[0]);
      next[1].callback();
    }
    this.now = target;
  }
}

async function choose(model: string, fetch: typeof globalThis.fetch, signal = new AbortController().signal): Promise<string> {
  return requestHarnessChoice({
    url: "http://127.0.0.1:8080/v1/chat/completions",
    model,
    system: "private selector system prompt",
    snapshot: "private selector input",
    allowed: ["worker"],
    signal,
    session_id: `session-${model}`,
    run_id: `run-${model}`,
    fetch,
  });
}

function latestAttempt(model: string): Record<string, unknown> | undefined {
  return inferenceMetricsSnapshot().recent_attempts.find((entry) => {
    const attempt = entry as Record<string, unknown>;
    return attempt.stage === "selector" && attempt.model === model;
  }) as Record<string, unknown> | undefined;
}

describe("selector request inference metrics", () => {
  it("records a successful local selector request without model text", async () => {
    const model = "selector-metrics-success";
    const answer = await choose(model, async () => Response.json({
      choices: [{ finish_reason: "stop", message: { content: "private model response" } }],
      usage: { prompt_tokens: 7, completion_tokens: 3 },
    }));

    expect(answer).toBe("private model response");
    const attempt = latestAttempt(model);
    expect(attempt).toMatchObject({
      run_id: `run-${model}`,
      stage: "selector",
      provider: "llama_cpp",
      outcome: "success",
      fallback_attempt: 0,
    });
    expect(JSON.stringify(attempt)).not.toContain("private model response");
    expect(JSON.stringify(attempt)).not.toContain("private selector input");
  });

  it("records HTTP and network failures distinctly", async () => {
    const httpModel = "selector-metrics-http-failure";
    await expect(choose(httpModel, async () => new Response(null, { status: 503 }))).rejects.toThrow("HTTP 503");
    expect(latestAttempt(httpModel)).toMatchObject({ outcome: "http_error", provider: "llama_cpp" });

    const networkModel = "selector-metrics-network-failure";
    await expect(choose(networkModel, async () => { throw new TypeError("offline"); })).rejects.toThrow("offline");
    expect(latestAttempt(networkModel)).toMatchObject({ outcome: "network_error", provider: "llama_cpp" });
  });

  it("records a length-limited response as truncated", async () => {
    const model = "selector-metrics-truncated";
    await expect(choose(model, async () => Response.json({
      choices: [{ finish_reason: "length", message: { content: "partial" } }],
    }))).resolves.toBe("");
    expect(latestAttempt(model)).toMatchObject({ outcome: "truncated", provider: "llama_cpp" });
  });

  it("classifies a silent chooser response as stalled_model", async () => {
    const clock = new VirtualClock();
    let requestSignal: AbortSignal | undefined;
    const model = "selector-stalled-model";
    const response = new Response(null, { status: 200 });
    response.json = async () => new Promise((_resolve, reject) => {
      requestSignal?.addEventListener("abort", () => reject(new Error("generic chooser body abort")), { once: true });
      clock.advanceBy(120_000);
    });
    await expect(requestHarnessChoice({
      url: "http://127.0.0.1:8080/v1/chat/completions", model,
      system: "pick", snapshot: "state", allowed: ["worker"], signal: new AbortController().signal,
      now: () => clock.now, scheduler: clock,
      fetch: async (_url, init) => { requestSignal = init.signal as AbortSignal; return response; },
    })).rejects.toMatchObject({ stopCause: "stalled_model" });
    expect(latestAttempt(model)).toMatchObject({ outcome: "request_timeout" });
  });

  it("classifies chooser expiry as segment_budget", async () => {
    const clock = new VirtualClock();
    const model = "selector-segment-budget";
    let pendingSignal: AbortSignal | undefined;
    const response = new Response(null, { status: 200 });
    response.json = async () => new Promise((_resolve, reject) => {
      const requestSignal = pendingSignal;
      requestSignal?.addEventListener("abort", () => reject(new Error("generic chooser body abort")), { once: true });
      clock.advanceBy(60_000);
    });
    await expect(requestHarnessChoice({
      url: "http://127.0.0.1:8080/v1/chat/completions", model,
      system: "pick", snapshot: "state", allowed: ["worker"], signal: new AbortController().signal,
      deadlineAt: 60_000, now: () => clock.now, scheduler: clock,
      fetch: async (_url, init) => { pendingSignal = init.signal as AbortSignal; return response; },
    })).rejects.toMatchObject({ stopCause: "segment_budget" });
    expect(latestAttempt(model)).toMatchObject({ outcome: "request_timeout" });
  });

  it("classifies the turn abort as user_cancelled", async () => {
    const model = "selector-user-cancelled";
    const aborter = new AbortController();
    let started!: () => void;
    const requestStarted = new Promise<void>((resolve) => { started = resolve; });
    const result = requestHarnessChoice({
      url: "http://127.0.0.1:8080/v1/chat/completions", model,
      system: "pick", snapshot: "state", allowed: ["worker"], signal: aborter.signal,
      fetch: async (_url, init) => new Promise<Response>((_resolve, reject) => {
        (init.signal as AbortSignal).addEventListener("abort", () => reject(new Error("generic fetch abort")), { once: true });
        started();
      }),
    });
    await requestStarted;
    aborter.abort(new Error("user pressed Stop"));
    await expect(result).rejects.toMatchObject({ stopCause: "user_cancelled" });
    expect(latestAttempt(model)).toMatchObject({ outcome: "cancelled" });
  });
});
