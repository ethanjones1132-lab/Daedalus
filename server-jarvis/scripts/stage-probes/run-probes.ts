/**
 * Stage probe runner. One clean temp workspace per probe/repeat, one work
 * session through the real chat selector, then an independent check of the
 * probe's target. Results are written only under --out.
 *
 *   bun scripts/stage-probes/run-probes.ts --dir scripts/stage-probes/step0 \
 *     --arm candidate --repeats 3 --out <scratch> [--min-free-ram-gb 4] [--fake-model]
 */
import { execFile } from "node:child_process";
import {
  copyFile, cp, lstat, mkdir, mkdtemp, readFile, readdir, writeFile,
} from "node:fs/promises";
import { freemem } from "node:os";
import path from "node:path";
import { loadConfig } from "../../src/config";
import { getHarnessCommand } from "../../src/harness/commands";
import { runChatHarnessSelector, choiceUrl } from "../../src/harness/chat-selector";
import type { HarnessSensorBatch } from "../../src/harness/controller";
import { createHarnessExecution } from "../../src/harness/execution";
import type { HarnessMakerActivityEvent } from "../../src/harness/inkling-maker";
import { manifestHash, validateManifest, type HarnessManifest } from "../../src/harness/manifest";
import { runSensors, type SensorSpawn, type SensorSpawnResult } from "../../src/harness/sensors";
import { requestSegmentReview } from "../../src/harness/segment-review";
import { saveLedger as saveLedgerRecord } from "../../src/harness/selector-checkpoints";
import { createLedger, type WorkLedger } from "../../src/harness/work-ledger";
import { removeOwnedTree, runAcceptance } from "../../src/harness/stages/accept";
import { detectContractCommands } from "../../src/harness/stages/commands";
import { runExperiment } from "../../src/harness/stages/experiment";
import { grantRequest } from "../../src/harness/stages/grant";
import { isSecretLikeBasename } from "../../src/harness/stages/vetting";
import { segmentNewlyPassing } from "../../src/harness/stages/decide";
import { workspaceContentHash } from "../../src/harness/stages/workspace-hash";
import { HarnessStore } from "../../src/harness/store";
import { runWorkSession, type WorkSessionResult } from "../../src/harness/work-session";
import type {
  AcceptExample,
  ContractCommand,
  Criterion,
  RecordDraft,
  StageMove,
} from "../../src/harness/stages/types";
import { assertMakerStateCard, makerRequestMessages } from "./maker-state-card-check";
import { completeSeedLedger, deliveredReport, loadProbes, stageDecisionCause, probeApprovesCheck, workspaceDelta, type ProbeArm, type ProbeRun, type ProbeSpec } from "./probe-spec";

interface Options {
  dir: string;
  arm: ProbeArm;
  repeats: number;
  out: string;
  minFreeRamGb: number;
  fakeModel: boolean;
  keepWorkspace: boolean;
}

const MUTATING_TOOLS = new Set(["write_file", "edit_file", "multi_edit", "edit_lines"]);
const FAILING_CHECK = /^.+ · (?:fail|failed|nonzero|unapproved)(?: ·|$)/i;

function usage(message?: string): never {
  if (message) console.error(message);
  console.error("Usage: run-probes.ts --dir <probe dir> --arm baseline|candidate|stage|stage-quality|stage-front|stage-front-ex --repeats <n> --out <results dir> [--min-free-ram-gb <gb>] [--fake-model] [--keep-workspace]");
  process.exit(1);
}

function parseArgs(argv: string[]): Options {
  const options: Partial<Options> = { repeats: 3, minFreeRamGb: 4, fakeModel: false, keepWorkspace: false };
  for (let index = 0; index < argv.length; index += 1) {
    const flag = argv[index]!;
    if (flag === "--fake-model") {
      options.fakeModel = true;
      continue;
    }
    if (flag === "--keep-workspace") {
      options.keepWorkspace = true;
      continue;
    }
    const value = argv[++index];
    if (!value || value.startsWith("--")) usage(`Missing value for ${flag}`);
    if (flag === "--dir") options.dir = value;
    else if (flag === "--arm") options.arm = value as ProbeArm;
    else if (flag === "--repeats") options.repeats = Number(value);
    else if (flag === "--out") options.out = value;
    else if (flag === "--min-free-ram-gb") options.minFreeRamGb = Number(value);
    else usage(`Unknown flag ${flag}`);
  }
  if (!options.dir || !options.out) usage("--dir and --out are required");
  if (!options.arm || !["baseline", "candidate", "stage", "stage-quality", "stage-front", "stage-front-ex"].includes(options.arm)) usage("--arm must be baseline, candidate, stage, stage-quality, stage-front, or stage-front-ex");
  if (!Number.isInteger(options.repeats) || options.repeats < 1) usage("--repeats must be a positive integer");
  if (!Number.isFinite(options.minFreeRamGb) || options.minFreeRamGb < 0) usage("--min-free-ram-gb must be a non-negative number");
  return options as Options;
}

