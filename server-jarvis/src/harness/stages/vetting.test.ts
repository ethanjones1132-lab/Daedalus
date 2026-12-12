import { afterEach, expect, test } from "bun:test";
import { mkdirSync, mkdtempSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { dirname, join } from "node:path";
import { PY, classifyCommand } from "./commands";
import { noNetworkEnv, spawnBounded } from "./experiment";
import type { FactSheet } from "./types";
import { namedTestCommand, suiteCommand, vetCallExample, vetCliExample, vetPath } from "./vetting";

const temps: string[] = [];

function tempRoot(): string {
  const root = mkdtempSync(join(tmpdir(), "jarvis-stage-vetting-"));
  temps.push(root);
  return root;
}

function writeFixture(root: string, relative: string, contents: string): void {
  const target = join(root, relative);
  mkdirSync(dirname(target), { recursive: true });
  writeFileSync(target, contents);
}

function facts(overrides: Partial<FactSheet> = {}): FactSheet {
  return {
    contentHash: "hash",
    files: [],
    filesOmitted: 0,
    toolchain: [
      { tool: "bun", available: true, version: "1.0" },
      { tool: "node", available: true, version: "v20" },
      { tool: "python", available: true, version: "3.12" },
      { tool: "cargo", available: true, version: "1.0" },
    ],
    commandChecks: [],
    tests: [],
    modules: { pytest: false, localTsc: false },
    ...overrides,
  };
}

function withoutTool(tool: FactSheet["toolchain"][number]["tool"]): FactSheet["toolchain"] {
  return facts().toolchain.map((entry) => entry.tool === tool ? { ...entry, available: false } : entry);
}

afterEach(() => {
  while (temps.length > 0) {
    const root = temps.pop();
    if (root) rmSync(root, { recursive: true, force: true });
  }
});

test("suiteCommand builds fixed argv and refuses pytest when not installed", () => {
  const root = tempRoot();
  const available = facts({ modules: { pytest: true, localTsc: false } });

  expect(suiteCommand("bun_test", available, root)).toMatchObject({
    command: { id: "suite", argv: ["bun", "--no-install", "test"] },
  });
  expect(suiteCommand("node_test", available, root)).toMatchObject({
    command: { id: "suite", argv: ["node", "--test"] },
  });
  expect(suiteCommand("python_unittest", available, root)).toMatchObject({
    command: { id: "suite", argv: [PY, "-m", "unittest", "discover"] },
  });
  mkdirSync(join(root, "tests"));
  expect(suiteCommand("python_unittest", available, root)).toMatchObject({
    command: { id: "suite", argv: [PY, "-m", "unittest", "discover", "-s", "tests"] },
  });
  expect(suiteCommand("python_pytest", available, root)).toMatchObject({
    command: { id: "suite", argv: [PY, "-m", "pytest", "-q"] },
  });
  expect(suiteCommand("cargo_test", available, root)).toMatchObject({
    command: { id: "suite", argv: ["cargo", "test", "--offline"] },
  });
  expect(suiteCommand("python_pytest", facts(), root)).toEqual({
    problem: "pytest is not installed on this machine",
  });
  expect(suiteCommand("none", available, root)).toEqual({ problem: "no suite requested" });
});

test("suiteCommand refuses cargo when cargo is missing, with the reason", () => {
  const root = tempRoot();

  expect(suiteCommand("cargo_test", facts({ toolchain: withoutTool("cargo") }), root)).toEqual({
    problem: "cargo was not found on this machine",
  });
  expect(suiteCommand("bun_test", facts({ toolchain: withoutTool("bun") }), root)).toEqual({
    problem: "bun was not found on this machine",
  });
});

test("namedTestCommand refuses a test not in the index", () => {
  const indexed = facts({
    tests: [{ file: "src/a.test.ts", name: "works", runner: "bun" }],
  });

  expect(namedTestCommand({ file: "src/a.test.ts", name: "other" }, indexed, 0)).toMatchObject({
    problem: expect.any(String),
  });
  expect(namedTestCommand({ file: "src/missing.test.ts", name: "works" }, indexed, 1)).toMatchObject({
    problem: expect.any(String),
  });
});

test("namedTestCommand builds a discover command for a Class.method python test", () => {
  const indexed = facts({
    tests: [
      { file: "tests/test_x.py", name: "Paging.test_last", runner: "python" },
      { file: "test_y.py", name: "Paging.test_last", runner: "python" },
      { file: "src/a.test.ts", name: "counts words correctly", runner: "bun" },
      { file: "src/b.test.ts", name: "a+b (fast)", runner: "bun" },
    ],
  });

  expect(namedTestCommand({ file: "tests/test_x.py", name: "Paging.test_last" }, indexed, 2)).toMatchObject({
    command: {
      id: "t_2",
      argv: [PY, "-m", "unittest", "discover", "-s", "tests", "--pattern", "test_x.py", "-k", "Paging.test_last"],
    },
  });
  expect(namedTestCommand({ file: "test_y.py", name: "Paging.test_last" }, indexed, 3)).toMatchObject({
    command: {
      id: "t_3",
      argv: [PY, "-m", "unittest", "discover", "-s", ".", "--pattern", "test_y.py", "-k", "Paging.test_last"],
    },
  });
  expect(namedTestCommand({ file: "src/a.test.ts", name: "counts words correctly" }, indexed, 0)).toMatchObject({
    command: { id: "t_0", argv: ["bun", "--no-install", "test", "./src/a.test.ts", "-t", "counts words correctly"] },
  });
  expect(namedTestCommand({ file: "src/b.test.ts", name: "a+b (fast)" }, indexed, 1)).toMatchObject({
    command: { id: "t_1", argv: ["bun", "--no-install", "test", "./src/b.test.ts", "-t", "a\\+b \\(fast\\)"] },
  });
});

test("namedTestCommand uses a pytest node id for a bare python test function", () => {
  const withPytest = facts({
    tests: [{ file: "tests/test_x.py", name: "test_bare", runner: "python" }],
    modules: { pytest: true, localTsc: false },
  });
  expect(namedTestCommand({ file: "tests/test_x.py", name: "test_bare" }, withPytest, 1)).toMatchObject({
    command: { id: "t_1", argv: [PY, "-m", "pytest", "-q", "tests/test_x.py::test_bare"] },
  });

  const withoutPytest = facts({
    tests: [{ file: "tests/test_x.py", name: "test_bare", runner: "python" }],
  });
  expect(namedTestCommand({ file: "tests/test_x.py", name: "test_bare" }, withoutPytest, 1)).toMatchObject({
    problem: expect.stringContaining("pytest"),
  });
});

test("classifyCommand allows the named python shapes and still asks for hostile variants", () => {
  expect(classifyCommand(
    [PY, "-m", "unittest", "discover", "-s", "tests", "--pattern", "test_x.py", "-k", "Paging.test_last"], null,
  )).toBe("allowlisted");
  expect(classifyCommand(
    [PY, "-m", "unittest", "discover", "-s", ".", "--pattern", "test_y.py", "-k", "Paging.test_last"], null,
  )).toBe("allowlisted");
  expect(classifyCommand([PY, "-m", "pytest", "-q", "tests/test_x.py::test_bare"], null)).toBe("allowlisted");

  expect(classifyCommand(
    [PY, "-m", "unittest", "discover", "-s", "tests", "--pattern", "../evil.py", "-k", "Paging.test_last"], null,
  )).toBe("ask");
  expect(classifyCommand(
    [PY, "-m", "unittest", "discover", "-s", "../outside", "--pattern", "test_x.py", "-k", "Paging.test_last"], null,
  )).toBe("ask");
  expect(classifyCommand([PY, "-m", "pytest", "-q", "tests/test_x.py::test_bare/../x"], null)).toBe("ask");

  const hostile = facts({
    tests: [{ file: "tests/test_x.py", name: "Paging.test_last/../x", runner: "python" }],
  });
  expect(namedTestCommand({ file: "tests/test_x.py", name: "Paging.test_last/../x" }, hostile, 0)).toMatchObject({
    problem: expect.any(String),
  });
});

test("vetCliExample rejects hostile args", () => {
  const base = { runtime: "python", entry: "app.py", stdin: "" };
  const hostile = [
    "-e",
    "--eval=1",
    "-c",
    "http://x",
    "..\\x",
    "C:\\x",
    "/etc/x",
    "$(x)",
    "%PATH%",
    "x".repeat(41),
    "-o../out.txt",
    "-o/etc/x",
    "-o\\Users\\x",
    "-o//host/share/x",
    "@../x",
    "@/etc/x",
    "a\u0000b",
    "a\nb",
    "a\rb",
    "a\tb",
  ];

  for (const arg of hostile) {
    expect(vetCliExample({ ...base, args: [arg] }), JSON.stringify(arg)).not.toBeNull();
  }
  expect(vetCliExample({ ...base, args: ["1", "2", "3", "4", "5"] })).not.toBeNull();
  expect(vetCliExample({ ...base, args: [], stdin: "x".repeat(201) })).not.toBeNull();

  for (const arg of ["--ignore-case", "report.csv", "3", "--output=report.txt"]) {
    expect(vetCliExample({ ...base, args: [arg] }), arg).toBeNull();
  }
});

test("vetCliExample rejects entries -c, node_modules/x.js, ../x.py, a.py for node", () => {
  expect(vetCliExample({ runtime: "python", entry: "-c", args: [], stdin: "" })).not.toBeNull();
  expect(vetCliExample({ runtime: "node", entry: "node_modules/x.js", args: [], stdin: "" })).not.toBeNull();
  expect(vetCliExample({ runtime: "python", entry: "../x.py", args: [], stdin: "" })).not.toBeNull();
  expect(vetCliExample({ runtime: "node", entry: "a.py", args: [], stdin: "" })).not.toBeNull();

  expect(vetCliExample({ runtime: "python", entry: "app.py", args: [], stdin: "" })).toBeNull();
  expect(vetCliExample({ runtime: "node", entry: "app.js", args: [], stdin: "" })).toBeNull();
  expect(vetCliExample({ runtime: "bun", entry: "app.ts", args: [], stdin: "" })).toBeNull();
});

test("vetCallExample rejects __proto__, constructor, a non-array argsJson, 7 args, invalid JSON", () => {
  const base = {
    runtime: "bun",
    module: "src/lib.ts",
    exportName: "parse",
    argsJson: '["1h"]',
    valueJson: "3600",
    outcome: "returns",
  };

  expect(vetCallExample(base)).toBeNull();
  expect(vetCallExample({ ...base, exportName: "__proto__" })).not.toBeNull();
  expect(vetCallExample({ ...base, exportName: "constructor" })).not.toBeNull();
  expect(vetCallExample({ ...base, argsJson: '{"a":1}' })).not.toBeNull();
  expect(vetCallExample({ ...base, argsJson: "[1,2,3,4,5,6,7]" })).not.toBeNull();
  expect(vetCallExample({ ...base, argsJson: "{not json" })).not.toBeNull();
  expect(vetCallExample({ ...base, valueJson: "not json" })).not.toBeNull();
});

test("classifyCommand allows bun --no-install test and still asks for bun --no-install x", () => {
  expect(classifyCommand(["bun", "--no-install", "test"], null)).toBe("allowlisted");
  expect(classifyCommand(["bun", "--no-install", "x"], null)).toBe("ask");
  expect(classifyCommand(["bun", "--no-install", "x", "tsc"], null)).toBe("ask");
  expect(classifyCommand(["bun", "test"], null)).toBe("allowlisted");
});

test("vetPath accepts workspace-relative paths and rejects escapes and secret files", () => {
  expect(vetPath("src/app.ts")).toBeNull();
  expect(vetPath("a.py")).toBeNull();
  expect(vetPath("../x.py")).not.toBeNull();
  expect(vetPath("node_modules/x.js")).not.toBeNull();
  expect(vetPath("/etc/x")).not.toBeNull();
  expect(vetPath("C:\\x")).not.toBeNull();
  expect(vetPath("config/.env")).not.toBeNull();
  expect(vetPath("config/.ENV")).not.toBeNull();
  expect(vetPath("config/.Env.local")).not.toBeNull();
  expect(vetPath("a/./b.py")).toBeNull();
  expect(vetPath("a./b.py")).not.toBeNull();
  expect(vetPath("cert.pem")).not.toBeNull();
  expect(vetPath("a".repeat(120))).not.toBeNull();
});

test("namedTestCommand refuses a file the vetter rejects and a title the vetter rejects", () => {
  const indexed = facts({
    tests: [
      { file: "node_modules/x.test.ts", name: "works", runner: "bun" },
      { file: "src/a.test.ts", name: "uses $HOME var", runner: "bun" },
    ],
  });

  expect(namedTestCommand({ file: "node_modules/x.test.ts", name: "works" }, indexed, 0)).toMatchObject({
    problem: expect.any(String),
  });
  expect(namedTestCommand({ file: "src/a.test.ts", name: "uses $HOME var" }, indexed, 1)).toMatchObject({
    problem: expect.any(String),
  });
});

test("vetPath rejects node_modules. forms that Windows strips to node_modules", () => {
  const forms = ["node_modules./x.js", "a/node_modules./x.js", "NODE_MODULES./pkg/x.js"];
  for (const path of forms) {
    expect(vetPath(path), path).not.toBeNull();
    expect(vetCliExample({ runtime: "bun", entry: path, args: [], stdin: "" }), path).not.toBeNull();
    expect(vetCallExample({
      runtime: "bun",
      module: path,
      exportName: "parse",
      argsJson: "[]",
      valueJson: "null",
      outcome: "returns",
    }), path).not.toBeNull();
  }
});

test("vetting rejects prototype-chain runtime names with a problem, not a throw", () => {
  for (const runtime of ["constructor", "__proto__", "toString"]) {
    expect(vetCliExample({ runtime, entry: "app.py", args: [], stdin: "" }), runtime).not.toBeNull();
    expect(vetCallExample({
      runtime,
      module: "src/lib.ts",
      exportName: "parse",
      argsJson: "[]",
      valueJson: "null",
      outcome: "returns",
    }), runtime).not.toBeNull();
  }
});

async function runNamedPythonTest(lastBody: string) {
  const root = tempRoot();
  writeFixture(root, "tests/test_x.py", [
    "import unittest",
    "",
    "",
    "class Paging(unittest.TestCase):",
    "    def test_first(self):",
    "        pass",
    "",
    "    def test_last(self):",
    `        ${lastBody}`,
    "",
  ].join("\n"));
  const indexed = facts({
    tests: [{ file: "tests/test_x.py", name: "Paging.test_last", runner: "python" }],
  });
  const built = namedTestCommand({ file: "tests/test_x.py", name: "Paging.test_last" }, indexed, 0);
  if (!("command" in built)) throw new Error(`named python test was refused: ${built.problem}`);
  return spawnBounded({
    argv: built.command.argv,
    cwd: root,
    env: noNetworkEnv(process.env),
    timeoutMs: 20_000,
    signal: new AbortController().signal,
  });
}

test("namedTestCommand runs exactly the named python test", async () => {
  const result = await runNamedPythonTest("self.assertEqual(1 + 1, 2)");

  expect(result.spawnError).toBeNull();
  expect(result.timedOut).toBe(false);
  expect(result.exitCode).toBe(0);
  expect(result.output).toContain("Ran 1 test");
  expect(result.output).toContain("OK");
}, 30_000);

test("namedTestCommand reports a failing named python test with a non-zero exit", async () => {
  const result = await runNamedPythonTest("self.assertEqual(1, 2)");

  expect(result.spawnError).toBeNull();
  expect(result.timedOut).toBe(false);
  expect(result.exitCode).not.toBe(0);
  expect(result.output).toContain("Ran 1 test");
  expect(result.output).toContain("FAILED");
}, 30_000);
