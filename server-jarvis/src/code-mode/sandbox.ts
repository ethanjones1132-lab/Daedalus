import { MessageChannel, type MessagePort } from "node:worker_threads";

const DEFAULT_CPU_MS = 2_000;
const DEFAULT_MEMORY_MB = 64;
const BYTES_PER_MB = 1024 * 1024;
export const WORKER_STARTUP_MS = 10_000;
const BUDGET_POLL_MS = 10;
const WALL_WAIT_SETTLE_MS = 25;
const INTERRUPT_SETTLE_MS = 25;
const MAX_TIMER_MS = 2_147_483_647;

export type HostDispatch = (method: string, args: unknown[]) => Promise<unknown>;
export interface ScriptCaps {
  cpu_ms?: number;
  mem_mb?: number;
  wall_deadline_at: () => number;
  prelude?: string;
  /** Treat the prelude's completion value as a function mapping guest errors to numeric tags. */
  tag_guest_errors?: boolean;
  /** Compile in QuickJS without executing the guest source or the prelude. */
  compile_only?: boolean;
  /** Sources for the code-mode prelude factory. These are worker data. */
  helpers?: Array<{ name: string; source: string }>;
}
export type ScriptResult = { ok: boolean; value?: unknown; error?: string; error_tag?: number; helperFailures?: number[] };

/** A trusted host dispatch can stop the VM even if guest code catches an error. */
export class SandboxHostStop {
  constructor(readonly error: string, readonly errorTag: number) {}
}

export type SandboxHostReply = string | { stop: ScriptResult };

export type SandboxJob = {
  code: string;
  prelude?: string;
  tagGuestErrors?: boolean;
  compileOnly?: boolean;
  helpers?: ScriptCaps["helpers"];
  helperState?: Int32Array;
  cpuMs: number;
  memoryMb: number;
  memoryBytes: number;
  port: MessagePort;
  signal: Int32Array;
  wallDeadline: SharedArrayBuffer;
};
export type SandboxMessage = { kind: "started" } | { kind: "call"; method: string; args: string } |
  { kind: "result"; result: ScriptResult & { budgetExceeded?: boolean } };

function errorMessage(error: unknown): string {
  return error instanceof Error ? error.message : String(error);
}

