import { afterEach, expect, test } from "bun:test";
import { mkdirSync, mkdtempSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { dirname, join } from "node:path";
import type { TaskContract } from "../selector-contract";
import { classifyCommand, criteriaFromContract, detectContractCommands } from "./commands";
import type { ContractCommand, Criterion } from "./types";

const PY = process.platform === "win32" ? "python" : "python3";
const roots: string[] = [];

/** Every fixture lives under a path with a space, as the stage engine must handle that root shape. */
function workspace(files: Record<string, string> = {}): string {
  const temp = mkdtempSync(join(tmpdir(), "jarvis-stage-commands-"));
  const root = join(temp, "root with space");
  mkdirSync(root);
  for (const [relative, contents] of Object.entries(files)) {
    const target = join(root, relative);
    mkdirSync(dirname(target), { recursive: true });
    writeFileSync(target, contents);
  }
  roots.push(temp);
  return root;
}

afterEach(() => {
  while (roots.length > 0) {
    const root = roots.pop();
    if (root) rmSync(root, { recursive: true, force: true });
  }
});

test("a tests/ directory without __init__.py detects unittest discover -s tests and never -t .", async () => {
  const root = workspace({ "tally/__init__.py": "", "tests/test_core.py": "pass\n" });
  const commands = await detectContractCommands(root);

  expect(commands.map((command) => command.id)).toEqual(["unittest"]);
  expect(commands[0].argv).toEqual([PY, "-m", "unittest", "discover", "-s", "tests"]);
  expect(commands[0].argv).not.toContain("-t");
  expect(commands[0].label).toBe([PY, "-m", "unittest", "discover", "-s", "tests"].join(" "));
  expect(commands[0].timeoutMs).toBe(180_000);
  expect(commands[0].family).toBe("python");
});

test("a tests/ package detects plain unittest discover", async () => {
  const root = workspace({ "tests/__init__.py": "", "tests/test_core.py": "pass\n" });
  const commands = await detectContractCommands(root);

  expect(commands.map((command) => command.id)).toEqual(["unittest"]);
  expect(commands[0].argv).toEqual([PY, "-m", "unittest", "discover"]);
});

test("a bun project with test and typecheck scripts detects both commands", async () => {
  const root = workspace({
    "package.json": JSON.stringify({ scripts: { test: "bun test src", typecheck: "tsc --noEmit" } }),
    "src/core.test.ts": "test('core', () => {});\n",
  });
  const commands = await detectContractCommands(root);

  expect(commands.map((command) => command.id)).toEqual(["test", "typecheck"]);
  expect(commands[0].argv).toEqual(["bun", "run", "test"]);
  expect(commands[0].timeoutMs).toBe(180_000);
  expect(commands[1].argv).toEqual(["bun", "run", "typecheck"]);
  expect(commands[1].timeoutMs).toBe(120_000);
});

test("a bun project without scripts falls back to bun test and the local tsc", async () => {
  const root = workspace({
    "src/core.test.ts": "test('core', () => {});\n",
    "tsconfig.json": "{}",
    "node_modules/.bin/tsc": "",
  });
  const commands = await detectContractCommands(root);

  expect(commands.map((command) => command.id)).toEqual(["test", "typecheck"]);
  expect(commands[0].argv).toEqual(["bun", "test"]);
  expect(commands[1].argv).toEqual(["node_modules/.bin/tsc", "--noEmit"]);
  expect(commands[1].timeoutMs).toBe(120_000);
});

test("pytest and Cargo.toml signals detect pytest and cargo test with their timeouts", async () => {
  const root = workspace({
    "pytest.ini": "[pytest]\n",
    "Cargo.toml": "[package]\nname = 'demo'\n",
  });
  const commands = await detectContractCommands(root);

  expect(commands.map((command) => command.id)).toEqual(["pytest", "cargo_test"]);
  expect(commands[0].argv).toEqual([PY, "-m", "pytest", "-q"]);
  expect(commands[1].argv).toEqual(["cargo", "test"]);
  expect(commands[1].timeoutMs).toBe(600_000);
  expect(commands[1].family).toBe("rust");
});

test("root test files and package directories detect unittest without a tests/ directory", async () => {
  const withRootTest = workspace({ "test_core.py": "pass\n" });
  expect((await detectContractCommands(withRootTest)).map((command) => command.argv))
    .toEqual([[PY, "-m", "unittest", "discover"]]);

  const withPackage = workspace({ "tally/__init__.py": "", "tally/core.py": "pass\n" });
  expect((await detectContractCommands(withPackage)).map((command) => command.argv))
    .toEqual([[PY, "-m", "unittest", "discover"]]);
});

test("an empty workspace detects nothing", async () => {
  expect(await detectContractCommands(workspace())).toEqual([]);
});

test("classifyCommand allows known runners and asks for installs, bunx and network tools", () => {
  expect(classifyCommand(["bun", "test"], null)).toBe("allowlisted");
  expect(classifyCommand(["bun", "run", "build"], { scripts: { build: "tsc" } })).toBe("allowlisted");
  expect(classifyCommand(["bun", "run", "unsafe"], { scripts: { unsafe: "npm install && tsc" } })).toBe("ask");
  expect(classifyCommand(["npm", "run", "unsafe"], { scripts: { unsafe: "npm install && tsc" } })).toBe("ask");
  expect(classifyCommand(["npm", "install"], null)).toBe("ask");
  expect(classifyCommand(["bunx", "tsc"], null)).toBe("ask");
  expect(classifyCommand(["curl", "x"], null)).toBe("ask");
  expect(classifyCommand(["pip", "install", "x"], null)).toBe("ask");
});

test("classifyCommand allows a workspace python package but not an unknown one", () => {
  const root = workspace({ "tally/__init__.py": "", "tally/cli.py": "pass\n" });

  expect(classifyCommand([PY, "-m", "tally", "--help"], null, root)).toBe("allowlisted");
  expect(classifyCommand([PY, "-m", "other_package", "--help"], null, root)).toBe("ask");
  expect(classifyCommand(["python", "-m", "unittest", "discover"], null)).toBe("allowlisted");
  expect(classifyCommand(["python3", "-m", "pytest", "-q"], null)).toBe("allowlisted");
});

function contract(requirements: TaskContract["requirements"]): TaskContract {
  return { revision: 1, request: "held-out B", requirements };
}

function requireCli(verifierIds: string[], text = "Verify the requested CLI behavior"): Criterion {
  return criteriaFromContract(contract([
    { id: "R-cli", text, source: "request", mode: "implementation", verifierIds },
  ]), [])[0];
}

test("criteriaFromContract marks cli_behavior judged_at_review and maps python_unittest_dir to unittest", () => {
  expect(requireCli(["cli_behavior"])).toEqual({
    id: "R-cli",
    text: "Verify the requested CLI behavior",
    method: { kind: "judged_at_review" },
    source: "derived",
  });

  const command: ContractCommand = {
    id: "unittest", argv: [PY, "-m", "unittest", "discover"], label: "unittest", timeoutMs: 180_000, family: "python",
  };
  expect(criteriaFromContract(contract([
    { id: "R-tests", text: "Unit tests pass", source: "request", mode: "implementation", verifierIds: ["python_unittest_dir"] },
  ]), [command])).toEqual([{
    id: "R-tests", text: "Unit tests pass", method: { kind: "command", commandId: "unittest" }, source: "derived",
  }]);

  expect(requireCli(["browser_interaction"]).method).toEqual({ kind: "browser_probe" });
});

test("criteriaFromContract adds a C- criterion for a detected command nothing references", () => {
  const command: ContractCommand = {
    id: "unittest", argv: [PY, "-m", "unittest", "discover"], label: "unittest", timeoutMs: 180_000, family: "python",
  };

  expect(criteriaFromContract(undefined, [command])).toEqual([{
    id: "C-unittest",
    text: "`unittest` passes",
    method: { kind: "command", commandId: "unittest" },
    source: "command",
  }]);
  expect(criteriaFromContract(contract([
    { id: "R-cli", source: "request", mode: "implementation", verifierIds: ["cli_behavior"] },
  ]), [command]).map((criterion) => criterion.id)).toEqual(["R-cli", "C-unittest"]);
});
