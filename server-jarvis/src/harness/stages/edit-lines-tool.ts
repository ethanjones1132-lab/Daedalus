import { realpathSync } from "node:fs";
import { readFile, writeFile } from "node:fs/promises";
import { isAbsolute, relative, resolve, sep } from "node:path";
import { contentSha256 } from "../../orchestration/content-fingerprint";
import type { HarnessMakerTool } from "../inkling-maker";
import type { ToolParameter } from "../../tool-types";
import type { ApprovalRequest } from "./grant";

export interface EditLinesToolInput {
  root: string;
  seen: (path: string, from: number, to: number, sha256: string) => boolean;
  ask: (req: ApprovalRequest) => Promise<boolean>;
  onEdited: (event: { path: string; oldSha256: string; newSha256: string; edits: Array<{ from: number; to: number; newLineCount: number }>; shown: Array<{ from: number; to: number }> }) => void;
  signal: AbortSignal;
}

interface LineEdit { from: number; to: number; replacement: string }

// ToolParameter models only a subset of JSON Schema; retain the complete strict
// item schema at runtime for the maker's response_format.
const EDITS_PARAMETER = {
  type: "array",
  description: "Non-overlapping line edits.",
  maxItems: 12,
  items: {
    type: "object",
    properties: { from: { type: "integer" }, to: { type: "integer" }, replacement: { type: "string" } },
    required: ["from", "to", "replacement"],
    additionalProperties: false,
  },
} as unknown as ToolParameter;

function lineCount(text: string): string[] {
  return text.split(/\r?\n/);
}

function invalid(output: string) {
  return { ok: false, errorCode: "edit_precondition", output };
}

function pathInside(root: string, target: string): boolean {
  const rel = process.platform === "win32"
    ? relative(root.toLowerCase(), target.toLowerCase())
    : relative(root, target);
  return Boolean(rel) && rel !== ".." && !rel.startsWith(`..${sep}`) && !isAbsolute(rel);
}

/** Real path when the file exists. A junction or symlink that leaves the workspace is outside. */
function realTargetOf(target: string): string | null {
  try { return realpathSync(target); }
  catch { return null; }
}

function staleMessage(path: string, sha8: string | null, min: number, max: number): string {
  const now = sha8 ? ` (now ${sha8})` : "";
  return `${path} changed since you read it${now}. Re-read lines ${min}-${max} and retry.`;
}

