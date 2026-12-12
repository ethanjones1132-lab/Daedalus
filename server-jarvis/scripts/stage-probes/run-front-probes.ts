/**
 * Step 2 front-probe runner. Measures Frame/Survey/Plan contracts without
 * running any build or edit: the `baseline` arm derives the floor contract
 * with no model, the `front` arm calls `runFront` once per repeat against a
 * temp copy of the probe workspace. Granted start checks run for real
 * (CPU commands and acceptance examples, in the copy) so `greenAtStart`
 * and its measured time are genuine; `JARVIS_FRONT_EXAMPLES=1` enables
 * acceptance examples in the front arm, as in production.
 *
 *   bun scripts/stage-probes/run-front-probes.ts --dir scripts/stage-probes/step2 \
 *     --arm front --repeats 3 --out <results dir> [--fake-model] [--min-free-ram-gb 4]
 */
import { mkdir, readdir, readFile, writeFile } from "node:fs/promises";
import path from "node:path";
import { loadConfig } from "../../src/config";
import { choiceUrl } from "../../src/harness/chat-selector";
import { deriveContract } from "../../src/harness/selector-contract";
import { isAuditTurn, isPlanningRequest, isReadOnlyTurn } from "../../src/harness/selector-gate";
import { criteriaFromContract, detectContractCommands } from "../../src/harness/stages/commands";
import { downgradeUnrunnable, type FrameDraftV2 } from "../../src/harness/stages/frame";
import { runFront, type FrontAsk, type FrontTraceRow } from "../../src/harness/stages/front";
import { runPlanV2 } from "../../src/harness/stages/plan";
import { requestStructured } from "../../src/harness/stages/structured";
import { classifyTier } from "../../src/harness/stages/tier";
import { confirmCommands, defaultToolProbe, renderFacts, scanWorkspace, type ToolProbe } from "../../src/harness/stages/survey";
import { classifyTaskKind, meaningfulFileCount } from "../../src/harness/stages/task-kind";
import type { Criterion, PlanStep, SessionGrant, TaskKind } from "../../src/harness/stages/types";
import { workspaceContentHash } from "../../src/harness/stages/workspace-hash";
import { loadFrontProbes, type FrontProbeSpec } from "./front-spec";
import { checkFreeRam, copyWorkspaceToTemp, fakeStageFrameDraft, fakeStagePlanDraft, readTextWorkspace, removeTree, runGrantedStartChecks } from "./run-probes";
import { deriveFrontMetrics, scoreFrontRun, type FrontRun } from "./score-front";

type FrontArm = "baseline" | "front";

interface Options {
  dir: string;
  arm: FrontArm;
  repeats: number;
  out: string;
  minFreeRamGb: number;
  fakeModel: boolean;
  /** From `JARVIS_FRONT_EXAMPLES=1`, as in production (`index.ts`). */
  examplesEnabled: boolean;
}

function usage(message?: string): never {
  if (message) console.error(message);
  console.error("Usage: run-front-probes.ts --dir <probe dir> --arm baseline|front --repeats <n> --out <results dir> [--fake-model] [--min-free-ram-gb <gb>]");
  process.exit(1);
}

export function parseArgs(argv: string[]): Options {
  const options: Partial<Options> = {
    repeats: 3,
    minFreeRamGb: 4,
    fakeModel: false,
    examplesEnabled: process.env.JARVIS_FRONT_EXAMPLES === "1",
  };
  for (let index = 0; index < argv.length; index += 1) {
    const flag = argv[index]!;
    if (flag === "--fake-model") {
      options.fakeModel = true;
      continue;
    }
    const value = argv[++index];
    if (!value || value.startsWith("--")) usage(`Missing value for ${flag}`);
    if (flag === "--dir") options.dir = value;
    else if (flag === "--arm") options.arm = value as FrontArm;
    else if (flag === "--repeats") options.repeats = Number(value);
    else if (flag === "--out") options.out = value;
    else if (flag === "--min-free-ram-gb") options.minFreeRamGb = Number(value);
    else usage(`Unknown flag ${flag}`);
  }
  if (!options.dir || !options.out) usage("--dir and --out are required");
  if (!options.arm || !["baseline", "front"].includes(options.arm)) usage("--arm must be baseline or front");
  if (!Number.isInteger(options.repeats) || options.repeats < 1) usage("--repeats must be a positive integer");
  if (!Number.isFinite(options.minFreeRamGb) || options.minFreeRamGb < 0) usage("--min-free-ram-gb must be a non-negative number");
  return options as Options;
}