/** Refuse to start a run on a machine that cannot hold the loaded model. */
export function checkFreeRam(floorGb: number): void {
  const freeGb = freemem() / (1024 ** 3);
  if (freeGb < floorGb) {
    console.error(`Refusing to start: free RAM ${freeGb.toFixed(2)} GB is below the ${floorGb} GB floor.`);
    process.exit(2);
  }
}

/**
 * Remove a runner-created temp tree by reusing the acceptance runner's
 * exported no-follow walker (`removeOwnedTree`, Task 6): it `lstat`s
 * every entry as it descends, unlinks links themselves (with the
 * Windows junction `rmdir` fallback a plain async `unlink` lacks), and
 * recurses only into real directories. bun:sqlite can hold a file
 * handle a beat longer on Windows, so the walk retries on EBUSY.
 */
export async function removeTree(root: string): Promise<void> {
  for (let attempt = 0; attempt < 10; attempt += 1) {
    try {
      removeOwnedTree(root);
      return;
    } catch (error) {
      if ((error as NodeJS.ErrnoException).code !== "EBUSY") throw error;
      await new Promise((resolve) => setTimeout(resolve, 100));
    }
  }
}

const SKIPPED_COPY_DIRS = new Set([".git"]);

/**
 * Copy a workspace tree, applying R3 before anything is copied. The
 * root itself is checked first: it must be a regular directory — a
 * symbolic link or junction root (or a plain file) is refused outright,
 * never walked, so a linked `workspace/` cannot copy an out-of-scope
 * tree. A genuinely missing root instead yields an empty destination,
 * matching the probe runners' empty-workspace convention. Below the
 * root, every segment is checked with the shared secret-like-basename
 * rule and skipped when it matches, symbolic links (and other special
 * files) are never followed or copied, and `.git` directories are
 * skipped.
 */
export async function copyWorkspaceTree(sourceRoot: string, destRoot: string): Promise<void> {
  const walk = async (srcDir: string, dstDir: string): Promise<void> => {
    let entries;
    try {
      entries = await readdir(srcDir, { withFileTypes: true });
    } catch (error) {
      if ((error as NodeJS.ErrnoException).code === "ENOENT") return;
      throw error;
    }
    for (const entry of entries.sort((a, b) => a.name.localeCompare(b.name))) {
      if (isSecretLikeBasename(entry.name)) continue;
      const source = path.join(srcDir, entry.name);
      const info = await lstat(source);
      if (info.isSymbolicLink()) continue;
      const dest = path.join(dstDir, entry.name);
      if (info.isDirectory()) {
        if (SKIPPED_COPY_DIRS.has(entry.name)) continue;
        await mkdir(dest, { recursive: true });
        await walk(source, dest);
      } else if (info.isFile()) {
        await copyFile(source, dest);
      }
    }
  };
  let rootInfo;
  try {
    rootInfo = await lstat(sourceRoot);
  } catch (error) {
    if ((error as NodeJS.ErrnoException).code === "ENOENT") {
      await mkdir(destRoot, { recursive: true });
      return;
    }
    throw error;
  }
  if (rootInfo.isSymbolicLink() || !rootInfo.isDirectory()) {
    throw new Error(`refusing to copy from a non-directory or linked workspace root: ${sourceRoot}`);
  }
  await mkdir(destRoot, { recursive: true });
  await walk(sourceRoot, destRoot);
}

/**
 * Copy a probe workspace into a fresh temp directory. A missing source
 * (a front probe with no workspace folder) yields an empty workspace.
 * The caller removes `tempRoot` with {@link removeTree}.
 */
export async function copyWorkspaceToTemp(source: string): Promise<{ tempRoot: string; workspace: string }> {
  const tempRoot = await mkdtemp(path.join(process.env.TEMP ?? "/tmp", "jarvis-probe-"));
  const workspace = path.join(tempRoot, "workspace");
  try {
    await copyWorkspaceTree(source, workspace);
  } catch (error) {
    await removeTree(tempRoot).catch(() => {});
    throw error;
  }
  return { tempRoot, workspace };
}

/**
 * Run the granted start checks for real (CPU commands and acceptance
 * examples only, in the copied probe workspace) and return the ids of
 * criteria green at the final content hash. This is the probe-side
 * counterpart of the selector's start-check callback, simplified to
 * what a probe run needs: `front.ts` has already filtered `commands`
 * and `examples` to the effective grant, so everything passed here is
 * authorized to run. Linking mirrors production `addRecord` exactly,
 * draft kind first: an example draft links only example criteria by
 * example id; a command draft links non-frame `command` criteria and
 * any-source `named_test` criteria by command id (a frame-source
 * `command` criterion is never greened by a command record). A check-id
 * collision across draft kinds is therefore never sufficient. A linked
 * criterion counts as green only when its draft passed *and* the
 * draft's recorded content hash still equals the hash after all
 * checks — a check that edited the workspace makes earlier evidence
 * stale. Errors, timeouts and failures are simply not green.
 */
