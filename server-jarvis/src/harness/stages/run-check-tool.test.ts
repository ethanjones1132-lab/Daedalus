import { expect, test } from "bun:test";
import { defaultConfig } from "../../config";
import type { HarnessMakerTool } from "../inkling-maker";
import { createHarnessMakerTools } from "../maker-tools";
import { createContestTool, createRunCheckTool } from "./run-check-tool";
import type { AcceptExample, ContractCommand, Criterion, ExperimentRecord, RecordDraft, SessionGrant } from "./types";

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
  examples?: AcceptExample[];
  runAccept?: (signal: AbortSignal) => Promise<RecordDraft[]>;
  afterRecords?: () => string;
} = {}) {
  const calls: {
    asks: unknown[]; runs: ContractCommand[]; browsers: number; libraries: string[]; records: RecordDraft[];
    acceptRuns: number; order: string[];
  } = {
    asks: [], runs: [], browsers: 0, libraries: [], records: [], acceptRuns: 0, order: [],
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
    ...(overrides.examples !== undefined ? { examples: () => overrides.examples! } : {}),
    ...(overrides.runAccept ? { runAccept: async (signal: AbortSignal) => { calls.acceptRuns += 1; return overrides.runAccept!(signal); } } : {}),
    ...(overrides.afterRecords ? { afterRecords: () => { calls.order.push("after"); return overrides.afterRecords!(); } } : {}),
    onRecord: (record) => {
      calls.records.push(record);
      calls.order.push("record");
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

const cliExample: AcceptExample = {
  id: "F3", kind: "cli", runtime: "python", entry: "app.py", args: ["--sum", "2", "3"],
  stdin: "", exit: "zero", stdoutHas: ["5"], stderrHas: [],
};
const callExample: AcceptExample = {
  id: "F4", kind: "call", runtime: "bun", module: "src/lib.ts", exportName: "double",
  argsJson: "[2]", outcome: "returns", valueJson: "4", messageHas: "",
};

function acceptDraft(overrides: Partial<RecordDraft> = {}): RecordDraft {
  return {
    kind: "example", checkId: "F3", label: "cli: python app.py --sum 2 3", contentHash: "abcd12340000",
    outcome: "pass", exitCode: 0, durationMs: 120, errors: [], errorsOmitted: 0, tail: "",
    ...overrides,
  };
}

test("accept runs all examples and returns one line per criterion", async () => {
  const { tool, calls } = harnessTool({
    grant: { workspace: "/workspace", edits: true, commandIds: ["accept"], grantedAt: "now" },
    examples: [cliExample, callExample],
    runAccept: async () => [
      acceptDraft({ checkId: "F3", label: "cli: python app.py --sum 2 3", outcome: "pass" }),
      acceptDraft({ checkId: "F4", label: "call: double(2)", outcome: "fail", tail: "expected 4, got 3" }),
    ],
  });
  expect(tool.definition.description).toContain("accept (2 acceptance examples)");
  const result = await tool.execute({ check: "accept" }, "accept-call");
  expect(result.ok).toBe(true);
  expect(calls.acceptRuns).toBe(1);
  expect(calls.asks).toHaveLength(0);
  expect(calls.records).toHaveLength(2);
  expect(calls.records.map((record) => record.checkId)).toEqual(["F3", "F4"]);
  expect(result.output.split("\n")).toEqual([
    "F3 pass · cli: python app.py --sum 2 3",
    "F4 fail · call: double(2) · expected 4, got 3",
  ]);
  expect(result.output.length).toBeLessThanOrEqual(2_500);
});

test("accept without a grant asks once; denied returns command_denied", async () => {
  const { tool, calls } = harnessTool({
    examples: [cliExample],
    runAccept: async () => [acceptDraft()],
    ask: async () => false,
  });
  const result = await tool.execute({ check: "accept" }, "accept-denied");
  expect(result).toEqual({ ok: false, errorCode: "command_denied", output: "Not run: accept was denied by the owner." });
  expect(calls.asks).toHaveLength(1);
  expect(calls.asks[0]).toMatchObject({ name: "run_check", arguments: { check: "accept" }, policy_source: "harness_stage_check" });
  expect(calls.acceptRuns).toBe(0);
  expect(calls.records).toHaveLength(0);
});

test("accept asks once when ungranted and runs when the owner approves", async () => {
  const { tool, calls } = harnessTool({
    examples: [cliExample],
    runAccept: async () => [acceptDraft()],
  });
  expect((await tool.execute({ check: "accept" }, "accept-approved")).ok).toBe(true);
  expect(calls.asks).toHaveLength(1);
  expect(calls.acceptRuns).toBe(1);
  expect(calls.records).toHaveLength(1);
});

test("empty examples or a missing runner do not advertise or execute accept", async () => {
  const empty = harnessTool({ examples: [], runAccept: async () => [] });
  expect(empty.tool.definition.description).not.toContain("accept (");
  const emptyResult = await empty.tool.execute({ check: "accept" }, "empty-examples");
  expect(emptyResult.ok).toBe(false);
  expect(emptyResult.errorCode).toBe("accept_unavailable");
  expect(empty.calls.asks).toHaveLength(0);
  expect(empty.calls.runs).toHaveLength(0);
  expect(empty.calls.acceptRuns).toBe(0);

  const noRunner = harnessTool({ examples: [cliExample] });
  expect(noRunner.tool.definition.description).not.toContain("accept (");
  const noRunnerResult = await noRunner.tool.execute({ check: "accept" }, "no-runner");
  expect(noRunnerResult.ok).toBe(false);
  expect(noRunnerResult.errorCode).toBe("accept_unavailable");
  expect(noRunner.calls.asks).toHaveLength(0);
  expect(noRunner.calls.runs).toHaveLength(0);
  expect(noRunner.calls.acceptRuns).toBe(0);
});

test("unconfigured accept keeps the legacy ad-hoc command path", async () => {
  const { tool, calls } = harnessTool();
  expect(tool.definition.description).not.toContain("accept (");
  const result = await tool.execute({ check: "accept" }, "accept-adhoc");
  expect(result.ok).toBe(true);
  expect(calls.asks).toHaveLength(1);
  expect(calls.runs).toHaveLength(1);
  expect(calls.runs[0]).toMatchObject({ id: "adhoc", argv: ["accept"] });
  expect(calls.acceptRuns).toBe(0);
});

test("a list emptied before execution refuses accept without approval or spawn", async () => {
  const list: AcceptExample[] = [cliExample];
  const { tool, calls } = harnessTool({ examples: list, runAccept: async () => [acceptDraft()] });
  expect(tool.definition.description).toContain("accept (1 acceptance examples)");
  list.length = 0;
  const result = await tool.execute({ check: "accept" }, "accept-emptied");
  expect(result.ok).toBe(false);
  expect(result.errorCode).toBe("accept_unavailable");
  expect(calls.asks).toHaveLength(0);
  expect(calls.runs).toHaveLength(0);
  expect(calls.acceptRuns).toBe(0);
  expect(calls.records).toHaveLength(0);
});

test("a list populated after definition can run accept at execution", async () => {
  const list: AcceptExample[] = [];
  const { tool, calls } = harnessTool({
    examples: list,
    runAccept: async () => [acceptDraft()],
    grant: { workspace: "/workspace", edits: true, commandIds: ["accept"], grantedAt: "now" },
  });
  expect(tool.definition.description).not.toContain("accept (");
  const before = await tool.execute({ check: "accept" }, "accept-empty-now");
  expect(before.ok).toBe(false);
  expect(before.errorCode).toBe("accept_unavailable");
  list.push(cliExample);
  const after = await tool.execute({ check: "accept" }, "accept-populated");
  expect(after.ok).toBe(true);
  expect(calls.acceptRuns).toBe(1);
  expect(calls.records).toHaveLength(1);
  expect(calls.asks).toHaveLength(0);
});

test("accept bounds each detail to 200 characters and the whole output to 2,500", async () => {
  const { tool } = harnessTool({
    examples: [cliExample],
    runAccept: async () => Array.from({ length: 20 }, (_, index) => acceptDraft({
      checkId: `F${index}`, label: "call: f()", outcome: "fail", tail: "x".repeat(1_000),
    })),
  });
  const result = await tool.execute({ check: "accept" });
  expect(result.output.length).toBeLessThanOrEqual(2_500);
  for (const line of result.output.split("\n")) {
    expect(line.split("x").length - 1).toBeLessThanOrEqual(200);
  }
});

test("a long batch keeps every criterion id/outcome beside an appended plan line", async () => {
  const count = 24;
  const label = `call: ${"L".repeat(240)}`;
  const plan = "Step S2 done (F0..F23 green). Next: S3 · rebuild the CLI · closes F24, F25";
  const { tool, calls } = harnessTool({
    examples: Array.from({ length: count }, (_, index) => ({ ...cliExample, id: `F${index}` })),
    runAccept: async () => Array.from({ length: count }, (_, index) => acceptDraft({
      checkId: `F${index}`, label, outcome: index % 2 === 0 ? "pass" : "fail", tail: "d".repeat(200),
    })),
    afterRecords: () => plan,
  });
  const result = await tool.execute({ check: "accept" });
  expect(result.ok).toBe(true);
  expect(calls.records).toHaveLength(count);
  expect(result.output.length).toBeLessThanOrEqual(2_500);
  expect(result.output).toEndWith(plan);
  const lines = result.output.split("\n");
  expect(lines).toHaveLength(count + 1);
  for (let index = 0; index < count; index++) {
    expect(lines[index]).toStartWith(`F${index} ${index % 2 === 0 ? "pass" : "fail"}`);
    expect(lines[index]!.split("d").length - 1).toBeLessThanOrEqual(200);
  }
});

test("afterRecords text is appended to command and accept results after the records are stored", async () => {
  const command = harnessTool({ afterRecords: () => "Step S2 done (F3 green). Next: S3 · fix · closes F4" });
  const commandResult = await command.tool.execute({ check: "test" }, "cmd-after");
  expect(commandResult.output).toEndWith("Step S2 done (F3 green). Next: S3 · fix · closes F4");
  expect(command.calls.order).toEqual(["record", "after"]);

  const accepted = harnessTool({
    examples: [cliExample, callExample],
    runAccept: async () => [acceptDraft({ checkId: "F3" }), acceptDraft({ checkId: "F4", label: "call: double(2)" })],
    afterRecords: () => "Step S2 done (F3, F4 green). Next: S3",
  });
  const acceptResult = await accepted.tool.execute({ check: "accept" }, "accept-after");
  expect(acceptResult.output).toEndWith("Step S2 done (F3, F4 green). Next: S3");
  expect(accepted.calls.order).toEqual(["record", "record", "after"]);
});

function contestSession(criteria: Criterion[]) {
  let used = false;
  return {
    calls: 0,
    onContest: (id: string, reason: string): string | null => {
      const criterion = criteria.find((item) => item.id === id);
      if (!criterion) return `No criterion ${id}.`;
      if (criterion.method.kind !== "example") return `Criterion ${id} is not an example.`;
      if (used) return "Only one example can be contested this session.";
      used = true;
      criterion.contested = reason;
      return null;
    },
  };
}

test("contest is refused the second time and for non-example criteria", async () => {
  const criteria: Criterion[] = [
    { id: "F1", text: "cli example", method: { kind: "example", exampleId: "F1" }, source: "frame" },
    { id: "F2", text: "command criterion", method: { kind: "command", commandId: "test" }, source: "frame" },
  ];
  const session = contestSession(criteria);
  const tool = createContestTool({
    onContest: (id, reason) => { session.calls += 1; return session.onContest(id, reason); },
  });

  const invalid = await tool.execute({ criterionId: "F1" }, "contest-invalid");
  expect(invalid.ok).toBe(false);
  const tooLong = await tool.execute({ criterionId: "F1", reason: "r".repeat(201) }, "contest-long");
  expect(tooLong.ok).toBe(false);
  expect(session.calls).toBe(0);

  const nonExample = await tool.execute({ criterionId: "F2", reason: "wrong assertion" }, "contest-command");
  expect(nonExample.ok).toBe(false);
  expect(nonExample.output).toContain("not an example");
  expect(criteria[1]!.contested).toBeUndefined();

  const accepted = await tool.execute({ criterionId: "F1", reason: "expected 5400" }, "contest-accepted");
  expect(accepted.ok).toBe(true);
  expect(criteria[0]!.contested).toBe("expected 5400");
  expect(accepted.output).toContain("F1");

  const second = await tool.execute({ criterionId: "F1", reason: "again" }, "contest-second");
  expect(second.ok).toBe(false);
  expect(second.output).toContain("Only one example");
  expect(criteria[0]!.contested).toBe("expected 5400");
});

test("a refused contest does not spend the one allowed contest", async () => {
  const criteria: Criterion[] = [
    { id: "F1", text: "cli example", method: { kind: "example", exampleId: "F1" }, source: "frame" },
  ];
  const session = contestSession(criteria);
  const tool = createContestTool({ onContest: session.onContest });
  expect((await tool.execute({ criterionId: "missing", reason: "nope" }, "contest-missing")).ok).toBe(false);
  const accepted = await tool.execute({ criterionId: "F1", reason: "expected 5400" }, "contest-after-refusal");
  expect(accepted.ok).toBe(true);
  expect(criteria[0]!.contested).toBe("expected 5400");
});