function classifyProbeRequest(spec: FrontProbeSpec, files: string[]): { kind: TaskKind; audit: boolean; readOnly: boolean } {
  const audit = isAuditTurn(spec.request) && !isPlanningRequest(spec.request);
  const readOnly = isReadOnlyTurn(spec.request);
  const question = /\?\s*$/.test(spec.request.trim());
  const kind = classifyTaskKind({
    message: spec.request,
    fileCount: meaningfulFileCount(files),
    readOnly,
    audit,
    question,
    seededFailingCheck: false,
  });
  return { kind, audit, readOnly };
}

/** Tool probe that reports `hideTools` as unavailable; every other tool runs for real. */
function probeFor(spec: FrontProbeSpec, signal: AbortSignal): ToolProbe {
  const fallback = defaultToolProbe(signal);
  const hidden = new Set(spec.hideTools ?? []);
  return (tool) => hidden.has(tool)
    ? Promise.resolve({ available: false, version: null })
    : fallback(tool);
}

async function readPackageJson(workspace: string): Promise<{ scripts?: Record<string, string> } | null> {
  try {
    return JSON.parse(await readFile(path.join(workspace, "package.json"), "utf8")) as { scripts?: Record<string, string> };
  } catch {
    return null;
  }
}

function methodLabel(criterion: Criterion): string {
  switch (criterion.method.kind) {
    case "command": return `command:${criterion.method.commandId}`;
    case "browser_probe": return "browser_probe";
    case "file_present": return `file_present:${criterion.method.path}`;
    case "judged_at_review": return "judged_at_review";
    case "named_test": return `named_test:${criterion.method.commandId}`;
    case "example": return `example:${criterion.method.exampleId}`;
    case "unchanged": return `unchanged:${criterion.method.path}`;
  }
}

function methodCounts(criteria: Criterion[]): Record<string, number> {
  const methods: Record<string, number> = {};
  for (const criterion of criteria) {
    const kind = criterion.method.kind;
    methods[kind] = (methods[kind] ?? 0) + 1;
  }
  return methods;
}

const EXECUTABLE_METHODS = new Set(["command", "example", "named_test", "browser_probe"]);

/** V2 steps close criterion ids; step 1 is runnable when it closes a red executable criterion. */
function isRunnableStepOne(steps: PlanStep[], criteria: Criterion[]): boolean {
  const first = steps[0];
  if (!first || first.closes.length === 0) return false;
  return first.closes.some((id) =>
    criteria.some((criterion) => criterion.id === id && EXECUTABLE_METHODS.has(criterion.method.kind)));
}

function traceStageMs(traces: FrontTraceRow[], stage: FrontTraceRow["stage"]): number | null {
  const row = traces.find((trace) => trace.stage === stage);
  return typeof row?.usage?.durationMs === "number" ? row.usage.durationMs : null;
}

function traceTokens(traces: FrontTraceRow[], key: "promptTokens" | "completionTokens"): number {
  let total = 0;
  for (const row of traces) {
    const value = row.usage?.[key];
    if (typeof value === "number" && Number.isFinite(value)) total += value;
  }
  return total;
}

type FrontRunInput = Omit<FrontRun, "checks" | "passed">;

/**
 * Deterministic v2 Frame reply for `--fake-model` when examples are
 * enabled: one call example for a `greeting` export, mirroring the
 * mutation runner's fake draft so an examples-enabled fake run measures
 * a real acceptance criterion (and a real acceptance start check) end
 * to end. On workspaces without that surveyed export, validation drops
 * the example and the floor contract stands, as with the mutation fake.
 */
function fakeExamplesFrameDraft(): FrameDraftV2 {
  return {
    entry: { runtime: "bun", path: "src/message.ts" },
    suite: "none",
    plannedFiles: [],
    cliExamples: [],
    callExamples: [{
      from: "greeting",
      module: "src/message.ts",
      exportName: "greeting",
      argsJson: "[]",
      outcome: "returns",
      valueJson: "\"hello\"",
      messageHas: "",
    }],
    namedTests: [],
    judged: [],
    constraints: [],
    extras: [],
  };
}