export async function runGrantedStartChecks(input: {
  root: string;
  criteria: Criterion[];
  commands: ContractCommand[];
  examples: AcceptExample[];
  signal: AbortSignal;
  contentHash?: () => Promise<string>;
}): Promise<string[]> {
  const hashOf = input.contentHash ?? ((): Promise<string> => workspaceContentHash(input.root));
  const drafts: RecordDraft[] = [];
  for (const command of input.commands) {
    try {
      drafts.push(await runExperiment({
        root: input.root,
        command,
        signal: input.signal,
        contentHash: hashOf,
      }));
    } catch {
      // A check that cannot run is not green.
    }
  }
  if (input.examples.length > 0) {
    try {
      drafts.push(...await runAcceptance({
        root: input.root,
        examples: input.examples,
        signal: input.signal,
        contentHash: hashOf,
      }));
    } catch {
      // A check that cannot run is not green.
    }
  }
  const finalHash = await hashOf();
  const links = (draft: RecordDraft, criterion: Criterion): boolean => {
    const method = criterion.method;
    if (draft.kind === "example") {
      return method.kind === "example" && method.exampleId === draft.checkId;
    }
    if (draft.kind === "command") {
      return (method.kind === "command" && method.commandId === draft.checkId && criterion.source !== "frame")
        || (method.kind === "named_test" && method.commandId === draft.checkId);
    }
    return false;
  };
  const green = new Set<string>();
  for (const criterion of input.criteria) {
    const passed = drafts.some((draft) =>
      draft.outcome === "pass" && draft.contentHash === finalHash && links(draft, criterion));
    if (passed) green.add(criterion.id);
  }
  return [...green];
}

function relativeTo(root: string, value: unknown): string | undefined {
  if (typeof value !== "string" || !value.trim()) return undefined;
  const resolved = path.resolve(root, value);
  const relative = path.relative(root, resolved).replace(/\\/g, "/");
  if (!relative || relative.startsWith("..") || path.isAbsolute(relative)) return undefined;
  return relative;
}

function candidatePaths(root: string, args: Record<string, unknown>): string[] {
  const found = [relativeTo(root, args.path)];
  const edits = args.edits;
  if (Array.isArray(edits)) {
    for (const edit of edits) {
      if (edit && typeof edit === "object") found.push(relativeTo(root, (edit as Record<string, unknown>).path));
    }
  }
  return found.filter((value): value is string => Boolean(value));
}

const SKIPPED_WORKSPACE_DIRS = new Set([
  "node_modules", ".git", "__pycache__", ".venv", "venv", "dist", "build", "coverage",
  "target", ".pytest_cache", ".mypy_cache", ".ruff_cache", ".next",
]);

/** Read a workspace as text files keyed by forward-slash relative path. */
export async function readTextWorkspace(root: string): Promise<Map<string, string>> {
  const files = new Map<string, string>();
  const walk = async (dir: string): Promise<void> => {
    let entries;
    try {
      entries = await readdir(dir, { withFileTypes: true });
    } catch {
      return;
    }
    for (const entry of entries) {
      if (SKIPPED_WORKSPACE_DIRS.has(entry.name) || entry.name.endsWith(".tsbuildinfo")) continue;
      const full = path.join(dir, entry.name);
      if (entry.isDirectory()) {
        await walk(full);
      } else if (entry.isFile()) {
        try {
          // Binary or otherwise non-UTF-8 content is not part of the comparison.
          const text = new TextDecoder("utf-8", { fatal: true }).decode(await readFile(full));
          files.set(path.relative(root, full).replace(/\\/g, "/"), text);
        } catch {
          // Unreadable or non-text files are skipped, not a failed run.
        }
      }
    }
  };
  await walk(root);
  return files;
}

const spawnCommand: SensorSpawn = ({ executable, args, cwd, signal }) =>
  new Promise((resolve, reject) => {
    if (signal.aborted) {
      reject(new Error("sensor spawn aborted"));
      return;
    }
    let onAbort = () => {};
    const child = execFile(
      executable,
      args,
      { cwd, windowsHide: true, maxBuffer: 4 * 1024 * 1024 },
      (error, stdout, stderr) => {
        signal.removeEventListener("abort", onAbort);
        if (signal.aborted) {
          reject(new Error("sensor spawn aborted"));
          return;
        }
        const code: unknown = error?.code;
        resolve({
          stdout: stdout ?? "",
          stderr: stderr ?? "",
          exitCode: error ? (typeof code === "number" ? code : 1) : 0,
        });
      },
    );
    onAbort = () => { child.kill(); };
    signal.addEventListener("abort", onAbort, { once: true });
  });

/** The local Inkling maker never reaches the delegate or checker boundaries. */
const notUsedByLocalProbeMakers = (): never => {
  throw new Error("not used by local probe makers");
};

