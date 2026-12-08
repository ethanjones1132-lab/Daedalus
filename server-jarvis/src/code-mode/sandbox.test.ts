import { expect, test } from "bun:test";
import { runSandboxedScript } from "./sandbox";

const deadline = (durationMs: number) => {
  const at = Date.now() + durationMs;
  return () => at;
};
const sleep = (durationMs: number) => new Promise((resolve) => setTimeout(resolve, durationMs));

test("a host call that awaits 5 seconds does not count against cpu_ms", async () => {
  const result = await runSandboxedScript(
    'return host.call("slow");',
    async (method) => {
      await sleep(5_000);
      return method;
    },
    { cpu_ms: 100, wall_deadline_at: deadline(10_000) },
  );

  expect(result).toEqual({ ok: true, value: "slow" });
}, 15_000);

test("an infinite loop stops at cpu_ms", async () => {
  const result = await runSandboxedScript(
    "while (true) {}",
    async () => null,
    { cpu_ms: 30, wall_deadline_at: deadline(3_000) },
  );

  expect(result).toMatchObject({ ok: false, error: expect.stringMatching(/CPU.*cap.*30/i) });
});

test("the wall deadline stops a script waiting on a host call", async () => {
  const result = await runSandboxedScript(
    'return host.call("never");',
    () => new Promise(() => {}),
    { cpu_ms: 1_000, wall_deadline_at: deadline(100) },
  );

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