async function runBaseline(input: {
  spec: FrontProbeSpec;
  workspace: string;
  arm: FrontArm;
  repeat: number;
  signal: AbortSignal;
  startedAt: number;
}): Promise<FrontRunInput> {
  const { spec, workspace, arm, repeat, signal, startedAt } = input;
  const files = [...(await readTextWorkspace(workspace)).keys()];
  const { kind, audit, readOnly } = classifyProbeRequest(spec, files);
  const contract = deriveContract({ request: spec.request, audit, readOnly, requiredVerifierIds: [] });
  const detected = await detectContractCommands(workspace);
  const floorCriteria = criteriaFromContract(contract, detected);
  const contentHash = await workspaceContentHash(workspace);
  const facts = confirmCommands(
    await scanWorkspace({ root: workspace, contentHash, probe: probeFor(spec, signal) }),
    detected,
    workspace,
  );
  // Final contract commands, as in the front arm: surveyed commands that
  // cannot run are downgraded and dropped. `commandsRunnable` still
  // reports the survey over every detected command, before the downgrade.
  const downgraded = downgradeUnrunnable({ criteria: floorCriteria, commands: detected }, facts.commandChecks);
  const criteria = downgraded.criteria;
  const labels: Record<string, string> = {};
  for (const command of detected) labels[command.id] = command.label;
  const executable = criteria.filter((criterion) => criterion.method.kind !== "judged_at_review").length;
  return {
    probeId: spec.id,
    arm,
    repeat,
    taskKind: kind,
    criteria: criteria.length,
    executable,
    methods: methodCounts(criteria),
    commands: downgraded.commands.map((command) => command.label),
    commandsRunnable: facts.commandChecks.every((check) => check.runnable),
    stepCount: 0,
    everyStepPredicted: false,
    stepOneRunnable: false,
    gaps: executable === 0 ? ["G-no-executable-check"] : [],
    frameMs: null,
    planMs: null,
    promptTokens: 0,
    completionTokens: 0,
    wallMs: Date.now() - startedAt,
    // Baseline measured telemetry: no model turn, no draft items, no
    // start checks and no plan exist on this arm by construction.
    ...deriveFrontMetrics({
      arm,
      taskKind: kind,
      criteria,
      greenAtStart: [],
      frameTurns: 0,
      truncated: false,
      problems: 0,
      droppedItems: 0,
      extras: 0,
      startCheckMs: 0,
    }),
    criteriaDetail: criteria,
    steps: [],
    factsLine: renderFacts(facts, contentHash, 1_200, labels),
    request: spec.request,
    workspaceFiles: [...files].sort(),
  };
}

