import { expect, test } from "bun:test";
import { mkdtemp, rm } from "node:fs/promises";
import { tmpdir } from "node:os";
import path from "node:path";
import { defaultConfig } from "../config";
import { createRunCodeTool } from "../code-mode/run-code";
import { registerStandardBundles } from "../bundles-registry";
import { createToolRuntime, makeExecutionContext } from "../tool-runtime";
import { registerChatRunCode } from "../code-mode/runtime-registration";
import { getToolsForMode } from "./modes";
import { resolveSelectorFlags } from "../harness/selector-flags";

function chatRuntime(
  config: ReturnType<typeof defaultConfig>,
  surface: "chat" | "cron" = "chat",
  workspacePath = config.jarvis_path,
) {
  const runtime = createToolRuntime();
  registerStandardBundles(runtime);
  const ctx = makeExecutionContext(surface, config, { workspace_path: workspacePath });
  registerChatRunCode(runtime, ctx, () => Date.now() + 10_000);
  return { runtime, ctx };
}

test("the Direct loop and orchestrator executor list run_code when code mode is on and not when off", async () => {
  const workspace = await mkdtemp(path.join(tmpdir(), "jarvis-code-mode-runtime-"));
  const previous = process.env.JARVIS_CODE_MODE;
  delete process.env.JARVIS_CODE_MODE;
  try {
    const enabled = defaultConfig(workspace);
    enabled.tools.code_mode = "on";
    const { runtime: enabledRuntime } = chatRuntime(enabled);
    const enabledNames = enabledRuntime.listTools().map(({ function: fn }) => fn.name);
    expect(enabledNames).toContain("run_code");
    expect(getToolsForMode("executor", enabledRuntime.listTools()).map(({ function: fn }) => fn.name)).toContain("run_code");

    const disabled = defaultConfig(workspace);
    disabled.tools.code_mode = "off";
    const { runtime: disabledRuntime } = chatRuntime(disabled);
    expect(disabledRuntime.listTools().map(({ function: fn }) => fn.name)).not.toContain("run_code");

    const { runtime: cronRuntime } = chatRuntime(enabled, "cron");
    expect(cronRuntime.listTools().map(({ function: fn }) => fn.name)).not.toContain("run_code");
  } finally {
    if (previous === undefined) delete process.env.JARVIS_CODE_MODE;
    else process.env.JARVIS_CODE_MODE = previous;
    await rm(workspace, { recursive: true, force: true });
  }
});

test("Direct run_code writes through the runtime approval and receipt wrappers", async () => {
  const workspace = await mkdtemp(path.join(tmpdir(), "jarvis-code-mode-direct-write-"));
  const previous = process.env.JARVIS_CODE_MODE;
  process.env.JARVIS_CODE_MODE = "1";
  try {
    const config = defaultConfig(workspace);
    const { runtime, ctx } = chatRuntime(config, "chat", workspace);
    const approvals: string[] = [];
    const intents: string[] = [];
    ctx.requestApproval = async (request) => { approvals.push(request.name); return true; };
    ctx.onWriteIntent = (intent) => { intents.push(path.relative(workspace, intent.path)); };

    const result = await runtime.execute({
      id: "direct-code-mode-write",
      name: "run_code",
      arguments: { code: 'ws.write("direct.txt", "through-wrapper")' },
    }, ctx);

    expect(result.is_error, result.error ?? result.output).toBe(false);
    expect(approvals).toEqual(["write_file"]);
    expect(intents).toEqual(["direct.txt"]);
    expect(await Bun.file(path.join(workspace, "direct.txt")).text()).toBe("through-wrapper");
  } finally {
    if (previous === undefined) delete process.env.JARVIS_CODE_MODE;
    else process.env.JARVIS_CODE_MODE = previous;
    await rm(workspace, { recursive: true, force: true });
  }
});

test("selector code mode is default-off and can be switched for one run", () => {
  expect(resolveSelectorFlags().codeMode).toBe(false);
  expect(resolveSelectorFlags({ codeMode: true }).codeMode).toBe(true);
});

test("getToolsForMode read-only modes include run_code only in its read-only form", () => {
  const options = {
    invoke: async () => ({ ok: true, output: "" }),
    wallDeadlineAt: () => Date.now() + 10_000,
  };
  const readOnly = createRunCodeTool({ ...options, available: new Set(["read_file", "grep"]) }).definition;
  const mutating = createRunCodeTool({ ...options, available: new Set(["read_file", "write_file"]) }).definition;

  expect(getToolsForMode("executor", [readOnly], "read_only").map(({ function: fn }) => fn.name)).toEqual(["run_code"]);
  expect(getToolsForMode("executor", [mutating], "read_only")).toEqual([]);
});
