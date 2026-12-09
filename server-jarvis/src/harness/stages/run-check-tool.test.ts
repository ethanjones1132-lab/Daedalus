import { expect, test } from "bun:test";
import { defaultConfig } from "../../config";
import type { HarnessMakerTool } from "../inkling-maker";
import { createHarnessMakerTools } from "../maker-tools";
import { createRunCheckTool } from "./run-check-tool";
import type { ContractCommand, ExperimentRecord, RecordDraft, SessionGrant } from "./types";

const command: ContractCommand = {
  id: "test", argv: ["bun", "test"], label: "bun test", timeoutMs: 90_000, family: "node",
};

function draft(overrides: Partial<RecordDraft> = {}): RecordDraft {
  return {
    kind: "command", checkId: "test", label: "bun test", contentHash: "1a2b3c4d0000",
    outcome: "fail", exitCode: 1, durationMs: 2_400, errors: [], errorsOmitted: 0, tail: "test failed",
    ...overrides,
  };
}

function harnessTool(overrides: {
  grant?: SessionGrant | null;
  commands?: ContractCommand[];
  libraryIds?: Array<"consumer" | "readme">;
  ask?: (req: { call_id: string; name: string; arguments: Record<string, unknown>; policy_source: string }) => Promise<boolean>;
  run?: (command: ContractCommand, signal: AbortSignal) => Promise<RecordDraft>;
  runBrowser?: (signal: AbortSignal) => Promise<RecordDraft>;
  runLibrary?: (id: "consumer" | "readme", signal: AbortSignal) => Promise<RecordDraft>;
} = {}) {
  const calls: { asks: unknown[]; runs: ContractCommand[]; browsers: number; libraries: string[]; records: RecordDraft[] } = {
    asks: [], runs: [], browsers: 0, libraries: [], records: [],
  };
  const tool = createRunCheckTool({
    root: "/workspace", commands: () => overrides.commands ?? [command],
    packageJson: () => ({ scripts: { test: "vitest" } }),
    grant: () => overrides.grant ?? null,
    ask: async (request) => { calls.asks.push(request); return overrides.ask ? overrides.ask(request) : true; },
    run: async (item) => { calls.runs.push(item); return overrides.run ? overrides.run(item, new AbortController().signal) : draft({ checkId: item.id, label: item.label }); },
    runBrowser: async () => { calls.browsers += 1; return overrides.runBrowser ? overrides.runBrowser(new AbortController().signal) : draft({ kind: "browser", checkId: "browser", label: "browser probe" }); },
    libraryIds: () => overrides.libraryIds ?? [],
    runLibrary: async (id) => { calls.libraries.push(id); return overrides.runLibrary ? overrides.runLibrary(id, new AbortController().signal) : draft({ checkId: id, label: id }); },
    onRecord: (record) => {
      calls.records.push(record);
      return { id: "X3", ...record, boundary: "build", criterionIds: [] } as ExperimentRecord;
    },
    signal: new AbortController().signal,
  });
  return { tool, calls };
}

test("a granted contract id runs without asking", async () => {
  const { tool, calls } = harnessTool({ grant: { workspace: "/workspace", edits: true, commandIds: ["test"], grantedAt: "now" } });
  const result = await tool.execute({ check: "test" }, "call-1");
  expect(result.ok).toBe(true);
  expect(calls.asks).toHaveLength(0);
  expect(calls.runs).toEqual([command]);
});

test("a contract id without a grant asks before running", async () => {
  const { tool, calls } = harnessTool();
  const result = await tool.execute({ check: "test" }, "call-2");
  expect(result.ok).toBe(true);
  expect(calls.asks).toHaveLength(1);
  expect(calls.runs).toEqual([command]);
});

test("an unlisted install command asks and returns command_denied when refused", async () => {
  const { tool, calls } = harnessTool({ ask: async () => false });
  const result = await tool.execute({ check: "npm install" }, "install-call");
  expect(calls.asks).toHaveLength(1);
  expect(calls.runs).toHaveLength(0);
  expect(result).toEqual({ ok: false, errorCode: "command_denied", output: "Not run: npm install was denied by the owner." });
});

test("an approved ad-hoc command preserves quoted argv and runs as adhoc", async () => {
  const { tool, calls } = harnessTool();
  const result = await tool.execute({ check: 'node -e "say hello"' }, "adhoc-call");
  expect(result.ok).toBe(true);
  expect(calls.asks).toHaveLength(1);
  expect(calls.runs[0]).toMatchObject({ id: "adhoc", argv: ["node", "-e", "say hello"] });
});

test("browser runs the optional browser probe", async () => {
  const { tool, calls } = harnessTool({ runBrowser: async () => draft({ kind: "browser", checkId: "browser", label: "browser probe" }) });
  expect((await tool.execute({ check: "browser" })).ok).toBe(true);
  expect(calls.browsers).toBe(1);
});

test("an offered library check runs without asking once a grant exists", async () => {
  const { tool, calls } = harnessTool({
    grant: { workspace: "/workspace", edits: true, commandIds: [], grantedAt: "now" },
    libraryIds: ["consumer"],
  });
  const result = await tool.execute({ check: "consumer" });
  expect(result.ok).toBe(true);
  expect(calls.asks).toHaveLength(0);
  expect(calls.libraries).toEqual(["consumer"]);
});

test("record rendering lists twelve located errors and the omitted count", async () => {
  const errors = Array.from({ length: 30 }, (_, index) => ({ file: `src/${index}.ts`, line: index + 1, column: 1, message: "broken" }));
  const { tool } = harnessTool({ run: async () => draft({ errors }) });
  const result = await tool.execute({ check: "test" });
  expect(result.output.split("\n").filter((line) => line.startsWith("src/")).length).toBe(12);
  expect(result.output).toContain("(+18 more errors)");
});

test("record rendering caps a one MiB tail at 2,500 characters", async () => {
  const { tool } = harnessTool({ run: async () => draft({ tail: "x".repeat(1024 * 1024) }) });
  const result = await tool.execute({ check: "test" });
  expect(result.output).toStartWith("X3 · test · fail · exit 1 · 2.4s · content 1a2b3c4d");
  expect(result.output.length).toBeLessThanOrEqual(2_500);
});

test("extraTools is appended last and absent preserves today's tool list", () => {
  const base = createHarnessMakerTools({
    config: defaultConfig(import.meta.dir), projectRoot: import.meta.dir,
    signal: new AbortController().signal, codeMode: false, runSensors: async () => ({ sensors: [] }),
  });
  const extra: HarnessMakerTool = { definition: { name: "run_check", description: "checks", parameters: { type: "object", properties: {}, required: [] } }, execute: async () => ({ ok: true, output: "" }) };
  const withExtra = createHarnessMakerTools({
    config: defaultConfig(import.meta.dir), projectRoot: import.meta.dir,
    signal: new AbortController().signal, codeMode: false, runSensors: async () => ({ sensors: [] }), extraTools: [extra],
  });
  expect(base.map(({ definition }) => definition.name)).toEqual(["read_file", "write_file", "edit_file", "glob", "grep", "list_directory", "run_sensors"]);
  expect(withExtra.map(({ definition }) => definition.name)).toEqual([...base.map(({ definition }) => definition.name), "run_check"]);
});
