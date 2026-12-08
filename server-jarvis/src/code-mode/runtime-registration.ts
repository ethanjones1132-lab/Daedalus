import { codeModeEnabled } from "../config";
import { BUILTIN_MODES } from "../orchestration/modes";
import { toolResultModelText, ToolExecutionError, type ExecutionContext, type ToolRuntime } from "../tool-runtime";
import { createRunCodeTool } from "./run-code";
import { CODE_MODE_TOOLS } from "./ws-api";

/** Register one chat loop's run_code wrapper around that runtime's guarded tools. */
export function registerChatRunCode(
  runtime: ToolRuntime,
  ctx: ExecutionContext,
  wallDeadlineAt: () => number = () => Number.MAX_SAFE_INTEGER,
): void {
  if (ctx.surface !== "chat" || !codeModeEnabled(ctx.config)) return;

  const registered = new Set(runtime.listTools().map(({ function: fn }) => fn.name));
  const executorTools = new Set(BUILTIN_MODES.executor.tools_filter);
  const available = new Set(CODE_MODE_TOOLS.filter((name) => registered.has(name) && executorTools.has(name)));
  const tool = createRunCodeTool({
    available,
    wallDeadlineAt,
    invoke: async (name, args) => {
      const result = await runtime.execute({ id: crypto.randomUUID(), name, arguments: args }, ctx);
      return { ok: !result.is_error, output: toolResultModelText(result) };
    },
  });

  runtime.register(tool.definition, async (args) => {
    const result = await tool.execute(args);
    if (!result.ok) throw new ToolExecutionError("execution_error", result.output, result.output);
    return result.output;
  });
}