async function runFrontArm(input: {
  spec: FrontProbeSpec;
  workspace: string;
  arm: FrontArm;
  repeat: number;
  options: Options;
  config: ReturnType<typeof loadConfig>;
  signal: AbortSignal;
  startedAt: number;
}): Promise<FrontRunInput> {
  const { spec, workspace, arm, repeat, options, config, signal, startedAt } = input;
  const files = [...(await readTextWorkspace(workspace)).keys()];
  const { kind, audit, readOnly } = classifyProbeRequest(spec, files);
  const contract = deriveContract({ request: spec.request, audit, readOnly, requiredVerifierIds: [] });
  const detected = await detectContractCommands(workspace);
  const floor = criteriaFromContract(contract, detected);
  const packageJson = await readPackageJson(workspace);
  const browserAllowed = contract.requirements.some((requirement) => requirement.verifierIds.includes("browser_interaction"));
  const contentHash = await workspaceContentHash(workspace);
  const sessionId = `front-${spec.id}-${arm}-${repeat}`;
  const grant: SessionGrant = {
    workspace,
    edits: true,
    commandIds: detected.map((command) => command.id),
    grantedAt: new Date().toISOString(),
  };

  const fakeAsk: FrontAsk = async (turn) => ({
    raw: turn.stage === "frame"
      ? JSON.stringify(options.examplesEnabled ? fakeExamplesFrameDraft() : fakeStageFrameDraft(spec.request))
      : JSON.stringify(fakeStagePlanDraft()),
    truncated: false,
    promptTokens: 0,
    completionTokens: 0,
  });

  const liveAsk: FrontAsk = async (turn) => {
    let promptTokens: number | undefined;
    let completionTokens: number | undefined;
    const structured = await requestStructured({
      url: choiceUrl(config.llama_cpp.base_url),
      model: config.llama_cpp.model,
      system: turn.system,
      user: turn.user,
      schemaName: turn.schemaName,
      schema: turn.schema,
      maxTokens: turn.maxTokens,
      stage: turn.stage,
      signal,
      session_id: sessionId,
      run_id: `${sessionId}:stage-${turn.stage}`,
      onUsage: async (usage) => {
        if (typeof usage.prompt === "number") promptTokens = usage.prompt;
        if (typeof usage.completion === "number") completionTokens = usage.completion;
      },
    });
    return {
      raw: structured.content,
      truncated: structured.truncated,
      ...(promptTokens !== undefined ? { promptTokens } : {}),
      ...(completionTokens !== undefined ? { completionTokens } : {}),
    };
  };

  // Wrapper-measured truncation across every Frame *and* Plan ask reply
  // (plan traces carry no truncated flag). `front.ts` measures Frame
  // truncation itself; the wrapper fact, ORed with
  // `FrontResult.truncated`, is the only source for Plan-side clipping.
  let wrapperTruncated = false;
  const baseAsk = options.fakeModel ? fakeAsk : liveAsk;
  const ask: FrontAsk = async (turn) => {
    const reply = await baseAsk(turn);
    if (reply.truncated) wrapperTruncated = true;
    return reply;
  };
  const tier = classifyTier({
    kind, fileCount: files.length, request: spec.request, baselineFailedLocated: false,
  }).tier;
  const front = await runFront({
    request: spec.request,
    kind,
    root: workspace,
    files,
    floor,
    detected,
    packageJson,
    browserAllowed,
    qualityCore: false,
    contentHash,
    probe: probeFor(spec, signal),
    ask,
    isCancelled: () => signal.aborted,
    grant,
    // Fixed probe rule: a drafted command joins the grant whenever one exists.
    askGrantAddendum: async () => grant !== null,
    tier,
    examplesEnabled: options.examplesEnabled,
    // Real CPU-only granted start checks in the copied workspace:
    // `front.ts` passes only authorized commands/examples here, and
    // evidence is attributed to the final content hash by the reducer.
    runStartChecks: (criteria, commands, examples) =>
      runGrantedStartChecks({ root: workspace, criteria, commands, examples, signal }),
    plan: (args) => runPlanV2({
      ...args,
      ask,
      isCancelled: () => signal.aborted,
    }),
  });

  const labels: Record<string, string> = {};
  for (const command of front.commands) labels[command.id] = command.label;
  const executable = front.criteria.filter((criterion) => criterion.method.kind !== "judged_at_review").length;
  return {
    probeId: spec.id,
    arm,
    repeat,
    taskKind: kind,
    criteria: front.criteria.length,
    executable,
    methods: methodCounts(front.criteria),
    commands: front.commands.map((command) => command.label),
    commandsRunnable: front.facts.commandChecks.every((check) => check.runnable),
    stepCount: front.steps.length,
    everyStepPredicted: front.steps.length > 0 && front.steps.every((step) => step.intent.trim().length > 0),
    stepOneRunnable: isRunnableStepOne(front.steps, front.criteria),
    gaps: front.gaps,
    frameMs: traceStageMs(front.traces, "frame"),
    planMs: traceStageMs(front.traces, "plan"),
    promptTokens: traceTokens(front.traces, "promptTokens"),
    completionTokens: traceTokens(front.traces, "completionTokens"),
    wallMs: Date.now() - startedAt,
    // Measured Task 15 telemetry: the final FrontResult fields, the
    // wrapper's any-truncation across Frame+Plan, and counts derived
    // from the actual criteria/examples/extras by the shared reducer.
    ...deriveFrontMetrics({
      arm,
      tier: front.tier,
      taskKind: kind,
      criteria: front.criteria,
      examples: front.examples,
      extras: front.extras,
      greenAtStart: front.greenAtStart,
      traces: front.traces,
      frameTurns: front.frameTurns,
      droppedItems: front.droppedItems,
      startCheckMs: front.startCheckMs,
      truncated: wrapperTruncated || front.truncated,
    }),
    criteriaDetail: front.criteria,
    steps: front.steps,
    factsLine: renderFacts(front.facts, contentHash, 1_200, labels),
    request: spec.request,
    workspaceFiles: [...files].sort(),
  };
}

