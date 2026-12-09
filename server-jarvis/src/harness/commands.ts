/** Server-owned computational command catalog for harness sensors.
 *
 * Callers must spawn `executable` with `[...fixedArgs, ...sensorArgs]` directly;
 * these definitions are not shell command strings. Extra arguments are limited
 * to one safe positional test filter where the underlying command supports it.
 */

export type CounterParseResult =
  | { ok: true; counter: number }
  | { ok: false; error: string };

export interface HarnessCommand {
  command_id: string;
  executable: string;
  fixed_args: readonly string[];
  args_schema: {
    min_items: number;
    max_items: number;
    item_pattern?: RegExp;
  };
  default_timeout_ms: number;
  parse(stdout: string, stderr: string, exitCode: number): CounterParseResult;
}

/** Map a test runner's own summary block to a failure count, if present.
 *
 * Bun closes a run with indented count lines (` 12 pass` / ` 1 fail`) and
 * vitest prints `Tests  3 failed | 9 passed (12)` *after* a separate
 * `Test Files  1 failed | 2 passed (3)` line. The vitest line must win over
 * the file line, which is why this runs before the generic "N failed" pattern.
 * Neither runner is zero-on-clean-exit: the zero here comes from an explicit
 * ` 0 fail` or `Tests  N passed (N)` summary, never from the exit code.
 */
function parseRunnerSummary(combined: string): number | undefined {
  // Bun only. Requiring the sibling `pass` line keeps unrelated output (e.g.
  // cargo's `0 failed`) from being read as a Bun summary.
  if (/^[ \t]*\d+[ \t]+pass\b/im.test(combined)) {
    const bunFail = combined.match(/^[ \t]*(\d+)[ \t]+fail\b/im);
    if (bunFail) return Number(bunFail[1]);
  }

  // Vitest's `Tests` line, not its `Test Files` line.
  const vitestTests = combined.match(/^[ \t]*Tests[ \t]+\d+[^\n]*/im);
  if (vitestTests) {
    const failed = vitestTests[0].match(/\b(\d+)[ \t]+failed\b/i);
    if (failed) return Number(failed[1]);
    if (/\b\d+[ \t]+(?:passed|skipped|todo)\b/i.test(vitestTests[0])) return 0;
  }

  return undefined;
}

function parseCounter(stdout: string, stderr: string, exitCode: number): CounterParseResult {
  const combined = `${stdout}\n${stderr}`;
  if (/\b(?:TIMEOUT|timed out|timeout)\b/i.test(combined)) {
    return { ok: false, error: "command output indicates timeout" };
  }
  if (!combined.trim()) return { ok: false, error: "command produced no counter output" };

  // A runner's explicit summary outranks loose "N errors" diagnostics, because
  // a failing test run can also print an error tally that is not the test count.
  const runnerCounter = parseRunnerSummary(combined);
  if (runnerCounter !== undefined) return { ok: true, counter: runnerCounter };

  // Accept only explicit machine-readable-ish summaries. An absent summary is
  // not a zero: callers must never infer success from an exit code alone.
  const patterns = [
    /\b(?:errors?|diagnostics?)\s*[:=]\s*(\d+)\b/i,
    /\b(\d+)\s+(?:errors?|diagnostics?)\b/i,
    /\btest result:\s*[^\n]*?\b(\d+)\s+failed\b/i,
    /\b(\d+)\s+failed\b/i,
  ];
  for (const pattern of patterns) {
    const match = combined.match(pattern);
    if (match) return { ok: true, counter: Number(match[1]) };
  }
  if (exitCode !== 0) return { ok: false, error: `command exited with code ${exitCode} without a counter` };
  return { ok: false, error: "command output did not contain a recognized integer counter" };
}

/** Parse for commands whose clean run legitimately prints no summary.
 *
 * `bun run typecheck` (tsc) is silent on success, `cargo fmt --check` prints
 * nothing when the tree is formatted, and `cargo check` only warns. For those,
 * exit 0 with no counter and no diagnostic marker means zero findings.
 * Everything else defers to `parseCounter`, so a non-zero exit, a timeout or a
 * real diagnostic line can never be reported as zero.
 */
function parseZeroOnCleanExit(stdout: string, stderr: string, exitCode: number): CounterParseResult {
  const parsed = parseCounter(stdout, stderr, exitCode);
  if (parsed.ok) return parsed;
  if (exitCode !== 0) return parsed;
  const combined = `${stdout}\n${stderr}`;
  if (/\b(?:TIMEOUT|timed out|timeout)\b/i.test(combined)) return parsed;
  if (/\b(?:error|failed|failure|panic(?:ked)?)\b/i.test(combined)) return parsed;
  return { ok: true, counter: 0 };
}

