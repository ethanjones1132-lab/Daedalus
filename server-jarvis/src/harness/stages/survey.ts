import { createHash } from "node:crypto";
import { lstatSync, readFileSync, readdirSync, statSync } from "node:fs";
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

interface Candidate {
  path: string;
  absolute: string;
  depth: number;
  size: number;
}

/**
 * Walk the workspace without following symlinks, skipping ignored directories.
 * Stops examining entries once `maxEntries` have been seen, and does not
 * descend past depth {@link MAX_DEPTH}.
 */
function walkCandidates(root: string, maxEntries: number): Candidate[] {
  const candidates: Candidate[] = [];
  let examined = 0;
  const visit = (directory: string, prefix: string, depth: number): void => {
    let entries;
    try {
      entries = readdirSync(directory, { withFileTypes: true });
    } catch {
      return;
    }
    for (const entry of entries) {
      if (examined >= maxEntries) return;
      examined++;
      if (entry.isSymbolicLink()) continue;
      const absolute = join(directory, entry.name);
      const path = prefix ? `${prefix}/${entry.name}` : entry.name;
      if (entry.isDirectory()) {
        if (depth < MAX_DEPTH && !IGNORED_DIRS.has(entry.name.toLowerCase())) visit(absolute, path, depth + 1);
      } else if (entry.isFile()) {
        try {
          candidates.push({ path, absolute, depth, size: lstatSync(absolute).size });
        } catch {
          // Skip files that changed or disappeared while walking the workspace.
        }
      }
    }
  };
  visit(root, "", 0);
  candidates.sort((left, right) => {
    if (left.depth !== right.depth) return left.depth - right.depth;
    return left.path < right.path ? -1 : left.path > right.path ? 1 : 0;
  });
  return candidates;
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

/**
 * Scan the workspace into a fact sheet: files by depth then path, capped at 40.
 * The walk examines at most `maxEntries` entries (default 5,000), so `filesOmitted`
 * counts only files seen beyond the 40-file selection, not files past the walk cap.
 */
export async function scanWorkspace(input: {
  root: string;
  contentHash: string;
  probe: ToolProbe;
  maxEntries?: number;
}): Promise<FactSheet> {
  const candidates = walkCandidates(input.root, input.maxEntries ?? MAX_ENTRIES);
  const kept = candidates.slice(0, MAX_FILES);
  const files = kept.map(factFor).filter((file): file is FactFile => file !== null);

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
    toolchain,
    commandChecks: [],
  };
}

function fileExistsUnder(root: string, candidate: string): boolean {
  const base = resolve(root);
  const absolute = resolve(base, candidate);
  const path = relative(base, absolute);
  if (!path || path === ".." || path.startsWith(`..${sep}`) || isAbsolute(path)) return false;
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

/** Render the fact sheet for a brief; the file list is dropped when the workspace changed. */
export function renderFacts(
  facts: FactSheet,
  currentHash: string,
  maxChars = 1_200,
  labels?: Record<string, string>,
): string {
  const limit = Math.max(0, maxChars);
  const present = facts.toolchain
    .filter((entry) => entry.available)
    .map((entry) => (entry.version ? `${entry.tool} ${entry.version}` : entry.tool));
  const missing = facts.toolchain.filter((entry) => !entry.available).map((entry) => `${entry.tool} missing`);
  const toolchainParts = [
    ...(present.length > 0 ? [present.join(", ")] : []),
    ...missing,
  ];
  const lines: string[] = [
    "Workspace facts (surveyed at the start):",
    `Toolchain: ${toolchainParts.length > 0 ? toolchainParts.join("; ") : "none"}`,
  ];
  for (const check of facts.commandChecks) {
    if (check.runnable) continue;
    const label =
      (labels && Object.hasOwn(labels, check.commandId) ? labels[check.commandId] : undefined) ?? check.commandId;
    lines.push(`Cannot run: ${label} (${check.reason ?? "not runnable"})`);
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
