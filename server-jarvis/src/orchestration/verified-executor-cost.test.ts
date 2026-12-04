import { describe, expect, mock, test } from "bun:test";
import { mkdtempSync, readFileSync, rmSync, writeFileSync } from "fs";
import { join } from "path";
import { markFileRead } from "../fs-read-cache";
import type { StageRunRecorder } from "./pipeline";

// The executor scenario never exercises unified-diff rendering. The installed
// dependency is hard-linked to sibling worktrees in this environment, which
// Bun refuses to load under the workspace boundary; stub only that unrelated
// module so this test still exercises the real pipeline path.
mock.module("diff", () => ({
  structuredPatch: () => ({ hunks: [] }),
  applyPatch: () => false,
}));

const { defaultConfig } = await import("../config");
const { createToolRuntime, makeExecutionContext } = await import("../tool-runtime");
const { installTurnApprovalMemo } = await import("../approval-registry");
const { Coordinator } = await import("./coordinator");
const { PipelineExecutor, verifiedInspectionOnlySincePassingTest } = await import("./pipeline");
const { runPipelineWithReplanning } = await import("./replan-loop");

const collector: StageRunRecorder = { recordStageRun: () => {} };

function definition(name: string, properties: Record<string, unknown>, requiresApproval = false) {
  return {
    type: "function" as const,
    function: {
      name,
      description: `Test ${name}`,
      parameters: { type: "object" as const, properties, required: Object.keys(properties) },
    },
    requires_approval: requiresApproval,
    dangerous: requiresApproval,
  };
}

function call(id: string, name: string, args: Record<string, unknown>) {
  return { id, type: "function", function: { name, arguments: JSON.stringify(args) } };
}

