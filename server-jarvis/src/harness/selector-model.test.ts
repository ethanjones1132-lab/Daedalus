import { describe, expect, it } from "bun:test";
import { inferenceMetricsSnapshot } from "../inference-metrics";
import { requestHarnessChoice } from "./selector-model";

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
});
