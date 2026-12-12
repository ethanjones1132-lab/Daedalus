import { randomBytes } from "node:crypto";
import {
  cpSync, existsSync, lstatSync, mkdirSync, readdirSync, realpathSync, rmdirSync, statSync,
  symlinkSync, unlinkSync, writeFileSync,
} from "node:fs";
import { tmpdir } from "node:os";
import { basename, isAbsolute, join, relative, sep } from "node:path";
import { StringDecoder } from "node:string_decoder";
// Bun embeds these fixed programs so the bundled server can also run them.
// @ts-expect-error TypeScript does not resolve this Bun text import as a string.
import bunRunner from "./accept-runner/accept-runner.ts" with { type: "text" };
// @ts-expect-error TypeScript has no loader for the Python source file.
import pythonRunner from "./accept-runner/accept_runner.py" with { type: "text" };
import { IGNORED_DIRS, PY } from "./commands";
import { noNetworkEnv, spawnBounded, type SpawnBoundedInput } from "./experiment";
import type { AcceptExample, CallExample, CliExample, RecordDraft } from "./types";
import { isSecretLikeBasename, vetCallExample, vetCliExample } from "./vetting";

const EXAMPLE_TIMEOUT_MS = 15_000;
const RUN_TIMEOUT_MS = 120_000;
const CAPTURE_BYTES = 64 * 1024;
const MAX_FILES = 2_000;
const MAX_BYTES = 50 * 1024 * 1024;
const TOO_LARGE = "workspace too large for an isolated acceptance run";

interface AcceptanceInput {
  root: string;
  examples: AcceptExample[];
  signal: AbortSignal;
  contentHash: () => Promise<string>;
  now?: () => number;
  exampleTimeoutMs?: number;
  maxFiles?: number;
  maxBytes?: number;
}

interface RunnerResult {
  id: string;
  pass: boolean;
  detail: string;
  /** Filled in by the framing reader: time since the previous result (or spawn). */
  durationMs?: number;
}

type RecordResult = Pick<RecordDraft, "outcome" | "exitCode" | "durationMs" | "tail">;
type RunOptions = Omit<SpawnBoundedInput, "argv">;

function errorResult(tail: string): RecordResult {
  return { outcome: "error", exitCode: null, durationMs: 0, tail };
}

function label(example: AcceptExample): string {
  if (example.kind === "cli") {
    const command = [example.runtime, example.entry, ...example.args].join(" ");
    const checks = [
      example.stdin ? `stdin ${JSON.stringify(example.stdin)}` : "",
      `exit ${example.exit}`,
      ...example.stdoutHas.map((text) => `stdout has ${JSON.stringify(text)}`),
      ...example.stderrHas.map((text) => `stderr has ${JSON.stringify(text)}`),
    ].filter(Boolean);
    return `cli: ${command} → ${checks.join(", ")}`;
  }
  const args = example.argsJson.trim().slice(1, -1);
  const check = example.outcome === "returns" ? `returns ${example.valueJson}`
    : `throws${example.messageHas ? ` with ${JSON.stringify(example.messageHas)}` : ""}`;
  return `call: ${example.exportName}(${args}) ${check}`;
}

function tempDirectory(prefix: string): string {
  const path = join(tmpdir(), `${prefix}${randomBytes(4).toString("hex")}`);
  mkdirSync(path, { mode: 0o700 });
  return path;
}

function copyWorkspace(
  root: string, copy: string, checkDeadline: () => void, maxFiles: number, maxBytes: number,
): void {
  let files = 0;
  let bytes = 0;
  cpSync(root, copy, {
    recursive: true,
    filter(source) {
      checkDeadline();
      const name = basename(source);
      if (source !== root && (IGNORED_DIRS.has(name.toLowerCase()) || isSecretLikeBasename(name))) return false;
      const stat = lstatSync(source);
      if (stat.isDirectory()) return true;
      if (!stat.isFile()) return false; // Includes symlinks, junctions and device files.
      files++;
      bytes += stat.size;
      if (files > maxFiles || bytes > maxBytes) throw new Error(TOO_LARGE);
      return true;
    },
  });
}

