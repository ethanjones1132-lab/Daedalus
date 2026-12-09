// ═══════════════════════════════════════════════════════════════
// ── Filesystem Bundle ──
// ═══════════════════════════════════════════════════════════════
// Canonical filesystem + search tools registered into the ToolRuntime:
// read_file, write_file, edit_file, multi_edit, apply_patch, glob, grep,
// list_directory.
//
// Handlers are ported verbatim from the legacy tools.ts so the chat model's
// behaviour is preserved exactly. Path scoping (fs-scope) and the
// read-before-edit guard (fs-read-cache) are shared so every surface agrees.
//
// Two registration entry points:
//   registerFilesystemBundle — all 7 tools (chat/agent surfaces)
//   registerSearchBundle     — read_file/glob/grep only (cron/mcp read-only)

import { promises as fs, type Stats } from "fs";
import type { FileHandle } from "node:fs/promises";
import { createHash } from "node:crypto";
import { join, relative, dirname } from "path";
import type { ToolRuntime, ExecutionContext } from "./tool-runtime";
import type { ToolDefinition } from "./tool-types";
import { resolveSafePath } from "./fs-scope";
import { markFileRead, hasFileBeenRead } from "./fs-read-cache";
import { applyUnifiedPatch, buildUnifiedDiff } from "./diff";
import { contentSha256, fingerprintBytes, fingerprintFile, noteWriteIntent, recordWriteEffect } from "./orchestration/content-fingerprint";
import {
  applyRepairedEdit,
  repairEditPair,
  repairMultiEditPairs,
  stripLineNumberGutter,
} from "./edit-contract";

// ── Tool Definitions (copied byte-for-byte from legacy getAllTools) ──────────────

const READ_FILE_DEF: ToolDefinition = {
  type: "function",
  function: {
    name: "read_file",
    description: "Read the contents of a single FILE (not a directory). Returns file content with line numbers, bounded to a prefix of the file and a per-line character cap — a truncation note in the output says when content was cut. Use this before editing any file. To list a folder's contents, use list_directory instead.",
    parameters: {
      type: "object",
      properties: {
        path: { type: "string", description: "Absolute or relative path to the file to read" },
        offset: { type: "number", description: "Line number to start reading from (1-indexed)", default: 1 },
        limit: { type: "number", description: "Maximum number of lines to read", default: 500 },
      },
      required: ["path"],
    },
  },
  requires_approval: false,
  dangerous: false,
  capability: { class: "read", evidence: "content", parallel_safe: true, cacheable: true, read_only_profile: true },
};

const WRITE_FILE_DEF: ToolDefinition = {
  type: "function",
  function: {
    name: "write_file",
    description: "Write content to a file. Creates the file if it doesn't exist, overwrites if it does. Automatically creates parent directories.",
    parameters: {
      type: "object",
      properties: {
        path: { type: "string", description: "Absolute or relative path to the file" },
        content: { type: "string", description: "The full content to write to the file" },
      },
      required: ["path", "content"],
    },
  },
  requires_approval: true,
  dangerous: true,
  capability: { class: "write", evidence: "none" },
};

const EDIT_FILE_DEF: ToolDefinition = {
  type: "function",
  function: {
    name: "edit_file",
    description: "Edit a file by replacing an exact string. The old_string must match exactly including whitespace. Use read_file first to get the exact content.",
    parameters: {
      type: "object",
      properties: {
        path: { type: "string", description: "Path to the file to edit" },
        old_string: { type: "string", description: "Exact string to find and replace (must match exactly)" },
        new_string: { type: "string", description: "Replacement string" },
      },
      required: ["path", "old_string", "new_string"],
    },
  },
  requires_approval: true,
  dangerous: true,
  capability: { class: "write", evidence: "none" },
};

const MULTI_EDIT_DEF: ToolDefinition = {
  type: "function",
  function: {
    name: "multi_edit",
    description: "Apply multiple edits to a single file in sequence. Each edit's old_string is applied to the result of the previous edit.",
    parameters: {
      type: "object",
      properties: {
        path: { type: "string", description: "Path to the file to edit" },
        edits: {
          type: "array",
          description: "Array of edit operations to apply sequentially",
          items: {
            type: "object",
            description: "An edit with old_string and new_string",
          },
        },
      },
      required: ["path", "edits"],
    },
  },
  requires_approval: true,
  dangerous: true,
  capability: { class: "write", evidence: "none" },
};

const APPLY_PATCH_DEF: ToolDefinition = {
  type: "function",
  function: {
    name: "apply_patch",
    description: "Apply a unified diff (patch) to an existing file. Read the file first, then provide a standard unified-diff patch. Fails cleanly (without writing) if the patch context no longer matches the file.",
    parameters: {
      type: "object",
      properties: {
        path: { type: "string", description: "Path to the file to patch" },
        patch: { type: "string", description: "Unified diff text to apply to the file" },
      },
      required: ["path", "patch"],
    },
  },
  requires_approval: true,
  dangerous: true,
  capability: { class: "write", evidence: "none" },
};

const GLOB_DEF: ToolDefinition = {
  type: "function",
  function: {
    name: "glob",
    description: "Find files matching a glob pattern. Supports ** for recursive matching.",
    parameters: {
      type: "object",
      properties: {
        pattern: { type: "string", description: "Glob pattern (e.g. '**/*.ts', 'src/*.rs')" },
        path: { type: "string", description: "Directory to search in (defaults to workspace root)" },
      },
      required: ["pattern"],
    },
  },
  requires_approval: false,
  dangerous: false,
  capability: { class: "list", evidence: "listing", parallel_safe: true, cacheable: true, read_only_profile: true },
};

