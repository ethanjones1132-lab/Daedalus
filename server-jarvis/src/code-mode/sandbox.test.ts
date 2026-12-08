import { expect, test } from "bun:test";
import { runSandboxedScript } from "./sandbox";

const deadline = (durationMs: number) => {
  const at = Date.now() + durationMs;
  return () => at;
};
const sleep = (durationMs: number) => new Promise((resolve) => setTimeout(resolve, durationMs));

test("a host call that awaits 5 seconds does not count against cpu_ms", async () => {
  const result = await runSandboxedScript(
    'return [host.call("slow"), host.call("next")];',
    async (method) => {
      await sleep(method === "slow" ? 5_000 : 150);
      return method;
    },
    { cpu_ms: 100, wall_deadline_at: deadline(10_000) },
  );

  expect(result).toEqual({ ok: true, value: ["slow", "next"] });
}, 15_000);

test("an infinite loop stops at cpu_ms", async () => {
  const result = await runSandboxedScript(
    "while (true) {}",
    async () => null,
    { cpu_ms: 30, wall_deadline_at: deadline(3_000) },
  );

  expect(result).toMatchObject({ ok: false, error: expect.stringMatching(/CPU.*cap.*30/i) });
});

test("the host stops an unresponsive worker at the CPU cap", async () => {
  const NativeWorker = globalThis.Worker;
  globalThis.Worker = class extends NativeWorker {
    override postMessage({ port }: { port: MessagePort }): void {
      port.close();
      // Announce startup, then simulate a native stall with no interrupt or result.
      queueMicrotask(() => this.dispatchEvent(new MessageEvent("message", { data: { kind: "started" } })));
    }
  };
  try {
    const result = await runSandboxedScript("0", async () => null, {
      cpu_ms: 40,
      wall_deadline_at: deadline(1_000),
    });
    expect(result).toMatchObject({ ok: false, error: expect.stringMatching(/CPU.*cap.*40/i) });
  } finally {
    globalThis.Worker = NativeWorker;
  }
});

test("a deadline that fails while arming leaves no poll running", async () => {
  const nativeSetInterval = globalThis.setInterval;
  const intervals: ReturnType<typeof setInterval>[] = [];
  globalThis.setInterval = ((...args: Parameters<typeof setInterval>) => {
    const timer = nativeSetInterval(...args);
    intervals.push(timer);
    return timer;
  }) as typeof setInterval;
  let deadlineReads = 0;
  try {
    const result = await runSandboxedScript("0", async () => null, {
      wall_deadline_at: () => ++deadlineReads === 1 ? Date.now() + 1_000 : NaN,
    });
    expect(result).toEqual({ ok: false, error: "Wall deadline must be finite" });
    expect(intervals).toHaveLength(0);
  } finally {
    globalThis.setInterval = nativeSetInterval;
    intervals.forEach((timer) => clearInterval(timer));
  }
});

test("a non-JSON host result is reported to the script", async () => {
  const result = await runSandboxedScript('host.call("nonJSON")', async () => 1n, {
    wall_deadline_at: deadline(3_000),
  });
  expect(result).toMatchObject({ ok: false, error: expect.stringMatching(/BigInt/i) });
});

test("the wall deadline stops a script waiting on a host call", async () => {
  let dispatched = false;
  const result = await runSandboxedScript(
    'return host.call("never");',
    () => {
      dispatched = true;
      return new Promise(() => {});
    },
    { cpu_ms: 1_000, wall_deadline_at: deadline(400) },
  );

  expect(dispatched).toBe(true);
  expect(result).toMatchObject({ ok: false, error: expect.stringMatching(/wall.*deadline/i) });
});

test("moving wall_deadline_at during a host call extends the run", async () => {
  let wallDeadlineAt = Date.now() + 500;
  const result = await runSandboxedScript(
    'return host.call("approval");',
    async () => {
      await sleep(100);
      wallDeadlineAt = Date.now() + 1_000;
      await sleep(500);
      return "approved";
    },
    { cpu_ms: 100, wall_deadline_at: () => wallDeadlineAt },
  );

  expect(result).toEqual({ ok: true, value: "approved" });
});

test("prelude runs before user code in the same QuickJS context", async () => {
  const result = await runSandboxedScript(
    'return ws.read("notes.txt");',
    async (method, args) => `${method}:${args[0]}`,
    {
      wall_deadline_at: deadline(3_000),
      prelude: 'globalThis.ws = Object.freeze({ read: (path) => host.call("read", path) });',
    },
  );

  expect(result).toEqual({ ok: true, value: "read:notes.txt" });
});

test("scripts still reject promise results", async () => {
  const result = await runSandboxedScript(
    "Promise.resolve(1)",
    async () => null,
    { wall_deadline_at: deadline(3_000) },
  );

  expect(result).toEqual({ ok: false, error: "Harness scripts must return a synchronous value" });
});
