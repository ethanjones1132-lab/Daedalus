import path from "node:path";
import { readFileSync, realpathSync, statSync } from "node:fs";
import { codeModeEnabled, type JarvisConfig } from "../config";
import { readFilePageMetadata, registerFilesystemBundle } from "../filesystem-bundle";
import { contentSha256 } from "../orchestration/content-fingerprint";
import type { ContentFingerprint } from "../orchestration/content-fingerprint";
import { createToolRuntime, makeExecutionContext, toolResultModelText, type ExecutionContext } from "../tool-runtime";
import type { HarnessMakerInput, HarnessSensorBatch } from "./controller";
import { MAKER_TOOL_OUTPUT_MAX_CHARS, type HarnessMakerFileReadRange, type HarnessMakerReadRange, type HarnessMakerTool } from "./inkling-maker";
import { renderSensorEvidence } from "./selector-handoff";
import { resumeWorkWrite } from "./selector-checkpoints";
import type { HelperLibrary } from "../code-mode/helper-types";
import { createRunCodeTool } from "../code-mode/run-code";
import { CODE_MODE_TOOLS, isCodeModePolicyRefusal } from "../code-mode/ws-api";

const PROJECT_TOOLS = new Set(["read_file", "list_directory", "glob", "grep", "edit_file", "write_file"]);
/** Everything that can change the workspace through the scoped filesystem tools. */
const MUTATING_PROJECT_TOOLS = new Set(["edit_file", "write_file", "multi_edit"]);
/** A chat maker reads mid-work check evidence as text, not as a raw batch. */
const MID_WORK_SENSOR_OUTPUT_MAX_CHARS = 2_500;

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
  /** Per-run selector override; absent harness-page runs use config/env. */
  codeMode?: boolean;
  helperLibrary?: (workspace: string) => HelperLibrary;
  /** The owning loop's live deadline, including any approval pause. */
  wallDeadlineAt?: () => number;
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
  /** Chat turns that check during the work get run_sensors and located evidence. */
  midWorkChecks?: boolean;
  /** Phase 0 quick fixes, including paged reads that cover a whole file. */
  quickFixes?: boolean;
  /** Journal hook. The filesystem handler calls it when a write settles. */
  onWriteIntent?: ExecutionContext["onWriteIntent"];
  onWriteSettled?: ExecutionContext["onWriteSettled"];
  /** Durable work identity for pre-approval duplicate-write suppression. */
  resumeWork?: { workId: string; dbPath?: string };
  onResumeWriteConflict?: (path: string) => void;
  /** One scoped read of several related files. Independent of the stable-cache flag. */
  readBundle?: boolean;
  /** Stage-specific tools, offered after the maker's standard tools. */
  extraTools?: HarnessMakerTool[];
  /** Use the stage-specific filesystem policy and guarded whole-file writes. */
  stageTools?: boolean;
}