const GREP_DEF: ToolDefinition = {
  type: "function",
  function: {
    name: "grep",
    description: "Search file contents using a regex pattern. Returns matching files and line numbers.",
    parameters: {
      type: "object",
      properties: {
        pattern: { type: "string", description: "Regex pattern to search for" },
        path: { type: "string", description: "Directory to search in (defaults to workspace root)" },
        output_mode: { type: "string", description: "Output mode: 'files_with_matches', 'content', or 'count'", enum: ["files_with_matches", "content", "count"], default: "files_with_matches" },
        head_limit: { type: "number", description: "Limit number of results", default: 50 },
      },
      required: ["pattern"],
    },
  },
  requires_approval: false,
  dangerous: false,
  capability: { class: "read", evidence: "content", parallel_safe: true, cacheable: true, read_only_profile: true },
};

const LIST_DIR_DEF: ToolDefinition = {
  type: "function",
  function: {
    name: "list_directory",
    description: "List the contents of a DIRECTORY (folder) with file sizes and types. Use this for any path that is a folder — including '.', the workspace root, or a project directory. Do NOT use read_file on a directory.",
    parameters: {
      type: "object",
      properties: {
        path: { type: "string", description: "Directory path to list" },
      },
      required: ["path"],
    },
  },
  requires_approval: false,
  dangerous: false,
  capability: { class: "list", evidence: "listing", parallel_safe: true, cacheable: true, read_only_profile: true },
};

// ── Handlers (ported from tools.ts) ─────────────────────────────────────────────

function resolveFilesystemPath(
  inputPath: unknown,
  ctx: ExecutionContext,
  forWrite = false,
) {
  return resolveSafePath(inputPath as string, ctx.config, {
    workspaceOverride: ctx.workspace_path,
    sessionGrants: ctx.session_grants,
    forWrite,
  });
}

function markResolutionRead(resolution: { path: string; canonicalPath: string }): void {
  markFileRead(resolution.path);
  markFileRead(resolution.canonicalPath);
}

function resolutionWasRead(resolution: { path: string; canonicalPath: string }): boolean {
  return hasFileBeenRead(resolution.path) || hasFileBeenRead(resolution.canonicalPath);
}

// ── Paged read unlock (Phase 0 C2) ──────────────────────────────────────────────
// An opted-in bundle records each read_file line window against the hash of the
// bytes it came from, keyed by canonical path. A different hash discards the
// old windows, so pages read before an on-disk change cannot count afterwards.
// When the windows cover lines 1..N, the file is marked read through the same
// markResolutionRead a whole-file read uses — no second read-flag is added.
interface PagedReadRange {
  from: number;
  to: number;
}

interface PagedReadRecord {
  sha256: string;
  totalLines: number;
  ranges: PagedReadRange[];
  complete: boolean;
}

type PagedReadTracker = Map<string, PagedReadRecord>;

function rangesCoverWholeFile(ranges: PagedReadRange[], totalLines: number): boolean {
  let coveredThrough = 0;
  for (const range of [...ranges].sort((a, b) => a.from - b.from)) {
    if (range.from > coveredThrough + 1) break;
    coveredThrough = Math.max(coveredThrough, range.to);
    if (coveredThrough >= totalLines) return true;
  }
  return false;
}

/** True when this page completes coverage at the current hash. */
function notePagedRead(
  tracker: PagedReadTracker | undefined,
  canonicalPath: string,
  sha256: string,
  totalLines: number,
  from: number,
  to: number,
): boolean {
  if (!tracker || to < from) return false;
  let record = tracker.get(canonicalPath);
  if (!record || record.sha256 !== sha256 || record.totalLines !== totalLines) {
    record = { sha256, totalLines, ranges: [], complete: false };
    tracker.set(canonicalPath, record);
  }
  if (record.complete) return false;
  record.ranges.push({ from, to });
  if (!rangesCoverWholeFile(record.ranges, totalLines)) return false;
  record.complete = true;
  return true;
}

/** A write through this bundle knows its full content, so no read-back is needed. */
function noteBundleWrite(
  tracker: PagedReadTracker | undefined,
  canonicalPath: string,
  sha256: string,
  totalLines: number,
): boolean {
  if (!tracker) return false;
  tracker.set(canonicalPath, { sha256, totalLines, ranges: [], complete: true });
  return true;
}

/**
 * DD-112: read_file must never slurp a whole huge file into memory or into the
 * model's context. Bound the returned content to a prefix, and cap how many
 * characters a single line may contribute. The raw-file fingerprint and line
 * count stream through bounded memory without adding the rest to the result.
 *
 * The byte cap is the SAME 1 MB per-file ceiling grep's walk already applies
 * (see the `stats.size < MAX_TOOL_FILE_BYTES` gate in handleGrep), so read and
 * search agree on what "too big to take whole" means.
 */
export const MAX_TOOL_FILE_BYTES = 1_000_000;
/** Per-line character cap: one minified/data line must not swallow the context budget. */
export const READ_FILE_MAX_LINE_CHARS = 2_000;

/**
 * DD-130: grep on a single FILE reads at most this many bytes. It is the same
 * 1 MB ceiling the directory walk already applies (`stats.size <
 * MAX_TOOL_FILE_BYTES`), so single-file and directory grep agree on what is
 * too big to take whole — and a multi-hundred-megabyte bundle can never be
 * loaded into memory by one grep call.
 */
export const GREP_FILE_MAX_BYTES = MAX_TOOL_FILE_BYTES;

/**
 * Keep only whole UTF-8 character sequences in a byte-prefix read: if the cut
 * landed mid-character, drop the unfinished trailing sequence so the prefix
 * decodes without a replacement character at the cut point.
 */
function utf8CompletePrefix(buf: Buffer): Buffer {
  let leadIndex = buf.length - 1;
  let back = 0;
  while (leadIndex >= 0 && back < 3 && (buf[leadIndex] & 0xc0) === 0x80) {
    leadIndex--;
    back++;
  }
  if (leadIndex < 0) return buf.subarray(0, 0);
  const lead = buf[leadIndex];
  const need = (lead & 0x80) === 0x00 ? 1
    : (lead & 0xe0) === 0xc0 ? 2
    : (lead & 0xf0) === 0xe0 ? 3
    : (lead & 0xf8) === 0xf0 ? 4
    : 1; // invalid lead byte: leave it to the decoder
  // Complete only when every byte of the final sequence is inside the prefix.
  return leadIndex + need <= buf.length ? buf : buf.subarray(0, leadIndex);
}

