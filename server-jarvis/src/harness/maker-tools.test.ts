import { expect, spyOn, test } from "bun:test";
import { mkdtemp, readFile, rm, writeFile } from "node:fs/promises";
import { tmpdir } from "node:os";
import path from "node:path";
import { defaultConfig } from "../config";
import { createTurnBudget } from "../orchestration/turn-budget";
import { buildTextToolInstructions } from "../text-tools";
import { runInklingMaker, type HarnessMakerTool } from "./inkling-maker";
import { createHarnessMakerTools } from "./maker-tools";
import { capWorkSegmentBudget, createWorkSegmentApproval } from "./work-session-limits";

function makerTools(projectRoot: string, overrides: Partial<Parameters<typeof createHarnessMakerTools>[0]> = {}) {
  return createHarnessMakerTools({
    config: defaultConfig(projectRoot),
    projectRoot,
    signal: new AbortController().signal,
    runSensors: async () => ({ sensors: [] }),
    codeMode: true,
    ...overrides,
  });
}

async function captureMakerSchema(tools: HarnessMakerTool[]) {
  let responseFormat: unknown;
  const result = await runInklingMaker({
    backend: { base_url: "http://127.0.0.1:1/v1", model: "qwen" },
    signal: new AbortController().signal,
    round: 1,
    prompt: "Report the task outcome.",
    tools,
    recordEvent: () => {},
    request: async (_url, init) => {
      responseFormat = JSON.parse(String(init.body)).response_format;
      return Response.json({ choices: [{ finish_reason: "stop", message: {
        content: JSON.stringify({ action: "finish", summary: "Done" }),
      } }] });
    },
  });
  expect(result.ok).toBe(true);
  return responseFormat;
}

test("code mode off preserves the maker's tool names, response schema, and text instructions", async () => {
  const tools = makerTools(import.meta.dir, { codeMode: false });
  expect(tools.map(({ definition }) => definition.name)).toEqual([
    "read_file", "write_file", "edit_file", "glob", "grep", "list_directory", "run_sensors",
  ]);
  expect(JSON.stringify(await captureMakerSchema(tools))).toMatchSnapshot("maker response format without code mode");
  expect(buildTextToolInstructions(tools.map(({ definition }) => ({
    type: "function", function: definition,
  })))).toMatchSnapshot("maker text tool instructions without code mode");
});

test("the maker response schema admits run_code with findings only when it can mutate", async () => {
  for (const read_only of [false, true]) {
    const schema = await captureMakerSchema(makerTools(import.meta.dir, { read_only })) as {
      json_schema: { schema: { anyOf: Array<{ properties: Record<string, unknown>; required: string[] }> } };
    };
    const option = schema.json_schema.schema.anyOf.find(({ properties }) =>
      (properties.tool as { const: string } | undefined)?.const === "run_code");
    expect(option).toMatchObject({
      properties: {
        action: { const: "tool_call" },
        arguments: { properties: { code: { type: "string" } }, required: ["code"] },
      },
      required: ["action", "tool", "arguments"],
    });
    expect(Object.hasOwn(option!.properties, "findings")).toBe(!read_only);
  }
});

test("read-only maker code mode does not expose ws.define or load the helper library", async () => {
  let helperLibraryLoads = 0;
  const tools = makerTools(import.meta.dir, {
    read_only: true,
    helperLibrary: () => {
      helperLibraryLoads += 1;
      throw new Error("read-only turns must not load writable helpers");
    },
  });
  const runCode = tools.find(({ definition }) => definition.name === "run_code");
  expect(runCode).toBeDefined();
  const result = await runCode!.execute({ code: "typeof ws.define" });
  expect(result.output).toContain('"undefined"');
  expect(helperLibraryLoads).toBe(0);
});

