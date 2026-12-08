import { resolve } from "node:path";
import { receiveMessageOnPort } from "node:worker_threads";
import { EvalFlags, JSException, QuickJS, type JSValueHandle } from "quickjs-wasi";
// The file import resolves to the package asset in source runs and ./quickjs.wasm in the bundle.
import quickjsWasmPath from "quickjs-wasi/quickjs.wasm" with { type: "file" };
import type { SandboxHostReply, SandboxJob, SandboxMessage, ScriptResult } from "./sandbox";

declare const self: Worker;

const SCRIPT_NAME = "code-mode-script.js";
const WALL_WAIT_SLICE_MS = 10;
const transpiler = new Bun.Transpiler({ loader: "ts", define: { require: "undefined" } });
const bindHost = `(call => {
  const stringify = JSON.stringify;
  const parse = JSON.parse;
  const GuestError = Error;
  const endpoint = (method, ...args) => {
    const result = parse(call(method, stringify(args)));
    if (!result.ok) throw new GuestError(result.error);
    return result.value;
  };
  Object.defineProperty(globalThis, "host", { value: Object.freeze({ call: endpoint }) });
  return stringify;
})`;

function send(message: SandboxMessage): void { self.postMessage(message); }

function prepareSource(vm: QuickJS, source: string): string {
  // Compile without evaluation first, so a top-level return can be wrapped without running any code twice.
  try { using compiled = vm.evalCode(source, SCRIPT_NAME, EvalFlags.STRICT | EvalFlags.COMPILE_ONLY); }
  catch (error) {
    if (!(error instanceof JSException) || error.name !== "SyntaxError" || error.message !== "return not in a function") throw error;
    error.dispose();
    source = `(function () {\n${source}\n})();`;
    using compiled = vm.evalCode(source, SCRIPT_NAME, EvalFlags.STRICT | EvalFlags.COMPILE_ONLY);
  }
  return source;
}

function evaluate(vm: QuickJS, code: string): JSValueHandle {
  let source: string;
  // Preserve JavaScript's completion value and globals. Bun's TypeScript transform may fold expressions.
  try { source = prepareSource(vm, code); }
  catch (error) {
    if (!(error instanceof JSException) || error.name !== "SyntaxError") throw error;
    error.dispose();
    source = prepareSource(vm, transpiler.transformSync(code));
  }
  return vm.evalCode(source, SCRIPT_NAME, EvalFlags.STRICT);
}

function preparePrelude(
  vm: QuickJS,
  prelude: string | undefined,
  tagGuestErrors: boolean | undefined,
  helperBindings?: { data: string; track: JSValueHandle },
): JSValueHandle | undefined {
  if (!prelude) return;
  let prepared = evaluate(vm, prelude);
  if (helperBindings) {
    using factory = prepared;
    using data = vm.newString(helperBindings.data);
    prepared = vm.callFunction(factory, vm.undefined, data, helperBindings.track);
  }
  if (tagGuestErrors && prepared.isFunction) return prepared;
  prepared.dispose();
}

