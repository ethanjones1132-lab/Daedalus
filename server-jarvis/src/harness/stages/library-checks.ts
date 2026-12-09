import { mkdirSync, mkdtempSync, readFileSync, readdirSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import path from "node:path";
import { locateErrors, type LocatedError } from "../locate-errors";
import { noNetworkEnv, spawnBounded, type SpawnBoundedResult } from "./experiment";
import type { RecordDraft } from "./types";
import { workspaceContentHash } from "./workspace-hash";

const DEFAULT_TIMEOUT_MS = 180_000;
const TAIL_CHARS = 800;
const JS_LANGUAGES = new Set(["js", "ts", "mjs"]);
const README_LANGUAGES = new Set(["js", "ts", "mjs", "python"]);

interface CodeBlock {
  language: string;
  line: number;
  code: string;
}

interface PreparedConsumer {
  consumerDir: string;
  failure: SpawnBoundedResult | null;
  missing: boolean;
}

function readJson(file: string): Record<string, unknown> | null {
  try {
    const value: unknown = JSON.parse(readFileSync(file, "utf8"));
    return value !== null && typeof value === "object" && !Array.isArray(value)
      ? value as Record<string, unknown>
      : null;
  } catch {
    return null;
  }
}

function readReadme(root: string): string {
  try { return readFileSync(path.join(root, "README.md"), "utf8"); }
  catch { return ""; }
}

/** Fenced blocks with their opening (1-based) line, so failures can point into README.md. */
function codeBlocks(markdown: string): CodeBlock[] {
  const blocks: CodeBlock[] = [];
  let open: { marker: string; language: string; line: number; body: string[] } | null = null;
  const lines = markdown.split(/\r?\n/);
  for (let index = 0; index < lines.length; index += 1) {
    const line = lines[index]!;
    if (!open) {
      const match = line.match(/^\s{0,3}(`{3,}|~{3,})\s*([A-Za-z0-9_+-]*)/);
      if (match) open = { marker: match[1]![0]!, language: match[2]!.toLowerCase(), line: index + 1, body: [] };
      continue;
    }
    const closing = line.match(/^\s{0,3}(`{3,}|~{3,})\s*$/);
    if (closing && closing[1]![0] === open.marker) {
      blocks.push({ language: open.language, line: open.line, code: open.body.join("\n") });
      open = null;
    } else {
      open.body.push(line);
    }
  }
  return blocks;
}

function spawnStep(argv: string[], cwd: string, signal: AbortSignal, timeoutMs: number): Promise<SpawnBoundedResult> {
  return spawnBounded({
    argv,
    cwd,
    env: noNetworkEnv(process.env),
    timeoutMs,
    signal,
  });
}

function succeeded(result: SpawnBoundedResult): boolean {
  return result.exitCode === 0 && !result.timedOut && result.spawnError === null;
}

function draftFromStep(
  checkId: "consumer" | "readme",
  label: string,
  contentHash: string,
  result: SpawnBoundedResult,
  root: string,
  started: number,
  tail = result.output.slice(-TAIL_CHARS),
  outcomeOverride?: "missing",
): RecordDraft {
  const { errors, omitted } = locateErrors(result.output, root);
  const outcome = outcomeOverride ?? (result.timedOut ? "timeout"
    : result.spawnError !== null ? "error"
    : result.exitCode === 0 ? "pass"
    : "fail");
  return {
    kind: "command",
    checkId,
    label,
    contentHash,
    outcome,
    exitCode: result.exitCode,
    durationMs: Date.now() - started,
    errors,
    errorsOmitted: omitted,
    tail,
  };
}

/** Pack in root, then install the tarball into a fresh, offline consumer folder. */
async function prepareConsumer(
  root: string,
  temp: string,
  signal: AbortSignal,
  timeoutMs: number,
): Promise<PreparedConsumer> {
  const pack = await spawnStep(["npm", "pack", "--pack-destination", temp], root, signal, timeoutMs);
  if (!succeeded(pack)) return { consumerDir: "", failure: pack, missing: false };

  const tarball = readdirSync(temp).find((entry) => entry.endsWith(".tgz"));
  if (!tarball) {
    return {
      consumerDir: "",
      failure: { ...pack, exitCode: pack.exitCode ?? 1, output: `${pack.output}\nnpm pack produced no tarball` },
      missing: false,
    };
  }

  const consumerDir = path.join(temp, "consumer");
  mkdirSync(consumerDir, { recursive: true });
  writeFileSync(path.join(consumerDir, "package.json"), `${JSON.stringify({
    name: "jarvis-consumer",
    version: "1.0.0",
    private: true,
    type: "module",
  }, null, 2)}\n`);

  const install = await spawnStep([
    "npm", "install", path.join(temp, tarball), "--offline", "--no-audit", "--no-fund",
  ], consumerDir, signal, timeoutMs);
  if (!succeeded(install)) {
    return { consumerDir, failure: install, missing: /ENOTCACHED|\boffline\b/i.test(install.output) };
  }
  return { consumerDir, failure: null, missing: false };
}

function jsString(value: string): string {
  // npm package names are URL-safe, but keep the eval script well-formed for odd names.
  return value.replace(/\\/g, "\\\\").replace(/'/g, "\\'");
}

/** One message per failing README block, preferring a parsed error over the raw tail. */
function blockMessage(result: SpawnBoundedResult, root: string): string {
  const located = locateErrors(result.output, root).errors;
  if (located.length > 0) return located[0]!.message;
  if (result.timedOut) return "README block timed out";
  if (result.spawnError !== null) return `Command failed to start: ${result.spawnError}`;
  const lines = result.output.split(/\r?\n/);
  const errors = lines
    .map((line) => line.match(/^\s*(?:error|Error(?: \[[^\]]+\])?):\s*(.+)$/)?.[1])
    .filter((message): message is string => Boolean(message));
  if (errors.length > 0) return errors[errors.length - 1]!.trim();
  const meaningful = lines.map((line) => line.trim()).filter(Boolean);
  return meaningful.length > 0 ? meaningful[meaningful.length - 1]!.slice(-TAIL_CHARS) : `Exit code ${result.exitCode}`;
}

export async function libraryCheckIds(root: string): Promise<Array<"consumer" | "readme">> {
  const ids: Array<"consumer" | "readme"> = [];
  const name = readJson(path.join(root, "package.json"))?.name;
  if (typeof name === "string" && name.length > 0) ids.push("consumer");
  if (codeBlocks(readReadme(root)).some((block) => README_LANGUAGES.has(block.language))) ids.push("readme");
  return ids;
}

export async function runConsumerCheck(input: {
  root: string;
  signal: AbortSignal;
  timeoutMs?: number;
}): Promise<RecordDraft> {
  const started = Date.now();
  const timeoutMs = input.timeoutMs ?? DEFAULT_TIMEOUT_MS;
  const contentHash = await workspaceContentHash(input.root);
  const label = "consumer: npm pack, npm install, import";
  const temp = mkdtempSync(path.join(tmpdir(), "jarvis-library-consumer-"));
  try {
    const name = readJson(path.join(input.root, "package.json"))?.name;
    if (typeof name !== "string" || name.length === 0) {
      return draftFromStep("consumer", label, contentHash, {
        exitCode: 1, output: "package.json has no name", timedOut: false, spawnError: null,
        durationMs: Date.now() - started,
      }, input.root, started);
    }

    const prepared = await prepareConsumer(input.root, temp, input.signal, timeoutMs);
    if (prepared.failure) {
      return draftFromStep("consumer", label, contentHash, prepared.failure, input.root, started,
        prepared.missing ? "not runnable offline" : undefined,
        prepared.missing ? "missing" : undefined);
    }

    const script = `const m = await import('${jsString(name)}'); if (Object.keys(m).length === 0) process.exit(3)`;
    const imported = await spawnStep([
      "node", "--input-type=module", "-e", script,
    ], prepared.consumerDir, input.signal, timeoutMs);
    return draftFromStep("consumer", label, contentHash, imported, input.root, started);
  } finally {
    rmSync(temp, { recursive: true, force: true });
  }
}

export async function runReadmeCheck(input: {
  root: string;
  signal: AbortSignal;
  timeoutMs?: number;
}): Promise<RecordDraft> {
  const started = Date.now();
  const timeoutMs = input.timeoutMs ?? DEFAULT_TIMEOUT_MS;
  const contentHash = await workspaceContentHash(input.root);
  const label = "readme: run fenced code blocks";
  const blocks = codeBlocks(readReadme(input.root));
  const jsBlocks = blocks.filter((block) => JS_LANGUAGES.has(block.language));
  const temp = mkdtempSync(path.join(tmpdir(), "jarvis-library-readme-"));
  try {
    let consumerDir = "";
    if (jsBlocks.length > 0) {
      const prepared = await prepareConsumer(input.root, temp, input.signal, timeoutMs);
      if (prepared.failure) {
        return draftFromStep("readme", label, contentHash, prepared.failure, input.root, started,
          prepared.missing ? "not runnable offline" : undefined,
          prepared.missing ? "missing" : undefined);
      }
      consumerDir = prepared.consumerDir;
    }

    const python = process.platform === "win32" ? "python" : "python3";
    const errors: LocatedError[] = [];
    let failure: SpawnBoundedResult | null = null;
    let lastOutput = "";
    for (const block of blocks) {
      let argv: string[];
      let cwd: string;
      if (JS_LANGUAGES.has(block.language)) {
        // Keep the source's language in the extension: bun parses a .ts block as
        // TypeScript, while .mjs would reject its type annotations.
        const extension = block.language === "ts" ? "ts" : "mjs";
        const file = path.join(consumerDir, `readme-${block.line}.${extension}`);
        writeFileSync(file, block.code);
        argv = ["bun", file];
        cwd = consumerDir;
      } else if (block.language === "python") {
        const file = path.join(temp, `readme-${block.line}.py`);
        writeFileSync(file, block.code);
        argv = [python, file];
        cwd = input.root;
      } else {
        continue;
      }
      const result = await spawnStep(argv, cwd, input.signal, timeoutMs);
      lastOutput = result.output;
      if (!succeeded(result)) {
        if (failure === null) failure = result;
        errors.push({ file: "README.md", line: block.line, column: null, message: blockMessage(result, input.root) });
      }
    }

    const outcome = failure === null ? "pass"
      : failure.timedOut ? "timeout"
      : failure.spawnError !== null ? "error"
      : "fail";
    return {
      kind: "command",
      checkId: "readme",
      label,
      contentHash,
      outcome,
      exitCode: failure === null ? 0 : failure.exitCode,
      durationMs: Date.now() - started,
      errors,
      errorsOmitted: 0,
      tail: (failure ? failure.output : lastOutput).slice(-TAIL_CHARS),
    };
  } finally {
    rmSync(temp, { recursive: true, force: true });
  }
}