interface BytePrefix {
  text: string;
  bytesRead: number;
  totalBytes: number;
}

interface FileReadMetadata {
  sha256: string;
  totalLines: number;
}

const FILE_READ_METADATA_CACHE_LIMIT = 256;
const FILE_READ_RACY_WINDOW_MS = 2_000;
const fileReadMetadataCache = new Map<string, FileReadMetadata & Pick<Stats, "mtimeMs" | "size">>();

function countNewlines(bytes: Buffer): number {
  let count = 0;
  for (let index = bytes.indexOf(0x0a); index !== -1; index = bytes.indexOf(0x0a, index + 1)) count++;
  return count;
}

async function fileReadMetadata(
  path: string,
  handle: FileHandle,
  stat: Stats,
  prefix: Buffer,
  cacheable: boolean,
  signal?: AbortSignal,
): Promise<FileReadMetadata> {
  signal?.throwIfAborted();
  const cached = cacheable ? fileReadMetadataCache.get(path) : undefined;
  const cacheHit = cached?.mtimeMs === stat.mtimeMs && cached.size === stat.size;
  let metadata: FileReadMetadata;
  if (cacheHit) {
    metadata = cached;
  } else if (prefix.length === stat.size) {
    metadata = { sha256: contentSha256(prefix), totalLines: countNewlines(prefix) + 1 };
  } else {
    const hash = createHash("sha256").update(prefix);
    let newlineCount = countNewlines(prefix);
    const chunk = Buffer.alloc(64 * 1024);
    let position = prefix.length;
    while (position < stat.size) {
      signal?.throwIfAborted();
      const { bytesRead } = await handle.read(chunk, 0, Math.min(chunk.length, stat.size - position), position);
      if (bytesRead === 0) throw new Error("File changed while reading");
      const bytes = chunk.subarray(0, bytesRead);
      hash.update(bytes);
      newlineCount += countNewlines(bytes);
      position += bytesRead;
    }
    metadata = { sha256: hash.digest("hex"), totalLines: newlineCount + 1 };
  }

  const current = await handle.stat();
  if (current.mtimeMs !== stat.mtimeMs || current.size !== stat.size) throw new Error("File changed while reading");
  fileReadMetadataCache.delete(path);
  if (!cacheable) return metadata;
  fileReadMetadataCache.set(path, { ...metadata, mtimeMs: stat.mtimeMs, size: stat.size });
  if (fileReadMetadataCache.size > FILE_READ_METADATA_CACHE_LIMIT) {
    const oldest = fileReadMetadataCache.keys().next();
    if (!oldest.done) fileReadMetadataCache.delete(oldest.value);
  }
  return metadata;
}

/** Read the bounded content prefix. Only read_file also requests full-file metadata. */
function readBytePrefix(path: string, maxBytes: number): Promise<BytePrefix>;
function readBytePrefix(path: string, maxBytes: number, metadataOptions: { signal?: AbortSignal }): Promise<BytePrefix & FileReadMetadata>;
async function readBytePrefix(
  path: string,
  maxBytes: number,
  metadataOptions?: { signal?: AbortSignal },
): Promise<BytePrefix | (BytePrefix & FileReadMetadata)> {
  const handle = await fs.open(path, "r");
  try {
    const stat = await handle.stat();
    const scanTime = Date.now();
    // A same-size rewrite can share a recent mtime. Establish cache eligibility before reading bytes.
    const cacheable = scanTime - stat.mtimeMs >= FILE_READ_RACY_WINDOW_MS;
    const { size } = stat;
    const target = Math.min(size, maxBytes);
    const buf = Buffer.alloc(target);
    let filled = 0;
    while (filled < target) {
      const { bytesRead } = await handle.read(buf, filled, target - filled, filled);
      if (bytesRead <= 0) break;
      filled += bytesRead;
    }
    const prefix = buf.subarray(0, filled);
    const text = filled < size
      ? utf8CompletePrefix(prefix).toString("utf-8")
      : prefix.toString("utf-8");
    const result = { text, bytesRead: filled, totalBytes: size };
    if (!metadataOptions) return result;
    return { ...result, ...await fileReadMetadata(path, handle, stat, prefix, cacheable, metadataOptions.signal) };
  } finally {
    await handle.close();
  }
}

/** Cap one line's contribution, naming exactly how much was dropped. */
function capLineChars(line: string): string {
  if (line.length <= READ_FILE_MAX_LINE_CHARS) return line;
  const dropped = line.length - READ_FILE_MAX_LINE_CHARS;
  return `${line.slice(0, READ_FILE_MAX_LINE_CHARS)} …[+${dropped} chars truncated on this line]`;
}

/** Matches the direct-loop tool result budget so a page is not split after it is built. */
const READ_PAGE_BUDGET_CHARS = 2000;

/**
 * Return a contiguous line page that fits the context budget, with the next
 * offset pointing at the first line that was not included.
 */
export function fitReadPage(
  lines: string[],
  offset: number,
  budgetChars: number,
  limit = lines.length,
  totalLabel = `${lines.length} total`,
): { text: string; nextOffset: number | null } {
  const start = Math.max(0, offset - 1);
  const last = Math.min(lines.length, start + Math.max(0, limit));
  const footerReserve = 180;
  const rows: string[] = [];
  let used = 0;
  for (let i = start; i < last; i++) {
    const row = `${(i + 1).toString().padStart(6)} | ${capLineChars(lines[i] ?? "")}`;
    const extra = row.length + (rows.length > 0 ? 1 : 0);
    if (rows.length > 0 && used + extra + footerReserve > budgetChars) break;
    if (rows.length === 0 && row.length + footerReserve > budgetChars) {
      rows.push(row);
      used = row.length;
      break;
    }
    rows.push(row);
    used += extra;
  }
  const end = start + rows.length;
  const nextOffset = end < lines.length ? end + 1 : null;
  const footer = rows.length === 0
    ? ""
    : nextOffset !== null
      ? `\n[showing lines ${start + 1}-${end} of ${totalLabel} — call read_file with offset=${nextOffset} to continue]`
      : (start > 0
        ? `\n[showing lines ${start + 1}-${end} of ${totalLabel} — earlier lines were not included in this call]`
        : "");
  return { text: rows.join("\n") + footer, nextOffset };
}

