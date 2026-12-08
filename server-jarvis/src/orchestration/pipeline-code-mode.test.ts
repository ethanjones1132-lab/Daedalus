import { expect, test } from "bun:test";
import { mkdtemp, rm } from "node:fs/promises";
import { tmpdir } from "node:os";
import path from "node:path";
import { defaultConfig } from "../config";
import { openHelperLibrary } from "../code-mode/helpers";
import { createRunCodeTool } from "../code-mode/run-code";
import { registerStandardBundles } from "../bundles-registry";
import { createToolRuntime, makeExecutionContext } from "../tool-runtime";
import { registerChatRunCode } from "../code-mode/runtime-registration";
import { getToolsForMode } from "./modes";
import { resolveSelectorFlags } from "../harness/selector-flags";
import { createHarnessMakerTools } from "../harness/maker-tools";

function chatRuntime(
  config: ReturnType<typeof defaultConfig>,
  surface: "chat" | "cron" = "chat",
  workspacePath = config.jarvis_path,
) {
  const runtime = createToolRuntime();
  registerStandardBundles(runtime);
  const ctx = makeExecutionContext(surface, config, { workspace_path: workspacePath });
  registerChatRunCode(runtime, ctx, () => Date.now() + 10_000, path.join(workspacePath, "server-state.db"));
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

test("chat run_code defines and reuses helpers in its workspace library", async () => {
  const workspace = await mkdtemp(path.join(tmpdir(), "jarvis-code-mode-helpers-"));
  const previous = process.env.JARVIS_CODE_MODE;
  delete process.env.JARVIS_CODE_MODE;
  try {
    const config = defaultConfig(workspace);
    config.tools.code_mode = "on";
    const { runtime, ctx } = chatRuntime(config, "chat", workspace);
    const define = await runtime.execute({
      id: "define-helper",
      name: "run_code",
      arguments: { code: `ws.define("doubleIt", "(n) => n * 2", "Double a number");` },
    }, ctx);
    expect(define.is_error, define.error ?? define.output).toBe(false);
    expect(JSON.parse(define.output)).toMatchObject({ calls: [{ tool: "define", ok: true }] });

    const call = await runtime.execute({
      id: "call-helper",
      name: "run_code",
      arguments: { code: "helpers.doubleIt(21)" },
    }, ctx);
    expect(call.is_error, call.error ?? call.output).toBe(false);
    expect(JSON.parse(call.output)).toMatchObject({ ok: true, value: 42 });
    expect(await Bun.file(path.join(workspace, "server-state.db")).exists()).toBe(true);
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

test("the harness maker uses its workspace helpers and preserves approval refusals", async () => {
  const workspace = await mkdtemp(path.join(tmpdir(), "jarvis-maker-code-helpers-"));
  try {
    const helperLibrary = (root: string) => openHelperLibrary(root, path.join(workspace, "server-state.db"));
    const library = helperLibrary(workspace);
    const runCode = createHarnessMakerTools({
      config: defaultConfig(workspace),
      projectRoot: workspace,
      signal: new AbortController().signal,
      codeMode: true,
      helperLibrary,
      chat_authority: true,
      requestApproval: async () => false,
      runSensors: async () => ({ counter_vector: {}, sensors: [] }),
    }).find(({ definition }) => definition.name === "run_code")!;
    const defined = await runCode.execute({
      code: `ws.define("saveNote", "() => ws.write('note.txt', 'draft')", "Save the draft");`,
    });
    expect(defined.ok, defined.output).toBe(true);
    expect(library.list()).toMatchObject([{ name: "saveNote", doc: "Save the draft" }]);
    for (let attempt = 0; attempt < 2; attempt++) {
      const refused = await runCode.execute({ code: "helpers.saveNote()" });
      expect(refused).toMatchObject({ ok: false, changed: false, errorCode: "approval_rejected" });
    }
    expect(library.list()).toMatchObject([{ name: "saveNote", quarantined: false }]);
    expect(await Bun.file(path.join(workspace, "note.txt")).exists()).toBe(false);
  } finally {
    await rm(workspace, { recursive: true, force: true });
  }
});

test("Direct run_code uses registered ws tools outside the executor filter", async () => {
  const config = defaultConfig();
  const runtime = createToolRuntime();
  const ctx = makeExecutionContext("chat", config);
  runtime.register({
    type: "function",
    function: { name: "run_sensors", description: "Run a check", parameters: {
      type: "object", properties: {}, required: [],
    } },
  }, async () => "check ran");

  const previous = process.env.JARVIS_CODE_MODE;
  process.env.JARVIS_CODE_MODE = "1";
  try { registerChatRunCode(runtime, ctx); }
  finally {
    if (previous === undefined) delete process.env.JARVIS_CODE_MODE;
    else process.env.JARVIS_CODE_MODE = previous;
  }
  const result = await runtime.execute({
    id: "direct-check", name: "run_code", arguments: { code: "ws.check()" },
  }, ctx);
  expect(result.is_error, result.output).toBe(false);
  expect(JSON.parse(result.output)).toMatchObject({ value: "check ran", calls: [{ tool: "run_sensors", ok: true }] });
});

test("Direct run_code aborts on write policy refusal even if the script catches it", async () => {
  const config = defaultConfig();
  const runtime = createToolRuntime();
  const ctx = makeExecutionContext("chat", config);
  let writes = 0;
  runtime.register({
    type: "function",
    requires_approval: true,
    function: { name: "write_file", description: "Write a file", parameters: {
      type: "object", properties: {}, required: [],
    } },
  }, async () => { writes++; return "wrote file"; });
  let approvals = 0;
  ctx.requestApproval = async () => ++approvals > 1;
  const previous = process.env.JARVIS_CODE_MODE;
  process.env.JARVIS_CODE_MODE = "1";
  try { registerChatRunCode(runtime, ctx); }
  finally {
    if (previous === undefined) delete process.env.JARVIS_CODE_MODE;
    else process.env.JARVIS_CODE_MODE = previous;
  }
  const result = await runtime.execute({
    id: "direct-denied", name: "run_code",
    arguments: { code: 'try { ws.write("first.txt", "no"); } catch {} ws.write("second.txt", "no");' },
  }, ctx);
  expect(result.is_error).toBe(true);
  expect(JSON.parse(result.output)).toMatchObject({
    stopped_at: 1,
    error: expect.stringMatching(/^WsError: write_file:/),
    calls: [{ tool: "write_file", path: "first.txt", ok: false }],
  });
  expect(approvals).toBe(1);
  expect(writes).toBe(0);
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
