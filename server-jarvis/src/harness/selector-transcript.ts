import type { HarnessMakerActivityEvent, LocalModelOutput } from "./inkling-maker";
import type { WorkSegmentFrame } from "./work-session";

export function createSelectorTranscript(options: {
  sessionId: string;
  startedAt: number;
  model: string;
  write(frame: Record<string, unknown>): Promise<void>;
}) {
  const runId = crypto.randomUUID();
  let sequence = 0;
  let prompt = 0;
  let completion = 0;
  let tools = 0;
  let model = options.model;
  let measured = false;
  const send = (frame: Record<string, unknown>) => options.write({
    ...frame, source: "selector_runtime", session_id: options.sessionId, agent_run_id: runId,
    event_id: runId + ":" + ++sequence, occurred_at: new Date().toISOString(),
  });
  const status = (stage: string, text: string) => send({ type: "agent_activity", stage, text });
  const liveUsage = (inFlight = 0) => send({ type: "cost_info", total_tokens: prompt + completion + inFlight, model, cost_usd: 0 });
  function addUsage(input: number | null, output: number | null) {
    prompt += input ?? 0;
    completion += output ?? 0;
    if (input !== null || output !== null) measured = true;
  }
  return {
    async start() {
      await send({ type: "agent_run_id" });
      await status("role", "Selecting a workspace harness");
    },
    modelOutput: (output: LocalModelOutput) => send({ type: "selector_model_output", request_id: output.requestId,
      channel: output.channel, text: output.text, model }),
    workSegment: (frame: WorkSegmentFrame) => send({ ...frame }),
    artifact: (entry: string) => status("artifact", entry),
    check: (text: string) => status("check", text),
    progress: (text: string) => status("role", text),
    selectorUsage: async (usage: { prompt: number | null; completion: number | null }) => {
      addUsage(usage.prompt, usage.completion);
      if (measured) await liveUsage();
    },
    async activity(event: HarnessMakerActivityEvent) {
      switch (event.type) {
        case "progress":
          if (event.generated_tokens !== undefined) await liveUsage(event.generated_tokens);
          await status(event.phase, (event.phase === "reasoning" ? "Model is reasoning" : "Generating response " + event.request) +
            (event.generated_tokens !== undefined ? " · " + event.generated_tokens + " tokens" :
              event.output_chars ? " · " + event.output_chars.toLocaleString("en-US") + " characters" : ""));
          break;
        case "message":
          await status("message", event.content);
          break;
        case "tool_started":
          tools++;
          await send({ type: "tool_use", id: event.call_id, name: event.tool, arguments: event.target ? { target: event.target } : {} });
          break;
        case "tool_result":
          await send({ type: "tool_result", call_id: event.call_id, name: event.tool, is_error: !event.ok,
            output: event.summary, target: event.target, changed: event.changed });
          break;
        case "failed_attempt":
          await status("tool", `${event.tool}: ${event.reason}${event.path ? ` (${event.path})` : ""}`);
          break;
        case "usage":
          model = event.model_id || model;
          addUsage(event.prefill_tokens === null ? null : event.prefill_tokens + (event.cached_tokens ?? 0), event.generated_tokens);
          if (measured) await liveUsage();
          if (event.generated_tokens !== null) {
            await status("usage", event.generated_tokens + " tokens generated" +
              (event.decode_tokens_per_second ? " · " + event.decode_tokens_per_second.toFixed(1) + " tok/s" : ""));
          }
          break;
      }
    },
    finish: () => send({ type: "orchestration_metrics", duration_ms: Math.max(0, Date.now() - options.startedAt),
      tokens_total: measured ? prompt + completion : null, tokens_in: prompt, tokens_out: completion,
      tool_calls: tools, actual_model: model, actual_provider: "llama_cpp" }),
  };
}
