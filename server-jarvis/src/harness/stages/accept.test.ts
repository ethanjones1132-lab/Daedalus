import { afterEach, expect, test } from "bun:test";
import { existsSync, mkdirSync, mkdtempSync, realpathSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { dirname, join } from "node:path";
import { runAcceptance } from "./accept";
import type { CallExample, CliExample } from "./types";
import { workspaceContentHash } from "./workspace-hash";

const fixtures: string[] = [];

function workspace(files: Record<string, string> = {}): string {
  const root = mkdtempSync(join(tmpdir(), "jarvis acceptance fixture "));
  fixtures.push(root);
  for (const [path, contents] of Object.entries(files)) {
    const target = join(root, path);
    mkdirSync(dirname(target), { recursive: true });
    writeFileSync(target, contents);
  }
  return root;
}

afterEach(() => {
  for (const root of fixtures.splice(0)) rmSync(root, { recursive: true, force: true });
});

function cli(overrides: Partial<CliExample> = {}): CliExample {
  return {
    kind: "cli", id: "F1", runtime: "python", entry: "app.py", args: [], stdin: "",
    exit: "zero", stdoutHas: [], stderrHas: [], ...overrides,
  };
}

function call(overrides: Partial<CallExample> = {}): CallExample {
  return {
    kind: "call", id: "F1", runtime: "bun", module: "src/lib.ts", exportName: "double",
    argsJson: "[3]", valueJson: "6", outcome: "returns", messageHas: "", ...overrides,
  };
}

function accept(root: string, examples: (CliExample | CallExample)[], options: {
  exampleTimeoutMs?: number;
  maxFiles?: number;
  maxBytes?: number;
} = {}) {
  return runAcceptance({
    root, examples, signal: new AbortController().signal, contentHash: () => workspaceContentHash(root),
    ...options,
  });
}

test("a CLI example is red before the entry exists and green after it is written", async () => {
  const root = workspace();
  const example = cli({ args: ["--sum", "1", "2"], stdoutHas: ["TOTAL: 3"] });
  const [before] = await accept(root, [example]);
  expect(before).toMatchObject({ checkId: "F1", outcome: "fail", exitCode: null });
  expect(before?.tail).toContain("does not exist yet");

  writeFileSync(join(root, "app.py"), "import sys\nprint('Total:', sum(map(int, sys.argv[2:])))\n");
  const [after] = await accept(root, [example]);
  expect(after).toMatchObject({ checkId: "F1", outcome: "pass", exitCode: 0 });
});

test("a Python CLI example can import a sibling package", async () => {
  const root = workspace({ "pkg/__init__.py": "n = 7\n", "app.py": "from pkg import n\nprint(n)\n" });
  expect((await accept(root, [cli({ stdoutHas: ["7"] })]))[0]?.outcome).toBe("pass");
});

test("CLI exit and substring checks use the correct streams", async () => {
  const root = workspace({ "app.py": "import sys\nprint(input())\nprint('problem', file=sys.stderr)\nsys.exit(2)\n" });
  const example = cli({ stdin: "result\n", exit: "nonzero", stdoutHas: ["RESULT"], stderrHas: ["PROBLEM"] });
  const records = await accept(root, [example, { ...example, id: "F2", stderrHas: ["result"] }]);
  expect(records.map(({ exitCode, outcome }) => [exitCode, outcome])).toEqual([[2, "pass"], [2, "fail"]]);
});

test("a call example returns and a throws example checks the message", async () => {
  const root = workspace({
    "src/lib.ts": "export function double(n: number) { console.log('fixture chatter'); return n * 2; }\n"
      + "export function fail() { throw new Error('Too Little'); }\n",
  });
  const throws = call({ id: "F2", exportName: "fail", argsJson: "[]", outcome: "throws", messageHas: "too little" });
  const records = await accept(root, [call(), throws, { ...throws, id: "F3", messageHas: "too much" }]);
  expect(records.map(({ checkId, outcome }) => [checkId, outcome])).toEqual([
    ["F1", "pass"], ["F2", "pass"], ["F3", "fail"],
  ]);
});

test("a Python call example imports a sibling module", async () => {
  const root = workspace({
    "pkg/__init__.py": "",
    "pkg/sibling.py": "multiplier = 2\n",
    "pkg/core.py": "from sibling import multiplier\ndef double(n): return n * multiplier\n",
  });
  expect((await accept(root, [call({ runtime: "python", module: "pkg/core.py" })]))[0]?.outcome).toBe("pass");
});

test("an example that writes a file leaves the real workspace hash unchanged", async () => {
  const root = workspace({ "app.py": "from pathlib import Path\nPath('result.txt').write_text('example only')\n" });
  const hash = await workspaceContentHash(root);
  const [record] = await accept(root, [cli()]);
  expect(record).toMatchObject({ outcome: "pass", contentHash: hash });
  expect(existsSync(join(root, "result.txt"))).toBe(false);
  expect(await workspaceContentHash(root)).toBe(hash);
});

test("cleanup removes the node_modules link and the real node_modules still exists", async () => {
  const root = workspace({
    "node_modules/x/index.js": "module.exports = 7;",
    "app.js": "console.log(require('x')); console.log(process.cwd());",
  });
  const [record] = await accept(root, [cli({ runtime: "node", entry: "app.js", stdoutHas: ["7"] })]);
  expect(record?.outcome).toBe("pass");
  const copy = record?.tail.trim().split(/\r?\n/).at(-1);
  expect(copy).toMatch(/jarvis-accept-[a-f0-9]{8}$/);
  expect(copy).not.toBe(realpathSync(root));
  expect(existsSync(copy!)).toBe(false);
  expect(existsSync(join(root, "node_modules/x/index.js"))).toBe(true);
});

test("a module importing a missing package fails offline with not found", async () => {
  const root = workspace({
    "src/lib.ts": "import missing from 'left-pad-not-installed-xyz'; export const double = () => missing;",
  });
  const [record] = await accept(root, [call()]);
  expect(record?.outcome).toBe("fail");
  expect(record?.tail).toMatch(/not found|cannot find/i);
});

test("a hanging stdin reader is killed and the next example still runs", async () => {
  const root = workspace({
    "hang.py": "import sys, time\nsys.stdin.read()\ntime.sleep(60)\n",
    "app.py": "print('ready')\n",
  });
  const results = await accept(root, [cli({ entry: "hang.py", stdin: "input" }), cli({ id: "F2" })], {
    exampleTimeoutMs: 500,
  });
  expect(results.map(({ outcome }) => outcome)).toEqual(["timeout", "pass"]);
});

test("CLI output over the capture cap is drained and the next example still runs", async () => {
  const root = workspace({
    "spam.py": "import sys\nsys.stdout.write('start:' + 'x' * 10_000_000 + ':end')\n",
    "app.py": "print('ready')\n",
  });
  const [first, second] = await accept(root, [
    cli({ entry: "spam.py", stdoutHas: ["start:"] }),
    cli({ id: "F2", stdoutHas: ["ready"] }),
  ]);
  expect(first?.outcome).toBe("pass");
  expect(first?.tail).toBe("x".repeat(800));
  expect(second?.outcome).toBe("pass");
});

test("a hanging call does not block the other calls for the same runtime", async () => {
  const root = workspace({
    "src/lib.ts": "export function hang() { while (true) {} }\nexport function double(n: number) { return n * 2; }\n",
  });
  const results = await accept(root, [call(), call({ id: "F2", exportName: "hang" }), call({ id: "F3" })], {
    exampleTimeoutMs: 1500,
  });
  expect(results.map(({ outcome, exitCode }) => [outcome, exitCode])).toEqual([
    ["pass", null], ["timeout", null], ["pass", 0],
  ]);
}, 8000);

test("a refused example is an error record and is not spawned", async () => {
  const root = workspace({ "app.py": "print('must not execute')\n" });
  const [record] = await accept(root, [cli({ args: ["-e"] })]);
  expect(record).toMatchObject({ outcome: "error", exitCode: null });
  expect(record?.tail).toStartWith("refused:");
  expect(record?.tail).not.toContain("must not execute");
});

test("a workspace over the file cap gives error records", async () => {
  const root = workspace({ "app.py": "", "another.txt": "" });
  const records = await accept(root, [cli(), call({ id: "F2" })], { maxFiles: 1 });
  expect(records.map(({ outcome, tail }) => [outcome, tail])).toEqual([
    ["error", "workspace too large for an isolated acceptance run"],
    ["error", "workspace too large for an isolated acceptance run"],
  ]);
});

test("the acceptance copy omits secret-looking files", async () => {
  const root = workspace({
    ".env.local": "MARKER=1",
    "config/id.pem": "marker",
    "My_CREDENTIALS.txt": "marker",
    "app.py": "from pathlib import Path\nprint(','.join(sorted(str(p) for p in Path('.').rglob('*') if p.is_file())))\n",
  });
  const [record] = await accept(root, [cli({ stdoutHas: ["app.py"] })]);
  expect(record?.outcome).toBe("pass");
  expect(record?.tail.trim()).toBe("app.py");
});

test("the runners refuse dunder exports and Python imported callables", async () => {
  const root = workspace({
    "pkg/core.py": "from os.path import basename\ndef __hidden__(n): return n * 2\n",
    "src/lib.ts": "export const __hidden__ = (n: number) => n * 2;",
  });
  const records = await accept(root, [
    call({ exportName: "__hidden__" }),
    call({ id: "F2", runtime: "python", module: "pkg/core.py", exportName: "__hidden__" }),
    call({ id: "F3", runtime: "python", module: "pkg/core.py", exportName: "basename",
      argsJson: '["dir/file"]', valueJson: '"file"' }),
  ]);
  expect(records.map(({ outcome }) => outcome)).toEqual(["fail", "fail", "fail"]);
  expect(records[0]?.tail).toContain("export");
  expect(records[1]?.tail).toContain("export");
  expect(records[2]?.tail).toContain("defined in");
});

test("module noise naming any example, including its own, does not become a result", async () => {
  const root = workspace({
    "src/lib.ts": "export function noisy(n: number) {\n"
      + "  process.stdout.write(JSON.stringify({ id: 'F1', pass: false, detail: 'FAKE' }) + '\\n');\n"
      + "  console.log(JSON.stringify({ id: 'F1', pass: false, detail: 'FAKE' }));\n"
      + "  process.stdout.write(JSON.stringify({ id: 'F2', pass: false, detail: 'FAKE' }) + '\\n');\n"
      + "  console.log(JSON.stringify({ id: 'F2', pass: false, detail: 'FAKE' }));\n"
      + "  return n * 2;\n}\n"
      + "export function double(n: number) { return n * 2; }\n",
    "pkg/core.py": "import json, os\n"
      + "def noisy(n):\n"
      + "    os.write(1, (json.dumps({'id': 'F3', 'pass': False, 'detail': 'FAKE'}) + '\\n').encode())\n"
      + "    print(json.dumps({'id': 'F3', 'pass': False, 'detail': 'FAKE'}))\n"
      + "    os.write(1, (json.dumps({'id': 'F4', 'pass': False, 'detail': 'FAKE'}) + '\\n').encode())\n"
      + "    print(json.dumps({'id': 'F4', 'pass': False, 'detail': 'FAKE'}))\n"
      + "    return n * 2\n"
      + "def double(n): return n * 2\n",
  });
  const records = await accept(root, [
    call({ id: "F1", exportName: "noisy" }),
    call({ id: "F2" }),
    call({ id: "F3", runtime: "python", module: "pkg/core.py", exportName: "noisy" }),
    call({ id: "F4", runtime: "python", module: "pkg/core.py" }),
  ]);
  expect(records.map(({ outcome, tail }) => [outcome, tail])).toEqual([
    ["pass", "returned the expected value"],
    ["pass", "returned the expected value"],
    ["pass", "returned the expected value"],
    ["pass", "returned the expected value"],
  ]);
});

test("output floods from a call do not stop the next same-runtime example", async () => {
  const root = workspace({
    "src/lib.ts": "export function flood(n: number) { process.stdout.write('x'.repeat(1_000_000)); return n * 2; }\n"
      + "export function double(n: number) { return n * 2; }\n",
    "pkg/core.py": "import os\n"
      + "def flood(n):\n"
      + "    data = b'x' * 1_000_000\n"
      + "    while data:\n"
      + "        data = data[os.write(1, data):]\n"
      + "    return n * 2\n"
      + "def double(n): return n * 2\n",
  });
  const records = await accept(root, [
    call({ id: "F1", exportName: "flood" }),
    call({ id: "F2" }),
    call({ id: "F3", runtime: "python", module: "pkg/core.py", exportName: "flood" }),
    call({ id: "F4", runtime: "python", module: "pkg/core.py" }),
  ]);
  expect(records.map(({ outcome, tail }) => [outcome, tail])).toEqual([
    ["pass", "returned the expected value"],
    ["pass", "returned the expected value"],
    ["pass", "returned the expected value"],
    ["pass", "returned the expected value"],
  ]);
});

test("a call that floods output and then hangs times out and the next example runs", async () => {
  const root = workspace({
    "src/lib.ts": "export function floodHang() { process.stdout.write('x'.repeat(200_000)); while (true) {} }\n"
      + "export function double(n: number) { return n * 2; }\n",
  });
  const records = await accept(root, [
    call({ id: "F1", exportName: "floodHang", argsJson: "[]" }),
    call({ id: "F2" }),
  ], { exampleTimeoutMs: 1500 });
  expect(records.map(({ outcome, exitCode }) => [outcome, exitCode])).toEqual([
    ["timeout", null], ["pass", 0],
  ]);
}, 8000);

test("a module that exits the runner does not stop the next same-runtime example", async () => {
  const root = workspace({
    "src/lib.ts": "export function die() { process.exit(3); }\nexport function double(n: number) { return n * 2; }\n",
    "pkg/core.py": "import os\ndef die(): os._exit(3)\ndef double(n): return n * 2\n",
  });
  const records = await accept(root, [
    call({ id: "F1" }),
    call({ id: "F2", exportName: "die", argsJson: "[]" }),
    call({ id: "F3" }),
    call({ id: "F4", runtime: "python", module: "pkg/core.py" }),
    call({ id: "F5", runtime: "python", module: "pkg/core.py", exportName: "die", argsJson: "[]" }),
    call({ id: "F6", runtime: "python", module: "pkg/core.py" }),
  ]);
  expect(records.map(({ outcome, tail, exitCode }) => [outcome, tail, exitCode])).toEqual([
    ["pass", "returned the expected value", null],
    ["error", "runner gave no result", 3],
    ["pass", "returned the expected value", 0],
    ["pass", "returned the expected value", null],
    ["error", "runner gave no result", 3],
    ["pass", "returned the expected value", 0],
  ]);
});

test("a runner that cannot start gives error records, not passes", async () => {
  const root = workspace({ "src/lib.ts": "export const double = (n: number) => n * 2;" });
  const originalPath = process.env.PATH;
  try {
    process.env.PATH = join(tmpdir(), "jarvis-no-such-bin-xyz");
    const records = await accept(root, [call(), call({ id: "F2" })]);
    expect(records.map(({ outcome }) => outcome)).toEqual(["error", "error"]);
    for (const record of records) {
      expect(record?.tail).toMatch(/ENOENT|spawn|not found/i);
      expect(record?.tail.length).toBeLessThanOrEqual(800);
      expect(record?.label).toContain("double(3)");
    }
  } finally {
    if (originalPath === undefined) delete process.env.PATH;
    else process.env.PATH = originalPath;
  }
});

test("a workspace over the byte cap gives error records for every runnable example", async () => {
  const root = workspace({ "app.py": "", "big.txt": "x".repeat(100) });
  const records = await accept(root, [cli(), call({ id: "F2" })], { maxBytes: 10 });
  expect(records.map(({ outcome, tail }) => [outcome, tail])).toEqual([
    ["error", "workspace too large for an isolated acceptance run"],
    ["error", "workspace too large for an isolated acceptance run"],
  ]);
});

test("ignored directories do not count toward the copy file cap", async () => {
  const root = workspace({
    "node_modules/a.js": "",
    "node_modules/b.js": "",
    ".git/config": "",
    "app.py": "print('ok')\n",
  });
  const [record] = await accept(root, [cli()], { maxFiles: 1 });
  expect(record?.outcome).toBe("pass");
});

test("cleanup unlinks a junction the example created inside the copy without touching its target", async () => {
  const victim = workspace({ "sentinel.txt": "keep" });
  const root = workspace({
    "app.js": "const fs = require('node:fs');\n"
      + `fs.symlinkSync(${JSON.stringify(victim)}, 'escape', process.platform === 'win32' ? 'junction' : 'dir');\n`
      + "fs.writeFileSync('inside.txt', 'copy only');\n"
      + "console.log('cwd=' + process.cwd());\n",
  });
  const [record] = await accept(root, [cli({ runtime: "node", entry: "app.js" })]);
  expect(record?.outcome).toBe("pass");
  const copy = record?.tail.trim().replace(/^cwd=/, "");
  expect(copy).toMatch(/jarvis-accept-[a-f0-9]{8}$/);
  expect(existsSync(copy!)).toBe(false);
  expect(existsSync(join(victim, "sentinel.txt"))).toBe(true);
  expect(existsSync(join(root, "escape"))).toBe(false);
  expect(existsSync(join(root, "inside.txt"))).toBe(false);
});

test("malformed refused examples still produce bounded records with usable labels", async () => {
  const root = workspace({ "app.py": "print('must not execute')\n" });
  const badCli = { ...cli(), args: "nope", stdoutHas: "nope" } as unknown as CliExample;
  const badCall = { ...call(), argsJson: 42, exportName: "x".repeat(1000) } as unknown as CallExample;
  const records = await accept(root, [badCli, badCall]);
  expect(records.map(({ outcome, label }) => [outcome, label])).toEqual([
    ["error", "cli example"],
    ["error", "call example"],
  ]);
  for (const record of records) {
    expect(record?.tail.startsWith("refused:")).toBe(true);
    expect(record?.tail.length).toBeLessThanOrEqual(800);
    expect(record?.label).not.toContain("\n");
  }
});