async function run({
  code, prelude, tagGuestErrors, compileOnly, helpers, helperState, cpuMs, memoryMb, memoryBytes, port, signal, wallDeadline,
}: SandboxJob): Promise<ScriptResult & { budgetExceeded?: boolean }> {
  const wallDeadlineSlot = new Float64Array(wallDeadline);
  let cpuUsedMs = 0;
  let cpuSegmentStartedAt = 0;
  let cpuRunning = false;
  const cpuTime = () => cpuUsedMs + (cpuRunning ? performance.now() - cpuSegmentStartedAt : 0);
  let hostStop: ScriptResult | undefined;
  const timeExceeded = () => cpuTime() >= cpuMs || Date.now() >= wallDeadlineSlot[0];
  const shouldInterrupt = () => hostStop !== undefined || timeExceeded();
  const pauseCpu = () => {
    if (!cpuRunning) return;
    cpuUsedMs += performance.now() - cpuSegmentStartedAt;
    cpuRunning = false;
  };
  const resumeCpu = () => {
    if (cpuRunning) return;
    cpuSegmentStartedAt = performance.now();
    cpuRunning = true;
  };
  const cpuError = `Harness script exceeded the CPU time cap (${cpuMs} ms)`;
  const wallError = "Harness script exceeded the wall deadline";
  const budgetFailure = (error: string) => ({ ok: false, error, budgetExceeded: true });
  const failure = (error: unknown, tag?: number): ScriptResult & { budgetExceeded?: boolean } => {
    if (Date.now() >= wallDeadlineSlot[0]) return budgetFailure(wallError);
    if (cpuTime() >= cpuMs) return budgetFailure(cpuError);
    const why = error instanceof Error ? error.message : String(error);
    if (tag !== undefined) return { ok: false, error: why, error_tag: tag };
    return { ok: false, error: /out of memory|wasm_malloc failed/i.test(why) ?
      `Harness script exceeded the memory cap (${memoryMb} MB)` : why };
  };

  try {
    using vm = await QuickJS.create({
      wasm: await Bun.file(resolve(import.meta.dir, quickjsWasmPath)).arrayBuffer(),
      memoryLimit: memoryBytes,
      interruptHandler: shouldInterrupt,
      timezoneOffset: 0,
      // WASI has no preopened files or module loader. Suppress its diagnostic output too.
      wasi: () => ({ fd_write: () => 8 }),
    });

    if (compileOnly) {
      send({ kind: "started" });
      resumeCpu();
      try {
        using compiled = vm.evalCode(code, SCRIPT_NAME, EvalFlags.STRICT | EvalFlags.COMPILE_ONLY);
        if (timeExceeded()) return failure(new Error("QuickJS compile exceeded its execution cap"));
        return { ok: true };
      } catch (error) {
        return failure(error);
      }
    }

    let reply: JSValueHandle | undefined;
    try {
      using bridge = vm.newFunction("hostCall", (method, args) => {
        // QuickJS retains its own copy of the previous return value after the host call.
        reply?.dispose();
        reply = undefined;
        let response: string | undefined;
        if (method?.isString && args?.isString && !shouldInterrupt()) {
          pauseCpu();
          try {
            Atomics.store(signal, 0, 0);
            send({ kind: "call", method: method.toString(), args: args.toString() });
            while (true) {
              const available = receiveMessageOnPort(port)?.message as SandboxHostReply | undefined;
              if (available !== undefined) {
                if (typeof available === "string") response = available;
                else {
                  hostStop = available.stop;
                  response = JSON.stringify({ ok: false, error: hostStop.error });
                }
                break;
              }
              const deadline = wallDeadlineSlot[0];
              const remainingMs = deadline - Date.now();
              if (remainingMs <= 0) break;
              Atomics.wait(signal, 0, 0, Math.min(remainingMs, WALL_WAIT_SLICE_MS));
            }
            if (typeof response !== "string") {
              const error = Date.now() >= wallDeadlineSlot[0] ? wallError : cpuTime() >= cpuMs ? cpuError : "Host call failed";
              response = JSON.stringify({ ok: false, error });
            }
            reply = vm.newString(response);
          } finally { resumeCpu(); }
        } else {
          const error = hostStop?.error ?? (timeExceeded()
            ? (Date.now() >= wallDeadlineSlot[0] ? wallError : cpuError) : "Host call failed");
          reply = vm.newString(JSON.stringify({ ok: false, error }));
        }
        return reply;
      });
      using bind = vm.evalCode(bindHost, "code-mode-host-bindings.js");
      using stringify = vm.callFunction(bind, vm.undefined, bridge);
      const activeHelpers: number[] = [];
      using trackHelper = helperState ? vm.newFunction("trackHelper", (phase, index) => {
        if (!phase?.isString || !index?.isNumber || shouldInterrupt()) return vm.undefined;
        const slot = index.toNumber() + 1;
        const action = phase.toString();
        if (action === "enter") {
          activeHelpers.push(slot);
        } else {
          if (action === "throw") Atomics.add(helperState, slot, 1);
          activeHelpers.pop();
        }
        Atomics.store(helperState, 0, activeHelpers.at(-1) ?? 0);
        return vm.undefined;
      }) : undefined;

      send({ kind: "started" });
      resumeCpu();
      using tagError = preparePrelude(vm, prelude, tagGuestErrors,
        trackHelper ? { data: JSON.stringify(helpers), track: trackHelper } : undefined);
      try {
        using result = evaluate(vm, code);
        if (hostStop) return hostStop;
        if (result.isPromise) return { ok: false, error: "Harness scripts must return a synchronous value" };
        using json = vm.callFunction(stringify, vm.undefined, result);
        if (Date.now() >= wallDeadlineSlot[0]) return budgetFailure(wallError);
        if (cpuTime() >= cpuMs) return budgetFailure(cpuError);
        return json.isUndefined ? { ok: true } : { ok: true, value: JSON.parse(json.toString()) };
      } catch (error) {
        if (hostStop) return hostStop;
        if (tagError && error instanceof JSException && !timeExceeded()) {
          try {
            using tag = vm.callFunction(tagError, vm.undefined, error.handle);
            if (tag.isNumber) return failure(error, tag.toNumber());
          } catch { /* A failing tag function must preserve the original script error. */ }
        }
        throw error;
      }
    } finally { reply?.dispose(); }
  } catch (error) {
    return failure(error);
  }
}

self.onmessage = async ({ data }: MessageEvent<SandboxJob>) => {
  const result = await run(data);
  // Close first so the parent's terminate() cannot interrupt port cleanup and keep Bun tests alive.
  // send uses self.postMessage, so it can still deliver the result after this port closes.
  data.port.close();
  send({ kind: "result", result });
};
