import { describe, expect, test } from "bun:test";
import type { ToolCallRecord } from "./stage-output";
import { shouldSkipReviewerForVerifiedSmallLocalFix } from "./small-local-fix";

function tool(name: string, args: Record<string, unknown>, is_error = false): ToolCallRecord {
  return { name, arguments: args, output: is_error ? "failed" : "ok", is_error, duration_ms: 1 };
}

const run = (is_error: boolean, command = "python test_pricing.py", extra: Record<string, unknown> = {}) =>
  tool("bash", { command, cwd: "D:/lab/shop", ...extra }, is_error);
const edit = (path = "pricing.py", old_string = "return a", new_string = "return a * b") =>
  tool("edit_file", { path, old_string, new_string });
const fixed = () => [tool("read_file", { path: "pricing.py" }), run(true, undefined, { description: "see it fail" }), edit(), run(false)];

const skip = (
  toolCalls: ToolCallRecord[],
  over: Partial<Parameters<typeof shouldSkipReviewerForVerifiedSmallLocalFix>[0]> = {},
) => shouldSkipReviewerForVerifiedSmallLocalFix({
  request: "the totals are wrong, sort it out",
  modelKey: "llama_cpp:local-model",
  executorSucceeded: true,
  toolCalls,
  ...over,
});

describe("skipping the Reviewer for a verified small local fix", () => {
  test("fail, one small edit, same test passes: skipped, whatever the request wording", () => {
    expect(skip(fixed())).toBe(true);
    expect(skip(fixed(), { modelKey: "ollama:local-model" })).toBe(true);
    expect(skip([run(true, "bun test src/a.test.ts"), edit("src/a.ts"), run(false, "bun test src/a.test.ts")])).toBe(true);
  });

  test("kept when the test never failed first, never passed after, or failed afterwards", () => {
    expect(skip([edit(), run(false)])).toBe(false);
    expect(skip([run(false), edit(), run(false)])).toBe(false);
    expect(skip([run(true), edit()])).toBe(false);
    expect(skip([run(true), edit(), run(true)])).toBe(false);
    expect(skip([...fixed(), run(true)])).toBe(false);
  });

  test("kept when a different, compound or non-test shell command ran", () => {
    expect(skip([run(true), edit(), run(false, "python test_other.py")])).toBe(false);
    expect(skip([...fixed(), run(false, "git push")])).toBe(false);
    const compound = "python test_pricing.py; rm notes.txt";
    expect(skip([run(true, compound), edit(), run(false, compound)])).toBe(false);
    expect(skip([run(true, "ls"), edit(), run(false, "ls")])).toBe(false);
  });

  test("kept for other writes, tests, config, large edits and unknown tools", () => {
    expect(skip([...fixed(), edit("other.py")])).toBe(false);
    expect(skip([...fixed(), tool("write_file", { path: "n.py", content: "x" })])).toBe(false);
    expect(skip([...fixed(), tool("mcp_call_tool", {})])).toBe(false);
    for (const path of ["test_pricing.py", "tests/helper.py", "settings.toml", "package.json", "conftest.py", ".env"]) {
      expect(skip([run(true), edit(path), run(false)]), path).toBe(false);
    }
    expect(skip([run(true), edit("pricing.py", "x", "1\n2\n3\n4\n5\n6\n7\n8\n9"), run(false)])).toBe(false);
  });

  test("kept for a review request, a cloud model, a failed check or a required review", () => {
    expect(skip(fixed(), { request: "fix it and review the diff" })).toBe(false);
    expect(skip(fixed(), { modelKey: "openrouter:model-a" })).toBe(false);
    expect(skip(fixed(), { modelKey: undefined })).toBe(false);
    expect(skip(fixed(), { executorSucceeded: false })).toBe(false);
    expect(skip(fixed(), { taskPlanRequiresReviewer: true })).toBe(false);
    expect(skip(fixed(), {
      checkResult: { tier: "existing", ran: true, passed: false, detail: "", command: "t", durationMs: 1 },
    })).toBe(false);
  });
});