describe("verified executor cost", () => {
  test("does not treat a failed test or a later write as verified completion", () => {
    const write = {
      name: "write_file", arguments: { path: "stats.py", content: "fixed" },
      output: "Wrote stats.py", is_error: false, duration_ms: 1,
    };
    const passingTest = {
      name: "bash", arguments: { command: "python test_stats.py" },
      output: "OK", is_error: false, duration_ms: 1,
    };
    const read = {
      name: "read_file", arguments: { path: "stats.py" },
      output: "fixed", is_error: false, duration_ms: 1,
    };

    expect(verifiedInspectionOnlySincePassingTest([write, { ...passingTest, is_error: true }, read, read], 0, 3)).toBe(false);
    expect(verifiedInspectionOnlySincePassingTest([write, passingTest, write, read, read], 0, 4)).toBe(false);
  });

  test("ignores a repeated identical passing command but rejects new evidence", () => {
    const write = {
      name: "write_file", arguments: { path: "pricing.py", content: "fixed" },
      output: "Wrote pricing.py", is_error: false, duration_ms: 1,
    };
    const passingTest = {
      name: "bash",
      arguments: { command: "python test_pricing.py", cwd: "D:/jarvis-lab/py-shop", timeout_ms: 30_000 },
      output: "OK", is_error: false, duration_ms: 1,
    };
    const read = {
      name: "read_file", arguments: { path: "pricing.py" },
      output: "fixed", is_error: false, duration_ms: 1,
    };
    const repeatedTest = {
      ...passingTest,
      arguments: { ...passingTest.arguments, description: "Same check, new wording" },
    };
    const differentTest = {
      ...passingTest,
      arguments: { ...passingTest.arguments, command: "python test_other.py" },
    };
    const edit = { ...write, arguments: { path: "pricing.py", content: "edited again" } };
    const newRead = { ...read, arguments: { path: "unread.py" } };

    expect(verifiedInspectionOnlySincePassingTest(
      [write, passingTest, read, repeatedTest, read], 0, 4,
    )).toBe(true);
    expect(verifiedInspectionOnlySincePassingTest(
      [write, passingTest, read, { ...passingTest, is_error: true }, read], 0, 4,
    )).toBe(false);
    expect(verifiedInspectionOnlySincePassingTest(
      [write, passingTest, read, edit, read], 0, 4,
    )).toBe(false);
    expect(verifiedInspectionOnlySincePassingTest(
      [write, passingTest, read, differentTest, read], 0, 4,
    )).toBe(false);
    expect(verifiedInspectionOnlySincePassingTest(
      [write, passingTest, read, newRead], 0, 3,
    )).toBe(false);
  });

  test("replays the pricing trace: fresh reads and a repeated test continue; a repeated read stops", () => {
    const read = (path: string) => ({
      name: "read_file",
      arguments: { path },
      output: `contents of ${path}`,
      is_error: false,
      duration_ms: 1,
    });
    const testCall = (is_error = false) => ({
      name: "bash",
      arguments: { command: "python test_pricing.py", cwd: "D:/jarvis-lab/py-shop", timeout_ms: 30_000 },
      output: is_error ? "failed" : "passed",
      is_error,
      duration_ms: 1,
    });
    const calls = [
      { name: "list_directory", arguments: { path: "D:/jarvis-lab/py-shop" }, output: "", is_error: false, duration_ms: 1 },
      read("pricing.py"),
      read("test_pricing.py"),
      read("pricing.py"),
      testCall(true),
      { name: "edit_file", arguments: { path: "pricing.py", old_string: "old", new_string: "fixed" }, output: "updated", is_error: false, duration_ms: 1 },
      testCall(),
      read("pricing.py"),
      read("test_pricing.py"),
      testCall(),
      read("test_pricing.py"),
    ];

    // t6: first post-edit read is new evidence; t7 adds a distinct target.
    expect(verifiedInspectionOnlySincePassingTest(calls.slice(0, 8), 0, 7)).toBe(false);
    expect(verifiedInspectionOnlySincePassingTest(calls.slice(0, 9), 0, 8)).toBe(false);
    // t8 only repeats the already-passing command, so it cannot stop a possible
    // genuinely-new t9 read. t9's repeated file identity is the first safe stop.
    expect(verifiedInspectionOnlySincePassingTest(calls.slice(0, 10), 0, 9)).toBe(false);
    expect(verifiedInspectionOnlySincePassingTest(calls, 0, 10)).toBe(true);
  });

  test("stops repeated inspections within two turns of a passing test and returns success", async () => {
    const workspace = mkdtempSync(join(process.cwd(), ".m4-verified-executor-"));
    try {
      const statsPath = join(workspace, "stats.py");
      const testPath = join(workspace, "test_stats.py");
      writeFileSync(statsPath, "def total(values):\n    return sum(values)\n");
      writeFileSync(testPath, "def test_total():\n    assert True\n");

      const config = defaultConfig();
      config.tools = {
        ...config.tools,
        sandbox_mode: "permissive",
        interactive_approval: true,
        require_approval: [],
      };
      const runtime = createToolRuntime();
      runtime.register(definition("read_file", { path: { type: "string" } }), async ({ path }: any) => readFileSync(String(path), "utf8"));
      runtime.register(definition("write_file", { path: { type: "string" }, content: { type: "string" } }), async ({ path, content }: any) => {
        writeFileSync(String(path), String(content));
        return `Wrote ${path}`;
      });
      runtime.register(definition("bash", {
        command: { type: "string" },
        cwd: { type: "string" },
        timeout_ms: { type: "number" },
        description: { type: "string" },
      }, true), async () => "Ran 1 test: OK");

      const ctx = makeExecutionContext("chat", config, { workspace_path: workspace });
      let approvalPrompts = 0;
      const approvedArgs: unknown[] = [];
      installTurnApprovalMemo(ctx, async (details) => {
        approvalPrompts++;
        approvedArgs.push(details.arguments);
        return true;
      });

      let executorTurns = 0;
      let firstPassingTestTurn = 0;
      const callModel = async (_messages: any[], options: any = {}) => {
        if (options.stageLabel === "executor") {
          executorTurns++;
          if (executorTurns === 1) {
            return {
              content: "Read both files and apply the fix.",
              tool_calls: [
                call("read-stats", "read_file", { path: statsPath }),
                call("read-test", "read_file", { path: testPath }),
                call("write-stats", "write_file", {
                  path: statsPath,
                  content: "def total(values):\n    return sum(values)\n",
                }),
              ],
            };
          }
          if (executorTurns === 2) {
            firstPassingTestTurn = executorTurns;
            return {
              content: "The test passes.",
              tool_calls: [call(`test-${executorTurns}`, "bash", {
                command: "python test_stats.py",
                cwd: workspace,
                timeout_ms: 30_000,
                description: "Run the test suite",
              })],
            };
          }
          if (executorTurns === 3) {
            return {
              content: "Rechecking the file and repeating the same check.",
              tool_calls: [
                call("reread-3", "read_file", { path: statsPath }),
                call("test-3", "bash", {
                  command: "python test_stats.py",
                  cwd: workspace,
                  timeout_ms: 30_000,
                  description: "Confirm the successful test result",
                }),
              ],
            };
          }
          if (executorTurns === 4) {
            return {
              content: "Checking the file again.",
              tool_calls: [call("reread-4", "read_file", { path: statsPath })],
            };
          }
          return { content: "No additional changes needed." };
        }
        if (options.stageLabel === "reviewer") return { content: "ACCEPT" };
        if (options.stageLabel === "synthesizer") return { content: "Fixed stats.py; the test passed." };
        return { content: "unused" };
      };
      class ScriptedExecutor extends PipelineExecutor {
        protected async gateWrittenSyntax() { return []; }
        protected async gateWrittenRun() { return { status: "skipped" as const, reason: "scripted test", issues: [] }; }
      }
      const executor = new ScriptedExecutor(callModel as any, runtime, ctx, collector);
      const coordinator = new Coordinator((async () => ({ content: "unused" })) as any);
      const result = await runPipelineWithReplanning({
        contextMessage: "Read the files, fix stats.py, then run python test_stats.py.",
        initialDecision: {
          task_type: "debug",
          pipeline: ["executor", "reviewer", "synthesizer"],
          topology: "linear",
          context: { needs_workspace_inspection: true, needs_memory: false, estimated_complexity: "low" },
          coordinator_rationale: "scripted M4 regression",
        },
        turnRequirement: "full_execution",
        coordinator,
        routeOptions: { sessionId: "m4-verified-cost" },
        executor,
        agentRunId: "run-m4-verified-cost",
        onStateChange: () => {},
        baseOptions: { rawMessage: "Read the files, fix stats.py, then run python test_stats.py.", workspaceRoot: workspace },
        maxReplans: 0,
      });

      expect(firstPassingTestTurn).toBeGreaterThan(0);
      expect(executorTurns - firstPassingTestTurn).toBeLessThanOrEqual(2);
      expect(executorTurns).toBe(4);
      expect(approvedArgs).toEqual([{
        command: "python test_stats.py",
        cwd: workspace,
        timeout_ms: 30_000,
        description: "Run the test suite",
      }]);
      expect(approvalPrompts).toBe(1);
      expect(result.outcome).toBe("success");
      expect(result.error_code).toBeUndefined();
    } finally {
      rmSync(workspace, { recursive: true, force: true });
    }
  });

  test("skips Reviewer after a verified one-file local fix and still synthesizes the result", async () => {
    const workspace = mkdtempSync(join(process.cwd(), ".m4-small-local-fix-"));
    try {
      const pricingPath = join(workspace, "pricing.py");
      const testPath = join(workspace, "test_pricing.py");
      writeFileSync(pricingPath, "def price(amount):\n    return round(amount, 1)\n");
      writeFileSync(testPath, "def test_price():\n    assert True\n");

      const config = defaultConfig();
      config.tools = {
        ...config.tools,
        sandbox_mode: "permissive",
        interactive_approval: true,
        require_approval: [],
      };
      const runtime = createToolRuntime();
      runtime.register(definition("read_file", { path: { type: "string" } }), async ({ path }: any) => {
        const source = readFileSync(String(path), "utf8");
        markFileRead(String(path));
        return source;
      });
      runtime.register(definition("edit_file", {
        path: { type: "string" }, old_string: { type: "string" }, new_string: { type: "string" },
      }, true), async ({ path, old_string, new_string }: any) => {
        const current = readFileSync(String(path), "utf8");
        writeFileSync(String(path), current.replace(String(old_string), String(new_string)));
        return `Updated ${path}`;
      });
      runtime.register(definition("bash", {
        command: { type: "string" }, cwd: { type: "string" }, timeout_ms: { type: "number" }, description: { type: "string" },
      }, true), async () => {
        // The same command fails before the edit and passes after it.
        if (readFileSync(pricingPath, "utf8").includes("round(amount, 1)")) throw new Error("1 test failed");
        return "1 test passed";
      });
      const ctx = makeExecutionContext("chat", config, { workspace_path: workspace });
      installTurnApprovalMemo(ctx, async () => true);

      let executorTurns = 0;
      let reviewerCalls = 0;
      let synthesizerCalls = 0;
      const callModel = async (_messages: any[], options: any = {}) => {
        if (options.stageLabel === "executor") {
          executorTurns++;
          const testRun = {
            command: "python test_pricing.py", cwd: workspace, timeout_ms: 30_000, description: "Run the requested test",
          };
          if (executorTurns === 1) {
            return {
              content: "Run the failing test first.",
              _provider: "llama_cpp",
              _modelUsed: "Inkling-2-Mini",
              tool_calls: [call("test-before", "bash", testRun)],
            };
          }
          if (executorTurns === 2) {
            return {
              content: "Read pricing.py before editing.",
              _provider: "llama_cpp",
              _modelUsed: "Inkling-2-Mini",
              tool_calls: [call("read-pricing", "read_file", { path: pricingPath })],
            };
          }
          if (executorTurns === 3) {
            return {
              content: "Apply the one-line pricing fix.",
              _provider: "llama_cpp",
              _modelUsed: "Inkling-2-Mini",
              tool_calls: [call("edit-pricing", "edit_file", {
                  path: pricingPath,
                  old_string: "return round(amount, 1)",
                  new_string: "return round(amount, 2)",
                })],
            };
          }
          if (executorTurns === 4) {
            return {
              content: "Run the requested test after the edit.",
              _provider: "llama_cpp",
              _modelUsed: "Inkling-2-Mini",
              tool_calls: [call("test-pricing", "bash", {
                  command: "python test_pricing.py",
                  cwd: workspace,
                  timeout_ms: 30_000,
                  description: "Run the requested test",
                })],
            };
          }
          return { content: "The requested test passed.", _provider: "llama_cpp", _modelUsed: "Inkling-2-Mini" };
        }
        if (options.stageLabel === "reviewer") {
          reviewerCalls++;
          return { content: "ACCEPT" };
        }
        if (options.stageLabel === "synthesizer") {
          synthesizerCalls++;
          return { content: "Updated pricing.py; test_pricing.py passed." };
        }
        return { content: "unused" };
      };
      class LocalFixExecutor extends PipelineExecutor {
        protected async gateWrittenSyntax() { return []; }
        protected async gateWrittenRun() { return { status: "skipped" as const, reason: "scripted test", issues: [] }; }
      }
      const executor = new LocalFixExecutor(callModel as any, runtime, ctx, collector);
      const coordinator = new Coordinator((async () => ({ content: "unused" })) as any);
      const request = `In ${workspace}, python test_pricing.py fails. Fix the one bug in pricing.py and run the test to confirm it passes.`;
      const result = await runPipelineWithReplanning({
        contextMessage: request,
        initialDecision: {
          task_type: "debug",
          pipeline: ["executor", "reviewer", "synthesizer"],
          topology: "linear",
          context: { needs_workspace_inspection: true, needs_memory: false, estimated_complexity: "low" },
          coordinator_rationale: "scripted direct fix regression",
        },
        turnRequirement: "full_execution",
        coordinator,
        routeOptions: { sessionId: "m4-small-local-fix" },
        executor,
        agentRunId: "run-m4-small-local-fix",
        onStateChange: () => {},
        baseOptions: { rawMessage: request, workspaceRoot: workspace },
        maxReplans: 0,
      });

      expect(executorTurns).toBe(5);
      expect(reviewerCalls).toBe(0);
      expect(synthesizerCalls).toBe(1);
      expect(readFileSync(pricingPath, "utf8")).toContain("return round(amount, 2)");
      expect(result.error_code).toBeUndefined();
    } finally {
      rmSync(workspace, { recursive: true, force: true });
    }
  });
});
