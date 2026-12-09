import { describe, expect, test } from "bun:test";
import { execFile, spawnSync } from "node:child_process";
import { mkdirSync, mkdtempSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { promisify } from "node:util";
import { HARNESS_COMMANDS, getHarnessCommand, type HarnessCommand } from "./commands";

/**
 * Names that cannot be spawned directly by `execFile`: npm/npx/pnpm/yarn and
 * per-package bins such as vitest are installed as `.cmd` shims on Windows
 * (bunx may be one too), and shell interpreters would turn argv back into a
 * shell string. The harness spawn deliberately never goes through either.
 */
const UNSAFE_EXECUTABLES = new Set([
  "npm",
  "npx",
  "pnpm",
  "yarn",
  "vitest",
  "bunx",
  "cmd",
  "powershell",
  "pwsh",
  "sh",
  "bash",
]);

function executableName(executable: string): string {
  return executable.replace(/\\/g, "/").split("/").pop() ?? executable;
}

function expectDirectlySpawnable(command: HarnessCommand): void {
  const name = executableName(command.executable);
  // A bare name is resolved by execFile against PATH; a path separator would
  // make the launch environment, not the catalogue, decide what runs.
  expect(command.executable, `${command.command_id}: executable must be a bare name`).toBe(name);
  expect(name, `${command.command_id}: executable must not be empty`).not.toBe("");
  expect(name, `${command.command_id}: executable must not contain whitespace`).not.toMatch(/\s/);
  expect(name.toLowerCase(), `${command.command_id}: executable must not be a Windows shim`).not.toMatch(
    /\.(?:cmd|bat|ps1|com|sh)$/,
  );
  expect(
    UNSAFE_EXECUTABLES.has(name.toLowerCase()),
    `${command.command_id}: "${name}" is a shim or shell, not a directly spawnable executable`,
  ).toBe(false);
  for (const arg of command.fixed_args) {
    expect(typeof arg, `${command.command_id}: fixed args must be plain strings`).toBe("string");
    expect(arg.length, `${command.command_id}: fixed args must not be empty`).toBeGreaterThan(0);
    expect(arg, `${command.command_id}: fixed args must not embed NUL or newlines`).not.toMatch(/[\0\r\n]/);
  }
}

describe("HARNESS_COMMANDS", () => {
  // One case per command id, so a regression names the offending command.
  for (const command of HARNESS_COMMANDS) {
    test(`${command.command_id} is launchable without a shell`, () => {
      expectDirectlySpawnable(command);
    });
  }

  test("no command id uses npm or vitest as its executable", () => {
    for (const command of HARNESS_COMMANDS) {
      const name = executableName(command.executable).toLowerCase();
      expect(name, `${command.command_id} must not spawn npm`).not.toBe("npm");
      expect(name, `${command.command_id} must not spawn vitest`).not.toBe("vitest");
    }
  });
});

/**
 * tsc (`bun run typecheck`), `cargo fmt --check` and `cargo check` exit 0
 * without printing an integer summary on success. These commands must report
 * counter 0 there, while a non-zero exit or a real diagnostic still fails.
 */
const CLEAN_ON_SUCCESS_COMMANDS = ["bun_typecheck", "npm_typecheck", "cargo_fmt_check", "cargo_check"] as const;

function commandById(commandId: string): HarnessCommand {
  const command = getHarnessCommand(commandId);
  if (!command) throw new Error(`missing harness command: ${commandId}`);
  return command;
}

describe("clean-success counter parsing", () => {
  for (const commandId of CLEAN_ON_SUCCESS_COMMANDS) {
    test(`${commandId} reports counter 0 for a silent exit 0`, () => {
      expect(commandById(commandId).parse("", "", 0)).toEqual({ ok: true, counter: 0 });
    });

    test(`${commandId} reports counter 0 for exit 0 with only warnings`, () => {
      expect(commandById(commandId).parse("warning: unused variable `x`", "", 0)).toEqual({ ok: true, counter: 0 });
    });

    test(`${commandId} keeps a real diagnostic on exit 1 failed`, () => {
      const result = commandById(commandId).parse(
        "",
        "error TS2322: Type 'string' is not assignable to type 'number'.",
        1,
      );
      expect(result.ok).toBe(false);
      if (!result.ok) expect(result.error).toContain("1");
    });

    test(`${commandId} does not turn a silent non-zero exit into zero`, () => {
      // Silent non-zero must never become zero; the exact wording belongs to
      // `parseCounter`, which reports the missing counter before it reports the
      // exit code, so only the failure itself is pinned here.
      expect(commandById(commandId).parse("", "", 2)).toEqual({ ok: false, error: expect.any(String) });
    });

    test(`${commandId} still parses an explicit counter`, () => {
      expect(commandById(commandId).parse("errors: 3", "", 1)).toEqual({ ok: true, counter: 3 });
    });
  }

  test("a timeout marker on exit 0 is not reported as zero", () => {
    expect(commandById("cargo_check").parse("", "command timed out", 0).ok).toBe(false);
  });

  test("test commands keep requiring a counter on exit 0", () => {
    for (const commandId of ["bun_test", "vitest_run", "cargo_test"]) {
      expect(commandById(commandId).parse("", "", 0).ok, `${commandId} must not infer zero`).toBe(false);
    }
  });

  test("an unrecognised summary on exit 0 is not zero for test commands", () => {
    // Only the documented zero-on-clean-exit commands may infer zero. A test
    // runner that exits 0 without printing a summary is still "not parsed".
    for (const commandId of ["bun_test", "vitest_run", "cargo_test"]) {
      const result = commandById(commandId).parse("All checks finished with nothing to report.", "", 0);
      expect(result.ok, `${commandId} must not infer zero from an unrecognised summary`).toBe(false);
    }
  });

  test("a timeout still fails even when a zero-fail summary is present", () => {
    const stdout = [" 1 pass", " 0 fail", "Ran 1 test across 1 file."].join("\n");
    expect(commandById("bun_test").parse(stdout, "command timed out", 0).ok).toBe(false);
  });
});

/**
 * Both runners print their own summary grammar: Bun uses indented
 * ` 12 pass` / ` 1 fail` counts, vitest uses `Tests  3 failed | 9 passed (12)`
 * after a separate `Test Files` line. These tests pin the real summary lines so
 * a required test sensor can reach zero and a run can stop `passed`.
 */
describe("test runner summary parsing", () => {
  test("bun_test parses a clean ` 0 fail` summary to 0", () => {
    const stdout = [" 12 pass", " 0 fail", "Ran 12 tests across 3 files."].join("\n");
    expect(commandById("bun_test").parse(stdout, "", 0)).toEqual({ ok: true, counter: 0 });
  });

  test("bun_test parses a ` 2 fail` summary to 2", () => {
    const stdout = [" 7 pass", " 2 fail", "Ran 9 tests across 3 files."].join("\n");
    expect(commandById("bun_test").parse(stdout, "", 1)).toEqual({ ok: true, counter: 2 });
  });

  test("vitest_run parses `Tests  3 failed | 9 passed (12)` to 3, not the file count", () => {
    const stdout = [
      " Test Files  1 failed | 2 passed (3)",
      "      Tests  3 failed | 9 passed (12)",
      "   Start at  10:00:00",
    ].join("\n");
    expect(commandById("vitest_run").parse(stdout, "", 1)).toEqual({ ok: true, counter: 3 });
  });

  test("vitest_run parses a clean `Tests  12 passed (12)` summary to 0", () => {
    const stdout = [" Test Files  3 passed (3)", "      Tests  12 passed (12)"].join("\n");
    expect(commandById("vitest_run").parse(stdout, "", 0)).toEqual({ ok: true, counter: 0 });
  });
});

describe("Python unittest commands", () => {
  test("Python checks use a launchable interpreter and no -3 selector", () => {
    for (const commandId of ["python_unittest", "python_unittest_dir"]) {
      const command = commandById(commandId);
      const expectedExecutable = process.platform === "win32" ? "python" : "python3";
      expect(command.executable, `${commandId} must use ${expectedExecutable}`).toBe(expectedExecutable);
      expect(command.fixed_args, `${commandId} must not pass -3`).not.toContain("-3");
    }
  });
});

/**
 * Probe a known-good interpreter rather than the catalogue's executable: a
 * Windows Store `py` alias cannot be spawned, and that must make the test go
 * RED, not silently skip. Only a machine with no runnable Python skips.
 */
const pythonProbe = process.platform === "win32" ? "python" : "python3";
const pythonAvailable = (() => {
  try {
    const probe = spawnSync(pythonProbe, ["--version"], { encoding: "utf8" });
    return !probe.error && probe.status === 0;
  } catch {
    return false;
  }
})();

test.skipIf(!pythonAvailable)("python_unittest_dir runs a non-package tests/ directory", async () => {
  const command = commandById("python_unittest_dir");
  const workdir = mkdtempSync(join(tmpdir(), "jarvis-unittest-dir-"));
  try {
    mkdirSync(join(workdir, "pkg"));
    mkdirSync(join(workdir, "tests"));
    writeFileSync(join(workdir, "pkg", "__init__.py"), "def add(a, b):\n    return a + b\n");
    writeFileSync(
      join(workdir, "tests", "test_core.py"),
      [
        "import unittest",
        "from pkg import add",
        "",
        "",
        "class CoreTest(unittest.TestCase):",
        "    def test_add(self):",
        "        assert add(1, 2) == 3",
        "",
      ].join("\n"),
    );

    let stdout = "";
    let stderr = "";
    let exitCode = 0;
    try {
      const result = await promisify(execFile)(command.executable, command.fixed_args, { cwd: workdir });
      stdout = String(result.stdout);
      stderr = String(result.stderr);
    } catch (error) {
      const failure = error as { message?: unknown; stdout?: unknown; stderr?: unknown; code?: unknown };
      stdout = String(failure.stdout ?? "");
      stderr = String(failure.stderr ?? failure.message ?? "");
      exitCode = typeof failure.code === "number" ? failure.code : -1;
    }

    const output = `${stdout}\n${stderr}`;
    expect(exitCode, output).toBe(0);
    expect(output).toContain("Ran 1 test");
  } finally {
    rmSync(workdir, { recursive: true, force: true });
  }
});
