import path from "node:path";

export interface LocatedError {
  file: string | null;
  line: number | null;
  column: number | null;
  message: string;
}

const MAX_ERRORS = 50;
const MAX_PENDING_LINES = 12;
const TSC_ERROR = /^(.+?)\((\d+),(\d+)\):\s*error\s+TS\d+:\s*(.*)$/;
const ERROR_LINE = /^\s*error:\s*(.+)$/i;
const PYTEST_ERROR = /^\s*(.+\.py):(\d+):\s*([A-Za-z_]\w*(?:Error|Exception|Failure))(?::\s*(.*))?\s*$/;
const PYTHON_EXCEPTION = /^([A-Za-z_]\w*(?:\.[A-Za-z_]\w*)*(?:Error|Exception|Failure)):\s*(.*)$/;
const PYTHON_FRAME = /^\s*File\s+"(.+)",\s+line\s+(\d+)/;

function relativePath(raw: string, root: string): string | null {
  let candidate = raw.trim().replace(/^file:\/\//, "");
  if (/^\/[A-Za-z]:[\\/]/.test(candidate)) candidate = candidate.slice(1);
  const absolute = process.platform === "win32" ? path.win32.isAbsolute(candidate) : path.isAbsolute(candidate);
  const relative = absolute ? path.relative(root, candidate) : candidate;
  const normalized = relative.replace(/\\/g, "/").replace(/^\.\//, "");
  if (!normalized || normalized === ".." || normalized.startsWith("../")) return null;
  if (normalized.split("/").includes("node_modules")) return null;
  return normalized;
}

function parseFrame(line: string): { file: string; line: number; column: number } | null {
  const match = line.match(/^\s*at\s+.*\((.+):(\d+):(\d+)\)\s*$/)
    ?? line.match(/^\s*at\s+(.+):(\d+):(\d+)\s*$/)
    ?? line.match(/^\s*(.+):(\d+):(\d+):?\s*$/);
  return match ? { file: match[1]!.trim(), line: Number(match[2]), column: Number(match[3]) } : null;
}

type PushError = (file: string | null, line: number | null, column: number | null, message: string) => void;

/** Each Python exception follows the traceback that explains it; the last in-root frame wins. */
function locatePython(lines: string[], root: string, push: PushError): void {
  for (let index = 0; index < lines.length; index += 1) {
    const exception = lines[index]!.match(PYTHON_EXCEPTION);
    if (!exception) continue;
    const frames: Array<{ file: string; line: number }> = [];
    for (let cursor = index - 1; cursor >= 0; cursor -= 1) {
      const line = lines[cursor]!;
      if (/Traceback \(most recent call last\):/.test(line) || /^\s*(?:FAIL|ERROR):\s/.test(line)) break;
      const frame = line.match(PYTHON_FRAME);
      if (frame) frames.push({ file: frame[1]!, line: Number(frame[2]) });
    }
    if (frames.length === 0) continue;
    for (const frame of frames) {
      const file = relativePath(frame.file, root);
      if (!file) continue;
      push(file, frame.line, null, `${exception[1]}: ${exception[2]!.trim()}`.trimEnd());
      break;
    }
  }
}

export function locateErrors(output: string, root: string): { errors: LocatedError[]; omitted: number } {
  const lines = output.split(/\r?\n/);
  const errors: LocatedError[] = [];
  const seen = new Set<string>();
  const push: PushError = (file, line, column, message) => {
    const key = `${file ?? ""}\u0000${line ?? ""}\u0000${column ?? ""}\u0000${message}`;
    if (seen.has(key)) return;
    seen.add(key);
    errors.push({ file, line, column, message });
  };

  locatePython(lines, root, push);

  let pending: string | null = null;
  let pendingLines = 0;
  for (const line of lines) {
    const tsc = line.match(TSC_ERROR);
    if (tsc) {
      const file = relativePath(tsc[1]!, root);
      if (file) push(file, Number(tsc[2]), Number(tsc[3]), tsc[4]!.trim());
      pending = null;
      pendingLines = 0;
      continue;
    }
    const error = line.match(ERROR_LINE);
    if (error) {
      pending = error[1]!.trim();
      pendingLines = 0;
      continue;
    }
    if (pending) {
      const frame = parseFrame(line);
      if (frame) {
        const file = relativePath(frame.file, root);
        if (file) {
          push(file, frame.line, frame.column, pending);
          pending = null;
          pendingLines = 0;
        } else {
          // A frame outside root (for example node_modules) leaves the message pending
          // so the first frame inside the workspace can claim it.
          pendingLines += 1;
          if (pendingLines > MAX_PENDING_LINES) {
            pending = null;
            pendingLines = 0;
          }
        }
        continue;
      }
      // Bun assertion diagnostics (Expected/Received and blank lines) sit between
      // the error line and its stack frame, so count every kind of intervening line.
      pendingLines += 1;
      if (pendingLines > MAX_PENDING_LINES) {
        pending = null;
        pendingLines = 0;
      }
    }
    const pytest = line.match(PYTEST_ERROR);
    if (pytest) {
      const file = relativePath(pytest[1]!, root);
      if (file) {
        const detail = pytest[4]?.trim();
        push(file, Number(pytest[2]), null, detail ? `${pytest[3]}: ${detail}` : pytest[3]!);
      }
    }
  }

  return { errors: errors.slice(0, MAX_ERRORS), omitted: Math.max(0, errors.length - MAX_ERRORS) };
}

export function renderLocated(errors: LocatedError[], omitted: number, limit = 12): string {
  const lines = errors.slice(0, limit).map((error) => {
    const location = [error.file, error.line, error.column]
      .filter((part) => part !== null && part !== undefined)
      .join(":");
    return location ? `${location} ${error.message}` : error.message;
  });
  const unshown = Math.max(0, errors.length - limit) + omitted;
  if (unshown > 0) lines.push(`(+${unshown} more errors)`);
  return lines.join("\n");
}
