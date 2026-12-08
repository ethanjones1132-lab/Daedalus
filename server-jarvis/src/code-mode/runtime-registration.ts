import { codeModeEnabled } from "../config";
import { toolResultModelText, ToolExecutionError, type ExecutionContext, type ToolRuntime } from "../tool-runtime";
import { openHelperLibrary } from "./helpers";
import { createRunCodeTool } from "./run-code";
import { CODE_MODE_TOOLS, isCodeModePolicyRefusal } from "./ws-api";

/** Register one chat loop's run_code wrapper around that runtime's guarded tools. */
export function registerChatRunCode(
  runtime: ToolRuntime,
  ctx: ExecutionContext,
  wallDeadlineAt?: () => number,
  helperDbPath?: string,
): void {
  if (ctx.surface !== "chat" || !codeModeEnabled(ctx.config)) return;

  const registered = new Set(runtime.listTools().map(({ function: fn }) => fn.name));
  const available = new Set(CODE_MODE_TOOLS.filter((name) => registered.has(name)));
  const helpers = ctx.workspace_path ? openHelperLibrary(ctx.workspace_path, helperDbPath) : undefined;
  const tool = createRunCodeTool({
    available,
    ...(helpers ? { helpers } : {}),
    wallDeadlineAt,
    invoke: async (name, args) => {
      const result = await runtime.execute({ id: crypto.randomUUID(), name, arguments: args }, ctx);
      return {
        ok: !result.is_error,
        output: toolResultModelText(result),
        abortScript: isCodeModePolicyRefusal(result.error_code),
      };
    },
  });

  runtime.register(tool.definition, async (args) => {
    const result = await tool.execute(args);
    if (!result.ok) throw new ToolExecutionError("execution_error", result.output, result.output);
    return result.output;
  });
}
