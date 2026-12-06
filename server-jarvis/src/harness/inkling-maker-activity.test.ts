import { describe, expect, test } from "bun:test";
import { mkdtemp, readFile, rm, writeFile } from "node:fs/promises";
import { tmpdir } from "node:os";
import path from "node:path";
import { defaultConfig } from "../config";
import { runInklingMaker, type HarnessMakerActivityEvent, type HarnessMakerEvent, type HarnessMakerTool } from "./inkling-maker";
import { createHarnessMakerTools } from "./maker-tools";

function eventStream(chunks: unknown[]): Response {
  const text = `${chunks.map((chunk) => `data: ${JSON.stringify(chunk)}\r\n\r\n`).join("")}data: [DONE]\r\n\r\n`;
  const bytes = new TextEncoder().encode(text);
  const pieces: Uint8Array[] = [];
  for (let offset = 0; offset < bytes.length;) {
    const width = Math.min([1, 7, 3, 17][pieces.length % 4]!, bytes.length - offset);
    pieces.push(bytes.slice(offset, offset + width));
    offset += width;
  }
  const body = new ReadableStream<Uint8Array>({
    start(controller) {
      for (const piece of pieces) controller.enqueue(piece);
      controller.close();
    },
  });
  return new Response(body, { headers: { "content-type": "text/event-stream" } });
}

describe("Inkling maker activity stream", () => {
  test("aggregates split structured output and reports safe progress and measured usage", async () => {
    const finalAction = { action: "finish", summary: "Parsed faithfully" };
    const structured = JSON.stringify(finalAction);
    const chunks = [
      { choices: [{ delta: { reasoning_content: "Checking the local project." } }] },
      ...Array.from({ length: Math.ceil(structured.length / 5) }, (_, index) => ({
        choices: [{ delta: { content: structured.slice(index * 5, (index + 1) * 5) } }],
      })),
      { choices: [{ delta: {}, finish_reason: "stop" }] },
      {
        choices: [],
        usage: { prompt_tokens: 20, completion_tokens: 7, prompt_tokens_details: { cached_tokens: 3 } },
        timings: { prompt_n: 17, cache_n: 3, predicted_ms: 1_000, predicted_n: 5 },
      },
    ];
    const activities: HarnessMakerActivityEvent[] = [];
    const display: Array<{ channel: string; text: string; requestId: string }> = [];
    const events: HarnessMakerEvent[] = [];
    let requestBody: Record<string, unknown> | undefined;
    const result = await runInklingMaker({
      prompt: "Finish the project",
      backend: { base_url: "http://127.0.0.1:8080/v1", model: "Inkling-local" },
      signal: new AbortController().signal,
      round: 2,
      tools: [],
      recordEvent: (event) => { events.push(event); },
      onActivity: (event) => { activities.push(event); },
      onModelOutput: (snapshot) => { display.push(snapshot); },
      request: async (_url, init) => {
        requestBody = JSON.parse(String(init.body));
        return eventStream(chunks);
      },
    });

    expect(result).toEqual({ ok: true, narrative: "Parsed faithfully" });
    expect(requestBody).toMatchObject({ stream: true, stream_options: { include_usage: true } });
    expect(activities.filter((event) => event.type === "progress").map((event) => event.phase))
      .toEqual(["generating", "reasoning", "generating"]);
    expect(activities).toContainEqual({
      type: "message", round: 2, request: 1, role: "assistant", content: "Parsed faithfully", final: true,
    });
    expect(activities).toContainEqual({
      type: "usage", round: 2, request: 1, model_id: "Inkling-local", generated_tokens: 7,
      prefill_tokens: 17, cached_tokens: 3, decode_tokens_per_second: 5,
    });
    expect(JSON.stringify(activities)).not.toContain("Checking the local project.");
    expect(display.find(row => row.channel === "reasoning")?.text).toBe("Checking the local project.");
    expect(display.filter(row => row.channel === "response").at(-1)?.text).toBe(structured);
    expect(new Set(display.map(row => row.requestId)).size).toBe(1);
    expect(JSON.stringify(events)).not.toContain("Checking the local project.");
    expect(JSON.stringify(activities)).not.toContain(structured);
    expect(events.find((event) => event.event_type === "maker_round")?.payload).toMatchObject({
      generated_tokens: 7, prefill_tokens: 17, cached_tokens: 3, outcome: "finished",
    });
  });

  test("correlates tool events and reports only a real scoped write effect", async () => {
    const workspace = await mkdtemp(path.join(tmpdir(), "jarvis-maker-activity-"));
    const file = path.join(workspace, "stock.py");
    const activities: HarnessMakerActivityEvent[] = [];
    const config = defaultConfig(workspace);
    config.tools.enabled = true;
    const signal = new AbortController().signal;
    const tools: HarnessMakerTool[] = createHarnessMakerTools({
      config, projectRoot: workspace, signal, runSensors: async () => ({ counter_vector: {}, sensors: [] }),
    });
    const replies = [
      {
        action: "tool_call", tool: "write_file", findings: "Corrected the stock calculation.",
        arguments: { path: "stock.py", content: "count = 4\n" },
      },
      { action: "finish", summary: "Updated stock.py." },
    ];
    let calls = 0;
    try {
      await writeFile(file, "count = 3\n");
      const result = await runInklingMaker({
        prompt: "Correct stock.py",
        backend: { base_url: "http://127.0.0.1:8080/v1", model: "Inkling-local" },
        signal, round: 1, tools, recordEvent: () => {}, onActivity: (event) => { activities.push(event); },
        request: async () => {
          calls++;
          return Response.json({ choices: [{ finish_reason: "stop", message: { content: JSON.stringify(replies.shift()) } }] });
        },
      });

      expect(result).toEqual({ ok: true, narrative: "Updated stock.py." });
      expect(calls).toBe(2);
      expect(await readFile(file, "utf8")).toBe("count = 4\n");
      const started = activities.find((event) => event.type === "tool_started");
      const completed = activities.find((event) => event.type === "tool_result");
      expect(started).toMatchObject({ type: "tool_started", tool: "write_file", target: "stock.py" });
      expect(started?.type === "tool_started" && started.call_id).toMatch(/^[0-9a-f-]{36}$/i);
      expect(completed).toMatchObject({
        type: "tool_result", tool: "write_file", ok: true, changed: true,
        target: "stock.py", summary: "Changed stock.py.",
      });
      expect(started?.type === "tool_started" && completed?.type === "tool_result" &&
        completed.call_id === started.call_id).toBe(true);
      expect(activities.filter((event) => event.type === "message").map((event) => event.content)).toEqual([
        "Corrected the stock calculation.", "Updated stock.py.",
      ]);
      expect(JSON.stringify(activities)).not.toContain("count = 4");
    } finally {
      await rm(workspace, { recursive: true, force: true });
    }
  });
});
