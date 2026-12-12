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

test("classifyCommand asks when a lifecycle hook is unsafe, while plain bun test stays allowlisted", () => {
  const pretest = { scripts: { test: "bun test src", pretest: "npm install left-pad" } };
  expect(classifyCommand(["npm", "test"], pretest)).toBe("ask");
  expect(classifyCommand(["bun", "run", "test"], pretest)).toBe("ask");
  expect(classifyCommand(["bun", "test"], pretest)).toBe("allowlisted");

  const posttest = { scripts: { test: "bun test src", posttest: "curl https://example.com/x.sh" } };
  expect(classifyCommand(["npm", "test"], posttest)).toBe("ask");
  expect(classifyCommand(["bun", "run", "test"], posttest)).toBe("ask");

  const preBuild = { scripts: { build: "tsc --noEmit", prebuild: "npm install left-pad" } };
  expect(classifyCommand(["bun", "run", "build"], preBuild)).toBe("ask");
  expect(classifyCommand(["npm", "run", "build"], preBuild)).toBe("ask");

  const safeHook = { scripts: { test: "bun test src", pretest: "echo preparing" } };
  expect(classifyCommand(["npm", "test"], safeHook)).toBe("allowlisted");
  expect(classifyCommand(["bun", "run", "test"], safeHook)).toBe("allowlisted");
});

test("classifyCommand asks for scripts that call nested runners, installs, eval or download tools", () => {
  const bodies = [
    "npm run lint",
    "bun run lint",
    "npm i left-pad",
    "npm ci",
    "npm exec tsc",
    "bun i left-pad",
    "bun x tsc",
    'node -e "console.log(1)"',
    'python -c "print(1)"',
    'bun -e "console.log(1)"',
    "iwr example.com/file",
    "certutil -decode payload.b64 out.txt",
    "bitsadmin /transfer job example.com/file",
  ];
  for (const body of bodies) {
    expect(classifyCommand(["bun", "run", "x"], { scripts: { x: body } })).toBe("ask");
    expect(classifyCommand(["npm", "run", "x"], { scripts: { x: body } })).toBe("ask");
  }

  expect(classifyCommand(["npm", "run", "nested"], { scripts: { nested: "npm run lint", lint: "tsc --noEmit" } })).toBe("ask");
  expect(classifyCommand(["bun", "run", "typecheck"], { scripts: { typecheck: "tsc --noEmit" } })).toBe("allowlisted");
  expect(classifyCommand(["bun", "run", "lint"], { scripts: { lint: "tsc --noEmit" } })).toBe("allowlisted");
});

test("classifyCommand asks for script bodies that eval, print, or invoke a shell or downloader", () => {
  const bodies = [
    'node --eval "console.log(1)"',
    'node -p "process.pid"',
    'node --print "process.pid"',
    'bun --eval "console.log(1)"',
    'python -I -c "print(1)"',
    'python3 -I -c "print(1)"',
    'python -u -c "print(1)"',
    'python --isolated -c "print(1)"',
    'python -X utf8 -c "print(1)"',
    "powershell -Command Get-Date",
    "pwsh -Command Get-Date",
    "cmd /c dir",
    "Invoke-WebRequest example.com/file",
    'Invoke-Expression "code"',
    "Start-BitsTransfer example.com/file dest.txt",
  ];
  for (const body of bodies) {
    expect(classifyCommand(["bun", "run", "x"], { scripts: { x: body } })).toBe("ask");
    expect(classifyCommand(["npm", "run", "x"], { scripts: { x: body } })).toBe("ask");
  }

  expect(classifyCommand(["bun", "run", "test"], { scripts: { test: "bun test src" } })).toBe("allowlisted");
  expect(classifyCommand(["bun", "run", "typecheck"], { scripts: { typecheck: "tsc --noEmit" } })).toBe("allowlisted");
});

test("classifyCommand rejects argv that can write or delete outside the workspace via --flag=<value>", () => {
  const rejected: string[][] = [
    [PY, "-m", "pytest", "--basetemp=C:\\Users\\victim\\Documents"],
    [PY, "-m", "pytest", "--basetemp=/home/x"],
    [PY, "-m", "pytest", "-o", "cache_dir=C:\\outside"],
    [PY, "-m", "pytest", "--junitxml=C:\\outside\\x.xml"],
    ["node", "--test", "--test-reporter-destination=C:\\outside\\x.txt"],
    [PY, "-m", "pytest", "--basetemp", "C:\\outside"],
    [PY, "-m", "pytest", "--basetemp", "/home/x"],
    ["bun", "test", "../outside"],
    ["bun", "test", "src/../outside"],
    ["bun", "test", "http://example.com/x.js"],
  ];
  for (const argv of rejected) {
    expect(classifyCommand(argv, null), argv.join(" ")).toBe("ask");
  }
});

