import type { OutlineEntry } from "../harness/file-outline";
import type { ToolDefinition } from "../tool-types";
import type { HelperLibrary } from "./helper-types";
import { runSandboxedScript } from "./sandbox";
import { buildWsPrelude, CODE_MODE_TOOLS, describeWsMethods, hasMutatingWsMethod, type ToolInvoker } from "./ws-api";

export type { ToolInvoker } from "./ws-api";

const DEFAULT_OUTPUT_MAX_CHARS = 6_000;
const ERROR_MAX_CHARS = 1_000;
const TRUNCATED = "[run_code output truncated]";

export interface RunCodeOptions {
  invoke: ToolInvoker;
  available: ReadonlySet<string>;
  outline?: (path: string) => OutlineEntry[];
  helpers?: HelperLibrary;
  wallDeadlineAt: () => number;
  outputMaxChars?: number;
}

export interface RunCodeResult {
  ok: boolean;
  value?: unknown;
  error?: string;
  calls: Array<{ tool: string; ok: boolean; path?: string }>;
  stopped_at?: number;
}

function boundedValue(value: unknown, maxChars: number): unknown {
  const serialized = JSON.stringify(value);
  if (serialized === undefined || serialized.length <= maxChars) return value;

  // The preview is itself encoded as a JSON string in the result envelope.
  let low = 0;
  let high = Math.min(serialized.length, maxChars);
  while (low < high) {
    const mid = Math.ceil((low + high) / 2);
    if (JSON.stringify(serialized.slice(0, mid) + TRUNCATED).length <= maxChars) low = mid;
    else high = mid - 1;
  }
  return serialized.slice(0, low) + TRUNCATED;
}

function isArgumentObject(value: unknown): value is Record<string, unknown> {
  return value !== null && typeof value === "object" && !Array.isArray(value);
}

export function createRunCodeTool(options: RunCodeOptions): {
  definition: ToolDefinition;
  execute(args: Record<string, unknown>): Promise<{ ok: boolean; output: string }>;
} {
  const available = new Set(CODE_MODE_TOOLS.filter((tool) => options.available.has(tool)));
  const outline = options.outline;
  if (outline) available.add("outline");
  const mutating = hasMutatingWsMethod(available);
  const definition: ToolDefinition = {
    type: "function",
    function: {
      name: "run_code",
      description: [
        "Run a sandboxed JavaScript/TypeScript script. Return the value you need. Available methods:",
        ...describeWsMethods(available),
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
      const calls: RunCodeResult["calls"] = [];
      if (typeof code !== "string") {
        return { ok: false, output: JSON.stringify({ ok: false, error: "code must be a string", calls }) };
      }

      const result = await runSandboxedScript(code, async (tool, [args, ...extra]) => {
        const path = isArgumentObject(args) && typeof args.path === "string" ? args.path : undefined;
        const record: RunCodeResult["calls"][number] = { tool, ok: false };
        if (path !== undefined) record.path = path;
        const index = calls.push(record);
        const fail = (output: string) => ({ ok: false, message: `${tool}: ${output}`.slice(0, ERROR_MAX_CHARS), index });

        if (!available.has(tool)) return fail("tool is unavailable");
        if (!isArgumentObject(args) || extra.length > 0) return fail("expected one argument object");
        try {
          if (tool === "outline" && outline) {
            if (path === undefined) return fail("expected a path");
            const value = outline(path);
            record.ok = true;
            return { ok: true, value };
          }
          const { ok, output } = await options.invoke(tool, args);
          record.ok = ok;
          return ok ? { ok: true, value: output } : fail(output);
        } catch (error) {
          return fail(error instanceof Error ? error.message : String(error));
        }
      }, {
        wall_deadline_at: options.wallDeadlineAt,
        prelude: buildWsPrelude(available, options.helpers?.list() ?? []),
        tag_guest_errors: true,
      });

      const report: RunCodeResult = { ok: result.ok, calls };
      if (result.ok) {
        report.value = boundedValue(result.value, options.outputMaxChars ?? DEFAULT_OUTPUT_MAX_CHARS);
      } else {
        report.error = result.error;
        if (result.error_tag !== undefined) report.stopped_at = result.error_tag;
      }
      return { ok: report.ok, output: JSON.stringify(report) };
    },
  };
}