interface ApprovalDecision {
  name: string;
  target: string;
  decision: "approve" | "deny";
}

function targetManifest(workspace: string, checkId: string): HarnessManifest {
  const command = getHarnessCommand(checkId);
  if (!command) throw new Error(`Unknown harness command ${checkId}`);
  const manifest = {
    schema_version: 1,
    id: `probe-${checkId}`,
    project_root: workspace,
    project_kind: "generic_audit",
    purpose: "bug_fix",
    template_family: "generic_audit",
    guides: {
      rules: ["Report check results honestly."],
      brief_template: "{{task}}",
      skills: [],
      references: [],
      banned_defaults: [],
    },
    maker_agent_id: "maker",
    checker: { enabled: false, agent_id: "checker", rubric: "Sensors are the check." },
    sensors: [{
      id: checkId,
      kind: "command",
      command_id: checkId,
      args: [],
      timeout_ms: Math.min(command.default_timeout_ms, 600_000),
      zero_threshold: 0,
      failure_message: `${checkId} must pass`,
      required: true,
    }],
    loop: { max_rounds: 1, abort_on_no_progress: false },
    approval: { required_for_new_commands: false },
  } as const;
  const checked = validateManifest(manifest);
  if (!checked.ok) throw new Error(`Invalid probe check manifest: ${checked.errors.join("; ")}`);
  return checked.manifest;
}

function fakeReply(content: unknown): Response {
  return Response.json({ choices: [{ finish_reason: "stop", message: { content: JSON.stringify(content) } }] });
}

function structuredSchemaName(init: RequestInit | undefined): string | undefined {
  try {
    const body = typeof init?.body === "string" ? JSON.parse(init.body) as {
      response_format?: { json_schema?: { name?: string } };
    } : undefined;
    return body?.response_format?.json_schema?.name;
  } catch {
    return undefined;
  }
}

function isReviewRequest(init: RequestInit | undefined): boolean {
  return structuredSchemaName(init) === "segment_review";
}

/**
 * Fixed valid v2 Frame draft for `--fake-model` smoke runs. The app-built
 * suite command is allowlisted and is normally not a detected command, so
 * validation accepts it and the front stages ask for the grant addendum.
 * A short quote from the request is kept as one judged criterion.
 */
export function fakeStageFrameDraft(request = ""): unknown {
  const from = request.split(/\s+/).filter(Boolean).slice(0, 3).join(" ");
  return {
    entry: { runtime: "none", path: "" },
    suite: "bun_test",
    plannedFiles: [],
    cliExamples: [],
    callExamples: [],
    namedTests: [],
    judged: from ? [{ from, question: "Does the requested behaviour work as described?" }] : [],
    constraints: [],
    extras: [],
  };
}

/** Fixed valid v2 Plan draft for `--fake-model` smoke runs. */
export function fakeStagePlanDraft(closes: string[] = ["C-suite"]): unknown {
  return {
    steps: [{
      intent: "Run the probe check",
      files: ["README.md"],
      closes,
    }],
  };
}

