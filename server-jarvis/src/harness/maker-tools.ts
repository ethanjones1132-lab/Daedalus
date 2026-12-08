import path from "node:path";
import type { JarvisConfig } from "../config";
import { registerFilesystemBundle } from "../filesystem-bundle";
import type { ContentFingerprint } from "../orchestration/content-fingerprint";
import { createToolRuntime, makeExecutionContext, toolResultModelText, type ExecutionContext } from "../tool-runtime";
import type { HarnessMakerInput, HarnessSensorBatch } from "./controller";
import { MAKER_TOOL_OUTPUT_MAX_CHARS, type HarnessMakerReadRange, type HarnessMakerTool } from "./inkling-maker";

const PROJECT_TOOLS = new Set(["read_file", "list_directory", "glob", "grep", "edit_file", "write_file"]);
/** Everything that can change the workspace through the scoped filesystem tools. */
const MUTATING_PROJECT_TOOLS = new Set(["edit_file", "write_file", "multi_edit"]);

/** Probe files the maker writes when it has no way to run a one-off script. */
export function isScratchProbePath(args: Record<string, unknown>): boolean {
  const raw = typeof args.path === "string" ? args.path : "";
  const slash = raw.replace(/\\/g, "/");
  const base = slash.split("/").pop() ?? "";
  return /^_(?:check|verify|probe|tmp)\b/i.test(base) || /(?:^|\/)tmp\//i.test(slash);
}
const READ_ONLY_PROJECT_TOOLS = new Set([...PROJECT_TOOLS].filter((name) => !MUTATING_PROJECT_TOOLS.has(name)));

function workspaceRelative(root: string, value: unknown): string | undefined {
  if (typeof value !== "string" || !value.trim()) return undefined;
  const normalized = path.resolve(root, value);
  const relative = path.relative(root, normalized).replace(/\\/g, "/");
  if (!relative || relative.startsWith("..") || path.isAbsolute(relative)) return path.basename(normalized).slice(0, 200);
  return relative.slice(0, 200);
}

export interface HarnessMakerToolOptions {
  config: JarvisConfig;
  projectRoot: string;
  signal: AbortSignal;
  runSensors: () => Promise<HarnessSensorBatch>;
  /**
   * Read-only workspace authority, declared by the attached harness module.
   * The composer removes every mutating tool before a model can select one,
   * and the dispatch wrapper refuses one even if it is reached.
   */
  read_only?: boolean;
  /**
   * Harness-page runs are pre-authorized. A chat turn that can prompt passes
   * its approval hook and uses the chat policy instead.
   */
  requestApproval?: ExecutionContext["requestApproval"];
  /** Successful write_file and edit_file paths, workspace-relative when possible. */
  onMutation?: (path: string) => void;
  chat_authority?: boolean;
  onFileEvidence?: HarnessMakerInput["onFileEvidence"];
  /** Journal hook. The filesystem handler calls it when a write settles. */
  onWriteIntent?: ExecutionContext["onWriteIntent"];
  onWriteSettled?: ExecutionContext["onWriteSettled"];
  /** One scoped read of several related files. Independent of the stable-cache flag. */
  readBundle?: boolean;
}