export interface ReadFilePageMetadata {
  from: number;
  to: number;
  total: number;
  sha8: string;
  nextOffset: number | null;
  byteCapLines?: number;
}

function formatReadFilePageMetadata(page: ReadFilePageMetadata): string {
  let next = String(page.nextOffset ?? "none");
  if (page.nextOffset === null && page.byteCapLines !== undefined) {
    next += ` (byte cap: ${page.byteCapLines} of ${page.total} lines readable)`;
  }
  return `[lines ${page.from}-${page.to} of ${page.total} · sha ${page.sha8} · next offset ${next}]`;
}

export function readFilePageMetadata(output: string): ReadFilePageMetadata | undefined {
  let match: RegExpMatchArray | undefined;
  for (const footer of output.matchAll(/^\[lines (\d+)-(\d+) of (\d+) · sha ([0-9a-f]{8}) · next offset (?:(\d+)|none(?: \(byte cap: (\d+) of \d+ lines readable\))?)\]$/gm)) {
    match = footer;
  }
  if (!match) return undefined;
  return {
    from: Number(match[1]),
    to: Number(match[2]),
    total: Number(match[3]),
    sha8: match[4]!,
    nextOffset: match[5] === undefined ? null : Number(match[5]),
    ...(match[6] !== undefined ? { byteCapLines: Number(match[6]) } : {}),
  };
}

/** Model context for a read_file result: contiguous lines and the offset of the first line left out. */
export function readFileContext(output: string, budgetChars = READ_PAGE_BUDGET_CHARS, noteSuffix?: string): string {
  const rows = [...output.matchAll(/^ *(\d+) \| ([^\n]*)$/gm)];
  if (rows.length === 0) return output.length <= budgetChars ? output : output.slice(0, budgetChars);
  const metadata = readFilePageMetadata(output);
  if (metadata) {
    const notes = output.split("\n").filter((line) => line.startsWith("[read_file"));
    if (noteSuffix) notes.push(noteSuffix);
    const { from, total } = metadata;
    const suffixAt = (to: number) => {
      const nextOffset = to < metadata.to ? to + 1 : metadata.nextOffset;
      const humanNote = nextOffset !== null
        ? `[showing lines ${from}-${to} of ${total} total — call read_file with offset=${nextOffset} to continue]`
        : from > 1
          ? `[showing lines ${from}-${to} of ${total} total — earlier lines were not included in this call]`
          : "";
      const footer = formatReadFilePageMetadata({ ...metadata, to, nextOffset });
      return ["", ...notes, ...(humanNote ? [humanNote] : []), footer].join("\n");
    };
    const kept: string[] = [];
    let used = 0;
    let suffix = "";
    for (const row of rows) {
      const line = Number(row[1]);
      if (line !== from + kept.length || line > metadata.to) break;
      const cost = row[0].length + (kept.length === 0 ? 0 : 1);
      const candidateSuffix = suffixAt(line);
      if (used + cost + candidateSuffix.length > budgetChars) break;
      used += cost;
      kept.push(row[0]);
      suffix = candidateSuffix;
    }
    if (kept.length > 0) return kept.join("\n") + suffix;
    // A very small allowance can be narrower than one already-capped source line.
    // Keep the first line number and machine footer while shortening that one row.
    const first = rows[0]!;
    const firstSuffix = suffixAt(from);
    const visibleChars = budgetChars - firstSuffix.length - 1;
    const gutterChars = first[0].length - first[2]!.length;
    if (Number(first[1]) === from && visibleChars >= gutterChars) {
      return `${first[0].slice(0, visibleChars)}…${firstSuffix}`;
    }
    return output.slice(0, Math.max(0, budgetChars));
  }
  const first = Number(rows[0]![1]);
  const lines: string[] = [];
  for (const row of rows) lines[Number(row[1]) - 1] = row[2] ?? "";
  const total = output.match(/of (?:at least )?(\d+)/);
  const totalLabel = output.includes("at least") && total
    ? `at least ${total[1]}`
    : total
      ? `${total[1]} total`
      : `${lines.length} total`;
  const notes = output.split("\n").filter((line) => line.startsWith("[read_file"));
  const noteText = notes.length > 0 ? `\n${notes.join("\n")}` : "";
  const fitted = fitReadPage(lines.map((line) => line ?? ""), first, Math.max(1, budgetChars - noteText.length), lines.length, totalLabel);
  const combined = fitted.text + noteText;
  return combined.length <= budgetChars ? combined : fitted.text;
}