test("run_code returns the ranges read by nested read_file calls", async () => {
  const projectRoot = await mkdtemp(path.join(tmpdir(), "jarvis-maker-nested-reads-"));
  try {
    await writeFile(path.join(projectRoot, "alpha.ts"), "one\ntwo\nthree\n", "utf8");
    await writeFile(path.join(projectRoot, "beta.ts"), "red\ngreen\nblue\n", "utf8");
    const tools = makerTools(projectRoot);
    const runCode = tools.find(({ definition }) => definition.name === "run_code");
    expect(runCode).toBeDefined();
    const result = await runCode!.execute({ code: `
      ws.read("alpha.ts", { offset: 2, limit: 1 });
      ws.read("beta.ts", { offset: 3, limit: 1 });
    ` });
    expect(result.ok).toBe(true);
    expect(result.ranges).toEqual([
      expect.objectContaining({ path: "alpha.ts", from: 2, to: 2, sha256: expect.any(String) }),
      expect.objectContaining({ path: "beta.ts", from: 3, to: 3, sha256: expect.any(String) }),
    ]);
  } finally {
    await rm(projectRoot, { recursive: true, force: true });
  }
});

test("a plain write_file approval extends the segment live deadline with code mode off", async () => {
  const projectRoot = await mkdtemp(path.join(tmpdir(), "jarvis-segment-approval-"));
  try {
    let clock = 1_000_000;
    const deadline = clock + 5_000;
    const budget = createTurnBudget("full_execution", "medium", clock);
    capWorkSegmentBudget(budget, deadline);
    const approval = createWorkSegmentApproval(budget, deadline, () => clock);
    let approvals = 0;
    const tools = makerTools(projectRoot, {
      codeMode: false,
      chat_authority: true,
      requestApproval: approval.wrapApproval(async ({ name }) => {
        approvals++;
        expect(name).toBe("write_file");
        clock += 8_000;
        expect(approval.liveDeadlineAt()).toBe(deadline + 8_000);
        return true;
      }),
    });
    expect(approval.liveDeadlineAt()).toBe(deadline);
    expect(tools.some(({ definition }) => definition.name === "run_code")).toBe(false);
    clock += 100;
    const result = await tools.find(({ definition }) => definition.name === "write_file")!
      .execute({ path: "approved.txt", content: "ok" });
    expect(result.ok, result.output).toBe(true);
    expect(approvals).toBe(1);
    expect(approval.liveDeadlineAt()).toBe(deadline + 8_000);
    expect(budget.deadlineAt).toBe(deadline + 8_000);
    expect(await readFile(path.join(projectRoot, "approved.txt"), "utf8")).toBe("ok");
  } finally {
    await rm(projectRoot, { recursive: true, force: true });
  }
});

test("a denied maker run_code write stops the script before either later write", async () => {
  const projectRoot = await mkdtemp(path.join(tmpdir(), "jarvis-maker-denied-code-"));
  const approvals: unknown[] = [];
  try {
    const tools = makerTools(projectRoot, {
      chat_authority: true,
      requestApproval: async ({ arguments: args }) => {
        approvals.push(args.path);
        return approvals.length > 1;
      },
    });
    const result = await tools.find(({ definition }) => definition.name === "run_code")!.execute({ code: `
      try { ws.write("first.txt", "first"); }
      catch (error) { ws.write("second.txt", "second"); }
      ws.write("third.txt", "third");
    ` });
    expect(result).toMatchObject({ ok: false, errorCode: "approval_rejected", changed: false });
    expect(JSON.parse(result.output)).toMatchObject({
      stopped_at: 1,
      error: expect.stringMatching(/^WsError: write_file:.*rejected by the user/),
      calls: [{ tool: "write_file", path: "first.txt", ok: false }],
    });
    expect(approvals).toEqual(["first.txt"]);
    for (const file of ["first.txt", "second.txt", "third.txt"]) {
      expect(await Bun.file(path.join(projectRoot, file)).exists()).toBe(false);
    }
  } finally {
    await rm(projectRoot, { recursive: true, force: true });
  }
});

