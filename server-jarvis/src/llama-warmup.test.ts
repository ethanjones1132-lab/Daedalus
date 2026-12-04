import { afterEach, describe, expect, test } from "bun:test";
import { LLAMA_WARMUP_BUDGET_MS, requestLlamaCppWhileWarming } from "./llama-warmup";

const servers: ReturnType<typeof Bun.serve>[] = [];
afterEach(() => { for (const server of servers.splice(0)) server.stop(true); });

describe("llama.cpp model warm-up requests", () => {
  test("retries a Loading model 503 from a random-port fake server, then returns the normal response", async () => {
    let calls = 0;
    const server = Bun.serve({
      port: 0,
      fetch() {
        calls++;
        return calls === 1
          ? new Response("Loading model", { status: 503 })
          : Response.json({ choices: [{ message: { content: "ready" } }] });
      },
    });
    servers.push(server);
    const controller = new AbortController();
    const waiting: string[] = [];
    const response = await requestLlamaCppWhileWarming(
      () => fetch(`http://127.0.0.1:${server.port}/v1/chat/completions`, { method: "POST", body: "{}" }),
      { signal: controller.signal, onWarming: () => waiting.push("warming") },
    );
    expect(response.status).toBe(200);
    expect(await response.json()).toEqual({ choices: [{ message: { content: "ready" } }] });
    expect(calls).toBe(2);
    expect(waiting).toEqual(["warming"]);
  });

  test("retries a refused connection while a random-port fake server respawns", async () => {
    const first = Bun.serve({ port: 0, fetch: () => new Response("Loading model", { status: 503 }) });
    const port = first.port;
    first.stop(true);
    const later: ReturnType<typeof Bun.serve>[] = [];
    const responsePromise = requestLlamaCppWhileWarming(
      () => fetch(`http://127.0.0.1:${port}/v1/chat/completions`, { method: "POST", body: "{}" }),
      { signal: new AbortController().signal, budgetMs: 2_000 },
    );
    setTimeout(() => {
      later.push(Bun.serve({ port, fetch: () => Response.json({ ready: true }) }));
    }, 50);
    const response = await responsePromise;
    servers.push(...later);
    expect(await response.json()).toEqual({ ready: true });
  });

  test("keeps non-loading 503 responses unchanged and does not retry them", async () => {
    let calls = 0;
    const response = await requestLlamaCppWhileWarming(
      async () => { calls++; return new Response("maintenance", { status: 503 }); },
      { signal: new AbortController().signal },
    );
    expect(response.status).toBe(503);
    expect(await response.text()).toBe("maintenance");
    expect(calls).toBe(1);
  });

  test("respects cancellation while waiting and reports a plain bounded-timeout error", async () => {
    let started!: () => void;
    const firstAttempt = new Promise<void>((resolve) => { started = resolve; });
    const controller = new AbortController();
    const waiting = requestLlamaCppWhileWarming(async () => {
      started();
      return new Response("Loading model", { status: 503 });
    }, { signal: controller.signal, budgetMs: 25 });
    await firstAttempt;
    controller.abort("user stop");
    await expect(waiting).rejects.toBe("user stop");

    await expect(requestLlamaCppWhileWarming(
      async () => new Response("Loading model", { status: 503 }),
      { signal: new AbortController().signal, budgetMs: 1 },
    )).rejects.toMatchObject({ name: "LlamaWarmupError", message: expect.stringContaining("Check that llama.cpp is running") });
    expect(LLAMA_WARMUP_BUDGET_MS).toBeGreaterThanOrEqual(150_000);
  });
});
