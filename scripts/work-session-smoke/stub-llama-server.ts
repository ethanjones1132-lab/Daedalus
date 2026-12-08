const args = new Map<string, string>();
for (let index = 2; index < Bun.argv.length; index += 2) {
  const key = Bun.argv[index];
  const value = Bun.argv[index + 1];
  if (key?.startsWith("--") && value !== undefined) args.set(key, value);
}

const port = Number(args.get("--port") ?? 8080);
const durationMs = Math.max(0, Number(args.get("--duration-seconds") ?? 3900) * 1000);
const heartbeatMs = Math.max(250, Number(args.get("--heartbeat-ms") ?? 10_000));
const model = args.get("--model") ?? "work-session-smoke";
const responseText = args.get("--response") ?? "The configured long-running stream completed.";
const longRequests = Math.max(1, Math.floor(Number(args.get("--long-requests") ?? 1)));
let longRequestsLeft = longRequests;

if (!Number.isInteger(port) || port < 1 || port > 65_535 || !Number.isFinite(durationMs) || !Number.isFinite(heartbeatMs)) {
  throw new Error("Use valid --port, --duration-seconds, and --heartbeat-ms values.");
}

const encoder = new TextEncoder();
const json = (value: unknown) => JSON.stringify(value);
const completionFrame = (content: string, finishReason: string | null = null, usage?: object) =>
  `data: ${json({ id: "work-session-smoke", object: "chat.completion.chunk", created: Math.floor(Date.now() / 1000), model,
    choices: [{ index: 0, delta: content ? { content } : {}, finish_reason: finishReason }], ...(usage ? { usage } : {}) })}\n\n`;

const server = Bun.serve({
  hostname: "127.0.0.1",
  port,
  async fetch(request) {
    const url = new URL(request.url);
    if (request.method === "GET" && url.pathname.endsWith("/models")) {
      return Response.json({ data: [{ id: model, object: "model", owned_by: "work-session-smoke" }] });
    }
    if (request.method !== "POST" || !url.pathname.endsWith("/chat/completions")) {
      return Response.json({ error: "Use GET /v1/models or POST /v1/chat/completions." }, { status: 404 });
    }

    const body = await request.json().catch(() => ({})) as { response_format?: { json_schema?: { name?: string } }; stream?: boolean };
    const structured = typeof body.response_format?.json_schema?.name === "string";
    const longResponse = longRequestsLeft > 0;
    if (longResponse) longRequestsLeft -= 1;
    const delayMs = longResponse ? durationMs : 0;
    const startedAt = Date.now();
    if (longResponse) console.log(`Long streamed request started (${Math.round(delayMs / 1000)} seconds, structured=${structured}).`);

    if (body.stream !== true) {
      if (delayMs > 0) await new Promise((resolve) => setTimeout(resolve, delayMs));
      return Response.json({ model, choices: [{ message: { role: "assistant", content: responseText }, finish_reason: "stop" }] });
    }

    let timer: ReturnType<typeof setTimeout> | undefined;
    const stream = new ReadableStream<Uint8Array>({
      start(controller) {
        const tick = () => {
          if (Date.now() - startedAt >= delayMs) {
            const finalContent = structured ? '{"choice":"answer"}' : responseText;
            controller.enqueue(encoder.encode(completionFrame(finalContent)));
            controller.enqueue(encoder.encode(completionFrame("", "stop", { prompt_tokens: 1, completion_tokens: 1, total_tokens: 2 })));
            controller.enqueue(encoder.encode("data: [DONE]\n\n"));
            controller.close();
            return;
          }

          // The comment keeps upstream HTTP readers active; whitespace tokens
          // preserve structured JSON while still exercising streamed deltas.
          controller.enqueue(encoder.encode(`: heartbeat ${new Date().toISOString()}\n\n`));
          controller.enqueue(encoder.encode(completionFrame(structured ? " " : "Still streaming. ")));
          timer = setTimeout(tick, heartbeatMs);
        };
        tick();
      },
      cancel() {
        if (timer !== undefined) clearTimeout(timer);
      },
    });
    return new Response(stream, {
      headers: { "Content-Type": "text/event-stream", "Cache-Control": "no-cache", Connection: "keep-alive" },
    });
  },
});

console.log(`Work-session smoke llama stub listening at http://127.0.0.1:${server.port}/v1`);
console.log(`First ${longRequests} streamed request(s) run for ${Math.round(durationMs / 1000)} seconds with ${heartbeatMs} ms heartbeats.`);
console.log(`Model alias: ${model}`);
