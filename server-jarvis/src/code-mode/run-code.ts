import type { OutlineEntry } from "../harness/file-outline";
import type { ToolDefinition } from "../tool-types";
import type { HelperLibrary } from "./helper-types";
import { runSandboxedScript, SandboxHostStop, validateScript } from "./sandbox";
import { buildWsPrelude, CODE_MODE_TOOLS, describeWsMethods, hasMutatingWsMethod, type ToolInvoker } from "./ws-api";

export type { ToolInvoker } from "./ws-api";

const DEFAULT_OUTPUT_MAX_CHARS = 6_000;
const DEFAULT_WALL_MS = 600_000;
const ERROR_MAX_CHARS = 1_000;
const ERROR_PREFIX_CHARS = 200;
const PATH_MAX_CHARS = 200;
const TRUNCATED = "[run_code output truncated]";
const ELLIPSIS = "…";

export interface RunCodeOptions {
  invoke: ToolInvoker;
  available: ReadonlySet<string>;
  outline?: (path: string) => OutlineEntry[];
  helpers?: HelperLibrary;
  wallDeadlineAt?: () => number;
  outputMaxChars?: number;
}

interface RunCodeCall {
  tool: string;
  ok: boolean;
  path?: string;
}

export interface RunCodeResult {
  ok: boolean;
  value?: unknown;
  error?: string;
  calls: Array<RunCodeCall | { omitted: number }>;
  stopped_at?: number;
}

function fitJsonString(text: string, maxChars: number, marker = ""): string | undefined {
  if (maxChars < 2) return undefined;
  const suffix = marker.slice(0, maxChars - 2);
  let remaining = maxChars - 2 - suffix.length;
  let end = 0;
  for (const character of text) {
    const chars = JSON.stringify(character).length - 2;
    if (chars > remaining) break;
    remaining -= chars;
    end += character.length;
  }
  return text.slice(0, end) + suffix;
}

function clipError(error: string, maxChars: number): string {
  return error.length <= maxChars ? error : error.slice(0, maxChars - 1) + ELLIPSIS;
}

function fitError(error: string, maxChars: number): string | undefined {
  if (JSON.stringify(error).length <= maxChars) return error;
  if (maxChars >= 3) return fitJsonString(error, maxChars, ELLIPSIS);
}

function serializeMarker(maxChars: number): string {
  const marker = fitJsonString("", maxChars, TRUNCATED);
  return marker === undefined ? TRUNCATED.slice(0, maxChars) : JSON.stringify(marker);
}

function serializeCompactFailure(error: string | undefined, stoppedAt: number | undefined, maxChars: number): string {
  // A tiny budget may not fit the normal envelope alongside the failure details.
  const index = { stopped_at: stoppedAt };
  const indexJson = JSON.stringify(index);
  const errorFieldChars = stoppedAt === undefined ? '"error":'.length : ',"error":'.length;
  const preview = error === undefined ? undefined : fitError(error, maxChars - indexJson.length - errorFieldChars);
  if (preview !== undefined) return JSON.stringify({ ...index, error: preview });
  if (stoppedAt !== undefined && indexJson.length <= maxChars) return indexJson;
  const message = error === undefined ? undefined : fitError(error, maxChars);
  return message === undefined ? serializeMarker(maxChars) : JSON.stringify(message);
}

function summarizeCalls(calls: RunCodeCall[], maxChars: number): RunCodeResult["calls"] {
  let charsWithTrailingComma = 2;
  for (const call of calls) {
    charsWithTrailingComma += JSON.stringify(call).length + 1;
    if (charsWithTrailingComma > maxChars + 1) break;
  }
  if (charsWithTrailingComma <= maxChars + 1) return calls;
  if (JSON.stringify([{ omitted: calls.length }]).length > maxChars) return [];

  let head = 0;
  let tail = calls.length;
  let retainedChars = 2;
  // Alternate ends so both the initial calls and the most recent effects are visible.
  while (head + 1 < tail) {
    let advanced = false;
    for (const fromHead of [true, false]) {
      const omitted = tail - head - 1;
      if (omitted === 0) break;
      const call = calls[fromHead ? head : tail - 1]!;
      const chars = JSON.stringify(call).length + 1;
      if (retainedChars + chars + JSON.stringify({ omitted }).length > maxChars) continue;
      if (fromHead) head++;
      else tail--;
      retainedChars += chars;
      advanced = true;
    }
    if (!advanced) break;
  }
  return [...calls.slice(0, head), { omitted: tail - head }, ...calls.slice(tail)];
}

function serializeResult(result: RunCodeResult & { calls: RunCodeCall[] }, maxChars: number): string {
  const report: RunCodeResult = { ok: result.ok, calls: [], stopped_at: result.stopped_at };
  const remaining = () => maxChars - JSON.stringify(report).length;
  if (result.error !== undefined) {
    const error = clipError(result.error, ERROR_MAX_CHARS);
    const errorChars = remaining() - ',"error":'.length;
    const minimumError = error.length <= ERROR_PREFIX_CHARS ? error : error.slice(0, ERROR_PREFIX_CHARS) + ELLIPSIS;
    // Leave room for a log omission marker only if the error keeps its required prefix.
    const minimumChars = Math.min(errorChars, JSON.stringify(minimumError).length);
    const callMarkerChars = result.calls.length ? JSON.stringify({ omitted: result.calls.length }).length : 0;
    const preview = fitError(error, Math.max(minimumChars, errorChars - callMarkerChars));
    if (preview === undefined) return serializeCompactFailure(error, report.stopped_at, maxChars);
    report.error = preview;
  }
  if (remaining() < 0) return serializeCompactFailure(undefined, report.stopped_at, maxChars);

  const valueJson = JSON.stringify(result.value);
  if (valueJson !== undefined) {
    const valueShare = Math.max(Math.floor(maxChars * 0.4), 200);
    const valueChars = Math.min(valueShare, remaining() - ',"value":'.length);
    if (valueJson.length <= valueChars) report.value = result.value;
    else if (valueChars >= 3) report.value = fitJsonString(valueJson, valueChars, TRUNCATED);
    else return serializeMarker(maxChars);
  }
  report.calls = summarizeCalls(result.calls, remaining() + 2);
  return JSON.stringify(report);
}