async function handleReadFile(
  args: Record<string, unknown>,
  ctx: ExecutionContext,
  pages?: PagedReadTracker,
): Promise<string> {
  const resolution = resolveFilesystemPath(args.path, ctx);
  const path = resolution.canonicalPath;
  const offset = (args.offset as number) || 1;
  // 2000-line default (2026-07-18, formerly 500): the old default silently
  // cut real source files with NO indication anything was missing, so
  // executors composed edits against a file they had only partially seen.
  const limit = (args.limit as number) || 2000;

  resolution.revalidate();
  const stat = await fs.stat(path).catch(() => null);
  resolution.revalidate();
  if (stat?.isDirectory()) {
    throw new Error(`Error: "${args.path}" is a directory, not a file. Use list_directory to see its contents, then read_file on a specific file inside it.`);
  }

  try {
    resolution.revalidate();
    const { text, bytesRead, totalBytes, totalLines, sha256 } = await readBytePrefix(
      path, MAX_TOOL_FILE_BYTES, { signal: ctx.signal },
    );
    resolution.revalidate();
    // DD-112: a prefix read is NOT the whole file. Drop the line the byte cap
    // cut in half so a truncated line can never pass for real content — unless
    // the file's very first line is itself longer than the cap, in which case
    // the per-line cap reports the loss instead.
    const byteTruncated = bytesRead < totalBytes;
    const lastNewline = byteTruncated ? text.lastIndexOf("\n") : -1;
    const pageText = lastNewline >= 0 ? text.slice(0, lastNewline) : text;
    const lines = pageText.split("\n");
    const start = Math.max(0, offset - 1);
    const end = Math.min(lines.length, start + limit);
    // F1 / W4.1: only a complete whole-file read unlocks edit_file. A partial
    // offset/limit page — or a byte-capped prefix — must not be treated as
    // "file fully seen".
    const coversWholeFile = start === 0 && end >= lines.length && !byteTruncated;
    if (coversWholeFile) {
      markResolutionRead(resolution);
    }

    const numbered = lines.slice(start, end).map((line, i) => `${(start + i + 1).toString().padStart(6)} | ${capLineChars(line)}`);
    // A byte-capped prefix is only a partial view of the file, so it can never
    // contribute to whole-file coverage even when its line count looks complete.
    if (!coversWholeFile && !byteTruncated &&
        notePagedRead(pages, path, sha256, lines.length, start + 1, start + numbered.length)) {
      markResolutionRead(resolution);
    }
    const fingerprint = { path, exists: true, bytes: totalBytes, sha256 };
    ctx.onFileFingerprint?.(fingerprint);
    if (coversWholeFile && ctx.onWholeFileRead && lines.every((line) => line.length <= READ_FILE_MAX_LINE_CHARS)) {
      ctx.onWholeFileRead(fingerprint);
    }
    const lineTotal = `${totalLines} total`;
    const emptyPage = end <= start;
    const continuation = emptyPage
      ? (byteTruncated
        ? `\n[read_file: offset=${start + 1} is past the readable prefix of this file — read_file serves the first ${bytesRead} of ${totalBytes} bytes (its first ${lines.length} lines); deeper content is beyond the byte cap]`
        : (start > 0
          ? `\n[showing lines ${start + 1}-${end} of ${lineTotal} — earlier lines were not included in this call]`
          : ""))
      : (end < lines.length
        ? `\n[showing lines ${start + 1}-${end} of ${lineTotal} — call read_file with offset=${end + 1} to continue]`
        : (start > 0
          ? `\n[showing lines ${start + 1}-${end} of ${lineTotal} — earlier lines were not included in this call]`
          : ""));
    const percent = totalBytes > 0 ? Math.round((bytesRead / totalBytes) * 100) : 100;
    const byteNote = byteTruncated && !emptyPage && end >= lines.length
      ? (text.includes("\n")
        ? `\n[read_file truncated: this is a ${bytesRead}-byte prefix of ${totalBytes} bytes (${percent}%) — the remaining ${totalBytes - bytesRead} bytes are beyond the read_file byte cap]`
        : `\n[read_file truncated: ${bytesRead} of ${totalBytes} bytes were read (${percent}%) — the file's first line alone exceeds the ${MAX_TOOL_FILE_BYTES}-byte read cap, and lines are capped at ${READ_FILE_MAX_LINE_CHARS} chars]`)
      : "";
    const pageMetadata = numbered.length === 0
      ? ""
      : `\n${formatReadFilePageMetadata({
        from: start + 1,
        to: start + numbered.length,
        total: totalLines,
        sha8: sha256.slice(0, 8),
        nextOffset: end < lines.length ? end + 1 : null,
        byteCapLines: byteTruncated && end >= lines.length ? lines.length : undefined,
      })}`;
    return numbered.join("\n") + continuation + byteNote + pageMetadata;
  } catch {
    throw new Error(`File not found: ${resolution.path}. Use glob with pattern to find the correct path before retrying.`);
  }
}

/**
 * read_file returns line-numbered content ("    42 | code"), but edit
 * old_strings must match the RAW file. Weak models routinely paste the
 * numbered text verbatim; instead of failing them into a read→edit death
 * spiral, strip the number gutter when (and only when) the literal string
 * does not match. Re-exported from edit-contract (Phase A2) for tests.
 */
export { stripLineNumberGutter };

async function handleWriteFile(
  args: Record<string, unknown>,
  ctx: ExecutionContext,
  pages?: PagedReadTracker,
  overwriteGuard = false,
): Promise<string> {
  const resolution = resolveFilesystemPath(args.path, ctx, true);
  const path = resolution.canonicalPath;
  const content = args.content as string;
  resolution.revalidate();
  const before = await fingerprintFile(path);
  resolution.revalidate();
  if (overwriteGuard && before.exists && args.overwrite !== true) {
    throw new Error(`File exists: ${args.path}. Use edit_lines for changes; pass overwrite: true only to replace the whole file.`);
  }
  const requested = fingerprintBytes(content, path);
  if (before.exists && before.sha256 === requested.sha256) {
    throw new Error(`wrote identical content — file unchanged: ${args.path}`);
  }

  const dir = dirname(path);
  noteWriteIntent(ctx, { toolName: "write_file", path: resolution.path, beforeSha256: before.sha256, afterSha256: requested.sha256 });
  resolution.revalidate();
  await fs.mkdir(dir, { recursive: true });
  resolution.revalidate();
  await fs.writeFile(path, content, "utf-8");
  resolution.revalidate();
  const after = await fingerprintFile(path);
  recordWriteEffect(ctx, { toolName: "write_file", path: resolution.path, before, after });
  const lines = content.split("\n").length;
  if (noteBundleWrite(pages, path, contentSha256(content), lines)) markResolutionRead(resolution);
  const result = `Wrote ${lines} lines to ${args.path}`;
  return overwriteGuard ? `${result} · sha8 ${contentSha256(content).slice(0, 8)}` : result;
}

