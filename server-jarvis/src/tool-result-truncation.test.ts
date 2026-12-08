import { describe, expect, test } from "bun:test";
import { readFileSync } from "node:fs";
import { dirname, join } from "node:path";
import { readFileContext } from "./filesystem-bundle";
import { prepareToolResultForContext } from "./tool-result-truncation";

test("the runtime imports of tool result truncation do not lead back to it", () => {
  const entry = join(import.meta.dir, "tool-result-truncation.ts");
  const transpiler = new Bun.Transpiler({ loader: "ts" });
  const visited = new Set<string>();
  function findCycle(filename: string, chain: string[]): string[] | undefined {
    if (filename === entry && chain.length > 0) return [...chain, filename];
    if (visited.has(filename)) return;
    visited.add(filename);
    const js = transpiler.transformSync(readFileSync(filename, "utf8"));
    for (const imported of transpiler.scanImports(js)) {
      if (!imported.path.startsWith(".") || imported.kind !== "import-statement") continue;
      const cycle = findCycle(Bun.resolveSync(imported.path, dirname(filename)), [...chain, filename]);
      if (cycle) return cycle;
    }
  }
  expect(findCycle(entry, [])).toBeUndefined();
});

describe("prepareToolResultForContext", () => {
  test("keeps the last read_file footer when Direct receives trailing text", () => {
    const output = [
      "[lines 1-1 of 1 · sha 11111111 · next offset none]",
      `     1 | ${"alpha".repeat(40)}`,
      `     2 | ${"beta".repeat(40)}`,
      "[lines 1-2 of 3 · sha abcdef12 · next offset 3]",
      "[...truncation marker...]",
    ].join("\n");
    const budget = 350;
    const footer = "[lines 1-1 of 3 · sha abcdef12 · next offset 2]";

    const fitted = readFileContext(output, budget);
    const direct = prepareToolResultForContext(fitted, budget);
    expect(direct.context).toEndWith(footer);
    expect(direct.context).toContain(`     1 | ${"alpha".repeat(40)}`);
    expect(direct.context).not.toContain("     2 | ");
    expect(direct.metadata.truncated).toBe(false);
    expect(prepareToolResultForContext(output, budget).context).toBe(direct.context);
  });

  test("leaves a result within the context limit unmarked", () => {
    const prepared = prepareToolResultForContext("complete output", 2_000);

    expect(prepared.context).toBe("complete output");
    expect(prepared.metadata).toEqual({
      truncated: false,
      original_chars: 15,
      retained_chars: 15,
      removed_chars: 0,
      limit_chars: 2_000,
    });
  });

  test("reports exact context truncation metadata while preserving both ends", () => {
    const output = `${"a".repeat(1_500)}${"z".repeat(1_500)}`;
    const prepared = prepareToolResultForContext(output, 2_000);

    expect(prepared.metadata.truncated).toBe(true);
    expect(prepared.metadata.original_chars).toBe(3_000);
    expect(prepared.metadata.retained_chars).toBeLessThanOrEqual(2_000);
    expect(prepared.metadata.removed_chars).toBe(
      prepared.metadata.original_chars - prepared.metadata.retained_chars,
    );
    expect(prepared.context.startsWith("a".repeat(100))).toBe(true);
    expect(prepared.context.endsWith("z".repeat(100))).toBe(true);
    expect(prepared.context).toContain(`${prepared.metadata.removed_chars} chars removed`);
  });

  test("allows the orchestrator to override the truncation note", () => {
    const prepared = prepareToolResultForContext(
      "a".repeat(3_000),
      2_000,
      "Result recorded in full for verification.",
    );
    expect(prepared.context).toContain("Result recorded in full for verification.");
    expect(prepared.context).not.toContain("Full result remains visible in the tool card");
  });
});