const noArgs = { min_items: 0, max_items: 0 } as const;
const optionalFilter = {
  min_items: 0,
  max_items: 1,
  item_pattern: /^[A-Za-z0-9_./:@-]+$/,
} as const;

/** Unittest's own terminal summary. Exit 0 plus an OK line is not enough. */
export function parsePythonUnittest(stdout: string, stderr: string, exitCode: number): CounterParseResult {
  const combined = `${stdout}\n${stderr}`;
  if (/\b(?:TIMEOUT|timed out|timeout)\b/i.test(combined)) {
    return { ok: false, error: "command output indicates timeout" };
  }
  const failed = combined.match(/^FAILED\s*\(([^)]*)\)/m);
  if (failed) {
    const field = (name: string) => Number(failed[1].match(new RegExp(`${name}=(\\d+)`))?.[1] ?? 0);
    const count = field("failures") + field("errors") + field("unexpected successes");
    return { ok: true, counter: Math.max(1, count) };
  }
  if (!/^OK(?:\s*\(.*\))?$/m.test(combined)) {
    return { ok: false, error: "unittest output did not contain a terminal OK or FAILED summary" };
  }
  if (exitCode !== 0) return { ok: false, error: `unittest printed OK but exited ${exitCode}` };
  const ran = Number(combined.match(/^Ran (\d+) tests?\b/m)?.[1] ?? 0);
  if (ran < 1) return { ok: false, error: "unittest executed no tests" };
  const skipped = Number(combined.match(/\bskipped=(\d+)/)?.[1] ?? 0);
  if (skipped >= ran) return { ok: false, error: "unittest skipped every test" };
  return { ok: true, counter: 0 };
}

export const HARNESS_COMMANDS: readonly HarnessCommand[] = [
  { command_id: "bun_typecheck", executable: "bun", fixed_args: ["run", "typecheck"], args_schema: noArgs, default_timeout_ms: 120_000, parse: parseZeroOnCleanExit },
  { command_id: "bun_test", executable: "bun", fixed_args: ["test"], args_schema: optionalFilter, default_timeout_ms: 180_000, parse: parseCounter },
  // `npm` and `vitest` are .cmd shims on Windows and execFile cannot launch
  // them without a shell. Bun is a real executable on every platform and runs
  // the package's own `typecheck` script, or provides vitest through `bun x`.
  { command_id: "npm_typecheck", executable: "bun", fixed_args: ["run", "typecheck"], args_schema: noArgs, default_timeout_ms: 120_000, parse: parseZeroOnCleanExit },
  { command_id: "vitest_run", executable: "bun", fixed_args: ["x", "vitest", "run"], args_schema: optionalFilter, default_timeout_ms: 180_000, parse: parseCounter },
  { command_id: "cargo_fmt_check", executable: "cargo", fixed_args: ["fmt", "--check"], args_schema: noArgs, default_timeout_ms: 120_000, parse: parseZeroOnCleanExit },
  { command_id: "cargo_check", executable: "cargo", fixed_args: ["check"], args_schema: noArgs, default_timeout_ms: 300_000, parse: parseZeroOnCleanExit },
  { command_id: "cargo_test", executable: "cargo", fixed_args: ["test"], args_schema: optionalFilter, default_timeout_ms: 600_000, parse: parseCounter },
  {
    command_id: "python_unittest",
    executable: process.platform === "win32" ? "py" : "python3",
    fixed_args: process.platform === "win32"
      ? ["-3", "-B", "-m", "unittest", "discover"]
      : ["-B", "-m", "unittest", "discover"],
    args_schema: noArgs,
    default_timeout_ms: 180_000,
    parse: parsePythonUnittest,
  },
  {
    command_id: "python_unittest_dir",
    executable: process.platform === "win32" ? "py" : "python3",
    fixed_args: process.platform === "win32"
      ? ["-3", "-B", "-m", "unittest", "discover", "-s", "tests", "-t", "."]
      : ["-B", "-m", "unittest", "discover", "-s", "tests", "-t", "."],
    args_schema: noArgs,
    default_timeout_ms: 180_000,
    parse: parsePythonUnittest,
  },
];

export function getHarnessCommand(commandId: string): HarnessCommand | undefined {
  return HARNESS_COMMANDS.find((command) => command.command_id === commandId);
}