test("a later successful maker write clears a caught write's error code", async () => {
  const projectRoot = await mkdtemp(path.join(tmpdir(), "jarvis-maker-recovered-write-"));
  try {
    const tools = makerTools(projectRoot);
    const result = await tools.find(({ definition }) => definition.name === "run_code")!.execute({ code: `
      try { ws.edit("missing.txt", "old", "new"); } catch (error) {}
      ws.write("saved.txt", "ok");
    ` });
    expect(result).toMatchObject({ ok: true, changed: true, path: "saved.txt" });
    expect(JSON.parse(result.output).calls).toEqual([
      { tool: "edit_file", path: "missing.txt", ok: false },
      { tool: "write_file", path: "saved.txt", ok: true },
    ]);
    expect(result).not.toHaveProperty("errorCode");
    expect(await readFile(path.join(projectRoot, "saved.txt"), "utf8")).toBe("ok");
  } finally {
    await rm(projectRoot, { recursive: true, force: true });
  }
});

test("a maker run_code without a live deadline expires ten minutes after the maker starts", async () => {
  const startedAt = Date.now();
  const clock = spyOn(Date, "now").mockReturnValue(startedAt);
  try {
    const tools = makerTools(import.meta.dir);
    const runCode = tools.find(({ definition }) => definition.name === "run_code")!;
    clock.mockReturnValue(startedAt + 600_000);
    const result = await runCode.execute({ code: "42" });
    expect(result.ok).toBe(false);
    expect(result.output).toContain("exceeded the wall deadline");
  } finally {
    clock.mockRestore();
  }
});

test("a maker run_code write asks approval and records the write intent exactly like write_file", async () => {
  const projectRoot = await mkdtemp(path.join(tmpdir(), "jarvis-maker-code-mode-"));
  const approvals: Array<{ name: string; arguments: Record<string, unknown>; policy_source: string }> = [];
  const intents: Array<{ path: string }> = [];
  const settled: Array<{ path: string; changed: boolean }> = [];
  const writtenPaths: string[] = [];
  try {
    const config = defaultConfig(projectRoot);
    config.tools.require_approval = [...config.tools.require_approval, "write_file"];
    const tools = makerTools(projectRoot, {
      config,
      chat_authority: true,
      requestApproval: async (request) => { approvals.push(request); return true; },
      onWriteIntent: (intent) => { intents.push({ path: path.relative(projectRoot, intent.path) }); },
      onWriteSettled: (effect) => { settled.push({ path: path.relative(projectRoot, effect.path), changed: effect.changed }); },
      onMutation: (written) => { writtenPaths.push(written); },
    });
    const write = tools.find(({ definition }) => definition.name === "write_file");
    const runCode = tools.find(({ definition }) => definition.name === "run_code");
    expect(write).toBeDefined();
    expect(runCode).toBeDefined();
    expect(runCode!.definition.description).not.toContain("ws.check()");

    const direct = await write!.execute({ path: "direct.txt", content: "direct" }, "direct-call");
    const scripted = await runCode!.execute({ code: 'ws.write("scripted.txt", "scripted")' }, "script-call");

    expect(direct.ok).toBe(true);
    expect(scripted.ok).toBe(true);
    expect(scripted.changed).toBe(true);
    expect(approvals.map(({ name }) => name)).toEqual(["write_file", "write_file"]);
    expect(approvals.map(({ policy_source }) => policy_source)).toEqual(["tool_requires_approval", "tool_requires_approval"]);
    expect(approvals.map(({ arguments: args }) => args.path)).toEqual(["direct.txt", "scripted.txt"]);
    expect(intents.map(({ path: target }) => target)).toEqual(["direct.txt", "scripted.txt"]);
    expect(settled.map(({ path: target, changed }) => ({ path: target, changed }))).toEqual([
      { path: "direct.txt", changed: true },
      { path: "scripted.txt", changed: true },
    ]);
    expect(writtenPaths).toEqual(["direct.txt", "scripted.txt"]);
    expect(await readFile(path.join(projectRoot, "scripted.txt"), "utf8")).toBe("scripted");
  } finally {
    await rm(projectRoot, { recursive: true, force: true });
  }
});

