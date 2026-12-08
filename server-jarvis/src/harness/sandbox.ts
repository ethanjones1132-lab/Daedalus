import { runSandboxedScript, WORKER_STARTUP_MS, type ScriptResult } from "../code-mode/sandbox";
import type { HarnessScriptApi } from "./script-api";

const DEFAULT_CPU_MS = 2_000;
const ADAPTER_WALL_GRACE_MS = 250;

export type { ScriptResult };

function requireString(value: unknown, name: string): string {
  if (typeof value !== "string") throw new Error(`${name} must be a string`);
  return value;
}

function callApi(api: HarnessScriptApi, method: string, args: unknown[]): unknown {
  switch (method) {
    case "list": return api.list();
    case "describe": return api.describe(requireString(args[0], "harness id"));
    case "state": return api.state();
    case "attach":
    case "switch": return api[method](requireString(args[0], "harness id"), args[1], requireString(args[2], "reason"));
    case "spawn": return api.spawn(args[0] as Parameters<HarnessScriptApi["spawn"]>[0]);
    case "request": return api.request(args[0] as Parameters<HarnessScriptApi["request"]>[0]);
    default: throw new Error("Unknown harness API method");
  }
}

const harnessPrelude = `Object.defineProperty(globalThis, "harness", {
  value: Object.freeze({
    list: (...args) => host.call("list", ...args),
    describe: (...args) => host.call("describe", ...args),
    state: (...args) => host.call("state", ...args),
    attach: (...args) => host.call("attach", ...args),
    switch: (...args) => host.call("switch", ...args),
    spawn: (...args) => host.call("spawn", ...args),
    request: (...args) => host.call("request", ...args),
  }),
  writable: false,
  configurable: false,
});`;

export async function runScript(
  code: string,
  api: HarnessScriptApi,
  caps?: { cpu_ms?: number; mem_mb?: number },
): Promise<ScriptResult> {
  const cpuMs = caps?.cpu_ms ?? DEFAULT_CPU_MS;
  const memoryMb = caps?.mem_mb ?? 64;
  let wallDeadlineAt = Date.now() + WORKER_STARTUP_MS;
  const result = await runSandboxedScript(code, async (method, args) => callApi(api, method, args), {
    cpu_ms: caps?.cpu_ms,
    mem_mb: caps?.mem_mb,
    wall_deadline_at: () => wallDeadlineAt,
    prelude: harnessPrelude,
  }, () => { wallDeadlineAt = Date.now() + cpuMs + ADAPTER_WALL_GRACE_MS; });
  if (!result.ok && /wall deadline/i.test(result.error ?? "")) {
    return { ok: false, error: `Harness script hit the CPU time cap (${cpuMs} ms) or stalled at the memory cap (${memoryMb} MB)` };
  }
  return result;
}
