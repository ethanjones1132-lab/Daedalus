import { describe, expect, test } from "bun:test";
import { runInklingMaker, type HarnessMakerEvent, type HarnessMakerTool } from "./inkling-maker";

const read = (path: unknown) => ({ action: "tool_call", tool: "read_file", arguments: { path } });
const finish = { action: "finish", summary: "Done" };

function fakeMaker(replies: unknown[], fails: string[] = [], intercept?: (call: number) => Response | Error | undefined) {
  const calls: Array<[string, Record<string, unknown>]> = [];
  const events: HarnessMakerEvent[] = [];
  const requests: Array<Record<string, any>> = [];
  const tools: HarnessMakerTool[] = [["read_file", "path"], ["shell", "command"]].map(([name, arg]) => ({
    definition: {
      name: name!, description: `Run ${name}`,
      parameters: { type: "object", properties: { [arg!]: { type: "string", description: arg! } }, required: [arg!] },
    },
    execute: async (args) => {
      calls.push([name!, args]);
      return { ok: !fails.includes(String(args.path)), output: "fake tool result" };
    },
  }));
  const signal = new AbortController().signal;
  const run = (round = 1) => runInklingMaker({
    prompt: "Fix the scratch project", backend: { base_url: "http://127.0.0.1:8080/v1", model: "Inkling-2-Mini-UD-IQ3_XXS.gguf" },
    signal, round, tools,
    recordEvent: (event) => { events.push(event); },
    request: async (_url, init) => {
      requests.push(JSON.parse(String(init.body)));
      const injected = intercept?.(requests.length - 1);
      if (injected instanceof Error) throw injected;
      if (injected) return injected;
      if (!replies.length) throw new Error("Unexpected model request");
      return Response.json({ choices: [{ finish_reason: "stop", message: { content: JSON.stringify(replies.shift()) } }] });
    },
  });
  const refusals = () => events.filter((event) => event.event_type === "maker_tool_refused").map((event) => event.payload);
  return { run, calls, events, requests, refusals };
}