/** Compose the maker's tool list. DD-181 can add its code-mode tool here. */
export function createHarnessMakerTools(input: HarnessMakerToolOptions): HarnessMakerTool[] {
  const { config, projectRoot, signal } = input;
  const readOnly = input.read_only === true;
  const codeMode = input.codeMode ?? codeModeEnabled(config);
  const chatApproval = input.chat_authority === true || input.requestApproval !== undefined;
  if (!config.tools.enabled) return input.extraTools ?? [];
  const baseAllowed = readOnly ? READ_ONLY_PROJECT_TOOLS
    : input.chat_authority ? new Set([...PROJECT_TOOLS, "multi_edit"]) : PROJECT_TOOLS;
  const allowed = input.stageTools === true
    ? new Set([...baseAllowed].filter((name) => name !== "edit_file" && name !== "multi_edit"))
    : baseAllowed;
  const runtime = createToolRuntime();
  registerFilesystemBundle(runtime, {
    ...(input.quickFixes === true ? { pagedReadUnlock: true } : {}),
    ...(input.stageTools === true ? { writeOverwriteGuard: true } : {}),
  });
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
  });
  const tools = runtime.listTools().filter(({ function: { name } }) => allowed.has(name))
    .map(({ function: definition, capability }): HarnessMakerTool => ({
      definition,
      capability,
      execute: async (args, callId) => {
        if (readOnly && MUTATING_PROJECT_TOOLS.has(definition.name)) {
          return { ok: false, output: `${definition.name} is not available to a read-only harness round.`, policyRefusal: true };
        }
        const reportedPath = workspaceRelative(projectRoot, args.path);
        if (MUTATING_PROJECT_TOOLS.has(definition.name) && isScratchProbePath(args)) {
          return {
            ok: false,
            output: "Scratch probe files are not part of the project. Verify with run_sensors, then finish.",
            policyRefusal: true,
          };
        }
        if (definition.name === "write_file" && input.resumeWork && typeof args.content === "string") {
          const relative = strictWorkspaceRelative(projectRoot, args.path);
          if (relative) {
            let resumed: ReturnType<typeof resumeWorkWrite> | undefined;
            try {
              resumed = resumeWorkWrite({
                workId: input.resumeWork.workId,
                path: relative,
                sha256: contentSha256(args.content),
                ...(input.resumeWork.dbPath ? { dbPath: input.resumeWork.dbPath } : {}),
              });
            } catch {
              // A checkpoint read failure falls through to normal approval and execution.
            }
            if (resumed?.reason === "different_work") input.onResumeWriteConflict?.(relative);
            if (resumed?.reason === "already_applied" && await workspaceFileHasHash(projectRoot, relative, contentSha256(args.content))) {
              return { ok: true, output: "already applied", path: relative, changed: false };
            }
          }
        }
        const previousEffects = ctx.write_effects?.length ?? 0;
        const id = callId ?? crypto.randomUUID();
        const read = definition.name === "read_file" ? await readMakerFile(runtime, ctx, args, id) : undefined;
        const result = read?.result ?? await runtime.execute({ id, name: definition.name, arguments: args }, ctx);
        const output = read?.output ?? toolResultModelText(result);
        if (read?.wholeFile && output.length <= MAKER_TOOL_OUTPUT_MAX_CHARS) {
          input.onFileEvidence?.("read", read.wholeFile);
        }
        const writeEffects = ctx.write_effects?.slice(previousEffects) ?? [];
        for (const effect of writeEffects) {
          if (effect.changed) {
            const written = path.relative(projectRoot, effect.path).replace(/\\/g, "/");
            input.onMutation?.(written);
            input.onFileEvidence?.("write", effect.after);
          }
        }
        return {
          ok: !result.is_error,
          output,
          ...(result.error_code ? { errorCode: result.error_code } : {}),
          ...(reportedPath ? { path: reportedPath } : {}),
          ...(MUTATING_PROJECT_TOOLS.has(definition.name) ? { changed: writeEffects.some((effect) => effect.changed) } : {}),
          ...(read?.range ? { range: read.range } : {}),
        };
      },
    }));

  if (input.readBundle) tools.push(readBundleTool(runtime, ctx, input));

  // Sensor runs are not a workspace-mutating tool, but a read-only planning
  // round has no use for them: the engine runs the manifest's sensors after the
  // round anyway, so the planner's surface stays reads only. A chat maker with
  // mid-work checks needs the tool before the boundary pass instead.
  if (!readOnly && (!input.chat_authority || input.midWorkChecks)) {
    tools.push({
      definition: {
        name: "run_sensors", description: "Run this Harness's configured sensor checks and return their real results.",
        parameters: { type: "object", properties: {}, required: [] },
      },
      execute: async () => {
        const batch = await input.runSensors();
        if (!input.midWorkChecks) {
          // A nonzero counter is useful evidence and does not mean dispatch failed.
          return { ok: batch.sensors.every(({ status }) => status !== "failed" && status !== "unapproved"),
            output: JSON.stringify(batch) };
        }
        // A chat maker reads located failures, not a raw batch. Sensors that
        // never ran are reported as evidence; neither failure nor non-approval
        // is a dispatch failure, so the maker can keep working from the result.
        const ran = batch.sensors.filter(({ status }) => status !== "unapproved" && status !== "not_applicable");
        const output = [
          renderSensorEvidence({ ...batch, sensors: ran }, true, { located: { root: projectRoot } }),
          ...batch.sensors
            .filter(({ status }) => status === "unapproved" || status === "not_applicable")
            .map(({ sensor_id, status }) => `${sensor_id}: ${status === "unapproved" ? "not approved" : "not applicable"}`),
        ].filter(Boolean).join("\n").slice(0, MID_WORK_SENSOR_OUTPUT_MAX_CHARS);
        return { ok: true, output };
      },
    });
  }

  if (codeMode) {
    const wrappedByName = new Map(tools.map((tool) => [tool.definition.name, tool]));
    const available = new Set(CODE_MODE_TOOLS.filter((name) => wrappedByName.has(name)));
    let mutationAttempted = false;
    let mutationChanged = false;
    let mutationPath: string | undefined;
    let mutationErrorCode: string | undefined;
    let nestedReadRanges: HarnessMakerFileReadRange[] = [];
    const runCode = createRunCodeTool({
      available,
      helpers: readOnly ? undefined : input.helperLibrary?.(projectRoot),
      wallDeadlineAt: input.wallDeadlineAt,
      invoke: async (name, args) => {
        const wrapped = wrappedByName.get(name);
        if (!wrapped) return { ok: false, output: `${name} is not available to this maker.` };
        const result = await wrapped.execute(args);
        if (result.ok && name === "read_file" && result.path && result.range) {
          nestedReadRanges.push({ path: result.path, ...result.range });
        } else if (result.ok && name === "read_bundle" && result.ranges) {
          nestedReadRanges.push(...result.ranges);
        }
        if (MUTATING_PROJECT_TOOLS.has(name) || name === "run_sensors") {
          mutationAttempted = true;
          mutationChanged ||= result.changed === true;
          if (result.path) mutationPath = result.path;
          mutationErrorCode = result.errorCode;
        }
        return {
          ok: result.ok,
          output: result.output,
          abortScript: result.policyRefusal === true || isCodeModePolicyRefusal(result.errorCode),
        };
      },
    });
    tools.push({
      definition: runCode.definition.function,
      capability: runCode.definition.capability,
      execute: async (args) => {
        mutationAttempted = false;
        mutationChanged = false;
        mutationPath = undefined;
        mutationErrorCode = undefined;
        nestedReadRanges = [];
        const result = await runCode.execute(args);
        return {
          ok: result.ok,
          output: result.output,
          ...(mutationAttempted ? { changed: mutationChanged } : {}),
          ...(mutationPath ? { path: mutationPath } : {}),
          ...(!result.ok && mutationErrorCode ? { errorCode: mutationErrorCode } : {}),
          ...(nestedReadRanges.length > 0 ? { ranges: nestedReadRanges } : {}),
        };
      },
    });
  }
  tools.push(...(input.extraTools ?? []));
  return tools;
}