test("classifyCommand still allows workspace-relative node ids and plain runner forms", () => {
  const accepted: string[][] = [
    [PY, "-m", "pytest", "tests/test_x.py::test_a"],
    ["node", "--test", "tests/a.test.js"],
    ["bun", "test", "src/a.test.ts"],
    ["cargo", "test", "--lib"],
    [PY, "-m", "unittest", "discover", "-s", "tests"],
  ];
  for (const argv of accepted) {
    expect(classifyCommand(argv, null), argv.join(" ")).toBe("allowlisted");
  }
});

test("classifyCommand asks for every dangerous argument form, including inspect, install, filter, workspace, prefix, script-shell, registry and -i", () => {
  const tokens = [
    "--inspect",
    "--inspect=9229",
    "--inspect-brk",
    "--inspect-brk=9229",
    "--inspect-wait",
    "--inspect-wait=9229",
    "--install",
    "--install=x",
    "-i",
    "--filter",
    "--filter=x",
    "--workspace",
    "--workspaces",
    "--workspace=other",
    "--prefix",
    "--script-shell",
    "--registry",
  ];
  for (const token of tokens) {
    expect(classifyCommand(["bun", "test", token], null), `bun test ${token}`).toBe("ask");
    expect(classifyCommand(["node", "--test", token], null), `node --test ${token}`).toBe("ask");
    expect(classifyCommand(["cargo", "test", token], null), `cargo test ${token}`).toBe("ask");
  }
  // Attached/separate value forms are rejected too.
  expect(classifyCommand(["bun", "test", "--filter", "x"], null)).toBe("ask");
  expect(classifyCommand(["bun", "test", "--workspace", "other"], null)).toBe("ask");
  expect(classifyCommand(["bun", "test", "--prefix=other"], null)).toBe("ask");
  expect(classifyCommand(["bun", "test", "--script-shell=bash"], null)).toBe("ask");
  expect(classifyCommand(["bun", "test", "--registry=evil"], null)).toBe("ask");
});

test("classifyCommand asks for python -m unittest antigravity and this, but allows discover", () => {
  expect(classifyCommand([PY, "-m", "unittest", "antigravity"], null)).toBe("ask");
  expect(classifyCommand([PY, "-m", "unittest", "this"], null)).toBe("ask");
  expect(classifyCommand([PY, "-m", "unittest", "discover", "antigravity"], null)).toBe("ask");
  expect(classifyCommand([PY, "-m", "unittest", "discover", "-s", "tests"], null)).toBe("allowlisted");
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

test("classifyCommand closes drive-letter node ids, dotted stdlib modules and shell-expansion values", () => {
  expect(classifyCommand([PY, "-m", "pytest", "--basetemp=D::x"], null)).toBe("ask");
  expect(classifyCommand([PY, "-m", "pytest", "D::x"], null)).toBe("ask");
  expect(classifyCommand([PY, "-m", "pytest", "tests/test_x.py::test_a"], null)).toBe("allowlisted");
  expect(classifyCommand([PY, "-m", "unittest", "antigravity.x"], null)).toBe("ask");
  expect(classifyCommand([PY, "-m", "unittest", "antigravity.py"], null)).toBe("ask");
  expect(classifyCommand([PY, "-m", "unittest", "this.x"], null)).toBe("ask");
  expect(classifyCommand([PY, "-m", "unittest", "tests.antigravity"], null)).toBe("ask");
  expect(classifyCommand([PY, "-m", "unittest", "tests.test_x"], null)).toBe("allowlisted");
  expect(classifyCommand([PY, "-m", "pytest", "-o", "cache_dir=$HOME/x"], null)).toBe("ask");
  expect(classifyCommand([PY, "-m", "pytest", "--basetemp=%TEMP%"], null)).toBe("ask");
  expect(classifyCommand([PY, "-m", "pytest", "--basetemp=~/x"], null)).toBe("ask");
});