test("a read-only harness round's run_code cannot write", async () => {
  const projectRoot = await mkdtemp(path.join(tmpdir(), "jarvis-maker-readonly-code-"));
  try {
    const tools = makerTools(projectRoot, { read_only: true });
    const runCode = tools.find(({ definition }) => definition.name === "run_code");
    expect(runCode).toBeDefined();
    expect(runCode!.definition.description).not.toContain("ws.write(");
    expect(runCode!.definition.description).not.toContain("ws.check()");
    const result = await runCode!.execute({ code: 'ws.write("blocked.txt", "no")' });
    expect(result.ok).toBe(false);
    expect(await Bun.file(path.join(projectRoot, "blocked.txt")).exists()).toBe(false);
  } finally {
    await rm(projectRoot, { recursive: true, force: true });
  }
});

test("a scratch probe path written from run_code is refused", async () => {
  const projectRoot = await mkdtemp(path.join(tmpdir(), "jarvis-maker-scratch-code-"));
  try {
    const tools = makerTools(projectRoot);
    const runCode = tools.find(({ definition }) => definition.name === "run_code");
    expect(runCode).toBeDefined();
    expect(runCode!.definition.description).toContain("ws.check()");
    const result = await runCode!.execute({
      code: 'try { ws.write("_probe.ts", "probe"); } catch {} ws.write("later.txt", "no");',
    });
    expect(result.ok).toBe(false);
    expect(result.output).toContain("Scratch probe files are not part of the project");
    expect(JSON.parse(result.output)).toMatchObject({
      stopped_at: 1,
      calls: [{ tool: "write_file", path: "_probe.ts", ok: false }],
    });
    expect(await Bun.file(path.join(projectRoot, "_probe.ts")).exists()).toBe(false);
    expect(await Bun.file(path.join(projectRoot, "later.txt")).exists()).toBe(false);
  } finally {
    await rm(projectRoot, { recursive: true, force: true });
  }
});

test("a maker run_code deadline advances while its write approval is pending", async () => {
  const projectRoot = await mkdtemp(path.join(tmpdir(), "jarvis-maker-approval-deadline-"));
  let approvalStartedAt: number | undefined;
  let pausedForMs = 0;
  let deadlineReads = 0;
  const deadlineAt = Date.now() + 1_500;
  try {
    const config = defaultConfig(projectRoot);
    config.tools.require_approval = [...config.tools.require_approval, "write_file"];
    const tools = makerTools(projectRoot, {
      config,
      chat_authority: true,
      wallDeadlineAt: () => {
        deadlineReads++;
        return deadlineAt + pausedForMs + (approvalStartedAt === undefined ? 0 : Date.now() - approvalStartedAt);
      },
      requestApproval: async () => {
        approvalStartedAt = Date.now();
        await new Promise((resolve) => setTimeout(resolve, 1_800));
        pausedForMs += Date.now() - approvalStartedAt;
        approvalStartedAt = undefined;
        return true;
      },
    });
    const runCode = tools.find(({ definition }) => definition.name === "run_code");
    expect(runCode).toBeDefined();
    const result = await runCode!.execute({ code: 'ws.write("approved-late.txt", "ok")' });
    expect(result.ok).toBe(true);
    expect(deadlineReads).toBeGreaterThan(2);
    expect(await readFile(path.join(projectRoot, "approved-late.txt"), "utf8")).toBe("ok");
  } finally {
    await rm(projectRoot, { recursive: true, force: true });
  }
});

test("midWorkChecks offers run_sensors to a chat maker without changing the flag-off or read-only lists", () => {
  const names = (overrides: Partial<Parameters<typeof createHarnessMakerTools>[0]>) =>
    makerTools(import.meta.dir, { codeMode: false, ...overrides }).map(({ definition }) => definition.name);
  expect(names({ chat_authority: true })).not.toContain("run_sensors");
  expect(names({ chat_authority: true, midWorkChecks: true })).toContain("run_sensors");
  expect(names({ read_only: true, midWorkChecks: true })).not.toContain("run_sensors");
});