async function handleEditFile(args: Record<string, unknown>, ctx: ExecutionContext): Promise<string> {
  const resolution = resolveFilesystemPath(args.path, ctx, true);
  const path = resolution.canonicalPath;
  const oldStr = args.old_string as string;
  const newStr = args.new_string as string;

  if (!resolutionWasRead(resolution)) {
    throw new Error(`Error: File "${args.path}" has not been read yet in this conversation. Call read_file on "${args.path}" first, then retry your edit with the exact content you see.`);
  }

  let content: string;
  try {
    resolution.revalidate();
    content = await fs.readFile(path, "utf-8");
    resolution.revalidate();
  } catch {
    throw new Error(`File not found: ${resolution.path}`);
  }

  // Phase A2: exact-text contract — exact, gutter, or whitespace-tolerant unique
  // match; rewrite against the live span so free-tier whitespace drift still lands.
  const repair = repairEditPair(content, oldStr, newStr);
  if (!repair.ok) {
    if (repair.reason === "ambiguous") {
      throw new Error(`Error: old_string appears multiple times in ${args.path}. Make it more specific.`);
    }
    if (repair.reason === "noop") {
      throw new Error(`edit is a no-op — old_string equals new_string: ${args.path}`);
    }
    throw new Error(`Error: old_string not found in "${args.path}". The file content may have changed. Call read_file on "${args.path}" to see current content, then use the exact text for old_string WITHOUT the line-number gutter ("   42 | ").`);
  }

  const updated = applyRepairedEdit(content, repair);
  resolution.revalidate();
  const before = await fingerprintFile(path);
  noteWriteIntent(ctx, {
    toolName: "edit_file", path: resolution.path, beforeSha256: before.sha256,
    afterSha256: fingerprintBytes(updated, path).sha256,
  });
  resolution.revalidate();
  await fs.writeFile(path, updated, "utf-8");
  resolution.revalidate();
  const after = await fingerprintFile(path);
  recordWriteEffect(ctx, { toolName: "edit_file", path: resolution.path, before, after });
  const how =
    repair.matchKind === "tolerant"
      ? " (whitespace-tolerant match)"
      : repair.matchKind === "gutter"
        ? " (gutter-stripped match)"
        : "";
  return `Edited ${args.path}: replaced ${repair.old_string.length} chars with ${repair.new_string.length} chars${how}`;
}

async function handleMultiEdit(args: Record<string, unknown>, ctx: ExecutionContext): Promise<string> {
  const resolution = resolveFilesystemPath(args.path, ctx, true);
  const path = resolution.canonicalPath;
  const edits = args.edits as Array<{ old_string: string; new_string: string }>;

  if (!resolutionWasRead(resolution)) {
    throw new Error(`Error: File "${args.path}" has not been read yet in this conversation. Call read_file on "${args.path}" first, then retry your edit with the exact content you see.`);
  }

  let content: string;
  try {
    resolution.revalidate();
    content = await fs.readFile(path, "utf-8");
    resolution.revalidate();
  } catch {
    throw new Error(`File not found: ${resolution.path}`);
  }

  resolution.revalidate();
  const before = await fingerprintFile(path);
  // Phase A2: rolling tolerant/gutter repair for each edit.
  const { content: next, items, applied } = repairMultiEditPairs(content, edits);
  if (ctx.atomicMultiEdit && (applied !== edits.length || items.some((item) => item.matchKind !== "exact"))) {
    const invalid = items.flatMap((item, index) => item.matchKind === "exact" ? [] : [index + 1]);
    throw new Error(`No edits were applied to ${args.path}. Hunks ${invalid.join(", ")} need a unique exact match. Read the file and rebuild the batch.`);
  }
  const results = items.map((item) => {
    if (item.skipped === "not_found" || item.skipped === "empty_old") {
      return `SKIP: "${item.old_string.slice(0, 40)}..." not found`;
    }
    if (item.skipped === "ambiguous") {
      return `SKIP: "${item.old_string.slice(0, 40)}..." appears multiple times`;
    }
    if (item.skipped === "noop") {
      return `SKIP: "${item.old_string.slice(0, 40)}..." no-op`;
    }
    const tag =
      item.matchKind === "tolerant"
        ? " (tolerant)"
        : item.matchKind === "gutter"
          ? " (gutter)"
          : "";
    return `OK: replaced "${item.old_string.slice(0, 40)}..."${tag}`;
  });

  if (applied === 0) {
    throw new Error(`multi_edit has no applicable edits — every requested edit was skipped: ${args.path}`);
  }

  resolution.revalidate();
  if (ctx.atomicMultiEdit && before.sha256 !== fingerprintBytes(content, path).sha256) {
    throw new Error(`No edits were applied to ${args.path}. The file changed while the batch was being prepared.`);
  }
  if (ctx.atomicMultiEdit) ctx.signal?.throwIfAborted();
  noteWriteIntent(ctx, {
    toolName: "multi_edit", path: resolution.path, beforeSha256: before.sha256,
    afterSha256: fingerprintBytes(next, path).sha256,
  });
  await fs.writeFile(path, next, "utf-8");
  resolution.revalidate();
  const after = await fingerprintFile(path);
  recordWriteEffect(ctx, { toolName: "multi_edit", path: resolution.path, before, after });
  return `Multi-edit on ${args.path}:\n${results.join("\n")}`;
}

async function handleApplyPatch(args: Record<string, unknown>, ctx: ExecutionContext): Promise<string> {
  const resolution = resolveFilesystemPath(args.path, ctx, true);
  const path = resolution.canonicalPath;
  const patch = args.patch as string;

  if (!resolutionWasRead(resolution)) {
    throw new Error(`Error: File "${args.path}" has not been read yet in this conversation. Call read_file on "${args.path}" first, then apply the patch.`);
  }

  let content: string;
  try {
    resolution.revalidate();
    content = await fs.readFile(path, "utf-8");
    resolution.revalidate();
  } catch {
    throw new Error(`File not found: ${resolution.path}`);
  }

  const result = applyUnifiedPatch(content, patch);
  if (!result.ok || result.content === undefined) {
    throw new Error(`Error: patch did not apply cleanly to "${args.path}". The file may have changed since it was read — call read_file again and regenerate the patch against the current content.`);
  }

  resolution.revalidate();
  const before = await fingerprintFile(path);
  noteWriteIntent(ctx, {
    toolName: "apply_patch", path: resolution.path, beforeSha256: before.sha256,
    afterSha256: fingerprintBytes(result.content, path).sha256,
  });
  resolution.revalidate();
  await fs.writeFile(path, result.content, "utf-8");
  resolution.revalidate();
  const after = await fingerprintFile(path);
  recordWriteEffect(ctx, { toolName: "apply_patch", path: resolution.path, before, after });
  const diff = buildUnifiedDiff(content, result.content, args.path as string);
  return `Patched ${args.path}: +${diff.additions}/-${diff.deletions}`;
}

