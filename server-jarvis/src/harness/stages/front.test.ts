import { expect, test } from "bun:test";
import { mkdtempSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { StopCauseError } from "../../orchestration/turn-budget";
import {
  runFront,
  type FrontAsk,
  type FrontInput,
  type FrontPlanArgs,
  type FrontTurn,
} from "./front";
import { frameSchema, type FrameDraftV2 } from "./frame";
import type { ToolProbe } from "./survey";
import type { ContractCommand, Criterion, PlanStep, SessionGrant } from "./types";

const TRUNCATION_LINE =
  "Your reply was cut off at the token limit. Use fewer items and one short sentence per text field.";

const testCommand: ContractCommand = {
  id: "test",
  argv: ["bun", "test"],
  label: "bun test",
  timeoutMs: 180_000,
  family: "node",
};

const okProbe: ToolProbe = async () => ({ available: true, version: "1.0.0" });

type ScriptEntry = string | Error | { raw: string; truncated?: boolean; promptTokens?: number; completionTokens?: number };

function scriptedAsk(entries: ScriptEntry[]) {
  const turns: FrontTurn[] = [];
  let index = 0;
  const ask: FrontAsk = async (turn) => {
    turns.push(turn);
    const entry = entries[index++];
    if (entry === undefined) throw new Error(`no scripted reply for ${turn.stage}`);
    if (entry instanceof Error) throw entry;
    if (typeof entry === "string") return { raw: entry, truncated: false, promptTokens: 10, completionTokens: 20 };
    return {
      raw: entry.raw,
      truncated: entry.truncated === true,
      ...(entry.promptTokens !== undefined ? { promptTokens: entry.promptTokens } : {}),
      ...(entry.completionTokens !== undefined ? { completionTokens: entry.completionTokens } : {}),
    };
  };
  return { ask, turns };
}

function commandCriterion(id: string, commandId: string, text: string): Criterion {
  return { id, text, method: { kind: "command", commandId }, source: "derived" };
}

function judgedCriterion(id: string, text: string): Criterion {
  return { id, text, method: { kind: "judged_at_review" }, source: "derived" };
}

/** A valid v2 Frame reply; `from` values must be words from the request. */
function frameV2(overrides: Partial<FrameDraftV2> = {}): FrameDraftV2 {
  return {
    entry: { runtime: "bun", path: "main.ts" },
    suite: "none",
    plannedFiles: [],
    cliExamples: [],
    callExamples: [],
    namedTests: [],
    judged: [],
    constraints: [],
    extras: [],
    ...overrides,
  };
}

const REQUEST = "greets names and prints a summary";
const frameReply = (draft: FrameDraftV2): string => JSON.stringify(draft);

function makeRoot(withFiles = true): string {
  const root = mkdtempSync(join(tmpdir(), "jarvis-front-"));
  if (withFiles) writeFileSync(join(root, "main.ts"), "export const a = 1;\n");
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
  const calls: string[][] = [];
  const fn = async (labels: string[]): Promise<boolean> => {
    calls.push(labels);
    return approved;
  };
  return { fn, calls };
}

interface PlanCall {
  args: FrontPlanArgs;
}

function planSpy(steps: PlanStep[] = []) {
  const calls: PlanCall[] = [];
  const plan = async (args: FrontPlanArgs) => {
    calls.push({ args });
    return {
      steps,
      traces: [{
        stage: "plan",
        refs: steps.map((step) => step.id),
        output: { steps, accepted: true, problems: [] },
        usage: { durationMs: 0 },
      }],
    };
  };
  return { plan, calls };
}

function baseInput(overrides: Partial<FrontInput> = {}): FrontInput {
  const root = overrides.root ?? makeRoot();
  return {
    request: REQUEST,
    kind: "build",
    root,
    files: ["main.ts"],
    floor: [commandCriterion("R1", "test", "the test suite passes")],
    detected: [testCommand],
    packageJson: null,
    browserAllowed: true,
    qualityCore: false,
    contentHash: "hash-1",
    probe: okProbe,
    ask: async () => ({ raw: "{}", truncated: false }),
    isCancelled: () => false,
    grant: null,
    askGrantAddendum: async () => true,
    tier: "M",
    examplesEnabled: true,
    runStartChecks: async () => [],
    plan: async () => ({ steps: [], traces: [] }),
    ...overrides,
    root,
  };
}

test("tier XS makes no model turn and returns the floor", async () => {
  const scripted = scriptedAsk([]);
  const checks = planSpy();
  const addendum = addendumSpy(true);
  let startChecks = 0;
  const result = await runFront(baseInput({
    tier: "XS",
    ask: scripted.ask,
    plan: checks.plan,
    askGrantAddendum: addendum.fn,
    runStartChecks: async () => { startChecks++; return []; },
  }));

  expect(scripted.turns).toHaveLength(0);
  expect(checks.calls).toHaveLength(0);
  expect(startChecks).toBe(0);
  expect(addendum.calls).toHaveLength(0);
  expect(result.criteria.map((criterion) => criterion.id)).toEqual(["R1"]);
  expect(result.examples).toEqual([]);
  expect(result.steps).toEqual([]);
  expect(result.greenAtStart).toEqual([]);
  const frame = result.traces.find((trace) => trace.stage === "frame")!;
  expect(frame.output).toMatchObject({ skipped: "tier XS" });
});

test("tier S makes one frame turn and no plan turn", async () => {
  const scripted = scriptedAsk([frameReply(frameV2({
    cliExamples: [{
      from: "greets names", args: ["Ada"], stdin: "", exit: "zero", stdoutHas: ["Ada"], stderrHas: [],
    }],
    judged: [{ from: "prints a summary", question: "Does it print a summary?" }],
  }))]);
  const plan = planSpy();
  const result = await runFront(baseInput({
    tier: "S",
    floor: [],
    detected: [],
    ask: scripted.ask,
    plan: plan.plan,
  }));

  expect(scripted.turns.filter((turn) => turn.stage === "frame")).toHaveLength(1);
  expect(scripted.turns.filter((turn) => turn.stage === "plan")).toHaveLength(0);
  expect(plan.calls).toHaveLength(0);
  expect(result.steps).toEqual([]);
  expect(result.tier).toBe("S");
  const frame = result.traces.find((trace) => trace.stage === "frame")!;
  expect((frame.output as { criteria: Criterion[] }).criteria.some((c) => c.id === "F1")).toBe(true);
  expect(frame.usage?.durationMs).toBeGreaterThanOrEqual(0);
  expect(scripted.turns[0]!.schemaName).toBe("stage_frame");
  expect(scripted.turns[0]!.schema).toEqual(frameSchema("S", "build"));
});

test("a truncated reply sends one repair carrying the truncation line", async () => {
  const scripted = scriptedAsk([
    { raw: frameReply(frameV2()), truncated: true },
    frameReply(frameV2({ judged: [{ from: "greets names", question: "Does it greet names?" }] })),
  ]);
  const result = await runFront(baseInput({ tier: "S", floor: [], detected: [], ask: scripted.ask }));

  const frameTurns = scripted.turns.filter((turn) => turn.stage === "frame");
  expect(frameTurns).toHaveLength(2);
  expect(frameTurns[1]!.user).toContain(TRUNCATION_LINE);
  const frame = result.traces.find((trace) => trace.stage === "frame")!;
  expect((frame.output as { repaired: boolean }).repaired).toBe(true);
  // Any clipped attempt is reported, even though the repair was accepted.
  expect((frame.output as { truncated: boolean }).truncated).toBe(true);
  expect((frame.output as { attempts: number }).attempts).toBe(2);
  expect(result.truncated).toBe(true);
  // A clipped reply never wins: the first result has only the floor, and the
  // repair is accepted because it preserves the floor and adds an item.
  expect((frame.output as { criteria: Criterion[] }).criteria).toHaveLength(1);
});

test("a clipped repair cannot replace a usable first draft", async () => {
  const first = frameV2({
    cliExamples: [{
      from: "greets names", args: ["Ada"], stdin: "", exit: "zero", stdoutHas: ["Ada"], stderrHas: [],
    }],
    judged: [{ from: "not from the request", question: "Does it work?" }],
  });
  const scripted = scriptedAsk([
    frameReply(first),
    { raw: frameReply(frameV2({
      judged: [{ from: "greets names", question: "Does it greet names?" }],
    })), truncated: true },
  ]);
  const result = await runFront(baseInput({ tier: "S", floor: [], detected: [], ask: scripted.ask }));

  expect(scripted.turns.filter((turn) => turn.stage === "frame")).toHaveLength(2);
  const frame = result.traces.find((trace) => trace.stage === "frame")!;
  expect((frame.output as { truncated: boolean }).truncated).toBe(true);
  expect((frame.output as { criteria: Criterion[] }).criteria.some((criterion) =>
    criterion.method.kind === "example")).toBe(true);
  expect(result.truncated).toBe(true);
});

test("a repair carries every problem line from validation", async () => {
  const bad = frameV2({
    cliExamples: [{
      from: "not in the request", args: ["Ada"], stdin: "", exit: "zero", stdoutHas: [], stderrHas: [],
    }],
    judged: [{ from: "also absent", question: "Does it work?" }],
  });
  const scripted = scriptedAsk([
    frameReply(bad),
    frameReply(frameV2({ judged: [{ from: "greets names", question: "Does it greet names?" }] })),
  ]);
  await runFront(baseInput({ tier: "S", floor: [], detected: [], ask: scripted.ask }));

  const repair = scripted.turns.filter((turn) => turn.stage === "frame")[1]!.user;
  expect(repair).toContain('cliExamples[0]: "not in the request" is not words from the request');
  expect(repair).toContain('judged[0]: "also absent" is not words from the request');
});

test("an empty folder with entry and examples is executable and asks the addendum with the acceptance line", async () => {
  const root = makeRoot(false);
  const grant = makeGrant(root);
  const addendum = addendumSpy(true);
  const draft = frameV2({
    cliExamples: [{
      from: "greets names", args: ["Ada"], stdin: "", exit: "zero", stdoutHas: ["Ada"], stderrHas: [],
    }],
  });
  const scripted = scriptedAsk([frameReply(draft)]);
  const result = await runFront(baseInput({
    root, floor: [], detected: [], tier: "S", grant, ask: scripted.ask,
    askGrantAddendum: addendum.fn,
  }));

  expect(addendum.calls).toHaveLength(1);
  expect(addendum.calls[0]).toContain("acceptance examples: 1 checks, offline, in a temporary copy");
  expect(result.criteria.some((criterion) => criterion.method.kind === "example")).toBe(true);
  expect(result.examples).toHaveLength(1);
  expect(result.grant!.commandIds).toContain("accept");
  expect(grant.commandIds).not.toContain("accept");
  const frame = result.traces.find((trace) => trace.stage === "frame")!;
  expect((frame.output as { executable: boolean }).executable).toBe(true);
  expect((frame.output as { examples: unknown[] }).examples).toHaveLength(1);
});

test("a declined addendum turns examples into judged and drops app-built commands", async () => {
  const root = makeRoot(false);
  const grant = makeGrant(root);
  const addendum = addendumSpy(false);
  const draft = frameV2({
    suite: "bun_test",
    cliExamples: [{
      from: "greets names", args: ["Ada"], stdin: "", exit: "zero", stdoutHas: ["Ada"], stderrHas: [],
    }],
  });
  const scripted = scriptedAsk([frameReply(draft)]);
  const result = await runFront(baseInput({
    root, floor: [], detected: [], tier: "S", grant, ask: scripted.ask,
    askGrantAddendum: addendum.fn,
  }));

  expect(addendum.calls).toHaveLength(1);
  expect(result.commands).toEqual([]);
  expect(result.examples).toEqual([]);
  expect(result.grant).toBe(grant);
  expect(result.gaps).toContain("G-no-executable-check");
  expect(result.criteria.every((criterion) => criterion.method.kind === "judged_at_review")).toBe(true);
  const example = result.criteria.find((criterion) => criterion.id === "F1")!;
  expect(example.text).toContain("Does it do this:");
  const suite = result.criteria.find((criterion) => criterion.id === "C-suite")!;
  expect(suite.text).toContain("[cannot be run here: the owner did not approve it]");
  const frame = result.traces.find((trace) => trace.stage === "frame")!;
  expect((frame.output as { executable: boolean }).executable).toBe(false);
});

test("greenAtStart comes from runStartChecks and is passed to the plan", async () => {
  const root = makeRoot();
  const grant = makeGrant(root);
  const draft = frameV2({ judged: [{ from: "greets names", question: "Does it greet names?" }] });
  const scripted = scriptedAsk([frameReply(draft)]);
  const plan = planSpy([{
    id: "S1", intent: "greet names", files: ["main.ts"], closes: ["F1"], redAtStart: ["F1"],
  }]);
  const seen: Array<{ criteria: Criterion[]; commands: ContractCommand[]; examples: unknown[] }> = [];
  const result = await runFront(baseInput({
    root, grant, tier: "M", ask: scripted.ask, plan: plan.plan,
    runStartChecks: async (criteria, commands, examples) => {
      seen.push({ criteria, commands, examples });
      return ["F1"];
    },
  }));

  expect(result.greenAtStart).toEqual(["F1"]);
  expect(seen).toHaveLength(1);
  expect(seen[0]!.criteria).toEqual(result.criteria);
  expect(seen[0]!.commands).toEqual(result.commands);
  expect(seen[0]!.examples).toEqual(result.examples);
  expect(plan.calls).toHaveLength(1);
  expect(plan.calls[0]!.args.greenAtStart).toEqual(["F1"]);
  expect(plan.calls[0]!.args.criteria).toEqual(result.criteria);
  expect(result.steps).toHaveLength(1);
  expect(result.traces.some((trace) => trace.stage === "plan")).toBe(true);
});

test("only the effective grant reaches start checks; the full contract is still returned", async () => {
  const root = makeRoot();
  const lintCommand: ContractCommand = {
    id: "lint", argv: ["bun", "run", "lint"], label: "bun run lint", timeoutMs: 180_000, family: "node",
  };
  const grant = { ...makeGrant(root), commandIds: ["lint"] };
  const addendum = addendumSpy(true);
  const draft = frameV2({
    suite: "bun_test",
    cliExamples: [{
      from: "greets names", args: ["Ada"], stdin: "", exit: "zero", stdoutHas: ["Ada"], stderrHas: [],
    }],
  });
  const scripted = scriptedAsk([frameReply(draft)]);
  const seen: Array<{ commands: string[]; examples: number }> = [];
  const result = await runFront(baseInput({
    root, floor: [], detected: [lintCommand], tier: "S", grant, ask: scripted.ask,
    askGrantAddendum: addendum.fn,
    runStartChecks: async (_criteria, commands, examples) => {
      seen.push({ commands: commands.map((command) => command.id), examples: examples.length });
      return [];
    },
  }));

  expect(addendum.calls).toHaveLength(1);
  expect(seen).toHaveLength(1);
  expect(seen[0]!.commands).toEqual(["lint", "suite"]);
  expect(seen[0]!.examples).toBe(1);
  // The caller still receives every framed command and example.
  expect(result.commands.map((command) => command.id)).toEqual(["lint", "suite"]);
  expect(result.examples).toHaveLength(1);
  expect(result.grant!.commandIds).toEqual(["lint", "suite", "accept"]);
  expect(typeof result.startCheckMs).toBe("number");
  expect(result.startCheckMs).toBeGreaterThanOrEqual(0);
  expect(result.frameTurns).toBe(1);
  expect(result.droppedItems).toBeGreaterThanOrEqual(0);
});

test("a denied addendum keeps unapproved commands and examples out of start checks", async () => {
  const root = makeRoot();
  const grant = makeGrant(root);
  const addendum = addendumSpy(false);
  const draft = frameV2({
    suite: "bun_test",
    cliExamples: [{
      from: "greets names", args: ["Ada"], stdin: "", exit: "zero", stdoutHas: ["Ada"], stderrHas: [],
    }],
  });
  const scripted = scriptedAsk([frameReply(draft)]);
  const seen: Array<{ commands: string[]; examples: number }> = [];
  await runFront(baseInput({
    root, floor: [], detected: [testCommand], tier: "S", grant, ask: scripted.ask,
    askGrantAddendum: addendum.fn,
    runStartChecks: async (_criteria, commands, examples) => {
      seen.push({ commands: commands.map((command) => command.id), examples: examples.length });
      return [];
    },
  }));
  expect(seen).toHaveLength(1);
  expect(seen[0]!.commands).toEqual(["test"]);
  expect(seen[0]!.examples).toBe(0);
});

test("dropped draft items are counted from the parsed candidate, not from notes", async () => {
  const scripted = scriptedAsk([frameReply(frameV2({
    cliExamples: [{
      from: "not from the request", args: ["Ada"], stdin: "", exit: "zero", stdoutHas: [], stderrHas: [],
    }],
  }))]);
  const result = await runFront(baseInput({ tier: "S", floor: [], detected: [], ask: scripted.ask }));
  const frame = result.traces.find((trace) => trace.stage === "frame")!;
  expect((frame.output as { droppedItems: number }).droppedItems).toBeGreaterThanOrEqual(1);
  expect(result.droppedItems).toBeGreaterThanOrEqual(1);
});

test("start checks run on the tier S contract even though there is no plan", async () => {
  const grant = makeGrant(makeRoot());
  let startChecks = 0;
  const scripted = scriptedAsk([frameReply(frameV2({
    cliExamples: [{
      from: "greets names", args: ["Ada"], stdin: "", exit: "zero", stdoutHas: [], stderrHas: [],
    }],
  }))]);
  const result = await runFront(baseInput({
    tier: "S", floor: [], detected: [], grant, ask: scripted.ask,
    runStartChecks: async () => { startChecks++; return ["F1"]; },
  }));
  expect(startChecks).toBe(1);
  expect(result.greenAtStart).toEqual(["F1"]);
  expect(result.steps).toEqual([]);
});

test("abort is rethrown only when the session was cancelled", async () => {
  const abort = new Error("aborted by the owner");
  abort.name = "AbortError";
  const cancelled = scriptedAsk([abort]);
  let caught: unknown;
  try {
    await runFront(baseInput({ ask: cancelled.ask, isCancelled: () => true }));
  } catch (error) {
    caught = error;
  }
  expect(caught).toBe(abort);

  const stop = new StopCauseError("user_cancelled");
  const cancelledStop = scriptedAsk([stop]);
  try {
    await runFront(baseInput({ ask: cancelledStop.ask, isCancelled: () => true }));
  } catch (error) {
    caught = error;
  }
  expect(caught).toBe(stop);

  const notCancelled = scriptedAsk([
    abort,
    frameReply(frameV2({ judged: [{ from: "greets names", question: "Does it greet names?" }] })),
  ]);
  const result = await runFront(baseInput({
    tier: "S", floor: [], detected: [], ask: notCancelled.ask, isCancelled: () => false,
  }));
  expect(result.criteria).toEqual([]);
  const frame = result.traces.find((trace) => trace.stage === "frame")!;
  expect((frame.output as { notes: string[] }).notes.join("\n")).toContain("frame failed: aborted by the owner");
});

test("a stalled model falls back when the session is not cancelled and rethrows when it is", async () => {
  const stalled = scriptedAsk([
    new StopCauseError("stalled_model"),
    frameReply(frameV2({ judged: [{ from: "greets names", question: "Does it greet names?" }] })),
  ]);
  const result = await runFront(baseInput({
    tier: "S", floor: [], detected: [], ask: stalled.ask, isCancelled: () => false,
  }));
  const frame = result.traces.find((trace) => trace.stage === "frame")!;
  expect((frame.output as { notes: string[] }).notes.join("\n")).toContain("frame failed: stalled model");

  const cancelledStall = new StopCauseError("stalled_model");
  const cancelled = scriptedAsk([cancelledStall]);
  let caught: unknown;
  try {
    await runFront(baseInput({ ask: cancelled.ask, isCancelled: () => true }));
  } catch (error) {
    caught = error;
  }
  expect(caught).toBe(cancelledStall);
});

test("no grant means no addendum and no start checks", async () => {
  const root = makeRoot();
  const addendum = addendumSpy(true);
  const scripted = scriptedAsk([frameReply(frameV2({
    cliExamples: [{
      from: "greets names", args: ["Ada"], stdin: "", exit: "zero", stdoutHas: [], stderrHas: [],
    }],
  }))]);
  let startChecks = 0;
  const result = await runFront(baseInput({
    root, grant: null, tier: "S", ask: scripted.ask, askGrantAddendum: addendum.fn,
    runStartChecks: async () => { startChecks++; return []; },
  }));

  expect(addendum.calls).toHaveLength(0);
  expect(startChecks).toBe(0);
  expect(result.grant).toBeNull();
  expect(result.examples).toHaveLength(1);
});

test("the survey trace carries the baseline when one is supplied", async () => {
  const baseline = { ran: true as const, check: "test", outcome: "fail", durationMs: 12, recorded: true };
  const scripted = scriptedAsk([frameReply(frameV2({
    judged: [{ from: "greets names", question: "Does it greet names?" }],
  }))]);
  const result = await runFront(baseInput({
    tier: "S", floor: [], detected: [], ask: scripted.ask, baseline,
  }));
  const survey = result.traces.find((trace) => trace.stage === "survey")!;
  expect((survey.output as { baseline?: unknown }).baseline).toEqual(baseline);
  expect((survey.output as { modules: unknown }).modules).toBeDefined();
});
