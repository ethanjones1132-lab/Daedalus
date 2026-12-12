import { createHash } from "node:crypto";
import { existsSync, lstatSync, mkdtempSync, readFileSync, readdirSync, realpathSync, rmSync, statSync } from "node:fs";
import { tmpdir } from "node:os";
import { basename, isAbsolute, join, relative, resolve, sep } from "node:path";
import { IGNORED_DIRS, PY } from "./commands";
import { noNetworkEnv, spawnBounded } from "./experiment";
import type { CommandCheck, ContractCommand, FactFile, FactSheet, ToolFact } from "./types";

export type ToolProbe = (tool: ToolFact["tool"]) => Promise<{ available: boolean; version: string | null }>;

const TOOLS: ToolFact["tool"][] = ["bun", "node", "python", "cargo"];
const MAX_FILES = 40;
const MAX_ENTRIES = 5_000;
const MAX_DEPTH = 8;
const LARGE_BYTES = 512 * 1024;
const OUTLINE_MAX_BYTES = 64 * 1024;
const BINARY_SNIFF_BYTES = 4 * 1024;
const VERSION_MAX_CHARS = 60;
const OUTLINE_LINE = /^(?:export|function|class|interface|type|const|def|fn|pub fn|struct|enum)\b/;
const MAX_TESTS = 80;
const TEST_TITLE_MAX_CHARS = 120;
const DIGEST_TESTS = 30;
const DIGEST_BODY_MAX_BYTES = 2 * 1024;
const JS_TEST_TITLE = /\b(?:test|it)\s*\(\s*(['"])((?:\\.|(?!\1)[^\\\r\n])*)\1/g;
const PY_CLASS = /^class\s+([A-Za-z_]\w*)\s*\(([^)]*)\)/;
const PY_TEST_DEF = /^(?:async\s+)?def\s+(test_\w+)\s*\(/;
const JS_TEST_FILE = /\.test\.(?:ts|tsx|js|mjs|mts)$/i;
const PY_TEST_FILE = /^test_.*\.py$/i;

const TOOL_EXECUTABLES: Record<ToolFact["tool"], string> = {
  bun: "bun",
  node: "node",
  python: PY,
  cargo: "cargo",
};

/** Probe one executable with `<exe> --version`; a spawn error or non-zero exit is unavailable. */
export async function probeExecutable(
  exe: string,
  signal: AbortSignal,
): Promise<{ available: boolean; version: string | null }> {
  const result = await spawnBounded({
    argv: [exe, "--version"],
    cwd: process.cwd(),
    env: noNetworkEnv(process.env),
    timeoutMs: 5_000,
    signal,
  });
  if (result.spawnError !== null || result.timedOut || result.exitCode !== 0) {
    return { available: false, version: null };
  }
  const firstLine = (result.output.split(/\r?\n/)[0] ?? "").trim().slice(0, VERSION_MAX_CHARS);
  return { available: true, version: firstLine || null };
}

/** The default toolchain probe: `bun`, `node`, `PY` and `cargo`, each bounded to 5 s. */
export function defaultToolProbe(signal: AbortSignal): ToolProbe {
  return (tool) => probeExecutable(TOOL_EXECUTABLES[tool], signal);
}

export type ModuleProbeResult = { pytest: boolean; localTsc: boolean };
export type ModuleProbe = (signal: AbortSignal, root: string) => Promise<ModuleProbeResult>;

/**
 * Probe pytest with an app-fixed argv from an empty temporary cwd, so a
 * workspace `pytest.py` can never be imported. The local tsc check is a file
 * check only; no workspace code is executed.
 */
export async function probeModules(signal: AbortSignal, root: string): Promise<ModuleProbeResult> {
  const localTsc =
    existsSync(join(root, "node_modules", ".bin", "tsc")) ||
    existsSync(join(root, "node_modules", ".bin", "tsc.cmd"));
  let pytest = false;
  let cwd: string | undefined;
  try {
    cwd = mkdtempSync(join(tmpdir(), "jarvis-pytest-probe-"));
    const result = await spawnBounded({
      argv: [PY, "-I", "-m", "pytest", "--version"],
      cwd,
      env: noNetworkEnv(process.env),
      timeoutMs: 5_000,
      signal,
    });
    pytest = result.spawnError === null && !result.timedOut && result.exitCode === 0;
  } catch {
    pytest = false;
  } finally {
    if (cwd !== undefined) {
      try {
        rmSync(cwd, { recursive: true, force: true });
      } catch {
        // Best effort: a failed temp-dir cleanup must not fail the survey.
      }
    }
  }
  return { pytest, localTsc };
}

interface Candidate {
  path: string;
  absolute: string;
  depth: number;
  size: number;
}

/**
 * Walk the workspace breadth-first (queue by depth) without following symlinks,
 * skipping ignored directories. Breadth-first means the entry cap cuts the
 * deepest entries first, so a large subtree cannot hide shallower files.
 * Stops examining entries once `maxEntries` have been seen, and does not
 * descend past depth {@link MAX_DEPTH}. Truncated is set when either cap
 * stopped the walk from seeing everything.
 */
function walkCandidates(root: string, maxEntries: number): { candidates: Candidate[]; truncated: boolean } {
  const candidates: Candidate[] = [];
  let examined = 0;
  let truncated = false;
  let entryCapHit = false;
  const queue: Array<{ directory: string; prefix: string; depth: number }> = [
    { directory: root, prefix: "", depth: 0 },
  ];
  for (let head = 0; head < queue.length && !entryCapHit; head++) {
    const { directory, prefix, depth } = queue[head]!;
    let entries;
    try {
      entries = readdirSync(directory, { withFileTypes: true });
    } catch {
      continue;
    }
    for (const entry of entries) {
      if (examined >= maxEntries) {
        truncated = true;
        entryCapHit = true;
        break;
      }
      examined++;
      if (entry.isSymbolicLink()) continue;
      const absolute = join(directory, entry.name);
      const path = prefix ? `${prefix}/${entry.name}` : entry.name;
      if (entry.isDirectory()) {
        if (IGNORED_DIRS.has(entry.name.toLowerCase())) continue;
        if (depth < MAX_DEPTH) queue.push({ directory: absolute, prefix: path, depth: depth + 1 });
        else truncated = true;
      } else if (entry.isFile()) {
        try {
          candidates.push({ path, absolute, depth, size: lstatSync(absolute).size });
        } catch {
          // Skip files that changed or disappeared while walking the workspace.
        }
      }
    }
  }
  candidates.sort((left, right) => {
    if (left.depth !== right.depth) return left.depth - right.depth;
    return left.path < right.path ? -1 : left.path > right.path ? 1 : 0;
  });
  return { candidates, truncated };
}

function factFor(candidate: Candidate): FactFile | null {
  const base: Pick<FactFile, "path" | "bytes"> = { path: candidate.path, bytes: candidate.size };
  if (candidate.size > LARGE_BYTES) return { ...base, sha8: "large", outline: [] };

  let buffer: Buffer;
  try {
    buffer = readFileSync(candidate.absolute);
  } catch {
    // Changed or disappeared between the walk and the read: omit it rather than guess a hash.
    return null;
  }
  if (buffer.subarray(0, BINARY_SNIFF_BYTES).includes(0)) {
    return { ...base, sha8: "binary", outline: [] };
  }

  const sha8 = createHash("sha256").update(buffer).digest("hex").slice(0, 8);
  const outline: string[] = [];
  if (candidate.size < OUTLINE_MAX_BYTES) {
    for (const line of buffer.toString("utf8").split(/\r?\n/)) {
      if (outline.length >= 6) break;
      const trimmed = line.trim();
      if (OUTLINE_LINE.test(line.trimStart())) outline.push(trimmed.slice(0, 100));
    }
  }
  return { ...base, sha8, outline };
}

/** Index test titles from the same candidate walk; parsing only, never running test code. */
function indexTests(candidates: Candidate[]): FactSheet["tests"] {
  const tests: FactSheet["tests"] = [];
  for (const candidate of candidates) {
    if (tests.length >= MAX_TESTS) break;
    if (isSecretLikePath(candidate.path)) continue;
    const base = basename(candidate.path);
    const isPython = PY_TEST_FILE.test(base);
    if (!isPython && !JS_TEST_FILE.test(base)) continue;
    if (candidate.size > LARGE_BYTES) continue;
    let text: string;
    try {
      text = readFileSync(candidate.absolute, "utf8");
    } catch {
      continue;
    }
    if (isPython) {
      let currentClass: { name: string; indent: number; testCase: boolean } | null = null;
      for (const line of text.split(/\r?\n/)) {
        const trimmed = line.trim();
        if (!trimmed || trimmed.startsWith("#")) continue;
        const indent = line.length - line.trimStart().length;
        if (currentClass !== null && indent <= currentClass.indent) currentClass = null;
        const classMatch = PY_CLASS.exec(trimmed);
        if (classMatch !== null) {
          currentClass = {
            name: classMatch[1]!,
            indent,
            testCase: /\bTestCase\b/.test(classMatch[2] ?? ""),
          };
          continue;
        }
        const defMatch = PY_TEST_DEF.exec(trimmed);
        if (defMatch === null || (currentClass !== null && !currentClass.testCase)) continue;
        const name = defMatch[1]!;
        tests.push({
          file: candidate.path,
          name: currentClass !== null ? `${currentClass.name}.${name}` : name,
          runner: "python",
        });
        if (tests.length >= MAX_TESTS) break;
      }
    } else {
      JS_TEST_TITLE.lastIndex = 0;
      let match: RegExpExecArray | null;
      while ((match = JS_TEST_TITLE.exec(text)) !== null) {
        const title = (match[2] ?? "").replace(/\\(["'\\])/g, "$1").slice(0, TEST_TITLE_MAX_CHARS);
        tests.push({ file: candidate.path, name: title, runner: "bun" });
        if (tests.length >= MAX_TESTS) break;
      }
    }
  }
  return tests;
}

/**
 * Scan the workspace into a fact sheet: files by depth then path, capped at 40.
 * The walk examines at most `maxEntries` entries (default 5,000; a non-finite
 * or non-positive value falls back to the default), so `filesOmitted` counts
 * only files seen beyond the 40-file selection, not files past the walk cap.
 * When a cap stops the walk, the sheet is flagged `truncated`.
 */
export async function scanWorkspace(input: {
  root: string;
  contentHash: string;
  probe: ToolProbe;
  maxEntries?: number;
  probeModules?: ModuleProbe;
}): Promise<FactSheet> {
  const requested = input.maxEntries ?? MAX_ENTRIES;
  const maxEntries = Number.isFinite(requested) && requested > 0 ? requested : MAX_ENTRIES;
  const { candidates, truncated } = walkCandidates(input.root, maxEntries);
  const kept = candidates.slice(0, MAX_FILES);
  const files = kept.map(factFor).filter((file): file is FactFile => file !== null);
  const tests = indexTests(candidates);

  let modules: ModuleProbeResult = { pytest: false, localTsc: false };
  if (input.probeModules !== undefined) {
    try {
      const probed = await input.probeModules(new AbortController().signal, input.root);
      modules = { pytest: probed.pytest === true, localTsc: probed.localTsc === true };
    } catch {
      // Keep the offline defaults; a failed probe must not fail the survey.
    }
  }

  const toolchain: ToolFact[] = await Promise.all(
    TOOLS.map(async (tool) => {
      try {
        const result = await input.probe(tool);
        return { tool, available: result.available, version: result.version };
      } catch {
        return { tool, available: false, version: null };
      }
    }),
  );

  return {
    contentHash: input.contentHash,
    files,
    filesOmitted: candidates.length - files.length,
    ...(truncated ? { truncated: true } : {}),
    toolchain,
    commandChecks: [],
    tests,
    modules,
  };
}

function fileExistsUnder(root: string, candidate: string): boolean {
  const base = resolve(root);
  const absolute = resolve(base, candidate);
  const path = relative(base, absolute);
  if (!path || path === ".." || path.startsWith(`..${sep}`) || isAbsolute(path)) return false;
  try {
    const realPath = relative(realpathSync(base), realpathSync(absolute));
    if (!realPath || realPath === ".." || realPath.startsWith(`..${sep}`) || isAbsolute(realPath)) return false;
  } catch {
    // Realpath did not resolve (e.g. a component does not exist): fall back to the lexical check above.
  }
  try {
    return statSync(absolute).isFile();
  } catch {
    return false;
  }
}

const TOOL_BY_EXECUTABLE = new Map<string, ToolFact["tool"]>([
  ["bun", "bun"],
  ["node", "node"],
  ["python", "python"],
  ["python3", "python"],
  ["cargo", "cargo"],
]);

/** Confirm each contract command can run here; pure, returns a new sheet. */
export function confirmCommands(facts: FactSheet, commands: ContractCommand[], root: string): FactSheet {
  const commandChecks: CommandCheck[] = commands.map((command) => {
    const argv0 = command.argv[0] ?? "";

    if (/[/\\]/.test(argv0)) {
      const installed =
        fileExistsUnder(root, argv0) ||
        (!/\.(?:cmd|exe|bat)$/i.test(argv0) && fileExistsUnder(root, `${argv0}.cmd`));
      return installed
        ? { commandId: command.id, runnable: true, reason: null }
        : { commandId: command.id, runnable: false, reason: `${argv0} is not installed in the workspace` };
    }

    const name = basename(argv0).replace(/\.(?:cmd|bat|exe)$/i, "");
    const tool = TOOL_BY_EXECUTABLE.get(name.toLowerCase());
    if (!tool) {
      return { commandId: command.id, runnable: false, reason: `unknown tool ${name || argv0}` };
    }
    const available = facts.toolchain.find((entry) => entry.tool === tool)?.available ?? false;
    return available
      ? { commandId: command.id, runnable: true, reason: null }
      : { commandId: command.id, runnable: false, reason: `${tool} was not found on this machine` };
  });

  return { ...facts, commandChecks };
}

function toolchainLine(facts: FactSheet): string {
  const present = facts.toolchain
    .filter((entry) => entry.available)
    .map((entry) => (entry.version ? `${entry.tool} ${entry.version}` : entry.tool));
  const missing = facts.toolchain.filter((entry) => !entry.available).map((entry) => `${entry.tool} missing`);
  const parts = [...(present.length > 0 ? [present.join(", ")] : []), ...missing];
  return `Toolchain: ${parts.length > 0 ? parts.join("; ") : "none"}`;
}

/** Render the fact sheet for a brief; the file list is dropped when the workspace changed. */
export function renderFacts(
  facts: FactSheet,
  currentHash: string,
  maxChars = 1_200,
  labels?: Record<string, string>,
): string {
  const limit = Math.max(0, maxChars);
  const lines: string[] = ["Workspace facts (surveyed at the start):", toolchainLine(facts)];
  for (const check of facts.commandChecks) {
    if (check.runnable) continue;
    const label =
      (labels && Object.hasOwn(labels, check.commandId) ? labels[check.commandId] : undefined) ?? check.commandId;
    lines.push(`Cannot run: ${label} (${check.reason ?? "not runnable"})`);
  }
  if (facts.truncated) {
    lines.push("(file list is partial: the workspace is larger than the survey walked)");
  }

  if (facts.contentHash !== currentHash) {
    lines.push("Files: changed since the survey; list them with a read.");
    return lines.join("\n").slice(0, limit);
  }

  const entries = facts.files.map((file) => {
    const outline = file.outline.length > 0 ? ` ${file.outline.join(" | ")}` : "";
    return `${file.path} (${file.bytes} bytes)${outline}`;
  });

  const header = lines.join("\n");
  let shown = 0;
  let filesSection = "";
  for (let index = 0; index < entries.length; index++) {
    const nextSection = shown === 0 ? `Files: ${entries[index]}` : `${filesSection}\n${entries[index]}`;
    const remaining = entries.length - (index + 1) + facts.filesOmitted;
    const suffix = remaining > 0 ? `\nand ${remaining} more` : "";
    const candidate = `${header}\n${nextSection}${suffix}`;
    if (candidate.length > limit) break;
    filesSection = nextSection;
    shown = index + 1;
  }

  if (shown === 0) {
    const remaining = entries.length + facts.filesOmitted;
    const section = remaining > 0 ? `Files:\nand ${remaining} more` : "Files: none";
    return `${header}\n${section}`.slice(0, limit);
  }

  const remaining = entries.length - shown + facts.filesOmitted;
  const suffix = remaining > 0 ? `\nand ${remaining} more` : "";
  return `${header}\n${filesSection}${suffix}`.slice(0, limit);
}

/** Dotfiles and R3's secret-looking names never contribute content to a digest. */
function isSecretLikePath(path: string): boolean {
  const segments = path.split(/[\\/]/);
  if (segments.some((segment) => segment.startsWith("."))) return true;
  const base = segments[segments.length - 1] ?? "";
  return base.startsWith(".env") || /secret|token|credential|\.pem$|\.key$/i.test(base);
}

function isTestFile(path: string): boolean {
  return JS_TEST_FILE.test(path) || PY_TEST_FILE.test(basename(path));
}

/**
 * Render a compact frame digest: toolchain, module probes, the test index and
 * file outlines, then full text for small text files with test files first.
 * Never exceeds `maxChars`.
 */
export function renderFrameDigest(facts: FactSheet, root: string, maxChars = 4_000): string {
  const limit = Math.max(0, maxChars);
  const modules = facts.modules ?? { pytest: false, localTsc: false };
  const lines: string[] = [
    toolchainLine(facts),
    `Modules: pytest ${modules.pytest ? "yes" : "no"}; local tsc ${modules.localTsc ? "yes" : "no"}`,
  ];

  const tests = Array.isArray(facts.tests) ? facts.tests : [];
  if (tests.length === 0) {
    lines.push("Tests: none");
  } else {
    lines.push("Tests:");
    for (const item of tests.slice(0, DIGEST_TESTS)) lines.push(`${item.file} :: ${item.name}`);
  }

  const files = Array.isArray(facts.files) ? facts.files : [];
  if (files.length === 0) {
    lines.push("Files: none");
  } else {
    lines.push("Files:");
    for (const file of files) {
      const outline = !isSecretLikePath(file.path) && file.outline.length > 0
        ? ` ${file.outline.join(" | ")}`
        : "";
      lines.push(`${file.path} (${file.bytes} bytes)${outline}`);
    }
    if (facts.filesOmitted > 0) lines.push(`and ${facts.filesOmitted} more`);
  }

  let text = lines.join("\n");
  if (text.length >= limit) return text.slice(0, limit);

  const indexed = new Set(tests.map((item) => item.file));
  const ordered = [...files].sort((left, right) => {
    const leftTest = isTestFile(left.path) || indexed.has(left.path) ? 0 : 1;
    const rightTest = isTestFile(right.path) || indexed.has(right.path) ? 0 : 1;
    return leftTest - rightTest;
  });

  for (const file of ordered) {
    if (isSecretLikePath(file.path)) continue;
    if (file.bytes >= DIGEST_BODY_MAX_BYTES) continue;
    if (!fileExistsUnder(root, file.path)) continue;
    let buffer: Buffer;
    try {
      buffer = readFileSync(join(root, file.path));
    } catch {
      continue;
    }
    if (buffer.length >= DIGEST_BODY_MAX_BYTES || buffer.includes(0)) continue;
    const chunk = `\n--- ${file.path} ---\n${buffer.toString("utf8")}`;
    if (text.length + chunk.length <= limit) {
      text += chunk;
      continue;
    }
    text += chunk.slice(0, limit - text.length);
    break;
  }
  return text.slice(0, limit);
}