function sourceWorkspace(spec: FrontProbeSpec, probeDir: string): string {
  // `spec.workspace` is validated as a plain folder name in front-spec.ts,
  // so it always joins under the probe dir (never absolute).
  return path.join(probeDir, spec.workspace ?? "workspace");
}

async function runOne(input: {
  entry: { spec: FrontProbeSpec; dir: string };
  arm: FrontArm;
  repeat: number;
  options: Options;
  config: ReturnType<typeof loadConfig>;
}): Promise<{ spec: FrontProbeSpec; run: FrontRun }> {
  const { entry, arm, repeat, options, config } = input;
  const { spec } = entry;
  const { tempRoot, workspace } = await copyWorkspaceToTemp(sourceWorkspace(spec, entry.dir));
  const controller = new AbortController();
  const startedAt = Date.now();
  try {
    const omit: FrontRunInput = arm === "baseline"
      ? await runBaseline({ spec, workspace, arm, repeat, signal: controller.signal, startedAt })
      : await runFrontArm({ spec, workspace, arm, repeat, options, config, signal: controller.signal, startedAt });
    const run = scoreFrontRun(spec, omit);
    await writeFile(
      path.join(options.out, `${spec.id}-${arm}-${repeat}.json`),
      `${JSON.stringify(run, null, 2)}\n`,
    );
    console.log(`${spec.id} ${arm} ${repeat}: passed=${run.passed}, criteria=${run.criteria}, executable=${run.executable}, steps=${run.stepCount}, wallMs=${run.wallMs}`);
    return { spec, run };
  } finally {
    await removeTree(tempRoot);
  }
}

