import { expect, test } from "bun:test";
import { mkdtempSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { StopCauseError } from "../../orchestration/turn-budget";
import {
  replanFront,
  runFront,
  type FrontAsk,
  type FrontInput,
  type FrontTurn,
} from "./front";
import { STAGE_PAGES } from "./quality";
import type { ToolProbe } from "./survey";
import type { ContractCommand, Criterion, SessionGrant } from "./types";

const testCommand: ContractCommand = {
  id: "test",
  argv: ["bun", "test"],
  label: "bun test",
  timeoutMs: 180_000,
  family: "node",
};

const cargoCommand: ContractCommand = {
  id: "cargo_test",
  argv: ["cargo", "test"],
  label: "cargo test",
  timeoutMs: 600_000,
  family: "rust",
};

const okProbe: ToolProbe = async () => ({ available: true, version: "1.0.0" });
const cargoMissingProbe: ToolProbe = async (tool) =>
  tool === "cargo" ? { available: false, version: null } : { available: true, version: "1.0.0" };

type ScriptEntry =
  | string
  | Error
  | { raw: string; promptTokens?: number; completionTokens?: number };

function scriptedAsk(entries: ScriptEntry[]) {
  const turns: FrontTurn[] = [];
  let index = 0;
  const ask: FrontAsk = async (turn) => {
    turns.push(turn);
    const entry = entries[index++];
    if (entry === undefined) throw new Error(`no scripted reply for ${turn.stage}`);
    if (entry instanceof Error) throw entry;
    if (typeof entry === "string") return { raw: entry, promptTokens: 10, completionTokens: 20 };
    return entry;
  };
  return { ask, turns };
}

function commandCriterion(id: string, commandId: string, text: string): Criterion {
  return { id, text, method: { kind: "command", commandId }, source: "derived" };
}

function judgedCriterion(id: string, text: string): Criterion {
  return { id, text, method: { kind: "judged_at_review" }, source: "derived" };
}

function frameReply(
  criteria: Array<{ text: string; method: string; commandId: string; path: string }>,
  commands: Array<{ id: string; argv: string[] }> = [],
): string {
  return JSON.stringify({ criteria, commands });
}

function planReply(observation = "command:test", overrides: Record<string, unknown> = {}): string {
  return JSON.stringify({
    steps: [
      {
        intent: "create the parser",
        files: ["src/a.ts"],
        prediction: "the parser module exists",
        observation,
      },
    ],
    extras: ["add usage docs"],
    ...overrides,
  });
}

function makeRoot(): string {
  const root = mkdtempSync(join(tmpdir(), "jarvis-front-"));
  writeFileSync(join(root, "a.ts"), "export const a = 1;\n");
  return root;
}

function makeGrant(root: string): SessionGrant {
  return {
    workspace: root,
    edits: true,
    commandIds: ["test"],
    grantedAt: "2026-12-12T00:00:00.000Z",
  };
}

function addendumSpy(approved: boolean) {
  const calls: ContractCommand[][] = [];
  const fn = async (commands: ContractCommand[]): Promise<boolean> => {
    calls.push(commands);
    return approved;
  };
  return { fn, calls };
}

function baseInput(overrides: Partial<FrontInput> = {}): FrontInput {
  const root = overrides.root ?? makeRoot();
  return {
    request: "add a parser flag",
    kind: "build",
    root,
    files: ["src/a.ts"],
    floor: [commandCriterion("R1", "test", "the test suite passes")],
    detected: [testCommand],
    packageJson: null,
    browserAllowed: true,
    qualityCore: false,
    contentHash: "hash-1",
    probe: okProbe,
    ask: async () => ({ raw: "{}" }),
    isCancelled: () => false,
    grant: null,
    askGrantAddendum: async () => true,
    ...overrides,
    root,
  };
}

const pytestDraftFrame = frameReply(
  [{ text: "python tests pass", method: "command", commandId: "pytest", path: "" }],
  [{ id: "pytest", argv: ["python", "-m", "pytest", "-q"] }],
);

test("happy path: frame adds a criterion and an allowlisted command, plan is accepted", async () => {
  const root = makeRoot();
  const grant = makeGrant(root);
  const addendum = addendumSpy(true);
  const scripted = scriptedAsk([pytestDraftFrame, planReply("command:pytest")]);

  const result = await runFront(baseInput({
    root,
    grant,
    ask: scripted.ask,
    askGrantAddendum: addendum.fn,
  }));

  expect(result.criteria.map((criterion) => criterion.id)).toContain("F1");
  expect(result.criteria.find((criterion) => criterion.id === "F1")).toEqual({
    id: "F1",
    text: "python tests pass",
    method: { kind: "command", commandId: "pytest" },
    source: "frame",
  });
  expect(result.commands.map((command) => command.id)).toContain("pytest");
  expect(result.steps.length).toBeGreaterThan(0);
  expect(result.traces.map((trace) => trace.stage)).toEqual(["frame", "survey", "plan"]);
  for (const trace of result.traces) {
    expect(typeof trace.usage?.durationMs).toBe("number");
    expect(trace.usage!.durationMs).toBeGreaterThanOrEqual(0);
  }
  expect(addendum.calls).toHaveLength(1);
  expect(addendum.calls[0]).toHaveLength(1);
  expect(addendum.calls[0]![0]).toEqual({
    id: "pytest",
    argv: ["python", "-m", "pytest", "-q"],
    label: "python -m pytest -q",
    timeoutMs: 180_000,
    family: "python",
  });
  const frameTurn = scripted.turns.find((turn) => turn.stage === "frame")!;
  const planTurn = scripted.turns.find((turn) => turn.stage === "plan")!;
  expect(frameTurn.schemaName).toBe("stage_frame");
  expect(frameTurn.maxTokens).toBe(700);
  expect(planTurn.schemaName).toBe("stage_plan");
  expect(planTurn.maxTokens).toBe(900);
});

test("an unrunnable command triggers exactly one frame repair", async () => {
  const root = makeRoot();
  const first = frameReply(
    [{ text: "rust things work", method: "judged_at_review", commandId: "", path: "" }],
  );
  const second = frameReply(
    [{ text: "the output file exists", method: "file_present", commandId: "", path: "src/a.ts" }],
  );
  const scripted = scriptedAsk([first, second, planReply("file:src/a.ts")]);

  const result = await runFront(baseInput({
    root,
    probe: cargoMissingProbe,
    floor: [commandCriterion("R1", "cargo_test", "rust tests pass")],
    detected: [cargoCommand],
    ask: scripted.ask,
  }));

  const frameTurns = scripted.turns.filter((turn) => turn.stage === "frame");
  expect(frameTurns).toHaveLength(2);
  expect(frameTurns[1]!.user).toContain("cargo was not found");
  expect(
    result.criteria.some(
      (criterion) => criterion.method.kind === "command" && criterion.method.commandId === "cargo_test",
    ),
  ).toBe(false);
  expect(result.commands.map((command) => command.id)).not.toContain("cargo_test");
  const frameTrace = result.traces.find((trace) => trace.stage === "frame")!;
  expect((frameTrace.output as { repaired: boolean }).repaired).toBe(true);
});

test("still unrunnable after repair: criterion is downgraded with the reason and the gap is recorded when nothing executable remains", async () => {
  const root = makeRoot();
  const judged = frameReply(
    [{ text: "rust things work", method: "judged_at_review", commandId: "", path: "" }],
  );
  const scripted = scriptedAsk([judged, judged, planReply("file:src/a.ts")]);

  const result = await runFront(baseInput({
    root,
    probe: cargoMissingProbe,
    floor: [commandCriterion("R1", "cargo_test", "rust tests pass")],
    detected: [cargoCommand],
    ask: scripted.ask,
  }));

  const criterion = result.criteria.find((item) => item.id === "R1")!;
  expect(criterion.method).toEqual({ kind: "judged_at_review" });
  expect(criterion.text.endsWith("[cannot be run here: cargo was not found on this machine]")).toBe(true);
  expect(result.gaps).toContain("G-no-executable-check");
});

test("no executable criterion triggers one repair, then a gap", async () => {
  const root = makeRoot();
  const judged = frameReply(
    [{ text: "the style looks right", method: "judged_at_review", commandId: "", path: "" }],
  );
  const scripted = scriptedAsk([judged, judged, planReply("file:src/a.ts")]);

  const result = await runFront(baseInput({
    root,
    floor: [judgedCriterion("R1", "the CLI behaves as requested")],
    detected: [],
    ask: scripted.ask,
  }));

  const frameTurns = scripted.turns.filter((turn) => turn.stage === "frame");
  expect(frameTurns).toHaveLength(2);
  expect(frameTurns[1]!.user).toContain("no criterion has an executable observation");
  expect(result.gaps).toContain("G-no-executable-check");
  expect(result.criteria.every((criterion) => criterion.method.kind === "judged_at_review")).toBe(true);
});

test("a garbage frame reply falls back to the floor, and a thrown frame ask is caught", async () => {
  const root = makeRoot();
  const floor = [commandCriterion("R1", "test", "the test suite passes")];

  const garbage = scriptedAsk(["this is not json", planReply()]);
  const garbageResult = await runFront(baseInput({
    root,
    floor,
    detected: [testCommand],
    ask: garbage.ask,
  }));
  expect(garbageResult.criteria).toEqual(floor);
  expect(garbageResult.commands).toEqual([testCommand]);
  expect(garbage.turns.filter((turn) => turn.stage === "frame")).toHaveLength(1);
  const garbageTrace = garbageResult.traces.find((trace) => trace.stage === "frame")!;
  const garbageOutput = garbageTrace.output as { notes: string[] };
  expect(garbageOutput.notes.join("\n")).toContain("frame failed:");

  const thrown = scriptedAsk([new Error("model down"), planReply()]);
  const thrownResult = await runFront(baseInput({
    root,
    floor,
    detected: [testCommand],
    ask: thrown.ask,
  }));
  expect(thrownResult.criteria).toEqual(floor);
  expect(thrownResult.commands).toEqual([testCommand]);
  const thrownTrace = thrownResult.traces.find((trace) => trace.stage === "frame")!;
  const thrownOutput = thrownTrace.output as { notes: string[] };
  expect(thrownOutput.notes.join("\n")).toContain("frame failed: model down");
});

test("a garbage first frame reply sends no repair turn even when the floor would trigger one", async () => {
  const root = makeRoot();
  const floor = [judgedCriterion("R1", "the CLI behaves as requested")];

  const garbage = scriptedAsk(["this is not json", planReply("file:src/a.ts")]);
  const garbageResult = await runFront(baseInput({
    root,
    floor,
    detected: [],
    ask: garbage.ask,
  }));
  expect(garbage.turns.filter((turn) => turn.stage === "frame")).toHaveLength(1);
  expect(garbageResult.criteria).toEqual(floor);
  const garbageTrace = garbageResult.traces.find((trace) => trace.stage === "frame")!;
  const garbageOutput = garbageTrace.output as { notes: string[]; repaired: boolean };
  expect(garbageOutput.notes.join("\n")).toContain("frame failed:");
  expect(garbageOutput.repaired).toBe(false);

  const thrown = scriptedAsk([new Error("model down"), planReply("file:src/a.ts")]);
  const thrownResult = await runFront(baseInput({
    root,
    floor,
    detected: [],
    ask: thrown.ask,
  }));
  expect(thrown.turns.filter((turn) => turn.stage === "frame")).toHaveLength(1);
  expect(thrownResult.criteria).toEqual(floor);
});

test("a failed frame repair keeps the first validated frame instead of the floor", async () => {
  const root = makeRoot();
  const first = frameReply(
    [{ text: "rust things work", method: "judged_at_review", commandId: "", path: "" }],
  );
  const frameInput = {
    root,
    probe: cargoMissingProbe,
    floor: [commandCriterion("R1", "cargo_test", "rust tests pass")],
    detected: [cargoCommand],
  };

  const garbageRepair = scriptedAsk([first, "this is not json", planReply("file:src/a.ts")]);
  const garbageResult = await runFront(baseInput({ ...frameInput, ask: garbageRepair.ask }));
  expect(garbageRepair.turns.filter((turn) => turn.stage === "frame")).toHaveLength(2);
  expect(
    garbageResult.criteria.some((criterion) => criterion.id === "F1" && criterion.text === "rust things work"),
  ).toBe(true);
  expect(garbageResult.commands.map((command) => command.id)).not.toContain("cargo_test");
  const garbageTrace = garbageResult.traces.find((trace) => trace.stage === "frame")!;
  expect((garbageTrace.output as { notes: string[] }).notes.join("\n")).not.toContain("frame failed:");

  const thrownRepair = scriptedAsk([first, new Error("repair boom"), planReply("file:src/a.ts")]);
  const thrownResult = await runFront(baseInput({ ...frameInput, ask: thrownRepair.ask }));
  expect(thrownRepair.turns.filter((turn) => turn.stage === "frame")).toHaveLength(2);
  expect(
    thrownResult.criteria.some((criterion) => criterion.id === "F1" && criterion.text === "rust things work"),
  ).toBe(true);
  expect(thrownResult.commands.map((command) => command.id)).not.toContain("cargo_test");
});

test("declined addendum drops drafted commands and downgrades their criteria; the grant is unchanged", async () => {
  const root = makeRoot();
  const grant = makeGrant(root);
  const addendum = addendumSpy(false);
  const scripted = scriptedAsk([pytestDraftFrame, planReply()]);

  const result = await runFront(baseInput({
    root,
    grant,
    ask: scripted.ask,
    askGrantAddendum: addendum.fn,
  }));

  expect(addendum.calls).toHaveLength(1);
  expect(result.commands.map((command) => command.id)).not.toContain("pytest");
  const drafted = result.criteria.find((criterion) => criterion.id === "F1")!;
  expect(drafted.method).toEqual({ kind: "judged_at_review" });
  expect(drafted.text.endsWith("[cannot be run here: the owner did not approve it]")).toBe(true);
  expect(result.grant).toBe(grant);
  expect(result.grant!.commandIds).toEqual(["test"]);
});

test("a declined addendum that leaves nothing executable records the gap and the frame trace shows executable:false", async () => {
  const root = makeRoot();
  const grant = makeGrant(root);
  const addendum = addendumSpy(false);
  const scripted = scriptedAsk([pytestDraftFrame, planReply("file:src/a.ts")]);

  const result = await runFront(baseInput({
    root,
    floor: [judgedCriterion("R1", "the CLI behaves as requested")],
    detected: [],
    grant,
    ask: scripted.ask,
    askGrantAddendum: addendum.fn,
  }));

  expect(addendum.calls).toHaveLength(1);
  expect(result.commands.map((command) => command.id)).not.toContain("pytest");
  expect(result.gaps.filter((gap) => gap === "G-no-executable-check")).toHaveLength(1);
  const frameTrace = result.traces.find((trace) => trace.stage === "frame")!;
  const output = frameTrace.output as { criteria: Criterion[]; executable: boolean };
  expect(output.executable).toBe(false);
  const drafted = output.criteria.find((criterion) => criterion.id === "F1")!;
  expect(drafted.method).toEqual({ kind: "judged_at_review" });
  expect(drafted.text.endsWith("[cannot be run here: the owner did not approve it]")).toBe(true);
});

test("approved addendum adds the ids to a copy of the grant", async () => {
  const root = makeRoot();
  const grant = makeGrant(root);
  const addendum = addendumSpy(true);
  const scripted = scriptedAsk([pytestDraftFrame, planReply("command:pytest")]);

  const result = await runFront(baseInput({
    root,
    grant,
    ask: scripted.ask,
    askGrantAddendum: addendum.fn,
  }));

  expect(result.grant).not.toBe(grant);
  expect(result.grant!.commandIds).toEqual(["test", "pytest"]);
  expect(grant.commandIds).toEqual(["test"]);
  expect(result.commands.map((command) => command.id)).toContain("pytest");
});

test("approved addendum dedupes ids in the grant commandIds", async () => {
  const root = makeRoot();
  const grant: SessionGrant = { ...makeGrant(root), commandIds: ["test", "test"] };
  const addendum = addendumSpy(true);
  const scripted = scriptedAsk([pytestDraftFrame, planReply("command:pytest")]);

  const result = await runFront(baseInput({
    root,
    grant,
    ask: scripted.ask,
    askGrantAddendum: addendum.fn,
  }));

  expect(result.grant!.commandIds).toEqual(["test", "pytest"]);
  expect(grant.commandIds).toEqual(["test", "test"]);
});

test("no grant: no addendum prompt and drafted commands stay", async () => {
  const root = makeRoot();
  const addendum = addendumSpy(true);
  const scripted = scriptedAsk([pytestDraftFrame, planReply("command:pytest")]);

  const result = await runFront(baseInput({
    root,
    grant: null,
    ask: scripted.ask,
    askGrantAddendum: addendum.fn,
  }));

  expect(addendum.calls).toHaveLength(0);
  expect(result.grant).toBeNull();
  expect(result.commands.map((command) => command.id)).toContain("pytest");
  expect(result.criteria.find((criterion) => criterion.id === "F1")?.method).toEqual({
    kind: "command",
    commandId: "pytest",
  });
});

test("no addendum prompt when every command was detected", async () => {
  const root = makeRoot();
  const addendum = addendumSpy(true);
  const judged = frameReply(
    [{ text: "the CLI still works", method: "judged_at_review", commandId: "", path: "" }],
  );
  const scripted = scriptedAsk([judged, planReply()]);

  const result = await runFront(baseInput({
    root,
    grant: makeGrant(root),
    ask: scripted.ask,
    askGrantAddendum: addendum.fn,
  }));

  expect(addendum.calls).toHaveLength(0);
  expect(result.commands.map((command) => command.id)).toEqual(["test"]);
});

test("plan invalid twice gives no steps and an accepted:false trace with the problems", async () => {
  const root = makeRoot();
  const judged = frameReply(
    [{ text: "the CLI still works", method: "judged_at_review", commandId: "", path: "" }],
  );
  const scripted = scriptedAsk([judged, planReply("command:nope"), planReply("command:nope")]);

  const result = await runFront(baseInput({ root, ask: scripted.ask }));

  expect(result.steps).toEqual([]);
  expect(result.extras).toEqual([]);
  expect(scripted.turns.filter((turn) => turn.stage === "plan")).toHaveLength(2);
  const planTrace = result.traces.find((trace) => trace.stage === "plan")!;
  const output = planTrace.output as { steps: unknown[]; accepted: boolean; problems: string[] };
  expect(output.accepted).toBe(false);
  expect(output.problems.length).toBeGreaterThan(0);
  expect(output.problems.join("\n")).toContain("nope");
});

test("plan repair succeeds on the second reply", async () => {
  const root = makeRoot();
  const judged = frameReply(
    [{ text: "the CLI still works", method: "judged_at_review", commandId: "", path: "" }],
  );
  const scripted = scriptedAsk([judged, planReply("command:nope"), planReply()]);

  const result = await runFront(baseInput({ root, ask: scripted.ask }));

  expect(result.steps.length).toBeGreaterThan(0);
  expect(scripted.turns.filter((turn) => turn.stage === "plan")).toHaveLength(2);
  const planTrace = result.traces.find((trace) => trace.stage === "plan")!;
  const output = planTrace.output as { accepted: boolean; problems: string[] };
  expect(output.accepted).toBe(true);
  expect(output.problems).toEqual([]);
});

test("a thrown plan ask gives no steps", async () => {
  const root = makeRoot();
  const judged = frameReply(
    [{ text: "the CLI still works", method: "judged_at_review", commandId: "", path: "" }],
  );
  const scripted = scriptedAsk([judged, new Error("plan boom")]);

  const result = await runFront(baseInput({ root, ask: scripted.ask }));

  expect(result.steps).toEqual([]);
  expect(result.extras).toEqual([]);
  expect(scripted.turns.filter((turn) => turn.stage === "plan")).toHaveLength(1);
  const planTrace = result.traces.find((trace) => trace.stage === "plan")!;
  const output = planTrace.output as { accepted: boolean; problems: string[] };
  expect(output.accepted).toBe(false);
  expect(output.problems.join("\n")).toContain("plan boom");
});

test("qualityCore on puts the plan page into the plan user text; off does not", async () => {
  const root = makeRoot();
  const judged = frameReply(
    [{ text: "the CLI still works", method: "judged_at_review", commandId: "", path: "" }],
  );

  const on = scriptedAsk([judged, planReply()]);
  await runFront(baseInput({ root, qualityCore: true, ask: on.ask }));
  const onTurn = on.turns.find((turn) => turn.stage === "plan")!;
  expect(onTurn.user).toContain(STAGE_PAGES.plan);

  const off = scriptedAsk([judged, planReply()]);
  await runFront(baseInput({ root, qualityCore: false, ask: off.ask }));
  const offTurn = off.turns.find((turn) => turn.stage === "plan")!;
  expect(`${offTurn.system}\n${offTurn.user}`).not.toContain(STAGE_PAGES.plan);
});

test("replanFront sends statuses and reason and returns new steps", async () => {
  const scripted = scriptedAsk([planReply()]);
  const result = await replanFront({
    request: "add a parser flag",
    kind: "build",
    criteria: [commandCriterion("R1", "test", "the test suite passes")],
    commands: [testCommand],
    facts: {
      contentHash: "hash-1",
      files: [],
      filesOmitted: 0,
      toolchain: [{ tool: "bun", available: true, version: "1.3.2" }],
      commandChecks: [],
    },
    factsText: "Toolchain: bun 1.3.2",
    statuses: "S1 done, S2 open",
    reason: "typecheck still fails",
    qualityCore: false,
    browserAllowed: true,
    ask: scripted.ask,
    isCancelled: () => false,
  });

  expect(result.steps.length).toBeGreaterThan(0);
  expect(result.steps[0]!.id).toBe("S1");
  expect(scripted.turns).toHaveLength(1);
  expect(scripted.turns[0]!.stage).toBe("plan");
  expect(scripted.turns[0]!.user).toContain("S1 done, S2 open");
  expect(scripted.turns[0]!.user).toContain("typecheck still fails");
  expect(result.traces.map((trace) => trace.stage)).toEqual(["plan"]);
});

test("an abort error is rethrown", async () => {
  const root = makeRoot();
  const judged = frameReply(
    [{ text: "the CLI still works", method: "judged_at_review", commandId: "", path: "" }],
  );

  const abortError = new Error("aborted by the owner");
  abortError.name = "AbortError";
  const scriptedAbort = scriptedAsk([abortError]);
  let caughtAbort: unknown;
  try {
    await runFront(baseInput({ root, ask: scriptedAbort.ask, isCancelled: () => true }));
  } catch (error) {
    caughtAbort = error;
  }
  expect(caughtAbort).toBe(abortError);

  const stopError = new StopCauseError("user_cancelled");
  const scriptedStop = scriptedAsk([stopError]);
  let caughtStop: unknown;
  try {
    await runFront(baseInput({ root, ask: scriptedStop.ask, isCancelled: () => true }));
  } catch (error) {
    caughtStop = error;
  }
  expect(caughtStop).toBe(stopError);

  const planAbort = new Error("plan aborted");
  planAbort.name = "AbortError";
  const scriptedPlanAbort = scriptedAsk([judged, planAbort]);
  let caughtPlan: unknown;
  try {
    await runFront(baseInput({ root, ask: scriptedPlanAbort.ask, isCancelled: () => true }));
  } catch (error) {
    caughtPlan = error;
  }
  expect(caughtPlan).toBe(planAbort);
});

test("a stalled_model stop cause falls back when the session is not cancelled and rethrows when it is", async () => {
  const root = makeRoot();
  const floor = [commandCriterion("R1", "test", "the test suite passes")];

  const stalledFrame = scriptedAsk([new StopCauseError("stalled_model"), planReply()]);
  const frameResult = await runFront(baseInput({
    root,
    floor,
    detected: [testCommand],
    ask: stalledFrame.ask,
    isCancelled: () => false,
  }));
  expect(frameResult.criteria).toEqual(floor);
  expect(frameResult.commands).toEqual([testCommand]);
  expect(stalledFrame.turns.filter((turn) => turn.stage === "frame")).toHaveLength(1);
  const frameTrace = frameResult.traces.find((trace) => trace.stage === "frame")!;
  expect((frameTrace.output as { notes: string[] }).notes.join("\n")).toContain("frame failed: stalled model");

  const judged = frameReply(
    [{ text: "the CLI still works", method: "judged_at_review", commandId: "", path: "" }],
  );
  const stalledPlan = scriptedAsk([judged, new StopCauseError("stalled_model")]);
  const planResult = await runFront(baseInput({
    root,
    ask: stalledPlan.ask,
    isCancelled: () => false,
  }));
  expect(planResult.steps).toEqual([]);
  expect(planResult.extras).toEqual([]);
  expect(stalledPlan.turns.filter((turn) => turn.stage === "plan")).toHaveLength(1);
  const planTrace = planResult.traces.find((trace) => trace.stage === "plan")!;
  const planOutput = planTrace.output as { accepted: boolean; problems: string[] };
  expect(planOutput.accepted).toBe(false);
  expect(planOutput.problems.join("\n")).toContain("stalled model");

  const cancelledStall = new StopCauseError("stalled_model");
  const scriptedCancelled = scriptedAsk([cancelledStall]);
  let caught: unknown;
  try {
    await runFront(baseInput({
      root,
      ask: scriptedCancelled.ask,
      isCancelled: () => true,
    }));
  } catch (error) {
    caught = error;
  }
  expect(caught).toBe(cancelledStall);
});

test("the survey trace carries the baseline when one is supplied and omits it otherwise", async () => {
  const root = makeRoot();
  const judged = frameReply(
    [{ text: "the CLI still works", method: "judged_at_review", commandId: "", path: "" }],
  );
  const baseline = { ran: true, check: "unittest", outcome: "fail", durationMs: 12, recorded: true };

  const withBaseline = scriptedAsk([judged, planReply("file:src/a.ts")]);
  const withResult = await runFront(baseInput({
    root,
    ask: withBaseline.ask,
    baseline,
  }));
  const withSurvey = withResult.traces.find((trace) => trace.stage === "survey")!;
  expect((withSurvey.output as { baseline?: unknown }).baseline).toEqual(baseline);

  const withoutBaseline = scriptedAsk([judged, planReply("file:src/a.ts")]);
  const withoutResult = await runFront(baseInput({ root, ask: withoutBaseline.ask }));
  const withoutSurvey = withoutResult.traces.find((trace) => trace.stage === "survey")!;
  expect(withoutSurvey.output).not.toHaveProperty("baseline");
});