function strictWorkspaceRelative(root: string, value: unknown): string | undefined {
  if (typeof value !== "string" || !value.trim()) return undefined;
  const resolvedRoot = path.resolve(root);
  const target = path.resolve(resolvedRoot, value);
  const relative = path.relative(resolvedRoot, target);
  if (!relative || relative === ".." || relative.startsWith(`..${path.sep}`) || path.isAbsolute(relative)) return undefined;
  return relative.replace(/\\/g, "/");
}

async function workspaceFileHasHash(root: string, relative: string, expectedSha256: string): Promise<boolean> {
  try {
    const canonicalRoot = realpathSync(root);
    const target = realpathSync(path.resolve(canonicalRoot, relative));
    const resolved = path.relative(canonicalRoot, target);
    if (!resolved || resolved === ".." || resolved.startsWith(`..${path.sep}`) || path.isAbsolute(resolved)) return false;
    if (!statSync(target).isFile()) return false;
    return contentSha256(readFileSync(target)) === expectedSha256;
  } catch {
    return false;
  }
}

async function readMakerFile(
  runtime: ReturnType<typeof createToolRuntime>,
  ctx: ExecutionContext,
  args: Record<string, unknown>,
  id: string,
) {
  const evidence: { wholeFile?: ContentFingerprint; fingerprint?: ContentFingerprint } = {};
  const result = await runtime.execute({ id, name: "read_file", arguments: args }, {
    ...ctx,
    onFileFingerprint: (file) => { evidence.fingerprint = file; },
    onWholeFileRead: (file) => { evidence.wholeFile = file; },
  });
  const output = toolResultModelText(result);
  if (result.is_error) return { result, output };
  const hash = evidence.fingerprint?.sha256;
  return { result, output, wholeFile: evidence.wholeFile, range: hash ? readRange(output, hash) : undefined };
}

function readRange(output: string, sha256: string): HarnessMakerReadRange | undefined {
  const metadata = readFilePageMetadata(output);
  if (!metadata || metadata.sha8 !== sha256.slice(0, 8)) return undefined;
  return { from: metadata.from, to: metadata.to, sha256 };
}

const BUNDLE_FILE_LIMIT = 6;
const BUNDLE_OMISSION_PREFIX = "\nOmitted from the bundle: ";

function readBundleTool(
  runtime: ReturnType<typeof createToolRuntime>,
  ctx: ExecutionContext,
  input: HarnessMakerToolOptions,
): HarnessMakerTool {
  return {
    capability: { class: "read", evidence: "content", read_only_profile: true },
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
      const ranges: HarnessMakerFileReadRange[] = [];
      let used = 0;
      const omitted: string[] = [];
      let anyOk = false;
      for (const entry of requested) {
        const record = entry !== null && typeof entry === "object" ? entry as Record<string, unknown> : {};
        const filePath = typeof record.path === "string" ? record.path : "";
        const read = await readMakerFile(runtime, ctx, {
          path: filePath,
          ...(typeof record.offset === "number" ? { offset: record.offset } : {}),
          ...(typeof record.limit === "number" ? { limit: record.limit } : {}),
        }, crypto.randomUUID());
        const section = `FILE ${filePath || "(missing path)"}\n${read.output}`;
        const sectionCost = section.length + (sections.length === 0 ? 0 : 1);
        if (used + sectionCost > MAKER_TOOL_OUTPUT_MAX_CHARS - BUNDLE_OMISSION_PREFIX.length - 4) {
          omitted.push(filePath || "(missing path)");
          continue;
        }
        sections.push(section);
        used += sectionCost;
        if (read.result.is_error) continue;
        anyOk = true;
        if (read.wholeFile) input.onFileEvidence?.("read", read.wholeFile);
        const relativePath = workspaceRelative(input.projectRoot, filePath);
        if (relativePath && read.range) ranges.push({ path: relativePath, ...read.range });
      }
      const remaining = MAKER_TOOL_OUTPUT_MAX_CHARS - used - BUNDLE_OMISSION_PREFIX.length;
      const names = omitted.join(", ");
      const notice = omitted.length === 0 ? "" : BUNDLE_OMISSION_PREFIX +
        (names.length < remaining ? `${names}.` : `${names.slice(0, remaining - 3)}...`);
      return { ok: anyOk, output: sections.join("\n") + notice, ...(ranges.length > 0 ? { ranges } : {}) };
    },
  };
}