export function renderReview(entries: Array<{ spec: FrontProbeSpec; run: FrontRun }>): string {
  const lines: string[] = [
    "# Front probe contract review",
    "",
    "For a frontier reviewer: each probe below lists its source, catalogue,",
    "expectations, hidden tools and workspace files, then the baseline run",
    "and the front runs side by side with their criteria, contract commands,",
    "survey facts line and planned steps. Judge the contract and the plan,",
    "not the code.",
    "",
  ];
  const byProbe = new Map<string, { spec: FrontProbeSpec; runs: FrontRun[] }>();
  for (const { spec, run } of entries) {
    const group = byProbe.get(run.probeId) ?? { spec, runs: [] };
    group.runs.push(run);
    byProbe.set(run.probeId, group);
  }
  for (const { spec, runs } of byProbe.values()) {
    lines.push(`## ${spec.id}`, "");
    lines.push(
      `Source: ${spec.source}; Catalogue: ${spec.catalogue.length > 0 ? spec.catalogue.join(", ") : "none"}; `
      + `Hide tools: ${spec.hideTools && spec.hideTools.length > 0 ? spec.hideTools.join(", ") : "none"}`,
      "",
    );
    lines.push(`Workspace folder: ${spec.workspace ?? "workspace"}`, "");
    lines.push(`Request: ${spec.request}`, "");
    lines.push("Expect:", "", "```json", JSON.stringify(spec.expect ?? {}, null, 2), "```", "");
    const workspaceFiles = [...new Set(runs.flatMap((run) => run.workspaceFiles ?? []))].sort();
    lines.push("Workspace files:", "");
    if (workspaceFiles.length === 0) {
      lines.push("- none");
    } else {
      for (const file of workspaceFiles.slice(0, 60)) {
        lines.push(`${"  ".repeat(file.split("/").length - 1)}- ${file}`);
      }
      if (workspaceFiles.length > 60) {
        lines.push(`- … and ${workspaceFiles.length - 60} more files not shown`);
      }
    }
    lines.push("");
    for (const arm of ["baseline", "front"] as const) {
      const armRuns = runs.filter((run) => run.arm === arm).sort((a, b) => a.repeat - b.repeat);
      for (const run of armRuns) {
        lines.push(`### ${run.arm} repeat ${run.repeat}`, "");
        if (run.error) {
          lines.push(`Error: ${run.error}`, "");
          continue;
        }
        lines.push(
          `Task kind: ${run.taskKind}; criteria: ${run.criteria} (${run.executable} executable); `
          + `commands runnable: ${run.commandsRunnable}; steps: ${run.stepCount}; `
          + `frame: ${run.frameMs ?? "—"} ms; plan: ${run.planMs ?? "—"} ms; `
          + `prompt tokens: ${run.promptTokens}; wall: ${run.wallMs} ms.`,
          "",
        );
        if (run.gaps.length > 0) lines.push(`Gaps: ${run.gaps.join(", ")}`, "");
        const metricText = (value: unknown): string => value === undefined ? "—" : String(value);
        if (run.tier !== undefined || run.frameTurns !== undefined || run.truncated !== undefined
          || run.planAccepted !== undefined || run.startCheckMs !== undefined) {
          lines.push(
            `Metrics: tier=${metricText(run.tier ?? "—")}; frameTurns=${metricText(run.frameTurns)}; `
            + `truncated=${metricText(run.truncated)}; problems=${metricText(run.problems)}; `
            + `droppedItems=${metricText(run.droppedItems)}; examples=${metricText(run.examples)}; `
            + `judged=${metricText(run.judged)}; implied=${metricText(run.implied)}; extras=${metricText(run.extras)}; `
            + `greenAtStartQuoted=${metricText(run.greenAtStartQuoted)}; `
            + `planAccepted=${metricText(run.planAccepted)}; startCheckMs=${metricText(run.startCheckMs)}.`,
            "",
          );
        }
        lines.push("Criteria:", "");
        if (run.criteriaDetail && run.criteriaDetail.length > 0) {
          for (const criterion of run.criteriaDetail) {
            lines.push(`- ${criterion.id} · ${methodLabel(criterion)} · ${criterion.text}`);
          }
        } else {
          lines.push("- none recorded");
        }
        lines.push("", "Commands:", "");
        if (run.commands.length > 0) {
          for (const command of run.commands) lines.push(`- ${command}`);
        } else {
          lines.push("- none");
        }
        lines.push("", "Facts:", "", "```text", run.factsLine ?? "(no facts recorded)", "```", "");
        lines.push("Steps:", "");
        if (run.steps && run.steps.length > 0) {
          for (const step of run.steps) {
            const closes = Array.isArray(step.closes) ? step.closes : [];
            const red = Array.isArray(step.redAtStart) ? step.redAtStart : [];
            const legacy = step as unknown as { prediction?: string; observation?: string };
            lines.push(
              `- ${step.id} · ${step.intent} · files: ${step.files.join(", ") || "none"}`,
              `  Closes: ${closes.join(", ") || "none"}`,
              `  Red at start: ${red.join(", ") || "none"}`,
              ...(closes.length === 0 && legacy.prediction
                ? [`  Expect: ${legacy.prediction}`, `  Observe: ${legacy.observation ?? "none"}`]
                : []),
            );
          }
        } else {
          lines.push("- none (the baseline arm plans no steps)");
        }
        lines.push("");
      }
    }
  }
  return lines.join("\n");
}

/** A failed repeat still records a run: no contract, the error, and `passed: false`. */
function errorFrontRun(
  spec: FrontProbeSpec,
  arm: FrontArm,
  repeat: number,
  error: string,
  wallMs: number,
  workspaceFiles: string[],
): FrontRun {
  return {
    probeId: spec.id,
    arm,
    repeat,
    taskKind: "fix",
    criteria: 0,
    executable: 0,
    methods: {},
    commands: [],
    commandsRunnable: false,
    stepCount: 0,
    everyStepPredicted: false,
    stepOneRunnable: false,
    gaps: [],
    frameMs: null,
    planMs: null,
    promptTokens: 0,
    completionTokens: 0,
    wallMs,
    checks: {},
    passed: false,
    criteriaDetail: [],
    steps: [],
    request: spec.request,
    workspaceFiles,
    error,
  };
}

/**
 * FrontRun results for the OTHER arm already in `--out` from earlier
 * invocations, in filename order. This runner writes
 * `<probe>-<arm>-<n>.json` (`arm` is `baseline` or `front`); only files
 * named exactly that way for `otherArm`, for a probe in this `--dir`,
 * count, so a shared output dir contributes no stray results and the arm
 * run in this invocation is never read back from disk.
 */
