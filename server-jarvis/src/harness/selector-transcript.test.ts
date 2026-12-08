import { expect, test } from "bun:test";
import { createSelectorTranscript } from "./selector-transcript";

test("a seven-read partial turn retains its measured usage and call receipts without file changes", async () => {
  const frames: Array<Record<string, unknown>> = [];
  const transcript = createSelectorTranscript({
    sessionId: "test", startedAt: Date.now() - 1200, model: "local", write: async frame => { frames.push(frame); },
  });
  await transcript.start();
  await transcript.progress("Harness: worker");
  transcript.selectorUsage({ prompt: 30, completion: 5 });
  for (let i = 0; i < 7; i++) {
    const tool = { round: 1, request: i + 1, call_id: String(i), tool: "read_file", target: "index.html" };
    await transcript.activity({ type: "tool_started", ...tool });
    await transcript.activity({ type: "tool_result", ...tool, ok: true, summary: "Read index.html" });
  }
  await transcript.activity({ type: "usage", round: 1, request: 1, generated_tokens: 5482,
    prefill_tokens: 200, cached_tokens: 310, decode_tokens_per_second: 16, model_id: "qwen" });
  await transcript.finish();
  expect(frames.at(-1)).toMatchObject({ type: "orchestration_metrics", actual_model: "qwen", tool_calls: 7,
    tokens_total: 6027, tokens_out: 5487, tokens_in: 540 });
  expect(new Set(frames.map(f => f.event_id)).size).toBe(frames.length);
  expect(frames.filter(f => f.type === "tool_result")).toHaveLength(7);
  expect(frames.some(f => f.type === "stream_event")).toBe(false);
});

test("work segment frames receive transcript event ids and timestamps", async () => {
  const frames: Array<Record<string, unknown>> = [];
  const transcript = createSelectorTranscript({
    sessionId: "test", startedAt: Date.now(), model: "local", write: async frame => { frames.push(frame); },
  });
  await transcript.workSegment({
    type: "work_segment", segment: 2, phase: "review", next: "Run the browser check", reason: "continue", session_ms_left: 900_000,
  });

  expect(frames).toEqual([expect.objectContaining({
    type: "work_segment", segment: 2, phase: "review", next: "Run the browser check", reason: "continue",
    session_id: "test", source: "selector_runtime", event_id: expect.any(String), occurred_at: expect.any(String),
  })]);
});