/** Compose the maker's tool list. DD-181 can add its code-mode tool here. */
export function createHarnessMakerTools(input: HarnessMakerToolOptions): HarnessMakerTool[] {
  const { config, projectRoot, signal } = input;
  const readOnly = input.read_only === true;
  const chatApproval = input.chat_authority === true || input.requestApproval !== undefined;
  if (!config.tools.enabled) return [];
  const allowed = readOnly ? READ_ONLY_PROJECT_TOOLS
    : input.chat_authority ? new Set([...PROJECT_TOOLS, "multi_edit"]) : PROJECT_TOOLS;
  const runtime = createToolRuntime();
  registerFilesystemBundle(runtime);
  let wholeFileRead: ContentFingerprint | undefined;
  const getWholeFileRead = (): ContentFingerprint | undefined => wholeFileRead;
  const ctx = makeExecutionContext(chatApproval ? "chat" : "agent", {
    ...config, jarvis_path: projectRoot,
    tools: { ...config.tools, sandbox_mode: "strict", allowed_roots: [] },
  }, {
    workspace_path: projectRoot, signal,
    // The explicitly started Harness already authorizes its maker to edit its
    // project, as with the existing delegate. A chat turn that can prompt uses
    // that hook instead. Only these scoped filesystem tools are exposed.
    skip_approval_gate: !chatApproval,
    atomicMultiEdit: input.chat_authority === true,
    ...(input.requestApproval ? { requestApproval: input.requestApproval } : {}),
    ...(input.onWriteIntent ? { onWriteIntent: input.onWriteIntent } : {}),
    ...(input.onWriteSettled ? { onWriteSettled: input.onWriteSettled } : {}),
    ...(input.onFileEvidence ? { onWholeFileRead: (file) => { wholeFileRead = file; } } : {}),
  });
  const tools = runtime.listTools().filter(({ function: { name } }) => allowed.has(name))
    .map(({ function: definition }): HarnessMakerTool => ({
      definition,
      execute: async (args, callId) => {
        if (readOnly && MUTATING_PROJECT_TOOLS.has(definition.name)) {
          return { ok: false, output: `${definition.name} is not available to a read-only harness round.` };
        }
        const reportedPath = workspaceRelative(projectRoot, args.path);
        if (MUTATING_PROJECT_TOOLS.has(definition.name) && isScratchProbePath(args)) {
          return {
            ok: false,
            output: "Scratch probe files are not part of the project. Verify with run_sensors, then finish.",
          };
        }
        const previousEffects = ctx.write_effects?.length ?? 0;
        wholeFileRead = undefined;
        const result = await runtime.execute({ id: callId ?? crypto.randomUUID(), name: definition.name, arguments: args }, ctx);
        const output = toolResultModelText(result);
        const readProof = getWholeFileRead();
        if (!result.is_error && wholeFileRead && output.length <= MAKER_TOOL_OUTPUT_MAX_CHARS) {
          input.onFileEvidence?.("read", wholeFileRead);
        }
        const writeEffects = ctx.write_effects?.slice(previousEffects) ?? [];
        for (const effect of writeEffects) {
          if (effect.changed) {
            input.onMutation?.(path.relative(projectRoot, effect.path).replace(/\\/g, "/"));
            input.onFileEvidence?.("write", effect.after);
          }
        }
        return {
          ok: !result.is_error,
          output,
          ...(result.error_code ? { errorCode: result.error_code } : {}),
          ...(reportedPath ? { path: reportedPath } : {}),
          ...(MUTATING_PROJECT_TOOLS.has(definition.name) ? { changed: writeEffects.some((effect) => effect.changed) } : {}),
          ...(definition.name === "read_file" && !result.is_error && readProof?.sha256
            ? { range: readRange(args, output, readProof.sha256) }
            : {}),
        };
      },
    }));

  if (input.readBundle) tools.push(readBundleTool(runtime, ctx, () => wholeFileRead, (file) => { wholeFileRead = file; }, input));

  // Sensor runs are not a workspace-mutating tool, but a read-only planning
  // round has no use for them: the engine runs the manifest's sensors after the
  // round anyway, so the planner's surface stays reads only.
  if (!readOnly && !input.chat_authority) {
    tools.push({
      definition: {
        name: "run_sensors", description: "Run this Harness's configured sensor checks and return their real results.",
        parameters: { type: "object", properties: {}, required: [] },
      },
      execute: async () => {
        const batch = await input.runSensors();
        // A nonzero counter is useful evidence and does not mean dispatch failed.
        return { ok: batch.sensors.every(({ status }) => status !== "failed" && status !== "unapproved"),
          output: JSON.stringify(batch) };
      },
    });
  }
  return tools;
}

function readRange(args: Record<string, unknown>, output: string, sha256: string): HarnessMakerReadRange | undefined {
  const lines = [...output.matchAll(/^\s*(\d+)\s+\|/gm)];
  if (lines.length === 0) return undefined;
  const requestedOffset = typeof args.offset === "number" && Number.isFinite(args.offset) && args.offset > 0
    ? Math.floor(args.offset)
    : 1;
  const from = Number(lines[0]?.[1]) || requestedOffset;
  return { from, to: from + lines.length - 1, sha256 };
}

const BUNDLE_FILE_LIMIT = 6;

function readBundleTool(
  runtime: ReturnType<typeof createToolRuntime>,
  ctx: ExecutionContext,
  wholeFile: () => ContentFingerprint | undefined,
  resetWholeFile: (file: ContentFingerprint | undefined) => void,
  input: HarnessMakerToolOptions,
): HarnessMakerTool {
  return {
    definition: {
      name: "read_bundle",
      description: "Read up to six related files. A whole-file proof is recorded only when that file's complete text fits in the result.",
      parameters: {
        type: "object",
        properties: {
          files: {
            type: "array",
            description: "One to six entries. Each entry is an object with path and optional offset and limit.",
            items: { type: "object", description: "path plus optional offset and limit" },
          },
        },
        required: ["files"],
      },
    },
    execute: async (args) => {
      const requested = Array.isArray(args.files) ? args.files : [];
      if (requested.length === 0 || requested.length > BUNDLE_FILE_LIMIT) {
        return { ok: false, output: `read_bundle accepts 1 to ${BUNDLE_FILE_LIMIT} files.` };
      }
      const sections: string[] = [];
      let used = 0;
      const omitted: string[] = [];
      let anyOk = false;
      for (const entry of requested) {
        const record = entry !== null && typeof entry === "object" ? entry as Record<string, unknown> : {};
        const filePath = typeof record.path === "string" ? record.path : "";
        resetWholeFile(undefined);
        const result = await runtime.execute({
          id: crypto.randomUUID(),
          name: "read_file",
          arguments: {
            path: filePath,
            ...(typeof record.offset === "number" ? { offset: record.offset } : {}),
            ...(typeof record.limit === "number" ? { limit: record.limit } : {}),
          },
        }, ctx);
        const body = toolResultModelText(result);
        const section = `FILE ${filePath || "(missing path)"}\n${body}`;
        if (used + section.length > MAKER_TOOL_OUTPUT_MAX_CHARS) {
          omitted.push(filePath || "(missing path)");
          continue;
        }
        sections.push(section);
        used += section.length;
        if (!result.is_error) anyOk = true;
        const proof = wholeFile();
        if (!result.is_error && proof) input.onFileEvidence?.("read", proof);
      }
      const notice = omitted.length > 0 ? `\nOmitted from the bundle: ${omitted.join(", ")}.` : "";
      return { ok: anyOk, output: `${sections.join("\n")}${notice}` };
    },
  };
}