export function createEditLinesTool(input: EditLinesToolInput): HarnessMakerTool {
  return {
    definition: {
      name: "edit_lines",
      description: "Edit exact 1-based inclusive line ranges in a file read at the supplied sha8. Inserts use to = from - 1.",
      parameters: {
        type: "object",
        properties: {
          path: { type: "string", description: "File path, resolved against the workspace root." },
          sha8: { type: "string", description: "First 8 hex characters of the SHA-256 from read_file or the previous edit_lines result." },
          edits: EDITS_PARAMETER,
        },
        required: ["path", "sha8", "edits"],
      },
    },
    execute: async (args, callId) => {
      if (typeof args.path !== "string" || typeof args.sha8 !== "string" || !/^[\da-f]{8}$/i.test(args.sha8) ||
          !Array.isArray(args.edits) || args.edits.length === 0 || args.edits.some((edit) =>
            typeof edit !== "object" || edit === null || Array.isArray(edit) ||
            !Number.isInteger(edit.from) || !Number.isInteger(edit.to) || typeof edit.replacement !== "string")) {
        return invalid("Provide a path, an 8-character sha8, and one or more edits with integer from/to lines and replacement text.");
      }
      const edits = args.edits as LineEdit[];
      const root = resolve(input.root);
      const normalizedInputPath = args.path.replace(/\\/g, "/");
      const target = resolve(root, normalizedInputPath);
      const relativeTarget = relative(root, target);
      const insideRoot = relativeTarget !== "" && relativeTarget !== ".." &&
        !relativeTarget.startsWith(`..${sep}`) && !isAbsolute(relativeTarget);
      const displayPath = insideRoot ? relativeTarget.replace(/\\/g, "/") : target;
      let realRoot = root;
      try { realRoot = realpathSync(root); } catch { /* The workspace root is not on disk yet. */ }
      const realTarget = realTargetOf(target);
      const outside = !insideRoot || (realTarget !== null && !pathInside(realRoot, realTarget));
      const approvalPath = outside && realTarget ? realTarget : displayPath;
      const editedSpan = () => {
        const min = Math.min(...edits.map(({ from }) => from));
        const max = Math.max(...edits.map(({ to, from }) => to < from ? from : to));
        return { min, max };
      };
      let bytes: Buffer;
      try { bytes = await readFile(target); }
      catch (error) {
        if ((error as NodeJS.ErrnoException).code === "ENOENT") return invalid(`File ${args.path} does not exist.`);
        throw error;
      }
      const oldSha256 = contentSha256(bytes);
      const oldSha8 = oldSha256.slice(0, 8);
      const content = bytes.toString("utf8");
      const newline = content.includes("\r\n") ? "\r\n" : "\n";
      const lines = lineCount(content);
      if (!oldSha256.startsWith(args.sha8.toLowerCase())) {
        const { min, max } = editedSpan();
        return invalid(staleMessage(args.path, outside ? null : oldSha8, min, max));
      }

      for (const edit of edits) {
        const insertion = edit.to === edit.from - 1;
        if (edit.from < 1 || edit.to < 0 || (insertion ? edit.from > lines.length + 1 : edit.to < edit.from || edit.to > lines.length)) {
          return invalid(`Edit range ${edit.from}-${edit.to} is outside the ${lines.length} lines of ${args.path}.`);
        }
      }
      const ordered = [...edits].sort((a, b) => a.from - b.from || a.to - b.to);
      for (let i = 0; i < ordered.length; i++) {
        const current = ordered[i]!;
        for (const next of ordered.slice(i + 1)) {
          const currentInsert = current.to === current.from - 1;
          const nextInsert = next.to === next.from - 1;
          const conflict = currentInsert && nextInsert
            ? current.from === next.from
            : currentInsert
              ? current.from >= next.from && current.from <= next.to
              : nextInsert
                ? next.from >= current.from && next.from <= current.to
                : next.from <= current.to;
          if (conflict) return invalid("Edits overlap or insert at the same line; submit non-overlapping ranges.");
        }
      }
      for (const edit of edits) {
        const insertion = edit.to === edit.from - 1;
        const wasSeen = insertion
          ? (edit.from > 1 && input.seen(displayPath, edit.from - 1, edit.from - 1, oldSha256)) || input.seen(displayPath, edit.from, edit.from, oldSha256)
          : input.seen(displayPath, edit.from, edit.to, oldSha256);
        if (!wasSeen) {
          const min = Math.min(...edits.map(({ from }) => from));
          const max = Math.max(...edits.map(({ from, to }) => to < from ? from : to));
          return invalid(`Read lines ${min}-${max} of ${displayPath} before editing them.`);
        }
      }

      input.signal.throwIfAborted();
      const approved = await input.ask({
        call_id: callId ?? crypto.randomUUID(), name: "edit_lines",
        arguments: { path: approvalPath, sha8: args.sha8, edits: args.edits }, policy_source: "harness_stage_edit",
      });
      if (!approved) return { ok: false, errorCode: "approval_rejected", output: `Not edited: ${approvalPath} was denied by the owner.` };
      input.signal.throwIfAborted();
      let fresh: Buffer;
      try { fresh = await readFile(target); }
      catch (error) {
        if ((error as NodeJS.ErrnoException).code === "ENOENT") return invalid(`File ${args.path} does not exist.`);
        throw error;
      }
      if (contentSha256(fresh) !== oldSha256) {
        const { min, max } = editedSpan();
        const freshSha8 = outside ? null : contentSha256(fresh).slice(0, 8);
        return invalid(staleMessage(args.path, freshSha8, min, max));
      }

      const applied = [...edits].sort((a, b) => b.from - a.from || b.to - a.to);
      for (const edit of applied) {
        const replacement = edit.replacement === "" ? [] : edit.replacement.split(/\r?\n/);
        lines.splice(edit.from - 1, edit.to < edit.from ? 0 : edit.to - edit.from + 1, ...replacement);
      }
      const updated = lines.join(newline);
      await writeFile(target, updated, "utf8");
      const newSha256 = contentSha256(updated);
      const ascending = edits.map((edit, index) => ({ edit, index }))
        .sort((a, b) => a.edit.from - b.edit.from || a.edit.to - b.edit.to);
      let shift = 0;
      const shown: Array<{ from: number; to: number }> = Array(edits.length);
      for (const { edit, index } of ascending) {
        const oldCount = edit.to < edit.from ? 0 : edit.to - edit.from + 1;
        const newCount = edit.replacement === "" ? 0 : edit.replacement.split(/\r?\n/).length;
        const newFrom = edit.from + shift;
        const newTo = Math.max(newFrom, newFrom + newCount - 1);
        shown[index] = { from: Math.max(1, newFrom - 2), to: Math.min(lines.length, newTo + 2) };
        shift += newCount - oldCount;
      }
      input.onEdited({ path: displayPath, oldSha256, newSha256,
        edits: edits.map(({ from, to, replacement }) => ({ from, to, newLineCount: replacement === "" ? 0 : replacement.split(/\r?\n/).length })), shown });
      const windows = shown.map(({ from, to }) => lines.slice(from - 1, to).map((line, index) => `${(from + index).toString().padStart(6)} | ${line}`).join("\n"));
      return { ok: true, changed: updated !== content, path: displayPath,
        output: [`Edited ${displayPath} · ${edits.length} edits · ${lines.length} lines · sha8 ${newSha256.slice(0, 8)}`, ...windows].join("\n") };
    },
  };
}
