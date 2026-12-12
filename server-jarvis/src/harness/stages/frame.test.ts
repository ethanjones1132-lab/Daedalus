import { expect, test } from "bun:test";
import {
  FRAME_SCHEMA,
  buildFramePrompt,
  buildFramePromptV2,
  downgradeUnrunnable,
  frameSchema,
  frameOrdinaryReplyTokens,
  frameWorstCaseTokens,
  parseFrame,
  parseFrameV2,
  validateFrame,
  validateFrameV2,
  type FrameDraft,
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

function draftCriterion(
  overrides: Partial<FrameDraft["criteria"][number]> = {},
): FrameDraft["criteria"][number] {
  return {
    text: "the new behaviour works",
    method: "judged_at_review",
    commandId: "",
    path: "",
    ...overrides,
  };
}

function draft(overrides: Partial<FrameDraft> = {}): FrameDraft {
  return { criteria: [draftCriterion()], commands: [], ...overrides };
}

function validate(overrides: Partial<Parameters<typeof validateFrame>[0]> = {}) {
  return validateFrame({
    draft: draft(),
    floor: [],
    detected: [],
    packageJson: null,
    root: ".",
    browserAllowed: true,
    ...overrides,
  });
}

test("parseFrame accepts a valid draft and rejects missing, extra or wrong-typed fields and non-JSON", () => {
  const valid: FrameDraft = {
    criteria: [
      { text: "tests pass", method: "command", commandId: "test", path: "" },
      { text: "output file exists", method: "file_present", commandId: "", path: "out/result.txt" },
    ],
    commands: [{ id: "unittest", argv: ["python", "-m", "unittest", "discover"] }],
  };
  expect(parseFrame(JSON.stringify(valid))).toEqual(valid);
  expect(parseFrame("not json")).toBeUndefined();
  expect(parseFrame("")).toBeUndefined();
  expect(parseFrame("null")).toBeUndefined();
  expect(parseFrame("[]")).toBeUndefined();
  // Missing fields.
  expect(parseFrame(JSON.stringify({ criteria: valid.criteria }))).toBeUndefined();
  expect(parseFrame(JSON.stringify({
    criteria: [{ text: "x", method: "command", commandId: "test" }],
    commands: [],
  }))).toBeUndefined();
  expect(parseFrame(JSON.stringify({
    criteria: valid.criteria,
    commands: [{ id: "unittest" }],
  }))).toBeUndefined();
  // Extra fields at every level.
  expect(parseFrame(JSON.stringify({ ...valid, extra: 1 }))).toBeUndefined();
  expect(parseFrame(JSON.stringify({
    criteria: [{ ...valid.criteria[0], extra: 1 }],
    commands: [],
  }))).toBeUndefined();
  expect(parseFrame(JSON.stringify({
    criteria: valid.criteria,
    commands: [{ ...valid.commands[0], extra: 1 }],
  }))).toBeUndefined();
  // Wrong types and values.
  expect(parseFrame(JSON.stringify({
    criteria: [{ text: 1, method: "command", commandId: "test", path: "" }],
    commands: [],
  }))).toBeUndefined();
  expect(parseFrame(JSON.stringify({
    criteria: [{ text: "x", method: "eyeball", commandId: "", path: "" }],
    commands: [],
  }))).toBeUndefined();
  expect(parseFrame(JSON.stringify({
    criteria: [{ text: "x", method: "command", commandId: 3, path: "" }],
    commands: [],
  }))).toBeUndefined();
  expect(parseFrame(JSON.stringify({
    criteria: valid.criteria,
    commands: [{ id: "unittest", argv: "python -m unittest" }],
  }))).toBeUndefined();
  expect(parseFrame(JSON.stringify({
    criteria: valid.criteria,
    commands: [{ id: "unittest", argv: ["python", 3] }],
  }))).toBeUndefined();
  // Bounds from the schema.
  expect(parseFrame(JSON.stringify({ criteria: [], commands: [] }))).toBeUndefined();
  expect(parseFrame(JSON.stringify({
    criteria: Array.from({ length: 11 }, () => draftCriterion()),
    commands: [],
  }))).toBeUndefined();
  expect(parseFrame(JSON.stringify({
    criteria: [draftCriterion({ text: "" })],
    commands: [],
  }))).toBeUndefined();
  expect(parseFrame(JSON.stringify({
    criteria: [draftCriterion({ text: "x".repeat(201) })],
    commands: [],
  }))).toBeUndefined();
  expect(parseFrame(JSON.stringify({
    criteria: valid.criteria,
    commands: Array.from({ length: 4 }, (_, i) => ({ id: `cmd_${i}`, argv: ["bun", "test"] })),
  }))).toBeUndefined();
  expect(parseFrame(JSON.stringify({
    criteria: valid.criteria,
    commands: [{ id: "x", argv: ["bun", "test"] }],
  }))).toBeUndefined();
  expect(parseFrame(JSON.stringify({
    criteria: valid.criteria,
    commands: [{ id: "x".repeat(25), argv: ["bun", "test"] }],
  }))).toBeUndefined();
  expect(parseFrame(JSON.stringify({
    criteria: valid.criteria,
    commands: [{ id: "unittest", argv: [] }],
  }))).toBeUndefined();
  expect(parseFrame(JSON.stringify({
    criteria: valid.criteria,
    commands: [{ id: "unittest", argv: Array.from({ length: 9 }, () => "x") }],
  }))).toBeUndefined();
  expect(parseFrame(JSON.stringify({
    criteria: valid.criteria,
    commands: [{ id: "unittest", argv: [""] }],
  }))).toBeUndefined();
  expect(parseFrame(JSON.stringify({
    criteria: valid.criteria,
    commands: [{ id: "unittest", argv: ["x".repeat(121)] }],
  }))).toBeUndefined();
  expect(parseFrame(JSON.stringify({
    criteria: [draftCriterion({ commandId: "x".repeat(121) })],
    commands: [],
  }))).toBeUndefined();
  expect(parseFrame(JSON.stringify({
    criteria: [draftCriterion({ path: "x".repeat(121) })],
    commands: [],
  }))).toBeUndefined();
});

test("FRAME_SCHEMA is a strict object with the drafted bounds", () => {
  const schema = FRAME_SCHEMA as unknown as Record<string, unknown>;
  expect(schema["type"]).toBe("object");
  expect(schema["additionalProperties"]).toBe(false);
  expect(schema["required"]).toEqual(["criteria", "commands"]);
  const properties = schema["properties"] as Record<string, Record<string, unknown>>;
  expect(properties["criteria"]).toMatchObject({ type: "array", minItems: 1, maxItems: 10 });
  expect(properties["commands"]).toMatchObject({ type: "array", minItems: 0, maxItems: 3 });
  const criteriaItems = properties["criteria"]!["items"] as Record<string, unknown>;
  expect(criteriaItems["additionalProperties"]).toBe(false);
  expect(criteriaItems["required"]).toEqual(["text", "method", "commandId", "path"]);
  const criteriaProps = criteriaItems["properties"] as Record<string, Record<string, unknown>>;
  expect(criteriaProps["text"]).toMatchObject({ type: "string", minLength: 1, maxLength: 200 });
  expect(criteriaProps["method"]).toMatchObject({
    type: "string",
    enum: ["command", "browser_probe", "file_present", "judged_at_review"],
  });
  expect(criteriaProps["commandId"]).toMatchObject({ type: "string", maxLength: 120 });
  expect(criteriaProps["path"]).toMatchObject({ type: "string", maxLength: 120 });
  const commandItems = properties["commands"]!["items"] as Record<string, unknown>;
  expect(commandItems["additionalProperties"]).toBe(false);
  expect(commandItems["required"]).toEqual(["id", "argv"]);
  const commandProps = commandItems["properties"] as Record<string, Record<string, unknown>>;
  expect(commandProps["id"]).toMatchObject({ type: "string", minLength: 2, maxLength: 24 });
  expect(commandProps["argv"]).toMatchObject({
    type: "array",
    minItems: 1,
    maxItems: 8,
    items: { type: "string", minLength: 1, maxLength: 120 },
  });
});

test("the floor and detected commands are kept first and unchanged", () => {
  const floor: Criterion[] = [
    commandCriterion("R1", "test", "the test suite passes"),
    judgedCriterion("R-cli", "the CLI behaves as requested"),
  ];
  const result = validate({
    draft: draft({ criteria: [draftCriterion({ text: "a brand new expectation" })] }),
    floor,
    detected: [testCommand],
  });

  expect(result.criteria.map((criterion) => criterion.id)).toEqual(["R1", "R-cli", "F1"]);
  expect(result.criteria[0]).toEqual(floor[0]);
  expect(result.criteria[1]).toEqual(floor[1]);
  expect(result.criteria[2]).toEqual({
    id: "F1",
    text: "a brand new expectation",
    method: { kind: "judged_at_review" },
    source: "frame",
  });
  expect(result.commands[0]).toEqual(testCommand);
  expect(result.executable).toBe(true);
});

test("a drafted criterion that repeats a floor criterion is dropped", () => {
  const floor = [commandCriterion("R1", "test", "the test suite passes")];
  const result = validate({
    draft: draft({
      criteria: [
        draftCriterion({ text: "  The   TEST suite\npasses ", method: "command", commandId: "test" }),
      ],
    }),
    floor,
    detected: [testCommand],
  });

  expect(result.criteria).toEqual(floor);
  expect(result.notes.join("\n")).toContain("R1");
});

test("an allowlisted drafted command is accepted with a label and family", () => {
  const argv = ["python", "-m", "unittest", "discover", "-s", "tests"];
  const result = validate({
    draft: draft({
      criteria: [draftCriterion({ text: "unit tests pass", method: "command", commandId: "unittest" })],
      commands: [{ id: "unittest", argv }],
    }),
  });

  expect(result.commands).toEqual([{
    id: "unittest",
    argv,
    label: argv.join(" "),
    timeoutMs: 180_000,
    family: "python",
  }]);
  expect(result.criteria[0]).toEqual({
    id: "F1",
    text: "unit tests pass",
    method: { kind: "command", commandId: "unittest" },
    source: "frame",
  });
  expect(result.executable).toBe(true);
});

test("non-allowlisted commands are dropped and their criteria downgraded", () => {
  const drafted: Array<{ id: string; argv: string[] }> = [
    { id: "pip_install", argv: ["pip", "install", "pytest"] },
    { id: "npm_install", argv: ["npm", "install"] },
    { id: "fetch_x", argv: ["curl", "http://x"] },
    { id: "cmd_dir", argv: ["cmd", "/c", "dir"] },
  ];
  const result = validate({
    draft: draft({
      criteria: drafted.map((command) => draftCriterion({
        text: `${command.id} passes`,
        method: "command",
        commandId: command.id,
      })),
      commands: drafted,
    }),
  });

  expect(result.commands).toEqual([]);
  expect(result.criteria.map((criterion) => criterion.method)).toEqual(
    drafted.map(() => ({ kind: "judged_at_review" })),
  );
  const notes = result.notes.join("\n");
  for (const command of drafted) {
    expect(notes).toContain(command.id);
  }
  expect(result.executable).toBe(false);
});

test("an id collision or duplicate argv is dropped", () => {
  const result = validate({
    draft: draft({
      criteria: [
        draftCriterion({ text: "colliding criterion", method: "command", commandId: "test" }),
        draftCriterion({ text: "duplicate argv criterion", method: "command", commandId: "other" }),
      ],
      commands: [
        // Same id as the detected command.
        { id: "test", argv: ["cargo", "test"] },
        // Same argv as the detected command, different id.
        { id: "other", argv: ["bun", "test"] },
        // Invalid id shape.
        { id: "Bad-Id", argv: ["node", "--test"] },
      ],
    }),
    detected: [testCommand],
  });

  expect(result.commands).toEqual([testCommand]);
  expect(result.criteria[0]?.method).toEqual({ kind: "command", commandId: "test" });
  expect(result.criteria[1]?.method).toEqual({ kind: "judged_at_review" });
  const notes = result.notes.join("\n");
  expect(notes).toContain("test");
  expect(notes).toContain("other");
  expect(notes).toContain("Bad-Id");
});

test("more than three drafted commands: only the first three allowlisted ones are kept", () => {
  const drafted: Array<{ id: string; argv: string[] }> = [
    { id: "pip_install", argv: ["pip", "install", "pytest"] },
    { id: "a_tests", argv: ["bun", "test"] },
    { id: "b_tests", argv: ["cargo", "test"] },
    { id: "c_tests", argv: ["python", "-m", "pytest", "-q"] },
    { id: "d_tests", argv: ["node", "--test"] },
    { id: "e_tests", argv: ["tsc", "--noEmit"] },
  ];
  const result = validate({
    draft: draft({
      criteria: drafted.map((command) => draftCriterion({
        text: `${command.id} passes`,
        method: "command",
        commandId: command.id,
      })),
      commands: drafted,
    }),
  });

  expect(result.commands.map((command) => command.id)).toEqual(["a_tests", "b_tests", "c_tests"]);
  expect(result.commands.map((command) => command.family)).toEqual(["node", "rust", "python"]);
  const byText = new Map(result.criteria.map((criterion) => [criterion.text, criterion]));
  expect(byText.get("a_tests passes")?.method).toEqual({ kind: "command", commandId: "a_tests" });
  expect(byText.get("d_tests passes")?.method).toEqual({ kind: "judged_at_review" });
  expect(byText.get("e_tests passes")?.method).toEqual({ kind: "judged_at_review" });
  expect(result.notes.join("\n")).toContain("d_tests");
  expect(result.notes.join("\n")).toContain("e_tests");
});

test("file_present with .., an absolute path or a leading dash is downgraded", () => {
  const badPaths = ["../secret.txt", "sub/../../secret.txt", "/etc/passwd", "C:\\secret.txt", "-dash.txt", ""];
  const result = validate({
    draft: draft({
      criteria: [
        ...badPaths.map((path) => draftCriterion({
          text: `file ${path || "<empty>"} exists`,
          method: "file_present",
          path,
        })),
        draftCriterion({ text: "good file exists", method: "file_present", path: "src/app.ts" }),
      ],
    }),
  });

  for (const criterion of result.criteria.slice(0, badPaths.length)) {
    expect(criterion.method).toEqual({ kind: "judged_at_review" });
  }
  expect(result.criteria.at(-1)?.method).toEqual({ kind: "file_present", path: "src/app.ts" });
  expect(result.notes.length).toBeGreaterThanOrEqual(badPaths.length);
  expect(result.executable).toBe(true);
});

test("browser_probe is downgraded when browserAllowed is false", () => {
  const criterion = draftCriterion({ text: "the page renders", method: "browser_probe" });

  const denied = validate({
    draft: draft({ criteria: [criterion] }),
    browserAllowed: false,
  });
  expect(denied.criteria[0]?.method).toEqual({ kind: "judged_at_review" });
  expect(denied.notes.join("\n")).toContain("browser");

  const allowed = validate({
    draft: draft({ criteria: [criterion] }),
    browserAllowed: true,
  });
  expect(allowed.criteria[0]?.method).toEqual({ kind: "browser_probe" });
  expect(allowed.executable).toBe(true);
});

test("an undefined draft returns the floor, a note, and executable per the floor", () => {
  const floor = [commandCriterion("R1", "test", "the test suite passes")];
  const executableResult = validate({
    draft: undefined,
    floor,
    detected: [testCommand],
  });
  expect(executableResult.criteria).toEqual(floor);
  expect(executableResult.commands).toEqual([testCommand]);
  expect(executableResult.notes.length).toBeGreaterThanOrEqual(1);
  expect(executableResult.executable).toBe(true);

  const judgedFloor = [judgedCriterion("R-cli", "the CLI behaves as requested")];
  const judgedResult = validate({
    draft: undefined,
    floor: judgedFloor,
    detected: [],
  });
  expect(judgedResult.criteria).toEqual(judgedFloor);
  expect(judgedResult.executable).toBe(false);
});

test("executable is false when every method is judged_at_review", () => {
  const result = validate({
    floor: [judgedCriterion("R-cli", "the CLI behaves as requested")],
    draft: draft({
      criteria: [
        draftCriterion({ text: "style is nice" }),
        draftCriterion({ text: "run the mystery command", method: "command", commandId: "nope" }),
      ],
    }),
  });

  expect(result.criteria.every((criterion) => criterion.method.kind === "judged_at_review")).toBe(true);
  expect(result.executable).toBe(false);
  expect(result.notes.join("\n")).toContain("nope");
});

test("buildFramePrompt includes the request, the floor ids, the detected command ids, the allowed command forms and, for a repair, the repair text; user text is at most 3500 characters with 200 files", () => {
  const floor: Criterion[] = [
    commandCriterion("R1", "test", "the test suite passes"),
    judgedCriterion("R-cli", "the CLI behaves as requested"),
  ];
  const files = Array.from({ length: 200 }, (_, i) => `src/module-${i}-with-a-longish-name/file-${i}.ts`);
  const prompt = buildFramePrompt({
    request: "repair the parser explosion on empty input",
    kind: "fix",
    floor,
    commands: [testCommand],
    files,
    repair: "cargo was not found on this machine",
  });

  const allowedForms = [
    "bun test",
    "bun run <script>",
    "node --test",
    "python -m unittest",
    "python -m pytest",
    "cargo test",
  ];
  for (const form of allowedForms) {
    expect(prompt.system).toContain(form);
  }
  for (const form of ["npm test", "npm run <script>", "tsc --noEmit", "python -m <package>", "python <file>", "node <file>"]) {
    expect(prompt.system).not.toContain(form);
  }
  expect(prompt.system.toLowerCase()).toContain("judged_at_review");
  expect(prompt.system.toLowerCase()).toContain("install");

  expect(prompt.user).toContain("repair the parser explosion on empty input");
  expect(prompt.user).toContain("fix");
  expect(prompt.user).toContain("R1");
  expect(prompt.user).toContain("R-cli");
  expect(prompt.user).toContain("the test suite passes");
  expect(prompt.user).toContain("test: bun test");
  expect(prompt.user).toContain(files[0]);
  expect(prompt.user).not.toContain(files[199]);
  expect(prompt.user.length).toBeLessThanOrEqual(3_500);
  expect(prompt.user.trimEnd().endsWith("Fix this: cargo was not found on this machine")).toBe(true);

  const plain = buildFramePrompt({
    request: "add a flag",
    kind: "build",
    floor: [],
    commands: [],
    files: [],
  });
  expect(plain.user).not.toContain("Fix this:");
  expect(plain.user.length).toBeLessThanOrEqual(3_500);

  // Even when the request alone busts the cap, the repair line stays last.
  const oversized = buildFramePrompt({
    request: "x".repeat(4_000),
    kind: "fix",
    floor,
    commands: [testCommand],
    files,
    repair: "cargo was not found on this machine",
  });
  expect(oversized.user.length).toBeLessThanOrEqual(3_500);
  expect(oversized.user.trimEnd().endsWith("Fix this: cargo was not found on this machine")).toBe(true);
});

test("downgradeUnrunnable rewrites the criterion text with the reason and removes the command", () => {
  const cargoCommand: ContractCommand = {
    id: "cargo_test",
    argv: ["cargo", "test"],
    label: "cargo test",
    timeoutMs: 600_000,
    family: "rust",
  };
  const criteria: Criterion[] = [
    commandCriterion("R1", "cargo_test", "rust tests pass"),
    commandCriterion("R2", "test", "the test suite passes"),
    judgedCriterion("R3", "style is nice"),
  ];
  const result = downgradeUnrunnable(
    { criteria, commands: [cargoCommand, testCommand] },
    [{ commandId: "cargo_test", runnable: false, reason: "cargo was not found on this machine" }],
  );

  expect(result.criteria[0]).toEqual({
    id: "R1",
    text: "rust tests pass [cannot be run here: cargo was not found on this machine]",
    method: { kind: "judged_at_review" },
    source: "derived",
  });
  expect(result.criteria[1]).toEqual(criteria[1]);
  expect(result.criteria[2]).toEqual(criteria[2]);
  expect(result.commands).toEqual([testCommand]);
  // Inputs are not mutated.
  expect(criteria[0]?.method.kind).toBe("command");
});

test("a drafted command with a path-like executable is rejected even when its bare name would be allowlisted", () => {
  const drafted: Array<{ id: string; argv: string[] }> = [
    { id: "path_tsc", argv: ["node_modules/.bin/tsc", "--noEmit"] },
    { id: "path_bun", argv: ["./bun", "test"] },
    { id: "path_py", argv: ["/usr/bin/python", "-m", "pytest"] },
    { id: "path_win", argv: ["C:\\tools\\bun.exe", "test"] },
    { id: "bare_ok", argv: ["bun", "test"] },
  ];
  const result = validate({
    draft: draft({
      criteria: drafted.map((command) => draftCriterion({
        text: `${command.id} passes`,
        method: "command",
        commandId: command.id,
      })),
      commands: drafted,
    }),
  });

  expect(result.commands.map((command) => command.id)).toEqual(["bare_ok"]);
  const byText = new Map(result.criteria.map((criterion) => [criterion.text, criterion]));
  for (const command of drafted.slice(0, 4)) {
    expect(byText.get(`${command.id} passes`)?.method).toEqual({ kind: "judged_at_review" });
    expect(result.notes.join("\n")).toContain(command.id);
  }
  expect(byText.get("bare_ok passes")?.method).toEqual({ kind: "command", commandId: "bare_ok" });
});

test("every shell metacharacter or a newline in any drafted argv element rejects the command", () => {
  const metachars = [";", "&", "|", "<", ">", "`", "$", "(", ")", "%", "^", "\n"];
  for (const metachar of metachars) {
    const result = validate({
      draft: draft({
        criteria: [draftCriterion({ text: "meta passes", method: "command", commandId: "meta_cmd" })],
        commands: [{ id: "meta_cmd", argv: ["bun", "test", `src${metachar}evil`] }],
      }),
    });
    expect(result.commands).toEqual([]);
    expect(result.criteria[0]?.method).toEqual({ kind: "judged_at_review" });
    expect(result.notes.join("\n")).toContain("meta_cmd");
  }
});

test("every listed dangerous flag rejects an otherwise allowlisted drafted command", () => {
  // `-p` is omitted here: for cargo/tsc it is a legitimate package/project
  // flag and is covered by the attached/dangerous test below. It still
  // rejects for other runners there.
  const tokens = [
    "-c", "-e", "-r", "--eval", "--print", "--import", "--require",
    "--preload", "--loader", "--config", "--manifest-path", "--target-dir",
    "--experimental-loader", "--cwd", "--env-file",
    "--inspect", "--inspect=9229", "--inspect-brk", "--inspect-brk=9229",
    "--inspect-wait", "--inspect-wait=9229",
    "--install", "--install=x", "-i", "--filter", "--filter=x",
    "--workspace", "--workspaces", "--workspace=other",
    "--prefix", "--script-shell", "--registry",
  ];
  for (const token of tokens) {
    const result = validate({
      draft: draft({
        criteria: [draftCriterion({ text: "danger passes", method: "command", commandId: "danger_cmd" })],
        commands: [{ id: "danger_cmd", argv: ["cargo", "test", token, "evil"] }],
      }),
    });
    expect(result.commands).toEqual([]);
    expect(result.criteria[0]?.method).toEqual({ kind: "judged_at_review" });
    expect(result.notes.join("\n")).toContain("danger_cmd");
  }
});

test("a drafted command with an absolute or .. argument after argv[0] is rejected, relative arguments are kept", () => {
  const rejected: string[][] = [
    ["node", "--test", "C:/Users/x/other.js"],
    ["node", "--test", "/abs/other.js"],
    ["node", "--test", "\\server\\share\\other.js"],
    ["node", "--test", "../other.js"],
    ["node", "--test", "src/../other.js"],
    ["bun", "test", ".."],
    ["bun", "test", "..\\other.js"],
    ["python", "-m", "unittest", "discover", "-s", "../tests"],
  ];
  for (const argv of rejected) {
    const result = validate({
      draft: draft({
        criteria: [draftCriterion({ text: "abs passes", method: "command", commandId: "abs_cmd" })],
        commands: [{ id: "abs_cmd", argv }],
      }),
    });
    expect(result.commands).toEqual([]);
    expect(result.criteria[0]?.method).toEqual({ kind: "judged_at_review" });
    expect(result.notes.join("\n")).toContain("abs_cmd");
  }

  const accepted: string[][] = [
    ["python", "-m", "unittest", "discover", "-s", "tests"],
    ["python", "-m", "pytest", "-q"],
    ["bun", "test", "src"],
    ["node", "--test", "tests/foo.test.js"],
  ];
  for (const argv of accepted) {
    const name = argv[0] === "python" && argv.includes("unittest") ? "unittest"
      : argv[0] === "python" ? "pytest"
        : argv[0] === "bun" ? "bun_src"
          : "node_rel";
    const result = validate({
      draft: draft({
        criteria: [draftCriterion({ text: "rel passes", method: "command", commandId: name })],
        commands: [{ id: name, argv }],
      }),
    });
    expect(result.commands.map((command) => command.argv)).toEqual([argv]);
    expect(result.criteria[0]?.method).toEqual({ kind: "command", commandId: name });
  }
});

test("attached dangerous short flags and the new long flags reject, except -p for cargo and tsc", () => {
  const rejected: string[][] = [
    ["bun", "test", "-cfoo"],
    ["bun", "test", "-efoo"],
    ["bun", "test", "-pfoo"],
    ["bun", "test", "-rfoo"],
    ["bun", "test", "-p"],
    ["bun", "test", "-c=foo"],
    ["node", "--test", "-e1"],
    ["python", "-m", "pytest", "-pfoo"],
    ["bun", "test", "--experimental-loader", "./evil.mjs"],
    ["bun", "test", "--experimental-loader=./evil.mjs"],
    ["bun", "test", "--cwd", "evil-dir"],
    ["bun", "test", "--cwd=evil-dir"],
    ["bun", "test", "--env-file", ".env.evil"],
    ["bun", "test", "--env-file=.env.evil"],
    ["cargo", "test", "-cfoo"],
    ["cargo", "test", "-efoo"],
    ["cargo", "test", "-rfoo"],
    ["tsc", "--noEmit", "-cfoo"],
    ["tsc", "--noEmit", "-efoo"],
    ["tsc", "--noEmit", "-rfoo"],
    ["bun", "test", "-c\revil"],
    ["bun", "test", "-e\revil"],
    ["bun", "test", "-p\revil"],
    ["bun", "test", "-r\revil"],
    ["cargo", "test", "-c\revil"],
    ["bun", "test", "src\revil"],
  ];
  for (const argv of rejected) {
    const result = validate({
      draft: draft({
        criteria: [draftCriterion({ text: "danger passes", method: "command", commandId: "danger_cmd" })],
        commands: [{ id: "danger_cmd", argv }],
      }),
    });
    expect(result.commands).toEqual([]);
    expect(result.criteria[0]?.method).toEqual({ kind: "judged_at_review" });
    expect(result.notes.join("\n")).toContain("danger_cmd");
  }

  const accepted: Array<{ id: string; argv: string[] }> = [
    { id: "cargo_p", argv: ["cargo", "test", "-pfoo"] },
    { id: "cargo_pkg", argv: ["cargo", "test", "-p", "mypackage"] },
    { id: "tsc_proj", argv: ["tsc", "--noEmit", "-p", "tsconfig.json"] },
    { id: "tsc_pfoo", argv: ["tsc", "--noEmit", "-pfoo"] },
    { id: "pytest_q", argv: ["python", "-m", "pytest", "-q"] },
  ];
  for (const command of accepted) {
    const result = validate({
      draft: draft({
        criteria: [draftCriterion({ text: "safe passes", method: "command", commandId: command.id })],
        commands: [command],
      }),
    });
    expect(result.commands.map((acceptedCommand) => acceptedCommand.argv)).toEqual([command.argv]);
    expect(result.criteria[0]?.method).toEqual({ kind: "command", commandId: command.id });
  }
});

test("a drafted criterion duplicating an earlier drafted criterion is dropped", () => {
  const result = validate({
    draft: draft({
      criteria: [
        draftCriterion({ text: "The new behaviour works" }),
        draftCriterion({ text: "  the NEW   behaviour\nworks " }),
        draftCriterion({ text: "something else entirely" }),
      ],
    }),
  });

  expect(result.criteria.map((criterion) => criterion.id)).toEqual(["F1", "F2"]);
  expect(result.criteria.map((criterion) => criterion.text)).toEqual([
    "The new behaviour works",
    "something else entirely",
  ]);
  expect(result.notes.join("\n")).toContain("duplicates");
});

test("file_present with leading or trailing whitespace in the path is downgraded", () => {
  const badPaths = [" src/app.ts", "src/app.ts ", "\tsrc/app.ts"];
  const result = validate({
    draft: draft({
      criteria: [
        ...badPaths.map((path, index) => draftCriterion({
          text: `whitespace file ${index} exists`,
          method: "file_present",
          path,
        })),
        draftCriterion({ text: "good file exists", method: "file_present", path: "src/app.ts" }),
      ],
    }),
  });

  for (const criterion of result.criteria.slice(0, badPaths.length)) {
    expect(criterion.method).toEqual({ kind: "judged_at_review" });
  }
  expect(result.criteria.at(-1)?.method).toEqual({ kind: "file_present", path: "src/app.ts" });
});

test("drafted argv that escapes the workspace via --flag=<value> is rejected, while a plain pytest node id is kept", () => {
  const rejected: string[][] = [
    ["python", "-m", "pytest", "--basetemp=C:\\Users\\victim\\Documents"],
    ["python", "-m", "pytest", "--basetemp=/home/x"],
    ["python", "-m", "pytest", "-o", "cache_dir=C:\\outside"],
    ["python", "-m", "pytest", "--junitxml=C:\\outside\\x.xml"],
    ["node", "--test", "--test-reporter-destination=C:\\outside\\x.txt"],
  ];
  for (const argv of rejected) {
    const result = validate({
      draft: draft({
        criteria: [draftCriterion({ text: "escape passes", method: "command", commandId: "escape_cmd" })],
        commands: [{ id: "escape_cmd", argv }],
      }),
    });
    expect(result.commands, argv.join(" ")).toEqual([]);
    expect(result.criteria[0]?.method).toEqual({ kind: "judged_at_review" });
    expect(result.notes.join("\n")).toContain("escape_cmd");
  }

  const accepted: Array<{ id: string; argv: string[] }> = [
    { id: "pytest_node", argv: ["python", "-m", "pytest", "tests/test_x.py::test_a"] },
    { id: "node_rel", argv: ["node", "--test", "tests/a.test.js"] },
    { id: "bun_rel", argv: ["bun", "test", "src/a.test.ts"] },
    { id: "cargo_lib", argv: ["cargo", "test", "--lib"] },
    { id: "unittest_cmd", argv: ["python", "-m", "unittest", "discover", "-s", "tests"] },
  ];
  for (const command of accepted) {
    const result = validate({
      draft: draft({
        criteria: [draftCriterion({ text: "rel passes", method: "command", commandId: command.id })],
        commands: [command],
      }),
    });
    expect(result.commands.map((acceptedCommand) => acceptedCommand.argv), command.argv.join(" ")).toEqual([command.argv]);
    expect(result.criteria[0]?.method).toEqual({ kind: "command", commandId: command.id });
  }
});

test("a drafted python -m unittest antigravity or this command is rejected", () => {
  for (const argv of [
    ["python", "-m", "unittest", "antigravity"],
    ["python", "-m", "unittest", "this"],
  ]) {
    const result = validate({
      draft: draft({
        criteria: [draftCriterion({ text: "stdlib passes", method: "command", commandId: "stdlib_cmd" })],
        commands: [{ id: "stdlib_cmd", argv }],
      }),
    });
    expect(result.commands, argv.join(" ")).toEqual([]);
    expect(result.criteria[0]?.method).toEqual({ kind: "judged_at_review" });
    expect(result.notes.join("\n")).toContain("stdlib_cmd");
  }
});

test("drafted commands with reserved ids browser, consumer, readme and adhoc are rejected", () => {
  const reserved: Array<{ id: string; argv: string[] }> = [
    { id: "browser", argv: ["bun", "test"] },
    { id: "consumer", argv: ["cargo", "test"] },
    { id: "readme", argv: ["node", "--test"] },
    { id: "adhoc", argv: ["python", "-m", "pytest", "-q"] },
  ];
  const result = validate({
    draft: draft({
      criteria: reserved.map((command) => draftCriterion({
        text: `${command.id} passes`,
        method: "command",
        commandId: command.id,
      })),
      commands: reserved,
    }),
  });

  expect(result.commands).toEqual([]);
  expect(result.criteria.map((criterion) => criterion.method)).toEqual(
    reserved.map(() => ({ kind: "judged_at_review" })),
  );
  const notes = result.notes.join("\n");
  for (const command of reserved) {
    expect(notes).toContain(command.id);
  }
});

test("validateFrame never throws on a malformed draft and falls back to the floor with a note", () => {
  const floor = [commandCriterion("R1", "test", "the test suite passes")];
  const malformed: unknown[] = [
    null,
    "draft",
    42,
    [],
    {},
    { commands: [] },
    { criteria: [draftCriterion()] },
    { criteria: "nope", commands: [] },
    { criteria: [draftCriterion()], commands: "nope" },
    { criteria: [draftCriterion()], commands: [{ id: "a_cmd", argv: "bun test" }] },
    { criteria: [{ ...draftCriterion(), text: 123 }], commands: [] },
    { criteria: [null], commands: [] },
    { criteria: [draftCriterion()], commands: [null] },
    { criteria: [draftCriterion()], commands: [{ id: "a_cmd", argv: ["bun", 3] }] },
  ];
  for (const bad of malformed) {
    const result = validate({
      draft: bad as FrameDraft,
      floor,
      detected: [testCommand],
    });
    expect(result.criteria).toEqual(floor);
    expect(result.commands).toEqual([testCommand]);
    expect(result.notes.join("\n")).toContain("frame draft unavailable");
    expect(result.executable).toBe(true);
  }
});

// ---- Frame v2: added alongside v1 for the new front-stage caller ----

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