function linkDependencies(root: string, copy: string): string | undefined {
  const original = join(root, "node_modules");
  if (!statSync(original, { throwIfNoEntry: false })?.isDirectory()) return undefined;
  symlinkSync(realpathSync(original), join(copy, "node_modules"), process.platform === "win32" ? "junction" : "dir");
  return original;
}

function unlinkLink(path: string): void {
  try {
    unlinkSync(path);
  } catch (error) {
    if (process.platform !== "win32" || !lstatSync(path, { throwIfNoEntry: false })?.isSymbolicLink()) throw error;
    rmdirSync(path);
  }
}

/** Walk without following links, including any a program under test created. */
export function removeOwnedTree(path: string): void {
  const stat = lstatSync(path, { throwIfNoEntry: false });
  if (!stat) return;
  if (stat.isSymbolicLink()) {
    unlinkLink(path);
  } else if (stat.isDirectory()) {
    for (const child of readdirSync(path)) removeOwnedTree(join(path, child));
    rmdirSync(path);
  } else {
    unlinkSync(path);
  }
}

function removeCopy(copy: string, originalModules: string | undefined): void {
  const stat = lstatSync(copy, { throwIfNoEntry: false });
  if (originalModules && stat?.isDirectory() && !stat.isSymbolicLink()) {
    const link = join(copy, "node_modules");
    const entry = lstatSync(link, { throwIfNoEntry: false });
    if (entry) {
      if (!entry.isSymbolicLink()) throw new Error("the node_modules link was replaced");
      unlinkLink(link);
      if (lstatSync(link, { throwIfNoEntry: false })) throw new Error("the node_modules link is still present");
    }
    if (!existsSync(originalModules)) throw new Error("the original node_modules is missing");
  }
  removeOwnedTree(copy);
}

function containsAll(output: string, items: string[]): boolean {
  const text = output.toLowerCase();
  return items.every((item) => text.includes(item.toLowerCase()));
}

function cliProblem(example: CliExample): string | null {
  const problem = vetCliExample(example);
  if (problem) return problem;
  if (example.exit !== "zero" && example.exit !== "nonzero") return "invalid CLI exit expectation";
  for (const items of [example.stdoutHas, example.stderrHas]) {
    if (!Array.isArray(items) || items.length > 2 || items.some((item) => typeof item !== "string" || item.length > 40)) {
      return "expected output must contain at most two strings of at most 40 characters per stream";
    }
  }
  return null;
}

async function runCli(example: CliExample, spawnOptions: RunOptions): Promise<RecordResult> {
  const copy = spawnOptions.cwd;
  let entry: string;
  try {
    entry = realpathSync(join(copy, example.entry));
    const path = relative(copy, entry);
    if (!path || isAbsolute(path) || path === ".." || path.startsWith(`..${sep}`) || !statSync(entry).isFile()) {
      return errorResult("refused: entry is not a file inside the acceptance copy");
    }
  } catch (error) {
    if ((error as NodeJS.ErrnoException).code !== "ENOENT") {
      return errorResult("could not resolve the entry in the acceptance copy");
    }
    return { ...errorResult(`entry file ${example.entry} does not exist yet`), outcome: "fail" };
  }

  const runtime = example.runtime === "python" ? [PY, "-E", "-s", "-B"]
    : example.runtime === "bun" ? ["bun", "--no-install"] : ["node"];
  const result = await spawnBounded({
    ...spawnOptions, argv: [...runtime, entry, ...example.args], stdin: example.stdin,
  });
  const expectedExit = result.exitCode !== null && (example.exit === "zero" ? result.exitCode === 0 : result.exitCode !== 0);
  const matched = expectedExit && containsAll(result.stdout ?? "", example.stdoutHas)
    && containsAll(result.stderr ?? "", example.stderrHas);
  return {
    outcome: result.timedOut ? "timeout" : result.spawnError !== null ? "error" : matched ? "pass" : "fail",
    exitCode: result.exitCode,
    durationMs: result.durationMs,
    tail: result.spawnError ?? (result.output || (result.timedOut ? "example timed out" : "")),
  };
}

function runnerPayload({ id, module, exportName, argsJson, outcome, valueJson, messageHas }: CallExample) {
  return { id, module, exportName, argsJson, outcome, valueJson, messageHas };
}