async function handleGlob(args: Record<string, unknown>, ctx: ExecutionContext): Promise<string> {
  const pattern = args.pattern as string;
  const rootResolution = resolveFilesystemPath((args.path as string) || ".", ctx);
  const searchPath = rootResolution.path;
  const operationRoot = rootResolution.canonicalPath;
  rootResolution.revalidate();
  await assertSearchDirectory(operationRoot);
  rootResolution.revalidate();

  // Simple glob implementation
  const results: string[] = [];
  const isRecursive = pattern.includes("**");
  const visited = new Set<string>();

  async function walk(displayDir: string, operationDir: string) {
    if (visited.has(operationDir)) return;
    visited.add(operationDir);
    let entries: string[];
    try {
      rootResolution.revalidate();
      entries = await fs.readdir(operationDir);
      rootResolution.revalidate();
    } catch {
      return;
    }

    for (const entry of entries) {
      const displayFull = join(displayDir, entry);
      const rel = relative(searchPath, displayFull).replace(/\\/g, "/");
      let childResolution;
      try {
        childResolution = resolveFilesystemPath(displayFull, ctx);
        childResolution.revalidate();
      } catch {
        continue;
      }

      const stats = await fs.stat(childResolution.canonicalPath).catch(() => null);
      if (!stats) continue;
      if (shouldMatch(rel, pattern)) {
        results.push(`${displayFull} (${formatSize(stats.size)})`);
      }

      if (stats.isDirectory() && isRecursive && !entry.startsWith(".") && entry !== "node_modules") {
        await walk(displayFull, childResolution.canonicalPath);
      }
    }
  }

  await walk(searchPath, operationRoot);
  return results.slice(0, 100).join("\n") || "No files matched";
}