export async function runSandboxedScript(
  code: string,
  dispatch: HostDispatch,
  caps: ScriptCaps,
  onStarted?: () => void,
): Promise<ScriptResult> {
  const cpuMs = caps.cpu_ms ?? DEFAULT_CPU_MS;
  const memoryMb = caps.mem_mb ?? DEFAULT_MEMORY_MB;
  const memoryBytes = Math.floor(memoryMb * BYTES_PER_MB);
  if (!Number.isFinite(cpuMs) || cpuMs <= 0 || cpuMs > MAX_TIMER_MS - INTERRUPT_SETTLE_MS) {
    return { ok: false, error: "CPU cap must be positive and fit the watchdog timer" };
  }
  if (!Number.isSafeInteger(memoryBytes) || memoryBytes <= 0 || memoryBytes > 0xffff_ffff) {
    return { ok: false, error: "Memory cap must fit the QuickJS WASM byte limit" };
  }
  let initialWallDeadline: number;
  try { initialWallDeadline = caps.wall_deadline_at(); }
  catch { return { ok: false, error: "Wall deadline could not be read" }; }
  if (!Number.isFinite(initialWallDeadline)) return { ok: false, error: "Wall deadline must be finite" };
  if (initialWallDeadline <= Date.now()) return { ok: false, error: "Script exceeded the wall deadline" };

  // The WASM VM runs away from Bun's event loop so its interrupt handler can stop guest code.
  let worker: Worker;
  try { worker = new Worker(new URL("./sandbox-worker.ts", import.meta.url).href, { env: {}, smol: true }); }
  catch { return { ok: false, error: "Sandbox worker could not start" }; }
  const { port1, port2 } = new MessageChannel();
  const signal = new Int32Array(new SharedArrayBuffer(Int32Array.BYTES_PER_ELEMENT));
  const wallDeadline = new SharedArrayBuffer(Float64Array.BYTES_PER_ELEMENT);
  const wallDeadlineSlot = new Float64Array(wallDeadline);
  wallDeadlineSlot[0] = initialWallDeadline;
  // Slot zero identifies the running helper (one-based). The rest count throws.
  const helperState = caps.helpers && new Int32Array(new SharedArrayBuffer(
    (caps.helpers.length + 1) * Int32Array.BYTES_PER_ELEMENT,
  ));

  return new Promise((resolve) => {
    let currentWallDeadline = initialWallDeadline;
    let startedAt: number | undefined;
    let dispatchStartedAt: number | undefined;
    let dispatchTimeMs = 0;
    let stopped = false;
    let startupTimer: ReturnType<typeof setTimeout> | undefined;
    let wallTimer: ReturnType<typeof setTimeout> | undefined;
    let wallPoll: ReturnType<typeof setInterval> | undefined;
    let authorityStopped = false;

    const finish = (result: ScriptResult, budgetExceeded = false) => {
      if (stopped) return;
      stopped = true;
      if (startupTimer) clearTimeout(startupTimer);
      if (wallTimer) clearTimeout(wallTimer);
      if (wallPoll) clearInterval(wallPoll);
      port1.close();
      worker.terminate();
      if (helperState) {
        const active = budgetExceeded && !authorityStopped ? Atomics.load(helperState, 0) : 0;
        result.helperFailures = Array.from({ length: helperState.length - 1 }, (_, index) => {
          const slot = index + 1;
          return Atomics.load(helperState, slot) + Number(slot === active);
        });
      }
      resolve(result);
    };

    const armWallTimer = () => {
      if (wallTimer) clearTimeout(wallTimer);
      let deadline: number;
      try { deadline = caps.wall_deadline_at(); }
      catch { finish({ ok: false, error: "Wall deadline could not be read" }); return; }
      if (!Number.isFinite(deadline)) { finish({ ok: false, error: "Wall deadline must be finite" }); return; }
      currentWallDeadline = deadline;
      wallDeadlineSlot[0] = deadline;
      const killAt = deadline + WALL_WAIT_SETTLE_MS;
      const delay = Math.min(MAX_TIMER_MS, Math.max(0, killAt - Date.now()));
      wallTimer = setTimeout(() => {
        if (stopped) return;
        refreshWallDeadline();
        if (stopped) return;
        if (Date.now() >= currentWallDeadline + WALL_WAIT_SETTLE_MS) {
          finish({ ok: false, error: "Script exceeded the wall deadline" }, true);
        } else armWallTimer();
      }, delay);
    };

    const refreshWallDeadline = () => {
      if (stopped) return;
      let next: number;
      try { next = caps.wall_deadline_at(); }
      catch { finish({ ok: false, error: "Wall deadline could not be read" }); return; }
      if (!Number.isFinite(next)) { finish({ ok: false, error: "Wall deadline must be finite" }); return; }
      if (next !== currentWallDeadline) armWallTimer();
    };

    const pollBudgets = () => {
      refreshWallDeadline();
      if (stopped || startedAt === undefined) return;
      const now = performance.now();
      const pendingDispatchTime = dispatchStartedAt === undefined ? 0 : now - dispatchStartedAt;
      // The worker enforces the precise CPU budget. This also bounds native WASM stalls.
      if (now - startedAt - dispatchTimeMs - pendingDispatchTime > cpuMs + INTERRUPT_SETTLE_MS) {
        finish({ ok: false, error: `Harness script hit the CPU time cap (${cpuMs} ms) or stalled at the memory cap (${memoryMb} MB)` }, true);
      }
    };

    const answerCall = async (method: string, serializedArgs: string) => {
      if (stopped) return;
      refreshWallDeadline();
      if (stopped) return;
      if (Date.now() >= currentWallDeadline) {
        finish({ ok: false, error: "Script exceeded the wall deadline" }, true);
        return;
      }

      let reply: SandboxHostReply;
      try {
        const args: unknown = JSON.parse(serializedArgs);
        if (!Array.isArray(args)) throw new Error("Host call arguments must be an array");
        let value: unknown;
        dispatchStartedAt = performance.now();
        try { value = await dispatch(method, args); }
        finally {
          dispatchTimeMs += performance.now() - dispatchStartedAt;
          dispatchStartedAt = undefined;
        }
        if (stopped) return;
        if (value instanceof SandboxHostStop) {
          authorityStopped = true;
          reply = { stop: { ok: false, error: value.error, error_tag: value.errorTag } };
        } else {
          reply = JSON.stringify({ ok: true, value });
        }
      } catch (error) {
        reply = JSON.stringify({ ok: false, error: errorMessage(error) });
      }
      if (stopped) return;
      refreshWallDeadline();
      if (stopped) return;
      if (Date.now() >= currentWallDeadline) {
        finish({ ok: false, error: "Script exceeded the wall deadline" }, true);
        return;
      }
      port1.postMessage(reply);
      Atomics.store(signal, 0, 1);
      Atomics.notify(signal, 0);
    };

    worker.onerror = (event) => {
      event.preventDefault();
      finish({ ok: false, error: "Sandbox worker failed" });
    };
    worker.onmessage = ({ data }: MessageEvent<SandboxMessage>) => {
      if (stopped) return;
      switch (data.kind) {
        case "started":
          startedAt = performance.now();
          if (startupTimer) clearTimeout(startupTimer);
          onStarted?.();
          refreshWallDeadline();
          break;
        case "call":
          void answerCall(data.method, data.args);
          break;
        case "result": {
          const { budgetExceeded, ...result } = data.result;
          finish(result, budgetExceeded);
          break;
        }
      }
    };

    startupTimer = setTimeout(() => finish({ ok: false, error: "Sandbox worker startup timed out" }), WORKER_STARTUP_MS);
    armWallTimer();
    if (stopped) {
      port2.close();
      return;
    }
    wallPoll = setInterval(pollBudgets, BUDGET_POLL_MS);
    const job: SandboxJob = {
      code, prelude: caps.prelude, tagGuestErrors: caps.tag_guest_errors, compileOnly: caps.compile_only,
      helpers: caps.helpers, helperState,
      cpuMs, memoryMb, memoryBytes, port: port2, signal, wallDeadline,
    };
    try { worker.postMessage(job, [port2]); }
    catch {
      port2.close();
      finish({ ok: false, error: "Sandbox worker could not receive the script" });
    }
  });
}

/** Validate source with the sandbox's QuickJS compiler without executing it. */
export function validateScript(source: string, wallDeadlineAt?: () => number): Promise<ScriptResult> {
  const compileDeadline = Date.now() + WORKER_STARTUP_MS + 2_000;
  return runSandboxedScript(source, async () => undefined, {
    wall_deadline_at: () => Math.min(compileDeadline, wallDeadlineAt?.() ?? Infinity),
    compile_only: true,
  });
}