/**
 * Read complete runner records as they arrive, so each completed call renews
 * the timeout. Only lines carrying this spawn's random marker count as
 * records: ordinary module output on the same stdout (even a JSON line
 * naming the expected example) is noise. The marker does not isolate
 * deliberate same-process forgery — tested code can read its own argv —
 * it only keeps accidental logging from becoming evidence.
 */
function readRunnerResults(examples: CallExample[], results: RunnerResult[], startedAt: number, marker: string) {
  const decoder = new StringDecoder("utf8");
  let pending = "";
  let overflowed = false;
  let lastAt = startedAt;
  const maxLineChars = 4096;
  const prefix = `${marker}:`;
  return (chunk: Buffer): boolean => {
    const lines = (pending + decoder.write(chunk)).split("\n");
    pending = lines.pop()!;
    const before = results.length;
    for (const line of lines) {
      if (!overflowed && line.length <= maxLineChars && line.startsWith(prefix)) {
        try {
          const parsed = JSON.parse(line.slice(prefix.length)) as RunnerResult;
          if (parsed.id === examples[results.length]?.id && typeof parsed.pass === "boolean" && typeof parsed.detail === "string") {
            const at = Date.now();
            results.push({ ...parsed, durationMs: at - lastAt });
            lastAt = at;
          }
        } catch { /* not a runner record */ }
      }
      overflowed = false;
    }
    if (pending.length > maxLineChars) {
      pending = "";
      overflowed = true;
    }
    return results.length > before;
  };
}

async function runCalls(
  examples: CallExample[],
  data: string,
  spawnOptions: RunOptions,
): Promise<RecordResult[]> {
  if (!examples.length) return [];
  const runtime = examples[0]!.runtime;
  const script = join(data, runtime === "bun" ? "accept-runner.ts" : "accept_runner.py");
  const json = join(data, "examples.json");
  writeFileSync(script, runtime === "bun" ? bunRunner : pythonRunner, { mode: 0o600 });
  const command = runtime === "bun" ? ["bun", "--no-install"] : [PY, "-I", "-B"];
  const records: RecordResult[] = [];
  while (records.length < examples.length) {
    const remaining = examples.slice(records.length);
    if (spawnOptions.signal.aborted) {
      records.push(...remaining.map(() => errorResult("acceptance run aborted or exceeded its deadline")));
      break;
    }
    writeFileSync(json, JSON.stringify(remaining.map(runnerPayload)), { mode: 0o600 });
    const results: RunnerResult[] = [];
    // A fresh marker per spawn, passed only to the fixed runner script.
    const marker = randomBytes(16).toString("hex");
    const result = await spawnBounded({
      ...spawnOptions,
      argv: [...command, script, spawnOptions.cwd, json, marker],
      stdoutProgress: readRunnerResults(remaining, results, Date.now(), marker),
    });
    // A reported result belongs to its example — the time until it arrived —
    // but only a clean runner exit is attributable to it as an exitCode. If
    // the runner later crashed or was killed, the reported examples keep
    // their outcome with exitCode null rather than an invented 0. The time
    // the runner spent on the example that never reported is what remains.
    const cleanExitCode = !result.timedOut && result.spawnError === null && result.exitCode === 0 ? 0 : null;
    const reportedMs = results.reduce((total, item) => total + (item.durationMs ?? 0), 0);
    for (const item of results) {
      records.push({ outcome: item.pass ? "pass" : "fail", exitCode: cleanExitCode, durationMs: item.durationMs ?? result.durationMs, tail: item.detail });
    }
    if (records.length >= examples.length) break;
    const unreportedMs = Math.max(0, result.durationMs - reportedMs);
    if (result.timedOut) {
      records.push({ ...errorResult("example timed out"), outcome: "timeout", durationMs: unreportedMs });
      continue;
    }
    if (result.spawnError !== null) {
      // The runner never started (or the run was aborted): retrying cannot
      // help, so every remaining example gets that honest error.
      records.push(...remaining.slice(results.length).map(() => ({ ...errorResult(result.spawnError!), durationMs: result.durationMs })));
      break;
    }
    // The runner ended without a line for the next example — the module under
    // test exited the runner process. Record that example and restart the
    // runner for the rest, mirroring timeout recovery above.
    records.push({ ...errorResult("runner gave no result"), exitCode: result.exitCode, durationMs: unreportedMs });
    continue;
  }
  return records;
}

