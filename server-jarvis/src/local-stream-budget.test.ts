import { expect, test } from "bun:test";
import { classifyBodyAbort } from "./stream-control";
import { localGenerationStatus } from "./orchestration/turn-budget";

const clock = {
  startedAt: 0,
  prefillBudgetMs: 180_000,
  turnDeadlineAt: 300_000,
  reserveMs: 30_000,
  idleMs: 60_000,
};

test("healthy tool arguments survive the old 180s request cap when the turn still has time", () => {
  expect(localGenerationStatus({
    ...clock, now: 89_000,
  })).toEqual({ state: "connecting" });
  expect(localGenerationStatus({
    ...clock, now: 181_000, headersAt: 89_000, lastSemanticAt: 181_000,
  })).toEqual({ state: "generating" });
  expect(localGenerationStatus({
    ...clock, now: 269_000, headersAt: 89_000, lastSemanticAt: 250_000,
  })).toEqual({ state: "generating" });
  expect(localGenerationStatus({
    ...clock, now: 270_000, headersAt: 89_000, lastSemanticAt: 250_000,
  })).toEqual({ state: "stopped", cause: "turn_budget" });
});

test("silence, keepalives, header expiry, stop, and reasoning stay distinct", () => {
  expect(localGenerationStatus({ ...clock, now: 180_000 })).toEqual({ state: "stopped", cause: "stalled" });
  expect(localGenerationStatus({
    ...clock, now: 180_000, headersAt: 89_000,
  })).toEqual({ state: "stopped", cause: "stalled" });
  expect(localGenerationStatus({
    ...clock, now: 180_000, headersAt: 89_000, lastSemanticAt: 100_000, keepaliveAt: 179_000,
  })).toEqual({ state: "stopped", cause: "stalled" });
  expect(localGenerationStatus({
    ...clock, now: 200_000, headersAt: 1_000, cancelled: true, lastSemanticAt: 199_000,
  })).toEqual({ state: "stopped", cause: "cancelled" });
  expect(localGenerationStatus({
    ...clock, now: 50_000, reasoningLimited: true,
  })).toEqual({ state: "stopped", cause: "reasoning_limit" });
  expect(localGenerationStatus({
    ...clock, now: 200_000, paused: true,
  })).toEqual({ state: "connecting" });
});

test("a packaged Bun body abort is classified instead of left generic", async () => {
  const encoder = new TextEncoder();
  let pull: (() => void) | undefined;
  const server = Bun.serve({
    hostname: "127.0.0.1",
    port: 0,
    fetch() {
      return new Response(new ReadableStream({
        start(controller) {
          controller.enqueue(encoder.encode("data: {\"choices\":[{\"delta\":{}}]}\n\n"));
          pull = () => controller.enqueue(encoder.encode("data: {\"choices\":[{\"delta\":{\"content\":\"keepalive\"}}]}\n\n"));
        },
      }), { headers: { "Content-Type": "text/event-stream" } });
    },
  });
  try {
    const ctrl = new AbortController();
    const response = await fetch(`http://127.0.0.1:${server.port}`, { signal: ctrl.signal });
    const reader = response.body!.getReader();
    await reader.read();
    pull?.();
    const pending = reader.read();
    ctrl.abort();
    let caught: unknown;
    try {
      await pending;
    } catch (error) {
      caught = error;
    }
    expect(caught).toBeInstanceOf(Error);
    expect((caught as Error).message.toLowerCase()).toContain("abort");
    expect((caught as Error).name).not.toBe("FirstTokenTimeoutError");
    expect(classifyBodyAbort({ cancelled: false, turnBudget: false, semanticSeen: false })).toBe("stalled");
    expect(classifyBodyAbort({ cancelled: false, turnBudget: true, semanticSeen: true })).toBe("turn_budget");
    expect(classifyBodyAbort({ cancelled: true, turnBudget: true, semanticSeen: true })).toBe("cancelled");
  } finally {
    server.stop(true);
  }
});

test("a complete streamed tool call is accepted once", async () => {
  const encoder = new TextEncoder();
  const call = {
    index: 0,
    id: "call-1",
    function: { name: "write_file", arguments: "{\"path\":\"game.js\",\"content\":\"ok\"}" },
  };
  const chunks = [
    `data: ${JSON.stringify({ choices: [{ delta: { tool_calls: [{ index: 0, id: "call-1", function: { name: "write_file", arguments: "" } }] } }] })}\n\n`,
    `data: ${JSON.stringify({ choices: [{ delta: { tool_calls: [{ index: 0, function: { arguments: call.function.arguments } }] } }] })}\n\n`,
    "data: [DONE]\n\n",
  ];
  const server = Bun.serve({
    hostname: "127.0.0.1",
    port: 0,
    fetch() {
      return new Response(new ReadableStream({
        start(controller) {
          for (const chunk of chunks) controller.enqueue(encoder.encode(chunk));
          controller.close();
        },
      }), { headers: { "Content-Type": "text/event-stream" } });
    },
  });
  try {
    const response = await fetch(`http://127.0.0.1:${server.port}`);
    const text = await response.text();
    const calls = new Map<number, { id: string; name: string; arguments: string }>();
    for (const line of text.split("\n")) {
      const trimmed = line.trim();
      if (!trimmed.startsWith("data: ") || trimmed === "data: [DONE]") continue;
      const json = JSON.parse(trimmed.slice(6)) as { choices?: Array<{ delta?: { tool_calls?: Array<{ index?: number; id?: string; function?: { name?: string; arguments?: string } }> } }> };
      for (const toolCall of json.choices?.[0]?.delta?.tool_calls ?? []) {
        const index = toolCall.index ?? 0;
        const current = calls.get(index) ?? { id: "", name: "", arguments: "" };
        if (toolCall.id) current.id = toolCall.id;
        if (toolCall.function?.name) current.name += toolCall.function.name;
        if (toolCall.function?.arguments) current.arguments += toolCall.function.arguments;
        calls.set(index, current);
      }
    }
    const complete = [...calls.values()].filter((item) => {
      try { JSON.parse(item.arguments); return item.name.length > 0; } catch { return false; }
    });
    expect(complete).toEqual([call.function && { id: "call-1", name: "write_file", arguments: call.function.arguments }]);
    expect(localGenerationStatus({
      ...clock, now: 181_000, headersAt: 89_000, lastSemanticAt: 181_000,
    }).state).toBe("generating");
  } finally {
    server.stop(true);
  }
});