test("stage tools omit exact-text editors, retain write_file, and append stage extras", () => {
  const extraTools: HarnessMakerTool[] = ["run_check", "edit_lines"].map((name) => ({
    definition: { name, description: name, parameters: { type: "object", properties: {}, required: [] } },
    execute: async () => ({ ok: true, output: "" }),
  }));
  const defaults = makerTools(import.meta.dir, { codeMode: false, chat_authority: true });
  const stage = makerTools(import.meta.dir, {
    codeMode: false, chat_authority: true, stageTools: true, extraTools,
  });
  const names = (tools: HarnessMakerTool[]) => tools.map(({ definition }) => definition.name);

  expect(names(defaults)).toEqual([
    "read_file", "write_file", "edit_file", "multi_edit", "glob", "grep", "list_directory",
  ]);
  expect(names(stage)).toEqual([
    "read_file", "write_file", "glob", "grep", "list_directory", "run_check", "edit_lines",
  ]);
  expect((stage.find(({ definition }) => definition.name === "write_file")!.definition.parameters as {
    properties: Record<string, unknown>;
  }).properties).toHaveProperty("overwrite");
  expect((defaults.find(({ definition }) => definition.name === "write_file")!.definition.parameters as {
    properties: Record<string, unknown>;
  }).properties).not.toHaveProperty("overwrite");
});

test("mid-work run_sensors renders located failure evidence instead of raw JSON", async () => {
  const tools = makerTools(import.meta.dir, {
    chat_authority: true, midWorkChecks: true, codeMode: false,
    runSensors: async () => ({
      counter_vector: { typecheck: 2 },
      sensors: [{
        sensor_id: "typecheck", status: "nonzero", counter: 2, exit_code: 1,
        stdout: "src/broken.ts(7,3): error TS2322: Type 'string' is not assignable to type 'number'.",
      }],
    }),
  });
  const result = await tools.find(({ definition }) => definition.name === "run_sensors")!.execute({});
  expect(result.ok).toBe(true);
  expect(result.output).toContain("typecheck: failed");
  expect(result.output).toContain("src/broken.ts:7:3");
  expect(result.output).toContain("Type 'string' is not assignable to type 'number'");
  expect(result.output).not.toContain("counter_vector");
  expect(result.output.length).toBeLessThanOrEqual(2_500);
});

test("mid-work run_sensors treats unapproved and not-applicable sensors as evidence, not failure", async () => {
  const tools = makerTools(import.meta.dir, {
    chat_authority: true, midWorkChecks: true, codeMode: false,
    runSensors: async () => ({
      counter_vector: {},
      sensors: [
        { sensor_id: "python_unittest", status: "unapproved", counter: null, exit_code: null },
        { sensor_id: "browser_interaction", status: "not_applicable", counter: null, exit_code: null },
      ],
    }),
  });
  const result = await tools.find(({ definition }) => definition.name === "run_sensors")!.execute({});
  expect(result.ok).toBe(true);
  expect(result.output).toContain("python_unittest: not approved");
  expect(result.output).toContain("browser_interaction: not applicable");
  expect(result.output.length).toBeLessThanOrEqual(2_500);
});

test("mid-work run_sensors caps the whole rendered output at 2,500 characters", async () => {
  const tools = makerTools(import.meta.dir, {
    chat_authority: true, midWorkChecks: true, codeMode: false,
    runSensors: async () => ({
      counter_vector: {},
      sensors: Array.from({ length: 20 }, (_, index) => ({
        sensor_id: `check_${index}`, status: "failed" as const, counter: 9, exit_code: 1,
        stdout: `src/broken${index}.ts(${index + 1},3): error TS2322: ${"long diagnostic ".repeat(40)}`,
      })),
    }),
  });
  const result = await tools.find(({ definition }) => definition.name === "run_sensors")!.execute({});
  expect(result.ok).toBe(true);
  expect(result.output.length).toBe(2_500);
});
