import { expect, test } from "bun:test";
import {
  buildFramePromptV2,
  downgradeUnrunnable,
  frameOrdinaryReplyTokens,
  frameSchema,
  frameWorstCaseTokens,
  parseFrameV2,
  validateFrameV2,
  type FrameDraftV2,
} from "./frame";
import { TIER_BUDGET } from "./tier";
import type { ContractCommand, Criterion, FactSheet } from "./types";

function commandCriterion(id: string, commandId: string, text: string): Criterion {
  return { id, text, method: { kind: "command", commandId }, source: "derived" };
}

function judgedCriterion(id: string, text: string): Criterion {
  return { id, text, method: { kind: "judged_at_review" }, source: "derived" };
}

const testCommand: ContractCommand = {
  id: "test",
  argv: ["bun", "test"],
  label: "bun test",
  timeoutMs: 180_000,
  family: "node",
};

test("downgradeUnrunnable rewrites command and named-test criteria with the reason and removes their commands", () => {
  const cargoCommand: ContractCommand = {
    id: "cargo_test",
    argv: ["cargo", "test"],
    label: "cargo test",
    timeoutMs: 600_000,
    family: "rust",
  };
  const namedCommand: ContractCommand = {
    id: "t_0",
    argv: ["bun", "--no-install", "test", "./a.test.ts", "-t", "works"],
    label: "bun --no-install test ./a.test.ts -t works",
    timeoutMs: 180_000,
    family: "node",
  };
  const named: Criterion = {
    id: "F2", text: "the named test works", method: { kind: "named_test", commandId: "t_0" }, source: "frame",
  };
  const criteria: Criterion[] = [
    commandCriterion("R1", "cargo_test", "rust tests pass"),
    commandCriterion("R2", "test", "the test suite passes"),
    named,
    judgedCriterion("R3", "style is nice"),
  ];
  const result = downgradeUnrunnable(
    { criteria, commands: [cargoCommand, testCommand, namedCommand] },
    [
      { commandId: "cargo_test", runnable: false, reason: "cargo was not found on this machine" },
      { commandId: "t_0", runnable: false, reason: "the owner did not approve it" },
    ],
  );

  expect(result.criteria[0]).toEqual({
    id: "R1",
    text: "rust tests pass [cannot be run here: cargo was not found on this machine]",
    method: { kind: "judged_at_review" },
    source: "derived",
  });
  expect(result.criteria[1]).toEqual(criteria[1]);
  expect(result.criteria[2]).toEqual({
    id: "F2",
    text: "the named test works [cannot be run here: the owner did not approve it]",
    method: { kind: "judged_at_review" },
    source: "frame",
  });
  expect(result.criteria[3]).toEqual(criteria[3]);
  expect(result.commands).toEqual([testCommand]);
  // Inputs are not mutated.
  expect(criteria[0]?.method.kind).toBe("command");
  expect(criteria[2]?.method.kind).toBe("named_test");
});

// ---- Frame v2 contract ----

const V2_REQUEST =
  "Add a CLI that greets names and prints a summary. Keep the old file unchanged. Keep it minimal.";