function isArgumentObject(value: unknown): value is Record<string, unknown> {
  return value !== null && typeof value === "object" && !Array.isArray(value);
}

export function createRunCodeTool(options: RunCodeOptions): {
  definition: ToolDefinition;
  execute(args: Record<string, unknown>): Promise<{ ok: boolean; output: string }>;
} {
  const available = new Set(CODE_MODE_TOOLS.filter((tool) => options.available.has(tool)));
  const defaultDeadlineAt = Date.now() + DEFAULT_WALL_MS;
  const wallDeadlineAt = options.wallDeadlineAt ?? (() => defaultDeadlineAt);
  const outline = options.outline;
  if (outline) available.add("outline");
  const mutating = hasMutatingWsMethod(available);
  const requestedMaxChars = options.outputMaxChars ?? DEFAULT_OUTPUT_MAX_CHARS;
  const maxChars = Number.isFinite(requestedMaxChars) ? Math.max(0, Math.floor(requestedMaxChars)) : DEFAULT_OUTPUT_MAX_CHARS;
  const definition: ToolDefinition = {
    type: "function",
    function: {
      name: "run_code",
      description: [
        "Run a sandboxed JavaScript/TypeScript script. Return the value you need. Available methods:",
        ...describeWsMethods(available),
        ...(options.helpers ? ["ws.define(name, source, doc)"] : []),
      ].join("\n"),
      parameters: {
        type: "object",
        properties: { code: { type: "string", description: "Script to run in the sandbox" } },
        required: ["code"],
      },
    },
    // The invoker enforces the permission policy on each underlying tool call.
    requires_approval: false,
    dangerous: false,
    capability: { class: mutating ? "write" : "read", evidence: "none", read_only_profile: !mutating },
  };

  return {
    definition,
    async execute({ code }) {
      const calls: RunCodeCall[] = [];
      if (typeof code !== "string") {
        return { ok: false, output: serializeResult({ ok: false, error: "code must be a string", calls }, maxChars) };
      }

      const helperSummaries = options.helpers?.list() ?? [];
      const helperFailureToken = options.helpers ? crypto.randomUUID() : undefined;
      const helperSources = options.helpers
        ? new Map(helperSummaries
          .filter((helper) => !helper.quarantined)
          .flatMap((helper) => {
            const source = options.helpers!.source(helper.name);
            return source === undefined ? [] : [[helper.name, source] as const];
          }))
        : undefined;
      const result = await runSandboxedScript(code, async (tool, [args, ...extra]) => {
        const path = isArgumentObject(args) && typeof args.path === "string" ? args.path : undefined;
        const record: RunCodeCall = { tool, ok: false };
        if (path !== undefined) record.path = path.slice(0, PATH_MAX_CHARS);
        const index = calls.push(record);
        const fail = (output: string) => ({ ok: false, message: clipError(`${tool}: ${output}`, ERROR_MAX_CHARS), index });

        const helperMethod = tool === "define" || tool === "helper_failure";
        if (!available.has(tool) && !(options.helpers && helperMethod)) return fail("tool is unavailable");
        if (!isArgumentObject(args) || extra.length > 0) return fail("expected one argument object");
        try {
          if (tool === "define" && options.helpers) {
            if (typeof args.name !== "string" || typeof args.source !== "string" || typeof args.doc !== "string") {
              return fail("expected name, source, and doc strings");
            }
            const compiled = await validateScript(`(${args.source})`);
            if (!compiled.ok) return fail(compiled.error ?? "helper source does not compile");
            const defined = options.helpers.define({ name: args.name, source: args.source, doc: args.doc });
            if (!defined.ok) return fail(defined.error);
            record.ok = true;
            return { ok: true, value: defined };
          }
          if (tool === "helper_failure" && options.helpers) {
            if (typeof args.name !== "string" || args.token !== helperFailureToken) {
              return fail("invalid helper failure notification");
            }
            options.helpers.recordFailure(args.name);
            record.ok = true;
            return { ok: true, value: null };
          }
          if (tool === "outline" && outline) {
            if (path === undefined) return fail("expected a path");
            const value = outline(path);
            record.ok = true;
            return { ok: true, value };
          }
          const { ok, output, abortScript } = await options.invoke(tool, args);
          record.ok = ok;
          if (ok) return { ok: true, value: output };
          const failure = fail(output);
          return abortScript ? new SandboxHostStop(`WsError: ${failure.message}`, index) : failure;
        } catch (error) {
          return fail(error instanceof Error ? error.message : String(error));
        }
      }, {
        wall_deadline_at: wallDeadlineAt,
        prelude: buildWsPrelude(available, helperSummaries, helperSources, helperFailureToken),
        tag_guest_errors: true,
      });

      const { ok, value, error, error_tag: stopped_at } = result;
      return { ok, output: serializeResult({ ok, calls, value, error, stopped_at }, maxChars) };
    },
  };
}