function shouldMatch(filepath: string, pattern: string): boolean {
  // Simple glob matching
  const regexPattern = pattern
    .replace(/\./g, "\\.")
    .replace(/\*\*\//g, "___GLOBSTAR_DIR___")
    .replace(/\*\*/g, "___GLOBSTAR___")
    .replace(/\*/g, "[^/]*")
    .replace(/\?/g, ".")
    .replace(/___GLOBSTAR_DIR___/g, "(?:.*/)?")
    .replace(/___GLOBSTAR___/g, ".*");
  return new RegExp(`^${regexPattern}$`).test(filepath);
}

function formatSize(bytes: number): string {
  if (bytes < 1024) return `${bytes}B`;
  if (bytes < 1024 * 1024) return `${(bytes / 1024).toFixed(1)}KB`;
  return `${(bytes / (1024 * 1024)).toFixed(1)}MB`;
}

async function handleGrep(args: Record<string, unknown>, ctx: ExecutionContext): Promise<string> {
  const pattern = args.pattern as string;
  const rootResolution = resolveFilesystemPath((args.path as string) || ".", ctx);
  const searchPath = rootResolution.path;
  const operationRoot = rootResolution.canonicalPath;
  const outputMode = (args.output_mode as string) || "files_with_matches";
  const headLimit = (args.head_limit as number) || 50;

  const results: string[] = [];
  const regex = new RegExp(pattern);

  // 2026-07-18: grep on a single FILE is legitimate ("grep prepareToPlay in
  // PluginProcessor.cpp") — the old directory-only assertion threw
  // "Directory not found" at exactly the moment a live write-repair stage
  // was locating its edit target, derailing the whole repair.
  rootResolution.revalidate();
  const searchStat = await fs.stat(operationRoot).catch(() => null);
  rootResolution.revalidate();
  if (searchStat?.isFile()) {
    const displayPath = (args.path as string) || searchPath;
    let prefix: { text: string; bytesRead: number; totalBytes: number };
    try {
      rootResolution.revalidate();
      prefix = await readBytePrefix(operationRoot, GREP_FILE_MAX_BYTES);
      rootResolution.revalidate();
    } catch (err) {
      // DD-130: a read failure is NOT "no matches". The old catch-all turned
      // every I/O error into an empty verdict, so callers concluded the
      // pattern was absent from a file nobody had actually read.
      const detail = err instanceof Error ? err.message : String(err);
      throw new Error(`grep could not read ${displayPath}: ${detail}`);
    }
    const { text, bytesRead, totalBytes } = prefix;
    const truncated = bytesRead < totalBytes;
    // The byte cap can cut the final line in half; never report or match
    // against that fragment as if it were whole content.
    const searchable = truncated && text.includes("\n")
      ? text.slice(0, text.lastIndexOf("\n"))
      : text;
    if (outputMode === "files_with_matches") {
      if (regex.test(searchable)) return displayPath;
    } else {
      const lines = searchable.split("\n");
      for (let i = 0; i < lines.length && results.length < headLimit; i++) {
        if (regex.test(lines[i])) results.push(`${i + 1}: ${lines[i].trim()}`);
      }
    }
    if (!truncated) return results.join("\n") || "No matches found";
    // DD-130: the cap stopped the search, so a bare "No matches found" would
    // claim a completeness we never had. State the truncation, the cap, and
    // exactly how much of the file went unsearched.
    const note = `[grep truncated: searched the first ${bytesRead} of ${totalBytes} bytes of ${displayPath} — the remaining ${totalBytes - bytesRead} bytes are beyond the ${GREP_FILE_MAX_BYTES}-byte grep cap and were NOT searched]`;
    return [...results, note].join("\n");
  }
  if (!searchStat?.isDirectory()) {
    throw new Error(`Path not found: ${searchPath}. Use glob with pattern "**" from the workspace root to find the correct path.`);
  }

  const visited = new Set<string>();
  async function walk(displayDir: string, operationDir: string) {
    if (results.length >= headLimit || visited.has(operationDir)) return;
    visited.add(operationDir);
    let entries: string[];
    try {
      rootResolution.revalidate();
      entries = await fs.readdir(operationDir);
      rootResolution.revalidate();
    } catch {
      return;
    }

    for (const entry of entries) {
      if (results.length >= headLimit) break;
      const displayFull = join(displayDir, entry);
      let childResolution;
      try {
        childResolution = resolveFilesystemPath(displayFull, ctx);
        childResolution.revalidate();
      } catch {
        continue;
      }
      const stats = await fs.stat(childResolution.canonicalPath).catch(() => null);
      if (!stats) continue;

      if (stats.isDirectory()) {
        if (!entry.startsWith(".") && entry !== "node_modules" && entry !== ".git") {
          await walk(displayFull, childResolution.canonicalPath);
        }
      } else if (stats.isFile() && stats.size < MAX_TOOL_FILE_BYTES) {
        try {
          childResolution.revalidate();
          const content = await fs.readFile(childResolution.canonicalPath, "utf-8");
          childResolution.revalidate();
          if (outputMode === "files_with_matches") {
            if (regex.test(content)) {
              results.push(relative(searchPath, displayFull));
            }
          } else {
            const lines = content.split("\n");
            for (let i = 0; i < lines.length; i++) {
              if (regex.test(lines[i])) {
                results.push(`${relative(searchPath, displayFull)}:${i + 1}: ${lines[i].trim()}`);
                if (results.length >= headLimit) break;
              }
            }
          }
        } catch { /* binary file */ }
      }
    }
  }

  await walk(searchPath, operationRoot);
  return results.join("\n") || "No matches found";
}

async function handleListDir(args: Record<string, unknown>, ctx: ExecutionContext): Promise<string> {
  const resolution = resolveFilesystemPath(args.path, ctx);
  const path = resolution.canonicalPath;

  try {
    resolution.revalidate();
    const entries = await fs.readdir(path);
    resolution.revalidate();
    const items = await Promise.all(
      entries.map(async (entry) => {
        const displayFull = join(resolution.path, entry);
        try {
          const childResolution = resolveFilesystemPath(displayFull, ctx);
          childResolution.revalidate();
          const stats = await fs.stat(childResolution.canonicalPath);
          const type = stats.isDirectory() ? "📁" : "📄";
          const size = stats.isDirectory() ? "" : ` (${formatSize(stats.size)})`;
          return `${type} ${entry}${size}`;
        } catch {
          return `❓ ${entry}`;
        }
      })
    );

    return `${entries.length} items in ${args.path}:\n${items.join("\n")}`;
  } catch {
    throw new Error(`Directory not found: ${resolution.path}. Use glob with pattern "**" from the workspace root to find the correct directory path.`);
  }
}

async function assertSearchDirectory(path: string): Promise<void> {
  const stat = await fs.stat(path).catch(() => null);
  if (!stat?.isDirectory()) {
    throw new Error(`Directory not found: ${path}. Use glob with pattern "**" from the workspace root to find the correct directory path.`);
  }
}

// ── Registration ────────────────────────────────────────────────────────────────

export interface RegisterFilesystemBundleOptions {
  /** Record read_file line windows per content hash; a full union unlocks edits. */
  pagedReadUnlock?: boolean;
  /** Require explicit whole-file replacement and return the written content hash. */
  writeOverwriteGuard?: boolean;
}

/** Register all 7 filesystem tools (chat/agent surfaces). */
export function registerFilesystemBundle(
  rt: ToolRuntime,
  options: RegisterFilesystemBundleOptions = {},
): void {
  const pages: PagedReadTracker | undefined = options.pagedReadUnlock === true ? new Map() : undefined;
  const overwriteGuard = options.writeOverwriteGuard === true;
  const writeFileDefinition: ToolDefinition = overwriteGuard
    ? {
      ...WRITE_FILE_DEF,
      function: {
        ...WRITE_FILE_DEF.function,
        description: "Write content to a file. Creates the file if it doesn't exist. Replacing an existing file requires overwrite: true. Automatically creates parent directories.",
        parameters: {
          ...WRITE_FILE_DEF.function.parameters,
          properties: {
            ...WRITE_FILE_DEF.function.parameters.properties,
            overwrite: { type: "boolean", description: "Set true only to replace the entire contents of an existing file" },
          },
        },
      },
    }
    : WRITE_FILE_DEF;
  rt.register(READ_FILE_DEF, (a, c) => handleReadFile(a, c, pages));
  rt.register(writeFileDefinition, (a, c) => handleWriteFile(a, c, pages, overwriteGuard));
  rt.register(EDIT_FILE_DEF, (a, c) => handleEditFile(a, c));
  rt.register(MULTI_EDIT_DEF, (a, c) => handleMultiEdit(a, c));
  rt.register(APPLY_PATCH_DEF, (a, c) => handleApplyPatch(a, c));
  rt.register(GLOB_DEF, (a, c) => handleGlob(a, c));
  rt.register(GREP_DEF, (a, c) => handleGrep(a, c));
  rt.register(LIST_DIR_DEF, (a, c) => handleListDir(a, c));
}

/** Register the read-only search triad (read_file/glob/grep) for cron/mcp. */
export function registerSearchBundle(rt: ToolRuntime): void {
  rt.register(READ_FILE_DEF, (a, c) => handleReadFile(a, c));
  rt.register(GLOB_DEF, (a, c) => handleGlob(a, c));
  rt.register(GREP_DEF, (a, c) => handleGrep(a, c));
}