/**
 * Relative writes land in a disposable copy. The program under test still has
 * the host permissions of an ordinary test process; this is not an OS sandbox.
 */
export async function runAcceptance(input: AcceptanceInput): Promise<RecordDraft[]> {
  const hash = await input.contentHash();
  const now = input.now ?? Date.now;
  const start = now();
  const signal = AbortSignal.any([input.signal, AbortSignal.timeout(RUN_TIMEOUT_MS)]);
  const checkDeadline = () => {
    signal.throwIfAborted();
    if (now() - start >= RUN_TIMEOUT_MS) throw new Error("acceptance run exceeded its deadline");
  };
  const results = new Map<number, RecordResult>();
  const valid: { index: number; example: AcceptExample }[] = [];
  for (const [index, example] of input.examples.entries()) {
    const problem = example.kind === "cli" ? cliProblem(example)
      : vetCallExample(example) ?? (typeof example.messageHas !== "string" || example.messageHas.length > 60
        ? "messageHas must be at most 60 characters" : null);
    if (problem) results.set(index, errorResult(`refused: ${problem}`));
    else valid.push({ index, example });
  }

  let copy: string | undefined;
  let data: string | undefined;
  let originalModules: string | undefined;
  try {
    if (valid.length) {
      const root = realpathSync(input.root);
      copy = tempDirectory("jarvis-accept-");
      copyWorkspace(root, copy, checkDeadline, input.maxFiles ?? MAX_FILES, input.maxBytes ?? MAX_BYTES);
      originalModules = linkDependencies(root, copy);
      const spawnOptions: RunOptions = {
        cwd: realpathSync(copy), signal, separate: true, maxCaptureBytes: CAPTURE_BYTES,
        timeoutMs: input.exampleTimeoutMs ?? EXAMPLE_TIMEOUT_MS,
        env: { ...noNetworkEnv(process.env), NODE_OPTIONS: "", PYTHONNOUSERSITE: "1", PYTHONDONTWRITEBYTECODE: "1" },
      };
      const calls: Record<CallExample["runtime"], { index: number; example: CallExample }[]> = { bun: [], python: [] };
      for (const { index, example } of valid) {
        if (signal.aborted || now() - start >= RUN_TIMEOUT_MS) {
          results.set(index, errorResult("acceptance run aborted or exceeded its deadline"));
        } else if (example.kind === "cli") {
          results.set(index, await runCli(example, spawnOptions));
        } else {
          calls[example.runtime].push({ index, example });
        }
      }
      for (const batch of Object.values(calls)) {
        if (!batch.length) continue;
        checkDeadline();
        data ??= tempDirectory("jarvis-accept-data-");
        const records = await runCalls(batch.map(({ example }) => example), data, spawnOptions);
        for (const [position, { index }] of batch.entries()) results.set(index, records[position]!);
      }
    }
  } catch (error) {
    const detail = error instanceof Error ? error.message : String(error);
    const tail = detail === TOO_LARGE ? detail : `acceptance run failed: ${detail}`;
    for (const { index } of valid) {
      if (!results.has(index)) results.set(index, errorResult(tail));
    }
  } finally {
    for (const [path, cleanup] of [
      [copy, (path: string) => removeCopy(path, originalModules)],
      [data, removeOwnedTree],
    ] as const) {
      if (!path) continue;
      try {
        cleanup(path);
      } catch (error) {
        console.warn(`[acceptance] left temporary path ${path}: ${String(error)}`);
      }
    }
  }

  return input.examples.map((example, index) => {
    const result = results.get(index) ?? errorResult("runner gave no result");
    return {
      ...result, kind: "example", checkId: example.id, contentHash: hash, errors: [], errorsOmitted: 0,
      label: (result.tail.startsWith("refused:") ? `${example.kind} example` : label(example)).replace(/\s+/g, " "),
      // Output tails keep their end; a refusal keeps its start, where the
      // reason is, even when the offending model string is very long.
      tail: result.tail.length <= 800 ? result.tail
        : result.tail.startsWith("refused:") ? result.tail.slice(0, 800) : result.tail.slice(-800),
    };
  });
}