function draftV2(overrides: Partial<FrameDraftV2> = {}): FrameDraftV2 {
  return {
    entry: { runtime: "bun", path: "cli.ts" },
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

function cliExample(
  overrides: Partial<FrameDraftV2["cliExamples"][number]> = {},
): FrameDraftV2["cliExamples"][number] {
  return {
    from: "greets names",
    args: ["Ada"],
    stdin: "",
    exit: "zero",
    stdoutHas: ["Ada"],
    stderrHas: [],
    ...overrides,
  };
}

function judgedItem(question: string, from = "prints a summary"): FrameDraftV2["judged"][number] {
  return { from, question };
}

function factsV2(overrides: Partial<FactSheet> = {}): FactSheet {
  return {
    contentHash: "start-hash",
    files: [],
    filesOmitted: 0,
    toolchain: [
      { tool: "bun", available: true, version: "1.0" },
      { tool: "node", available: true, version: "20" },
      { tool: "python", available: true, version: "3.11" },
      { tool: "cargo", available: true, version: "1.0" },
    ],
    commandChecks: [],
    tests: [],
    modules: { pytest: true, localTsc: false },
    ...overrides,
  };
}

function validateV2(overrides: Partial<Parameters<typeof validateFrameV2>[0]> = {}) {
  return validateFrameV2({
    draft: draftV2(),
    truncated: false,
    request: V2_REQUEST,
    kind: "build",
    tier: "M",
    floor: [],
    detected: [],
    facts: factsV2(),
    root: ".",
    examplesEnabled: true,
    startHash: () => null,
    ...overrides,
  });
}

test("v2: ids are minted by the app; the model gives none", () => {
  const result = validateV2({
    draft: draftV2({
      cliExamples: [cliExample(), cliExample({ from: "prints a summary", args: ["Bob"] })],
    }),
  });
  expect(result.examples.map((example) => example.id)).toEqual(["F1", "F2"]);
  expect(result.criteria.map((criterion) => criterion.id)).toEqual(["F1", "F2"]);
  expect(result.criteria.map((criterion) => criterion.method)).toEqual([
    { kind: "example", exampleId: "F1" },
    { kind: "example", exampleId: "F2" },
  ]);
  expect(result.executable).toBe(true);
});

test("v2: a whole command string or a colon id is not representable", () => {
  const schema = frameSchema("M", "build") as Record<string, any>;
  const properties = schema["properties"] as Record<string, any>;
  expect(Object.keys(properties)).toEqual([
    "entry", "suite", "plannedFiles", "cliExamples", "callExamples",
    "namedTests", "judged", "constraints", "extras",
  ]);
  expect(schema["additionalProperties"]).toBe(false);
  expect(schema["required"]).toEqual(Object.keys(properties));
  expect(Object.keys(properties["cliExamples"]!["items"]!["properties"])).toEqual([
    "from", "args", "stdin", "exit", "stdoutHas", "stderrHas",
  ]);
  expect(Object.keys(properties["callExamples"]!["items"]!["properties"])).toEqual([
    "from", "module", "exportName", "argsJson", "outcome", "valueJson", "messageHas",
  ]);
  const rendered = JSON.stringify(schema);
  expect(rendered).not.toContain("commandId");
  expect(rendered).not.toContain('"id"');
});

test("v2: a quote not in the request is dropped with a problem naming the array and index", () => {
  const result = validateV2({
    draft: draftV2({ judged: [judgedItem("is it lovely?", "not in the request")] }),
  });
  expect(result.criteria).toEqual([]);
  expect(result.problems).toContain('judged[0]: "not in the request" is not words from the request');
});

test("v2: implied items beyond the cap and outside the kind menu are dropped", () => {
  const fix = validateV2({
    kind: "fix",
    tier: "S",
    draft: draftV2({ judged: [judgedItem("still works?", "implied:existing_behaviour")] }),
  });
  expect(fix.criteria).toEqual([]);
  expect(fix.problems.join("\n")).toContain(
    'judged[0]: implied reason "existing_behaviour" is not allowed here or the implied limit (0) is reached',
  );

  const change = validateV2({
    kind: "change",
    tier: "M",
    draft: draftV2({
      judged: [
        judgedItem("old behaviour kept?", "implied:existing_behaviour"),
        judgedItem("empty input handled?", "implied:empty_input"),
        judgedItem("bad input handled?", "implied:bad_input"),
      ],
    }),
  });
  expect(change.criteria).toHaveLength(1);
  expect(change.problems.join("\n")).toContain("implied limit (1) is reached");
});

test("v2: nine repeated judged items collapse to one with a note", () => {
  // The first two repeat; the rest are different but the whole array ends.
  const repeated = [
    judgedItem("is the summary printed?"),
    judgedItem("IS   THE summary printed?"),
    ...Array.from({ length: 7 }, (_, index) => judgedItem(`a different question ${index}`)),
  ];
  const result = validateV2({ draft: draftV2({ judged: repeated }) });
  expect(result.criteria).toHaveLength(1);
  expect(result.criteria[0]?.text).toBe("is the summary printed?");
  expect(result.notes.filter((note) => note === "repeated item; list ended")).toHaveLength(1);
});

test("v2: a CLI example with arg -e is dropped with the vetting problem", () => {
  const result = validateV2({
    draft: draftV2({ cliExamples: [cliExample({ args: ["-e", "evil"] })] }),
  });
  expect(result.examples).toEqual([]);
  expect(result.criteria).toEqual([]);
  expect(result.problems.join("\n")).toContain("-e");
  expect(result.problems.join("\n")).toContain("cliExamples[0]");
});

test("v2: a call example naming an export missing from the outline is dropped unless the module is planned", () => {
  const call: FrameDraftV2["callExamples"][number] = {
    from: "greets names",
    module: "src/lib.ts",
    exportName: "greeter",
    argsJson: '["Ada"]',
    outcome: "returns",
    valueJson: '"hi Ada"',
    messageHas: "",
  };
  const surveyed = factsV2({
    files: [{ path: "src/lib.ts", bytes: 10, sha8: "abcd1234", outline: ["export function greet() {}"] }],
  });
  const missing = validateV2({ draft: draftV2({ callExamples: [call] }), facts: surveyed });
  expect(missing.examples).toEqual([]);
  expect(missing.problems).toContain("callExamples[0]: src/lib.ts has no export greeter");

  const planned = validateV2({
    draft: draftV2({ plannedFiles: [{ path: "src/lib.ts", role: "module" }], callExamples: [call] }),
    facts: surveyed,
  });
  expect(planned.examples).toHaveLength(1);
  expect(planned.criteria[0]?.method).toEqual({ kind: "example", exampleId: "F1" });
});

test("v2: unchanged on an existing file pins its start hash; on a missing file it is dropped", () => {
  const calls: string[] = [];
  const startHash = (path: string): string | null => {
    calls.push(path);
    return path === "old.ts" ? "abc123" : null;
  };
  const result = validateV2({
    draft: draftV2({
      constraints: [
        { from: "Keep the old file unchanged", kind: "unchanged", path: "old.ts" },
        { from: "Keep the old file unchanged", kind: "unchanged", path: "gone.ts" },
        { from: "Keep the old file unchanged", kind: "unchanged", path: ".env.local" },
      ],
    }),
    startHash,
  });
  expect(result.criteria.map((criterion) => criterion.method)).toEqual([
    { kind: "unchanged", path: "old.ts", sha256: "abc123" },
  ]);
  expect(result.problems.join("\n")).toContain("gone.ts");
  expect(calls).toEqual(["old.ts", "gone.ts"]);
});

test("v2: an empty-folder draft with entry and two CLI examples yields two example criteria and executable true", () => {
  const result = validateV2({
    floor: [],
    detected: [],
    draft: draftV2({
      entry: { runtime: "bun", path: "cli.ts" },
      cliExamples: [cliExample(), cliExample({ from: "prints a summary", args: ["Bob"] })],
    }),
  });
  expect(result.examples).toHaveLength(2);
  expect(result.criteria).toHaveLength(2);
  expect(result.criteria.every((criterion) => criterion.method.kind === "example")).toBe(true);
  expect(result.executable).toBe(true);
});

test("v2: suite python_pytest without pytest installed is a note and adds no command", () => {
  const result = validateV2({
    draft: draftV2({ suite: "python_pytest" }),
    facts: factsV2({ modules: { pytest: false, localTsc: false } }),
  });
  expect(result.commands).toEqual([]);
  expect(result.criteria).toEqual([]);
  expect(result.problems).toEqual([]);
  expect(result.notes.join("\n")).toContain("pytest is not installed");
});

test("v2: C-suite is a derived criterion that a suite run can pass", () => {
  const result = validateV2({ draft: draftV2({ suite: "bun_test" }) });
  expect(result.commands.map((command) => command.id)).toEqual(["suite"]);
  expect(result.criteria).toContainEqual({
    id: "C-suite",
    text: "`bun --no-install test` passes",
    method: { kind: "command", commandId: "suite" },
    source: "derived",
  });
});

test("v2: extras are dropped for change kind and for tier S", () => {
  const change = validateV2({ kind: "change", draft: draftV2({ extras: ["extra work"] }) });
  expect(change.extras).toEqual([]);
  const small = validateV2({ kind: "build", tier: "S", draft: draftV2({ extras: ["extra work"] }) });
  expect(small.extras).toEqual([]);
  const build = validateV2({ kind: "build", tier: "M", draft: draftV2({ extras: ["extra work"] }) });
  expect(build.extras).toEqual(["extra work"]);
});

test("v2: truncated input gives the truncation problem and the floor", () => {
  const floor = [judgedCriterion("R1", "the floor requirement")];
  const result = validateV2({
    draft: draftV2({ cliExamples: [cliExample()] }),
    truncated: true,
    floor,
  });
  expect(result.problems).toContain(
    "Your reply was cut off at the token limit. Use fewer items and one short sentence per text field.",
  );
  expect(result.criteria).toEqual(floor);
  expect(result.examples).toEqual([]);
});

test("v2: examplesEnabled false turns examples into judged questions", () => {
  const result = validateV2({
    examplesEnabled: false,
    draft: draftV2({ cliExamples: [cliExample()] }),
  });
  expect(result.examples).toEqual([]);
  expect(result.criteria).toHaveLength(1);
  expect(result.criteria[0]?.method).toEqual({ kind: "judged_at_review" });
  expect(result.criteria[0]?.text.startsWith("Does it do this: ")).toBe(true);
  expect(result.criteria[0]?.text).toContain("cli.ts");
  expect(result.executable).toBe(false);
});

test("v2: frameSchema worst case fits the tier token budget", () => {
  for (const tier of ["S", "M", "L"] as const) {
    for (const kind of ["build", "change", "fix"] as const) {
      const schema = frameSchema(tier, kind);
      for (const shape of ["cliExamples", "callExamples"] as const) {
        const tokens = frameOrdinaryReplyTokens(schema, shape);
        expect(tokens, `${tier}/${kind}/${shape}`).toBeLessThanOrEqual(TIER_BUDGET[tier].frameMaxTokens);
      }
      const cli = frameOrdinaryReplyTokens(schema, "cliExamples");
      const call = frameOrdinaryReplyTokens(schema, "callExamples");
      expect(cli, `${tier}/${kind}`).toBeGreaterThan(call);
      expect(frameWorstCaseTokens(schema), `${tier}/${kind}`).toBe(cli);
    }
  }
});

test("v2: buildFramePrompt lists the repair problems numbered and stays under 7000 characters with a 10000-character digest", () => {
  const floor = [commandCriterion("R1", "test", "the test suite passes")];
  const prompt = buildFramePromptV2({
    request: V2_REQUEST,
    kind: "build",
    tier: "M",
    floor,
    detected: [testCommand],
    digest: "x".repeat(10_000) + "END-OF-DIGEST",
    menu: ["first_run", "empty_input"],
    impliedCap: 2,
    repair: ["drop the -e argument", "keep judged items short"],
  });
  expect(prompt.user.length).toBeLessThanOrEqual(7_000);
  expect(prompt.user).toContain("Fix these problems:");
  expect(prompt.user).toContain("1. drop the -e argument");
  expect(prompt.user).toContain("2. keep judged items short");
  expect(prompt.user).toContain(V2_REQUEST);
  expect(prompt.user).toContain("build");
  expect(prompt.user).toContain("R1");
  expect(prompt.user).toContain("first_run");
  expect(prompt.user).not.toContain("END-OF-DIGEST");
  expect(prompt.system.toLowerCase()).toContain("implied:");
  expect(prompt.system.toLowerCase()).toContain("judged");
  expect(prompt.system.toLowerCase()).toContain("install");
});

test("v2: parseFrameV2 enforces the schema exactly", () => {
  const schema = frameSchema("M", "build");
  const valid = draftV2({ cliExamples: [cliExample()] });
  expect(parseFrameV2(JSON.stringify(valid), schema)).toEqual(valid);
  expect(parseFrameV2("not json", schema)).toBeUndefined();
  expect(parseFrameV2(JSON.stringify({ ...valid, extra: 1 }), schema)).toBeUndefined();
  expect(parseFrameV2(JSON.stringify({ ...valid, cliExamples: [{ ...cliExample(), extra: 1 }] }), schema))
    .toBeUndefined();
  expect(parseFrameV2(JSON.stringify({ ...valid, cliExamples: Array.from({ length: 7 }, () => cliExample()) }), schema))
    .toBeUndefined();
  expect(parseFrameV2(JSON.stringify({ ...valid, judged: [{ from: "x", question: "y" }] }), schema))
    .toEqual({ ...valid, judged: [{ from: "x", question: "y" }] });
});

test("v2: a quote containing only whitespace is not words from the request", () => {
  const whitespaceOnly = validateV2({
    draft: draftV2({ judged: [{ from: '"   "', question: "is it spaced?" }] }),
  });
  expect(whitespaceOnly.criteria).toEqual([]);
  expect(whitespaceOnly.problems.join("\n")).toContain("judged[0]");
  expect(whitespaceOnly.problems.join("\n")).toContain("is not words from the request");

  const quotedWords = validateV2({
    draft: draftV2({ judged: [{ from: '`greets names`', question: "is it greeted?" }] }),
  });
  expect(quotedWords.criteria).toHaveLength(1);
  expect(quotedWords.criteria[0]?.origin).toEqual({ quote: '`greets names`' });
});

test("v2: a dunder export is dropped as a call example with a repair problem", () => {
  const result = validateV2({
    draft: draftV2({
      plannedFiles: [{ path: "src/lib.ts", role: "module" }],
      callExamples: [{
        from: "greets names",
        module: "src/lib.ts",
        exportName: "__init__",
        argsJson: "[]",
        outcome: "returns",
        valueJson: "0",
        messageHas: "",
      }],
    }),
  });
  expect(result.examples).toEqual([]);
  expect(result.criteria).toEqual([]);
  expect(result.executable).toBe(false);
  expect(result.problems.join("\n")).toContain("callExamples[0]");
  expect(result.problems.join("\n")).toContain("__init__");
});