describe("Inkling maker tool loop", () => {
  test("refuses the previous call with identical arguments and reports it to the model", async () => {
    const maker = fakeMaker([read("a.ts"), read("a.ts"), finish]);
    expect(await maker.run()).toMatchObject({ ok: true });
    expect(maker.calls).toEqual([["read_file", { path: "a.ts" }]]);
    expect(maker.refusals()).toEqual([{ round: 1, tool: "read_file", reason: "repeated_call" }]);
    expect(JSON.stringify(maker.requests[2]?.messages)).toContain("repeated_call");
  });

  test("refuses a tool after two failures in the run, even across rounds", async () => {
    const maker = fakeMaker([read("a.ts"), finish, read("b.ts"), read("c.ts"), finish], ["a.ts", "b.ts"]);
    expect(await maker.run()).toMatchObject({ ok: true });
    expect(await maker.run(2)).toMatchObject({ ok: true });
    expect(maker.calls).toEqual([["read_file", { path: "a.ts" }], ["read_file", { path: "b.ts" }]]);
    expect(maker.refusals()).toEqual([{ round: 2, tool: "read_file", reason: "dead_tool" }]);
  });

  test("refuses no-op shell probes without blocking commands that do real work", async () => {
    const shell = (command: string) => ({ action: "tool_call", tool: "shell", arguments: { command } });
    const maker = fakeMaker([shell("true"), shell("/bin/true;"), shell("exit 0"), shell("bun test && true"), finish]);
    expect(await maker.run()).toMatchObject({ ok: true });
    expect(maker.calls).toEqual([["shell", { command: "bun test && true" }]]);
    expect(maker.refusals()).toEqual(Array.from({ length: 3 }, () => ({ round: 1, tool: "shell", reason: "no_op" })));
  });

  test("dispatches ordinary calls with schema-constrained replies and phase-specific budgets", async () => {
    const maker = fakeMaker([read("a.ts"), read("b.ts"), finish]);
    expect(await maker.run()).toMatchObject({ ok: true, narrative: "Done" });
    expect(maker.calls).toEqual([["read_file", { path: "a.ts" }], ["read_file", { path: "b.ts" }]]);
    expect(maker.refusals()).toEqual([]);
    expect(maker.requests.map(({ max_tokens }) => max_tokens)).toEqual([3072, 1024, 1024]);
    expect(maker.requests.map(({ reasoning_budget_tokens }) => reasoning_budget_tokens)).toEqual([2560, 768, 768]);
    expect(maker.requests.map(({ chat_template_kwargs }) => chat_template_kwargs.reasoning_effort)).toEqual(["medium", "low", "low"]);
    const format = maker.requests[0]?.response_format;
    expect(format.type).toBe("json_schema");
    expect(format.json_schema.strict).toBe(true);
    expect(format.json_schema.schema.anyOf[1].properties).toMatchObject({
      tool: { const: "read_file" }, arguments: { required: ["path"], additionalProperties: false },
    });
  });

  test("stores the bounded final answer on the maker_round event", async () => {
    const maker = fakeMaker([{ action: "finish", summary: "Final maker report" }]);
    expect(await maker.run()).toEqual({ ok: true, narrative: "Final maker report" });
    expect(maker.events.find((event) => event.event_type === "maker_round")?.payload)
      .toMatchObject({ report: "Final maker report" });

    const longMaker = fakeMaker([{ action: "finish", summary: "x".repeat(9_000) }]);
    await longMaker.run();
    const longPayload = longMaker.events.find((event) => event.event_type === "maker_round")?.payload;
    expect(longPayload?.report).toHaveLength(8_000);

    const emptyMaker = fakeMaker([{ action: "finish", summary: "" }]);
    await emptyMaker.run();
    expect(emptyMaker.events.find((event) => event.event_type === "maker_round")?.payload).not.toHaveProperty("report");
  });

  test("rejects invalid argument shapes before dispatch if a backend violates the schema", async () => {
    const maker = fakeMaker([read(42), read("a.ts"), finish]);
    expect(await maker.run()).toMatchObject({ ok: true });
    expect(maker.calls).toEqual([["read_file", { path: "a.ts" }]]);
    expect(maker.events).toContainEqual(expect.objectContaining({ event_type: "maker_round", payload: expect.objectContaining({ tool_calls: 2, valid_tool_calls: 1 }) }));
  });

  const connectionRefused = () =>
    Object.assign(new Error("connect ECONNREFUSED 127.0.0.1:8080"), { code: "ECONNREFUSED" });

  test("reports a connection failure in a later round as unavailable so the caller can fall back", async () => {
    // The round guard used to report only round 1's first step, so a later
    // round threw and the caller's `unavailable` fallback never ran.
    const maker = fakeMaker([finish], [], (call) => (call === 0 ? connectionRefused() : undefined));

    expect(await maker.run(2)).toEqual({ ok: false, unavailable: true });
    expect(maker.events).toContainEqual(expect.objectContaining({
      event_type: "maker_round", payload: expect.objectContaining({ round: 2, outcome: "unavailable" }),
    }));
  });

  test("reports a connection failure after the first step as unavailable, not as a crashed round", async () => {
    const maker = fakeMaker([read("a.ts")], [], (call) => (call === 1 ? connectionRefused() : undefined));

    expect(await maker.run(1)).toEqual({ ok: false, unavailable: true });
    expect(maker.calls).toEqual([["read_file", { path: "a.ts" }]]);
    expect(maker.events).toContainEqual(expect.objectContaining({
      event_type: "maker_round", payload: expect.objectContaining({ round: 1, outcome: "unavailable" }),
    }));
  });

  test("reports a loading-model 503 in a later round as unavailable, exactly like round 1", async () => {
    // llama.cpp answers 503 while the model loads; the fallback must see the
    // outage on round 2 too, not a hard round failure.
    const maker = fakeMaker([], [], (call) => (call === 0 ? new Response(null, { status: 503 }) : undefined));

    expect(await maker.run(2)).toEqual({ ok: false, unavailable: true });
    expect(maker.events).toContainEqual(expect.objectContaining({
      event_type: "maker_round", payload: expect.objectContaining({ round: 2, outcome: "unavailable" }),
    }));
  });

  test("keeps a real 5xx a failure on every round, never an outage", async () => {
    for (const round of [1, 2]) {
      const maker = fakeMaker([], [], (call) => (call === 0 ? new Response("model error", { status: 500 }) : undefined));

      const result = await maker.run(round);
      expect(result).toMatchObject({ ok: false, errorCode: "http_500" });
      expect((result as { failureDetail?: string }).failureDetail).toContain("HTTP 500");
      expect(maker.events).toContainEqual(expect.objectContaining({
        event_type: "maker_round", payload: expect.objectContaining({ round, outcome: "error" }),
      }));
    }
  });

  test("reports a request timeout with its own code, never an outage", async () => {
    const maker = fakeMaker([], [], (call) => (call === 0
      ? Object.assign(new Error("The operation was aborted due to timeout"), { name: "TimeoutError" })
      : undefined));

    const result = await maker.run(1);
    expect(result).toMatchObject({ ok: false, errorCode: "timeout" });
    expect((result as { failureDetail?: string }).failureDetail).toContain("timed out");
    expect(maker.events).toContainEqual(expect.objectContaining({
      event_type: "maker_round", payload: expect.objectContaining({ round: 1, outcome: "error" }),
    }));
  });

  test("keeps a request-limit round a failure on every round, never an outage", async () => {
    const replies = Array.from({ length: 12 }, (_, index) => read(`f${index}.ts`));
    for (const round of [1, 2]) {
      const maker = fakeMaker([...replies]);

      const result = await maker.run(round);
      expect(result).toMatchObject({ ok: false, errorCode: "request_limit" });
      expect((result as { failureDetail?: string }).failureDetail).toContain("12 requests");
      expect(maker.requests).toHaveLength(12);
      expect(maker.events).toContainEqual(expect.objectContaining({
        event_type: "maker_round", payload: expect.objectContaining({ round, outcome: "request_limit" }),
      }));
    }
  });
});