async function readExistingFrontRuns(
  outDir: string,
  specsById: Map<string, FrontProbeSpec>,
  otherArm: FrontArm,
): Promise<Array<{ spec: FrontProbeSpec; run: FrontRun }>> {
  let names: string[];
  try {
    names = await readdir(outDir);
  } catch {
    return [];
  }
  const otherArmFile = new RegExp(`-${otherArm}-\\d+\\.json$`);
  const entries: Array<{ spec: FrontProbeSpec; run: FrontRun }> = [];
  for (const name of names.sort()) {
    if (!otherArmFile.test(name)) continue;
    let parsed: unknown;
    try {
      parsed = JSON.parse(await readFile(path.join(outDir, name), "utf8"));
    } catch {
      continue;
    }
    if (!parsed || typeof parsed !== "object") continue;
    const run = parsed as FrontRun;
    if (typeof run.probeId !== "string"
      || run.arm !== otherArm
      || typeof run.repeat !== "number"
      || !Number.isInteger(run.repeat)
      || run.repeat < 1
      || !Array.isArray(run.commands)
      || !Array.isArray(run.gaps)) continue;
    if (name !== `${run.probeId}-${run.arm}-${run.repeat}.json`) continue;
    const spec = specsById.get(run.probeId);
    if (!spec) continue;
    entries.push({ spec, run });
  }
  return entries;
}

async function main(): Promise<void> {
  const options = parseArgs(process.argv.slice(2));
  const entries = await loadFrontProbes(options.dir);
  if (entries.length === 0) usage(`No front probes found under ${options.dir}`);
  await mkdir(options.out, { recursive: true });
  const config = loadConfig();
  const collected: Array<{ spec: FrontProbeSpec; run: FrontRun }> = [];
  for (const entry of entries) {
    for (let repeat = 1; repeat <= options.repeats; repeat += 1) {
      checkFreeRam(options.minFreeRamGb);
      const startedAt = Date.now();
      try {
        collected.push(await runOne({ entry, arm: options.arm, repeat, options, config }));
      } catch (error) {
        console.error(`${entry.spec.id} ${options.arm} ${repeat}: ${error instanceof Error ? error.stack : String(error)}`);
        process.exitCode = 1;
        const message = error instanceof Error ? error.message : String(error);
        let workspaceFiles: string[] = [];
        try {
          workspaceFiles = [...(await readTextWorkspace(sourceWorkspace(entry.spec, entry.dir))).keys()].sort();
        } catch {
          workspaceFiles = [];
        }
        const run = errorFrontRun(entry.spec, options.arm, repeat, message, Date.now() - startedAt, workspaceFiles);
        try {
          await writeFile(
            path.join(options.out, `${entry.spec.id}-${options.arm}-${repeat}.json`),
            `${JSON.stringify(run, null, 2)}\n`,
          );
        } catch {
          // The original failure above is already reported and recorded in the review.
        }
        collected.push({ spec: entry.spec, run });
      }
    }
  }
  // contract-review.md is rebuilt from this invocation's runs alone for
  // its own arm, plus the other arm's FrontRun files already in --out
  // (for probes in this --dir), so running `baseline` and then `front`
  // into the same --out leaves one side-by-side review without mixing in
  // stale repeats from an earlier invocation of the same arm. Keyed by
  // probe/arm/repeat, no run appears twice.
  const specsById = new Map(entries.map((entry) => [entry.spec.id, entry.spec]));
  const union = new Map<string, { spec: FrontProbeSpec; run: FrontRun }>();
  const addToUnion = ({ spec, run }: { spec: FrontProbeSpec; run: FrontRun }): void => {
    union.set(`${run.probeId}\0${run.arm}\0${run.repeat}`, { spec, run });
  };
  const otherArm: FrontArm = options.arm === "baseline" ? "front" : "baseline";
  for (const entry of await readExistingFrontRuns(options.out, specsById, otherArm)) addToUnion(entry);
  for (const entry of collected) addToUnion(entry);
  const armOrder = (arm: FrontRun["arm"]): number => (arm === "baseline" ? 0 : 1);
  const reviewEntries = [...union.values()].sort((a, b) =>
    a.spec.id.localeCompare(b.spec.id)
    || armOrder(a.run.arm) - armOrder(b.run.arm)
    || a.run.repeat - b.run.repeat);
  await writeFile(path.join(options.out, "contract-review.md"), renderReview(reviewEntries));
}

if (import.meta.main) {
  main().catch((error) => {
    console.error(error instanceof Error ? error.stack : String(error));
    process.exit(1);
  });
}
