import { spawnSync } from "node:child_process";
import { mkdirSync, mkdtempSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { expect, test } from "bun:test";
import { locateErrors, renderLocated, type LocatedError } from "./locate-errors";

function tempRoot(): string {
  return mkdtempSync(join(tmpdir(), "jarvis locate errors "));
}

function run(command: string, args: string[], cwd: string): string {
  const result = spawnSync(command, args, { cwd, encoding: "utf8", shell: false, windowsHide: true });
  return `${result.stdout ?? ""}\n${result.stderr ?? ""}`;
}

const BROKEN_MTS = [
  'import { expect, test } from "bun:test";',
  'test("render", () => {',
  '  expect(1).toBe(1);',
  '  const broken = "unterminated;',
  '});',
  "",
].join("\n");

const FAILED_ASSERTION = [
  'import { expect, test } from "bun:test";',
  'test("math", () => {',
  '  expect(1 + 1).toBe(3);',
  '});',
  "",
].join("\n");

const TSC = join(process.cwd(), "node_modules", ".bin", process.platform === "win32" ? "tsc.exe" : "tsc");

function pythonCommand(): string | undefined {
  for (const command of ["python", "python3", "py"]) {
    if (spawnSync(command, ["--version"], { encoding: "utf8", windowsHide: true }).status === 0) return command;
  }
  return undefined;
}
const PYTHON = pythonCommand();

test("bun test locates the broken module inside a root containing a space", () => {
  const root = tempRoot();
  try {
    mkdirSync(join(root, "tests"), { recursive: true });
    writeFileSync(join(root, "tests", "render.test.mts"), BROKEN_MTS);
    const output = run(process.execPath, ["test", "tests/render.test.mts"], root);
    const located = locateErrors(output, root);
    expect(located.omitted).toBe(0);
    expect(located.errors).toHaveLength(1);
    expect(located.errors[0]).toMatchObject({ file: "tests/render.test.mts", line: 4 });
    expect(located.errors[0]!.column).toBeGreaterThan(0);
    expect(located.errors[0]!.message).toContain("Unterminated string literal");
  } finally {
    rmSync(root, { recursive: true, force: true });
  }
});

test("bun test locates a failed assertion across its diagnostic message", () => {
  const root = tempRoot();
  try {
    mkdirSync(join(root, "tests"), { recursive: true });
    writeFileSync(join(root, "tests", "math.test.ts"), FAILED_ASSERTION);
    const assertionLine = FAILED_ASSERTION.split("\n").findIndex((line) => line.includes("toBe")) + 1;
    const output = run(process.execPath, ["test", "tests/math.test.ts"], root);
    expect(output).toContain("expect(received).toBe(expected)");
    const located = locateErrors(output, root);
    expect(located.omitted).toBe(0);
    expect(located.errors).toHaveLength(1);
    expect(located.errors[0]).toMatchObject({ file: "tests/math.test.ts", line: assertionLine });
    expect(located.errors[0]!.message).toContain("toBe");
  } finally {
    rmSync(root, { recursive: true, force: true });
  }
});

test("tsc locates both type errors", () => {
  const root = tempRoot();
  try {
    mkdirSync(join(root, "src"), { recursive: true });
    writeFileSync(join(root, "src", "a.ts"), 'export const a: number = "not a number";\n');
    writeFileSync(join(root, "src", "b.ts"), "export const b: string = 42;\n");
    const output = run(TSC, ["--noEmit", "--target", "ESNext", "--module", "ESNext", "src/a.ts", "src/b.ts"], root);
    expect(output).toContain("error TS2322");
    const located = locateErrors(output, root);
    expect(located.errors.map(({ file, line }) => ({ file, line }))).toEqual([
      { file: "src/a.ts", line: 1 },
      { file: "src/b.ts", line: 1 },
    ]);
    expect(located.errors[0]!.column).toBe(14);
    expect(located.errors[0]!.message).toContain("not assignable");
  } finally {
    rmSync(root, { recursive: true, force: true });
  }
});

test.skipIf(!PYTHON)("unittest gives a separate located error for each FAIL and ERROR block", () => {
  const root = tempRoot();
  try {
    mkdirSync(join(root, "tests"), { recursive: true });
    writeFileSync(join(root, "tests", "test_a.py"), [
      "import unittest",
      "",
      "class A(unittest.TestCase):",
      "    def test_fail(self):",
      "        self.assertEqual(1, 2)",
      "",
    ].join("\n"));
    writeFileSync(join(root, "tests", "test_b.py"), [
      "import unittest",
      "import missing_dependency_xyz",
      "",
      "class B(unittest.TestCase):",
      "    def test_ok(self):",
      "        self.assertTrue(True)",
      "",
    ].join("\n"));
    const output = run(PYTHON!, ["-m", "unittest", "discover", "-s", "tests"], root);
    const located = locateErrors(output, root);
    expect(located.errors).toHaveLength(2);
    const failure = located.errors.find((error) => error.file === "tests/test_a.py");
    const error = located.errors.find((item) => item.file === "tests/test_b.py");
    expect(failure?.line).toBe(5);
    expect(error?.line).toBe(2);
    expect([failure?.message, error?.message].join(" ")).toContain("AssertionError");
    expect([failure?.message, error?.message].join(" ")).toContain("ModuleNotFoundError");
  } finally {
    rmSync(root, { recursive: true, force: true });
  }
});

test("node stack frames take the first in-root frame and skip node_modules", () => {
  const root = tempRoot();
  try {
    const output = [
      "error: boom",
      `    at handler (${join(root, "node_modules", "pkg", "index.js")}:2:3)`,
      `    at run (${join(root, "src", "main.js")}:7:4)`,
      `    at ${join(root, "..", "outside.js")}:1:1`,
    ].join("\n");
    expect(locateErrors(output, root).errors).toEqual([
      { file: "src/main.js", line: 7, column: 4, message: "boom" },
    ]);
  } finally {
    rmSync(root, { recursive: true, force: true });
  }
});

test("a pending error is dropped after 12 intervening lines but claimed at 12", () => {
  const root = tempRoot();
  try {
    const frame = `    at run (${join(root, "src", "main.js")}:7:4)`;
    const tooLate = ["error: too late", ...Array.from({ length: 13 }, (_, index) => `noise ${index}`), frame].join("\n");
    expect(locateErrors(tooLate, root).errors).toEqual([]);
    const inWindow = ["error: in window", ...Array.from({ length: 12 }, (_, index) => `noise ${index}`), frame].join("\n");
    expect(locateErrors(inWindow, root).errors).toEqual([
      { file: "src/main.js", line: 7, column: 4, message: "in window" },
    ]);
  } finally {
    rmSync(root, { recursive: true, force: true });
  }
});

test("pytest reports the file, line and exception", () => {
  const root = tempRoot();
  try {
    const output = `${join("tests", "test_a.py")}:5: AssertionError\n`;
    expect(locateErrors(output, root).errors).toEqual([
      { file: "tests/test_a.py", line: 5, column: null, message: "AssertionError" },
    ]);
  } finally {
    rmSync(root, { recursive: true, force: true });
  }
});

test("duplicates are removed", () => {
  const diagnostic = "src/a.ts(1,1): error TS2322: bad value";
  const located = locateErrors([diagnostic, diagnostic, diagnostic].join("\n"), "C:/workspace");
  expect(located.errors).toHaveLength(1);
  expect(located.omitted).toBe(0);
});

test("at most 50 errors are kept and the rest are counted as omitted", () => {
  const output = Array.from({ length: 80 }, (_, index) =>
    `src/file${index}.ts(1,1): error TS2322: bad value ${index}`).join("\n");
  const located = locateErrors(output, "C:/workspace");
  expect(located.errors).toHaveLength(50);
  expect(located.omitted).toBe(30);
  expect(located.errors[0]!.file).toBe("src/file0.ts");
  expect(located.errors.at(-1)!.file).toBe("src/file49.ts");
});

test("renderLocated shows at most 12 errors and counts every unshown error", () => {
  const errors: LocatedError[] = Array.from({ length: 14 }, (_, index) => ({
    file: `src/file${index}.ts`, line: index + 1, column: 2, message: `boom ${index}`,
  }));
  const lines = renderLocated(errors, 0).split("\n");
  expect(lines).toHaveLength(13);
  expect(lines[0]).toBe("src/file0.ts:1:2 boom 0");
  expect(lines[11]).toBe("src/file11.ts:12:2 boom 11");
  expect(lines[12]).toBe("(+2 more errors)");
  expect(renderLocated(errors, 30).split("\n").at(-1)).toBe("(+32 more errors)");
  expect(renderLocated(errors.slice(0, 2), 0)).toBe("src/file0.ts:1:2 boom 0\nsrc/file1.ts:2:2 boom 1");
});

test("renderLocated counts kept errors past the 12-line limit together with omitted ones", () => {
  const output = Array.from({ length: 80 }, (_, index) =>
    `src/file${index}.ts(1,1): error TS2322: bad value ${index}`).join("\n");
  const located = locateErrors(output, "C:/workspace");
  expect(located.errors).toHaveLength(50);
  expect(located.omitted).toBe(30);
  const lines = renderLocated(located.errors, located.omitted).split("\n");
  expect(lines).toHaveLength(13);
  expect(lines[0]).toBe("src/file0.ts:1:1 bad value 0");
  expect(lines[11]).toBe("src/file11.ts:1:1 bad value 11");
  expect(lines[12]).toBe("(+68 more errors)");
});