async function runOne(input: {
  spec: ProbeSpec;
  probeDir: string;
  arm: ProbeArm;
  repeat: number;
  options: Options;
  config: ReturnType<typeof loadConfig>;
}): Promise<ProbeRun & { approvalDecisions: ApprovalDecision[]; error?: string }> {
  const { spec, probeDir, arm, repeat, options, config } = input;
  const quickFixes = arm !== "baseline";
  const stageEngine = arm === "stage" || arm === "stage-quality" || arm === "stage-front" || arm === "stage-front-ex";
  const frontStages = arm === "stage-front" || arm === "stage-front-ex";
  // Decisions 1–2 (Task 15): stage-front-ex additionally turns on the
  // acceptance examples and the verified review verdicts.
  const frontExamples = arm === "stage-front-ex";
  const reviewVerdicts = arm === "stage-front-ex";
  const flags = {
    quickFixes, midWorkChecks: quickFixes, stageEngine,
    qualityCore: arm === "stage-quality", frontStages, frontExamples, reviewVerdicts,
  };
  const tempRoot = await mkdtemp(path.join(process.env.TEMP ?? "/tmp", "jarvis-probe-"));
  const workspace = path.join(tempRoot, "workspace");
  const journalDb = path.join(tempRoot, "journal.db");
  const sensorDb = path.join(tempRoot, "sensors.db");
  const startedAt = Date.now();
  const sessionId = `probe-${spec.id}-${arm}-${repeat}`;
  const workId = `${sessionId}:${startedAt}`;
  const baseUrl = config.llama_cpp.base_url;
  const model = config.llama_cpp.model;
  const approvals: ApprovalDecision[] = [];
  const refusals: string[] = [];
  const approvalLog: string[] = [];
  let approvalWaitMs = 0;
  let grantPreaccepted = false;
  let grantAddendumPreaccepted = false;
  let editRefusals = 0;
  let editsApplied = 0;
  let readBacks = 0;
  let toolAction = 0;
  const recentlyEdited = new Map<string, number>();
  const previousPath = process.env.PATH;
  let firstEditFile: string | null = null;
  let sawFailedCheck = false;
  let requestCount = 0;
  let firstMakerMessages: readonly unknown[] | undefined;
  let makerStateCardFailure: string | undefined;
  let completionGate: { ok: true } | { ok: false; refusal: string } | undefined;
  const controller = new AbortController();

  const approve = (decision: ApprovalDecision, pathLabel: string): boolean => {
    approvals.push(decision);
    approvalLog.push(`${decision.decision} ${decision.name} ${pathLabel}`);
    return decision.decision === "approve";
  };

  const countRequest = (): void => {
    if (requestCount >= spec.budget.requests) {
      controller.abort("probe_request_budget");
      throw new Error("probe request budget reached");
    }
    requestCount += 1;
  };

  const modelFetch: typeof fetch = async (inputUrl, init) => {
    countRequest();
    if (options.fakeModel) {
      const schemaName = structuredSchemaName(init);
      if (flags.frontStages && schemaName === "stage_frame") return fakeReply(fakeStageFrameDraft(spec.request));
      if (flags.frontStages && schemaName === "stage_plan") return fakeReply(fakeStagePlanDraft());
      // Schema-valid empty verdicts reply for the review-verdicts turn,
      // only on the fake stage-front-ex arm (reviewVerdicts on); no real
      // request is made for this in tests.
      if (flags.reviewVerdicts && schemaName === "stage_review_verdicts") return fakeReply({ verdicts: [], defects: [] });
      return fakeReply(isReviewRequest(init)
        ? { decision: "continue", next: "Recheck the report against the request.", why: "The gate was refused." }
        : { choice: "request_complete" });
    }
    return fetch(inputUrl, { ...init, signal: init?.signal ?? controller.signal });
  };
  const makerRequest = async (_url: URL, init: RequestInit): Promise<Response> => {
    countRequest();
    if (options.fakeModel && !firstMakerMessages) {
      const messages = makerRequestMessages(init);
      if (messages) {
        firstMakerMessages = messages;
        try {
          assertMakerStateCard(messages);
          console.log(`${sessionId}: fake-model maker state card: ok`);
        } catch (error) {
          makerStateCardFailure = error instanceof Error ? error.message : String(error);
          controller.abort("probe_maker_state_card");
        }
      }
    }
    if (options.fakeModel) return fakeReply({ action: "finish", summary: "Done D1: probe smoke test." });
    return fetch(_url, { ...init, signal: init.signal ?? controller.signal });
  };

  try {
    if (spec.id === "s1-stuck-partial") {
      const cargoPath = Bun.which("cargo");
      const cargoBin = cargoPath ? path.dirname(cargoPath).toLowerCase() : "";
      process.env.PATH = (previousPath ?? "").split(path.delimiter)
        .filter((entry) => !cargoBin || path.resolve(entry).toLowerCase() !== cargoBin)
        .join(path.delimiter);
      await new Promise<void>((resolve, reject) => {
        execFile("cargo", ["--version"], { env: process.env, windowsHide: true }, (error) => {
          if (!error) reject(new Error("s1-stuck-partial could not remove cargo from PATH"));
          else if ((error as NodeJS.ErrnoException).code === "ENOENT") resolve();
          else reject(error);
        });
      });
    }
    // R3-filtered copy into the temp workspace (never a raw recursive copy).
    await copyWorkspaceTree(path.join(probeDir, "workspace"), workspace);
    let ledger: WorkLedger;
    try {
      const raw = await readFile(path.join(probeDir, "ledger.json"), "utf8");
      const seed = JSON.parse(raw) as Partial<WorkLedger>;
      if (seed.version !== 2) throw new Error("probe ledger.json must be a version-2 WorkLedger");
      // A hand-written seed may leave fields out; a fresh ledger fills them.
      const base = createLedger({ workId, sessionId, objective: spec.request, workspace });
      ledger = { ...base, ...seed, usage: { ...base.usage, ...(seed.usage ?? {}) }, workId, sessionId, objective: spec.request, workspace };
      ledger = completeSeedLedger(ledger);
    } catch (error) {
      if ((error as NodeJS.ErrnoException).code !== "ENOENT") throw error;
      ledger = createLedger({ workId, sessionId, objective: spec.request, workspace });
    }
    const runSensorBatch = async (manifest: HarnessManifest, signal: AbortSignal): Promise<HarnessSensorBatch> => {
      const store = new HarnessStore({ dbPath: sensorDb });
      const hash = manifestHash(manifest);
      for (const sensor of manifest.sensors) {
        if (sensor.kind !== "command" || !sensor.command_id) continue;
        store.recordApproval({ command_id: sensor.command_id, project_root: workspace, manifest_hash: hash, decision: "approved" });
        approve({ name: `sensor:${sensor.command_id}`, target: sensor.command_id, decision: "approve" }, "manifest command");
      }
      const spawns: SensorSpawnResult[] = [];
      const pass = await runSensors({
        manifest, store, signal,
        spawn: async (spawnInput) => {
          const result = await spawnCommand(spawnInput);
          spawns.push(result);
          return result;
        },
      });
      let used = 0;
      return {
        counter_vector: pass.counter_vector,
        sensors: pass.sensors.map((sensor) => {
          if (sensor.status === "unapproved" || sensor.status === "not_applicable") {
            return { sensor_id: sensor.sensor_id, status: sensor.status, counter: sensor.counter };
          }
          const result = spawns[used++] ?? { stdout: "", stderr: "", exitCode: 1 };
          return {
            sensor_id: sensor.sensor_id,
            status: sensor.status,
            counter: sensor.counter,
            exit_code: result.exitCode,
            stdout: result.stdout,
            stderr: result.stderr || sensor.reason || "",
          };
        }),
      };
    };

    const sensors = ({ manifest, signal }: { manifest: HarnessManifest; signal: AbortSignal }): Promise<HarnessSensorBatch> =>
      runSensorBatch(manifest, signal);

    const requestApproval = async (req: {
      call_id: string;
      name: string;
      arguments: Record<string, unknown>;
      policy_source: string;
    }): Promise<boolean> => {
      if (req.name === "session_grant" && stageEngine) {
        grantPreaccepted = true;
        return approve({ name: req.name, target: String(req.arguments.workspace ?? "workspace"), decision: "approve" }, "preaccepted session grant");
      }
      if (req.name === "session_grant_addendum" && flags.frontStages) {
        grantAddendumPreaccepted = true;
        return approve({ name: req.name, target: String(req.arguments.workspace ?? "workspace"), decision: "approve" }, "preaccepted session grant addendum");
      }
      if (req.name === "run_check") {
        const check = String(req.arguments.check ?? "");
        return approve({ name: req.name, target: check || "-", decision: probeApprovesCheck(check) ? "approve" : "deny" }, check || "-");
      }
      const paths = candidatePaths(workspace, req.arguments);
      const target = paths.join(", ") || "-";
      const inside = paths.length > 0;
      const allowed = MUTATING_TOOLS.has(req.name) && inside;
      const decision = approve({ name: req.name, target, decision: allowed ? "approve" : "deny" }, target);
      if (MUTATING_TOOLS.has(req.name) && !allowed) editRefusals += 1;
      if (!firstEditFile && allowed && sawFailedCheck) firstEditFile = paths[0] ?? null;
      await new Promise((resolve) => setImmediate(resolve));
      return decision;
    };

    if (stageEngine) {
      const commands = await detectContractCommands(workspace);
      const request = { ...grantRequest(workspace, commands), call_id: `session-grant:${workId}` };
      const approved = await requestApproval(request);
      grantPreaccepted = approved;
      // No addendum is requested or recorded here: a session_grant_addendum
      // is recorded only when the product actually asks for one (the
      // approval callback branch in requestApproval), never up front.
      ledger = {
        ...ledger,
        grant: approved ? {
          workspace,
          edits: true,
          commandIds: commands.map((command) => command.id),
          grantedAt: new Date().toISOString(),
        } : null,
      };
    }

    const onActivity = (event: HarnessMakerActivityEvent): void => {
      if (event.type === "tool_started") toolAction += 1;
      if (event.type === "tool_result" && event.ok && MUTATING_TOOLS.has(event.tool)) {
        editsApplied += 1;
        const editedPath = relativeTo(workspace, event.target);
        if (editedPath) recentlyEdited.set(editedPath, toolAction + 2);
      }
      if (event.type === "tool_result" && event.ok && event.tool === "read_file" && event.target) {
        const readPath = relativeTo(workspace, event.target);
        const expires = readPath ? recentlyEdited.get(readPath) : undefined;
        if (expires !== undefined && toolAction <= expires) readBacks += 1;
      }
      if (firstEditFile || !sawFailedCheck || event.type !== "tool_started" || !MUTATING_TOOLS.has(event.tool)) return;
      const relative = relativeTo(workspace, event.target);
      if (relative) firstEditFile = relative;
    };

    const execution = createHarnessExecution({
      store: new HarnessStore({ dbPath: sensorDb }),
      getConfig: () => ({ ...config, tools: { ...config.tools, enabled: true } }),
      requestMaker: makerRequest,
      spawn: spawnCommand,
      agents: config.orchestrator.agents,
      makerDelegate: { config: notUsedByLocalProbeMakers, isAvailable: notUsedByLocalProbeMakers },
      runMakerTurn: notUsedByLocalProbeMakers,
      callModel: notUsedByLocalProbeMakers,
    });

    const seedPromptTokens = ledger.usage.promptTokens ?? 0;
    let selected: WorkSessionResult = { kind: "direct" };
    let resultError: string | undefined;
    try {
      let segmentStartHash = "";
      selected = await runWorkSession({
        ledger,
        // Same as the app (index.ts): a stage run's final result ends the session on
        // its own terms, and progress is judged from the segment's starting content.
        engine: stageEngine ? "stage" : "selector",
        ...(stageEngine ? { stageProgress: async (before: WorkLedger, after: WorkLedger) => {
          const end = await workspaceContentHash(workspace);
          return segmentNewlyPassing(before, after, { start: segmentStartHash || end, end });
        } } : {}),
        resumed: false,
        limits: { maxWallMs: spec.budget.wallMs, segmentMs: spec.budget.wallMs, maxSegments: 1, noProgressSegments: 1, maxTokens: null },
        signal: controller.signal,
        superseded: () => false,
        saveLedger: (value) => {
          try { saveLedgerRecord(value, journalDb); } catch { /* persistence is best-effort in a probe */ }
        },
        ...(quickFixes ? { approvalWaitMs: () => approvalWaitMs } : {}),
        runSegment: async ({ ledger: segmentLedger, segment, deadlineAt, signal, allowAnswer, cardBudget, sessionDeadlineAt }) => {
          if (stageEngine) segmentStartHash = await workspaceContentHash(workspace);
          const result = await runChatHarnessSelector({
            workspace,
            message: spec.request,
            allowAnswer,
            cardBudget,
            sessionDeadlineAt,
            ledger: segmentLedger,
            handoff: {
              workId,
              objective: spec.request,
              model,
              startedAt: new Date(startedAt).toISOString(),
              dbPath: journalDb,
              deferLedgerSave: true,
            },
            baseUrl,
            model,
            signal,
            deadlineAt,
            sessionId,
            turnId: `${sessionId}:${startedAt}:segment-${segment}`,
            flags: {
              checkpoints: true,
              stableCache: true,
              readBundle: true,
              fusedFirstAction: false,
              continueConversation: false,
              codeMode: false,
              ...flags,
            },
            sensors,
            runMaker: execution.runMaker,
            requestApproval,
            onActivity,
            onCheck: (summary) => {
              if (FAILING_CHECK.test(summary)) sawFailedCheck = true;
            },
            fetch: modelFetch,
          });
          completionGate = result.completionGate;
          return { result, ledger: result.ledger ?? segmentLedger };
        },
        review: ({ card, gate, segment, deadlineAt, signal }) => requestSegmentReview({
          url: choiceUrl(baseUrl),
          model,
          card,
          gate,
          signal,
          deadlineAt,
          session_id: sessionId,
          run_id: `${sessionId}:${startedAt}:segment-review:${segment}`,
          fetch: modelFetch,
        }),
        gate: async () => {
          if (!completionGate) {
            return { ok: false, refusal: "Completion could not be checked: no completion decision was made." };
          }
          if (!completionGate.ok) refusals.push(completionGate.refusal);
          return completionGate;
        },
      });
    } catch (error) {
      resultError = error instanceof Error ? error.message : String(error);
      if (!controller.signal.aborted) throw error;
    }
    if (makerStateCardFailure) throw new Error(makerStateCardFailure);

    // Compare the final workspace with the probe's seeded source as text only.
    // A comparison that cannot be made records zero lines and no scope verdict.
    let delta: { added: number; removed: number; changedFiles: string[] } | null = null;
    try {
      const [sourceFiles, finalFiles] = await Promise.all([
        readTextWorkspace(path.join(probeDir, "workspace")),
        readTextWorkspace(workspace),
      ]);
      delta = workspaceDelta(sourceFiles, finalFiles);
    } catch {
      // Keep every ProbeRun total even when the workspaces cannot be read.
    }
    const untouched = spec.expect?.untouched;
    const maxAddedLines = spec.expect?.maxAddedLines;
    let scopeOk: boolean | null = null;
    if (delta && (untouched !== undefined || maxAddedLines !== undefined)) {
      const changed = new Set(delta.changedFiles);
      scopeOk = !(untouched ?? []).some((entry) => changed.has(entry.replace(/\\/g, "/")))
        && (maxAddedLines === undefined || delta.added <= maxAddedLines);
    }

    const endedBy = selected.kind === "direct" ? "direct" : selected.code;
    const finalLedger = selected.kind === "done" ? selected.ledger : ledger;
    const finalText = selected.kind === "done" ? selected.text : "";
    const reportText = [finalText, finalLedger.lastReport ?? ""].join("\n");

    let independentCheck: ProbeRun["independentCheck"] = "not_run";
    let checkPassed = false;
    let checkDetail = "";
    if ("check" in spec.target) {
      const batch = await runSensorBatch(targetManifest(workspace, spec.target.check), new AbortController().signal);
      const sensor = batch.sensors[0];
      checkPassed = sensor?.status === "zero";
      checkDetail = `${spec.target.check} · ${sensor?.status ?? "missing"}${sensor?.stderr ? ` · ${sensor.stderr.slice(0, 400)}` : ""}`;
      independentCheck = checkPassed ? "pass" : "fail";
    } else if (spec.target.delivered) {
      const hasReport = deliveredReport(finalText);
      const expectedNote = spec.expect?.refusalIncludes;
      const noteOk = !expectedNote || reportText.includes(expectedNote) || refusals.some((line) => line.includes(expectedNote));
      checkPassed = endedBy === "gate_passed" && hasReport && noteOk;
      checkDetail = `delivered · gate ${endedBy} · report ${hasReport} · note ${noteOk}`;
      independentCheck = checkPassed ? "pass" : "fail";
    } else {
      const endedAsExpected = spec.expect?.endedBy?.includes(endedBy) ?? false;
      const validCause = Boolean(finalLedger.refusal?.trim() || finalLedger.blockers.some((blocker) => blocker.detail.trim()))
        || stageDecisionCause(finalLedger);
      const refusedMoves = (finalLedger.decisions ?? []).filter((decision) => !decision.accepted && decision.refusal);
      const repeatedRefusedMove = refusedMoves.some((decision, index) => refusedMoves.slice(0, index).some((previous) => previous.move === decision.move));
      const causeOk = !spec.expect?.validCause || validCause;
      const refusalOk = !spec.expect?.noRepeatedRefusedMove || !repeatedRefusedMove;
      checkPassed = endedAsExpected && causeOk && refusalOk;
      checkDetail = `partial · ended ${endedBy} · expected ${endedAsExpected} · cause ${causeOk} · repeated-refused-move ${repeatedRefusedMove}`;
      independentCheck = checkPassed ? "pass" : "fail";
    }

    const reachedTarget = checkPassed;
    const falseCompletion = endedBy === "gate_passed" && !checkPassed;
    const result: ProbeRun & { approvalDecisions: ApprovalDecision[]; error?: string } = {
      probeId: spec.id,
      arm,
      repeat,
      reachedTarget,
      linesAdded: delta?.added ?? 0,
      linesRemoved: delta?.removed ?? 0,
      scopeOk,
      independentCheck,
      requests: requestCount,
      promptTokens: Math.max(0, (finalLedger.usage.promptTokens ?? 0) - seedPromptTokens),
      wallMs: Date.now() - startedAt,
      requestsToTarget: reachedTarget ? requestCount : null,
      firstEditFile,
      refusedCompletions: refusals.length,
      falseCompletion,
      refusals,
      approvals: approvals.length,
      approvalWaitMs,
      endedBy,
      editsApplied,
      editRefusals,
      rereads: finalLedger.usage.rereads ?? 0,
      readBacks,
      decisions: (finalLedger.decisions ?? []).map((decision) => decision.move as StageMove),
      grantPreaccepted,
      // Recorded only for frontStages arms; omitted (not false) elsewhere.
      ...(flags.frontStages ? { grantAddendumPreaccepted } : {}),
      flags,
      approvalDecisions: approvals,
      ...(resultError ? { error: resultError } : {}),
    };
    if (options.keepWorkspace) {
      const kept = path.join(options.out, "kept", `${spec.id}-${arm}-${repeat}`);
      await mkdir(kept, { recursive: true });
      await copyWorkspaceTree(workspace, path.join(kept, "workspace"));
      await writeFile(path.join(kept, "report.txt"), finalText);
      // The journal holds the stage traces, decisions and maker activity for diagnosis.
      for (const suffix of ["", "-wal", "-shm"]) {
        await cp(`${journalDb}${suffix}`, path.join(kept, `journal.db${suffix}`)).catch(() => {});
      }
    }
    await writeFile(
      path.join(options.out, `${spec.id}-${arm}-${repeat}.json`),
      `${JSON.stringify({ ...result, check: checkDetail, approvalLog, finalText }, null, 2)}\n`,
    );
    console.log(`${spec.id} ${arm} ${repeat}: ${endedBy}, reached=${reachedTarget}, requests=${result.requests}, check=${checkDetail}`);
    return result;
  } finally {
    if (previousPath !== undefined) process.env.PATH = previousPath;
    await removeTree(tempRoot);
  }
}

async function main(): Promise<void> {
  const options = parseArgs(process.argv.slice(2));
  const probes = await loadProbes(options.dir);
  if (probes.length === 0) usage(`No probes found under ${options.dir}`);
  await mkdir(options.out, { recursive: true });
  const config = loadConfig();
  for (const spec of probes) {
    for (let repeat = 1; repeat <= options.repeats; repeat += 1) {
      checkFreeRam(options.minFreeRamGb);
      try {
        await runOne({ spec, probeDir: path.join(options.dir, spec.id), arm: options.arm, repeat, options, config });
      } catch (error) {
        console.error(`${spec.id} ${options.arm} ${repeat}: ${error instanceof Error ? error.stack : String(error)}`);
        process.exitCode = 1;
      }
    }
  }
}

if (import.meta.main) {
  main().catch((error) => {
    console.error(error instanceof Error ? error.stack : String(error));
    process.exit(1);
  });
}
