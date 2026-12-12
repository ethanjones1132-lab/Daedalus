/**
 * Step 2 mutation runner. Generates one contract per probe/arm/repeat
 * from the probe's start workspace (`runFront` on a temp copy; the
 * `floor` arm is tier XS and makes no model call), then evaluates that
 * same contract's executable criteria against the reference workspace
 * and every mutant workspace, each in its own isolated temp copy. A
 * mutant is killed only by a criterion that passes on the reference
 * and fails measurably on the mutant (see `score-mutation.ts`):
 * infrastructure errors and missing evidence produce no outcome and
 * never a kill. `unchanged` criteria are pinned to hashes taken from
 * the original start workspace, never from the evaluated copy.
 *
 *   bun scripts/stage-probes/run-mutation.ts --dir <probes> \
 *     --arm floor|front|front-ex --repeats 3 --out <results dir> [--fake-model]
 */
import { createHash } from "node:crypto";
import { lstat, mkdir, mkdtemp, readFile, writeFile } from "node:fs/promises";
import path from "node:path";
import { loadConfig } from "../../src/config";
import { choiceUrl } from "../../src/harness/chat-selector";
import { deriveContract } from "../../src/harness/selector-contract";
import { isAuditTurn, isPlanningRequest, isReadOnlyTurn } from "../../src/harness/selector-gate";
import { removeOwnedTree, runAcceptance } from "../../src/harness/stages/accept";
import { criteriaFromContract, detectContractCommands } from "../../src/harness/stages/commands";
import { runExperiment } from "../../src/harness/stages/experiment";
import { downgradeUnrunnable, type FrameDraftV2 } from "../../src/harness/stages/frame";
import { runFront, type FrontAsk } from "../../src/harness/stages/front";
import { runPlanV2 } from "../../src/harness/stages/plan";
import { requestStructured } from "../../src/harness/stages/structured";
import { confirmCommands, defaultToolProbe, type ToolProbe } from "../../src/harness/stages/survey";
import { classifyTaskKind, meaningfulFileCount } from "../../src/harness/stages/task-kind";
import { classifyTier } from "../../src/harness/stages/tier";
import type {
  AcceptExample,
  ContractCommand,
  Criterion,
  SessionGrant,
  TaskKind,
  Tier,
} from "../../src/harness/stages/types";
import { isSecretLikeBasename } from "../../src/harness/stages/vetting";
import { workspaceContentHash } from "../../src/harness/stages/workspace-hash";
import { loadMutationProbes, type FrontProbeSpec, type LoadedMutationProbe } from "./front-spec";
import { checkFreeRam, copyWorkspaceTree, readTextWorkspace, runGrantedStartChecks } from "./run-probes";
import { scoreMutationRun, type CriterionOutcome, type MutationArm, type MutationRun } from "./score-mutation";

interface Options {
  dir: string;
  arm: MutationArm;
  repeats: number;
  out: string;
  minFreeRamGb: number;
  fakeModel: boolean;
}

function usage(message?: string): never {
  if (message) console.error(message);
  console.error("Usage: run-mutation.ts --dir <probe dir> --arm floor|front|front-ex --repeats <n> --out <results dir> [--fake-model] [--min-free-ram-gb <gb>]");
  process.exit(1);
}

function parseArgs(argv: string[]): Options {
  const options: Partial<Options> = { repeats: 3, minFreeRamGb: 4, fakeModel: false };
  for (let index = 0; index < argv.length; index += 1) {
    const flag = argv[index]!;
    if (flag === "--fake-model") {
      options.fakeModel = true;
      continue;
    }
    const value = argv[++index];
    if (!value || value.startsWith("--")) usage(`Missing value for ${flag}`);
    if (flag === "--dir") options.dir = value;
    else if (flag === "--arm") options.arm = value as MutationArm;
    else if (flag === "--repeats") options.repeats = Number(value);
    else if (flag === "--out") options.out = value;
    else if (flag === "--min-free-ram-gb") options.minFreeRamGb = Number(value);
    else usage(`Unknown flag ${flag}`);
  }
  if (!options.dir || !options.out) usage("--dir and --out are required");
  if (!options.arm || !["floor", "front", "front-ex"].includes(options.arm)) usage("--arm must be floor, front or front-ex");
  const repeats = options.repeats;
  if (repeats === undefined || !Number.isInteger(repeats) || repeats < 1) usage("--repeats must be a positive integer");
  const minFreeRamGb = options.minFreeRamGb;
  if (minFreeRamGb === undefined || !Number.isFinite(minFreeRamGb) || minFreeRamGb < 0) usage("--min-free-ram-gb must be a non-negative number");
  return {
    dir: options.dir,
    arm: options.arm,
    repeats: options.repeats ?? 3,
    out: options.out,
    minFreeRamGb: options.minFreeRamGb ?? 4,
    fakeModel: options.fakeModel ?? false,
  };
}

// ---- Safe temporary copies -------------------------------------------------
// Copying uses the one shared helper in run-probes.ts (`copyWorkspaceTree`):
// the root must be a regular directory (linked roots are refused), and
// secret-like segments and symbolic links are skipped before anything is
// copied (R3 forbids both), never followed.

/**
 * Remove a temp root this runner created, walking with `lstat` and
 * never following a link — including junctions a command under test
 * created inside the copy. Refuses anything not recognisably one of
 * this runner's own `jarvis-mutation-` temp dirs.
 */
export function removeOwnedTempTree(tempRoot: string): void {
  if (!path.basename(tempRoot).startsWith("jarvis-mutation-")) {
    throw new Error(`refusing to remove a directory this runner did not create: ${tempRoot}`);
  }
  removeOwnedTree(tempRoot);
}



/**
 * Copy a measured state into a fresh temp dir the caller removes with
 * `removeOwnedTempTree`. A missing source (a probe with no workspace
 * folder) yields an empty workspace, matching `copyWorkspaceToTemp`.
 */
export async function copyStateToTemp(source: string): Promise<{ tempRoot: string; root: string }> {
  const tempRoot = await mkdtemp(path.join(process.env.TEMP ?? "/tmp", "jarvis-mutation-"));
  const root = path.join(tempRoot, "workspace");
  await mkdir(root, { recursive: true });
  try {
    await copyWorkspaceTree(source, root);
  } catch (error) {
    try {
      removeOwnedTempTree(tempRoot);
    } catch {
      // The original copy failure is what gets reported.
    }
    throw error;
  }
  return { tempRoot, root };
}

// ---- Contract generation ----------------------------------------------------

interface GeneratedContract {
  criteria: Criterion[];
  commands: ContractCommand[];
  examples: AcceptExample[];
  tier: Tier;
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

/**
 * Deterministic v2 Frame reply for `--fake-model`. It drafts one call
 * example for the smoke fixture's `greeting` export, so the front-ex
 * arm measures a real acceptance criterion end to end; on any other
 * probe validation drops the example (its module is not surveyed) and
 * the floor contract stands. A plan turn (tiers M/L only) answers `{}`
 * and `runPlanV2` falls back to no steps, which cannot change the
 * criteria being measured.
 */
function fakeFrameDraftV2(): FrameDraftV2 {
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

const fakeAsk: FrontAsk = async (turn) => ({
  raw: turn.stage === "frame" ? JSON.stringify(fakeFrameDraftV2()) : "{}",
  truncated: false,
  promptTokens: 0,
  completionTokens: 0,
});

/** The floor arm must never reach the model; tier XS never calls this. */
const noAsk: FrontAsk = async (turn) => {
  throw new Error(`floor arm makes no model call (stage ${turn.stage})`);
};

function liveAsk(
  config: ReturnType<typeof loadConfig>,
  signal: AbortSignal,
  sessionId: string,
): FrontAsk {
  return async (turn) => {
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
}

async function generateContract(input: {
  probe: LoadedMutationProbe;
  arm: MutationArm;
  genRoot: string;
  signal: AbortSignal;
  ask: FrontAsk;
  sessionId: string;
}): Promise<GeneratedContract> {
  const { probe, arm, genRoot, signal, ask } = input;
  const spec = probe.spec;
  const files = [...(await readTextWorkspace(genRoot)).keys()].sort();
  const { kind, audit, readOnly } = classifyProbeRequest(spec, files);
  const contract = deriveContract({ request: spec.request, audit, readOnly, requiredVerifierIds: [] });
  const detected = await detectContractCommands(genRoot);
  const floor = criteriaFromContract(contract, detected);
  const packageJson = await readPackageJson(genRoot);
  const browserAllowed = contract.requirements.some((requirement) => requirement.verifierIds.includes("browser_interaction"));
  const contentHash = await workspaceContentHash(genRoot);
  const grant: SessionGrant = {
    workspace: genRoot,
    edits: true,
    commandIds: detected.map((command) => command.id),
    grantedAt: new Date().toISOString(),
  };

  // Start checks run granted commands/examples on the generation copy,
  // as production does, via the shared reducer (production linking and
  // final-hash attribution). They only feed `greenAtStart` (plan
  // context); the measured contract is the criteria/commands/examples
  // returned. `front.ts` passes only authorized checks here.
  const runStartChecks: Parameters<typeof runFront>[0]["runStartChecks"] = (
    checkCriteria,
    checkCommands,
    checkExamples,
  ) => runGrantedStartChecks({
    root: genRoot,
    criteria: checkCriteria,
    commands: checkCommands,
    examples: checkExamples,
    signal,
  });

  const tier: Tier = arm === "floor"
    ? "XS"
    : classifyTier({
      kind,
      fileCount: meaningfulFileCount(files),
      request: spec.request,
      baselineFailedLocated: false,
    }).tier;

  const result = await runFront({
    request: spec.request,
    kind,
    root: genRoot,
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
    // Probe rule: app-built commands and acceptance examples join the
    // grant when the product callback is asked, and only then.
    askGrantAddendum: async () => true,
    tier,
    examplesEnabled: arm === "front-ex",
    runStartChecks,
    plan: (args) => runPlanV2({ ...args, ask, isCancelled: () => signal.aborted }),
  });

  if (arm === "floor") {
    // Tier XS returns the detected commands undowngraded; confirm them
    // against the survey and downgrade whatever cannot run here, as
    // the front-probe baseline arm does.
    const confirmed = confirmCommands(result.facts, result.commands, genRoot);
    const downgraded = downgradeUnrunnable(
      { criteria: result.criteria, commands: result.commands },
      confirmed.commandChecks.filter((check) => !check.runnable),
    );
    return { criteria: downgraded.criteria, commands: downgraded.commands, examples: [], tier: result.tier };
  }
  return { criteria: result.criteria, commands: result.commands, examples: result.examples, tier: result.tier };
}

// ---- Criterion evaluation on one measured state ------------------------------

/**
 * Resolve a criterion path inside `root` without ever following a
 * link: every segment is `lstat`ed as the path descends, so a junction
 * parent (for example one a command created inside the evaluated
 * copy) cannot escape the root, and any secret-like segment (R3, the
 * shared case-insensitive rule) refuses the path outright.
 */
async function containedPath(root: string, relativePath: string): Promise<string | undefined> {
  if (!relativePath || path.isAbsolute(relativePath) || /^[a-zA-Z]:/.test(relativePath)) return undefined;
  const parts = relativePath.split(/[\\/]+/).filter((part) => part !== "" && part !== ".");
  if (parts.length === 0 || parts.includes("..")) return undefined;
  if (parts.some((part) => isSecretLikeBasename(part))) return undefined;
  let current = root;
  for (const [index, part] of parts.entries()) {
    current = path.join(current, part);
    let info;
    try {
      info = await lstat(current);
    } catch {
      return undefined;
    }
    if (info.isSymbolicLink()) return undefined;
    if (index < parts.length - 1 && !info.isDirectory()) return undefined;
  }
  return current;
}

/** Sha256 of a regular, contained, non-link file inside `root`, or null when there is none. */
async function fileHashAt(root: string, relativePath: string): Promise<string | null> {
  const target = await containedPath(root, relativePath);
  if (!target) return null;
  try {
    const info = await lstat(target);
    if (info.isSymbolicLink() || !info.isFile()) return null;
    return createHash("sha256").update(await readFile(target)).digest("hex");
  } catch {
    return null;
  }
}

async function isPresentFile(root: string, relativePath: string): Promise<boolean> {
  const target = await containedPath(root, relativePath);
  if (!target) return false;
  try {
    const info = await lstat(target);
    return !info.isSymbolicLink() && info.isFile();
  } catch {
    return false;
  }
}

/**
 * Expected `unchanged` hashes pinned to the original start workspace.
 * A path absent there has no pinned hash and yields no outcome.
 */
async function pinnedStartHashes(
  workspaceDir: string,
  contract: GeneratedContract,
): Promise<Map<string, string | null>> {
  const hashes = new Map<string, string | null>();
  for (const criterion of contract.criteria) {
    if (criterion.method.kind !== "unchanged") continue;
    const { path: relativePath } = criterion.method;
    if (!hashes.has(relativePath)) hashes.set(relativePath, await fileHashAt(workspaceDir, relativePath));
  }
  return hashes;
}

/**
 * Measure every executable criterion of the fixed contract on one
 * state copy. Only measured pass/fail outcomes are returned:
 * infrastructure errors, timeouts, missing commands/examples and
 * browser probes (which this runner cannot execute) yield no outcome,
 * so they can never kill a mutant. `judged_at_review` is not
 * executable and is skipped.
 */
async function evaluateState(
  sourceDir: string,
  contract: GeneratedContract,
  startHashes: Map<string, string | null>,
  signal: AbortSignal,
): Promise<CriterionOutcome[]> {
  const { tempRoot, root } = await copyStateToTemp(sourceDir);
  try {
    const outcomes: CriterionOutcome[] = [];

    const commandVerdicts = new Map<string, boolean | undefined>();
    const commandVerdict = async (commandId: string): Promise<boolean | undefined> => {
      if (!commandVerdicts.has(commandId)) {
        const command = contract.commands.find((candidate) => candidate.id === commandId);
        let verdict: boolean | undefined;
        if (command) {
          try {
            const draft = await runExperiment({
              root,
              command,
              signal,
              contentHash: () => workspaceContentHash(root),
            });
            verdict = draft.outcome === "pass" ? true : draft.outcome === "fail" ? false : undefined;
          } catch {
            verdict = undefined;
          }
        }
        commandVerdicts.set(commandId, verdict);
      }
      return commandVerdicts.get(commandId);
    };

    const exampleVerdicts = new Map<string, boolean | undefined>();
    if (contract.criteria.some((criterion) => criterion.method.kind === "example") && contract.examples.length > 0) {
      try {
        const drafts = await runAcceptance({
          root,
          examples: contract.examples,
          signal,
          contentHash: () => workspaceContentHash(root),
        });
        // Drafts come back aligned with the input examples, checkId set.
        contract.examples.forEach((example, index) => {
          const draft = drafts[index];
          if (!draft || draft.checkId !== example.id) return;
          exampleVerdicts.set(
            example.id,
            draft.outcome === "pass" ? true : draft.outcome === "fail" ? false : undefined,
          );
        });
      } catch {
        // No example evidence for this state.
      }
    }

    for (const criterion of contract.criteria) {
      const method = criterion.method;
      switch (method.kind) {
        case "command":
        case "named_test": {
          const verdict = await commandVerdict(method.commandId);
          if (verdict !== undefined) outcomes.push({ criterionId: criterion.id, passed: verdict });
          break;
        }
        case "example": {
          const verdict = exampleVerdicts.get(method.exampleId);
          if (verdict !== undefined) outcomes.push({ criterionId: criterion.id, passed: verdict });
          break;
        }
        case "unchanged": {
          const expected = startHashes.get(method.path);
          if (expected === undefined || expected === null) break;
          const actual = await fileHashAt(root, method.path);
          outcomes.push({ criterionId: criterion.id, passed: actual !== null && actual === expected });
          break;
        }
        case "file_present": {
          outcomes.push({ criterionId: criterion.id, passed: await isPresentFile(root, method.path) });
          break;
        }
        case "browser_probe":
        case "judged_at_review":
          break;
      }
    }
    return outcomes;
  } finally {
    removeOwnedTempTree(tempRoot);
  }
}

// ---- One probe/arm/repeat ----------------------------------------------------

interface MutationEvidence {
  reference: CriterionOutcome[];
  mutants: Array<{ name: string; outcomes: CriterionOutcome[] }>;
  error?: string;
}

async function runMutationOnce(input: {
  probe: LoadedMutationProbe;
  arm: MutationArm;
  repeat: number;
  options: Options;
  config: ReturnType<typeof loadConfig> | null;
  signal: AbortSignal;
}): Promise<{ run: MutationRun; evidence: MutationEvidence }> {
  const { probe, arm, repeat, options, config, signal } = input;
  const sessionId = `mutation-${probe.spec.id}-${arm}-${repeat}`;
  const ask: FrontAsk = arm === "floor"
    ? noAsk
    : options.fakeModel
      ? fakeAsk
      : liveAsk(config!, signal, sessionId);

  const generation = await copyStateToTemp(probe.workspaceDir);
  let contract: GeneratedContract;
  try {
    contract = await generateContract({
      probe,
      arm,
      genRoot: generation.root,
      signal,
      ask,
      sessionId,
    });
  } finally {
    removeOwnedTempTree(generation.tempRoot);
  }

  const startHashes = await pinnedStartHashes(probe.workspaceDir, contract);
  const referenceOutcomes = await evaluateState(probe.referenceDir, contract, startHashes, signal);
  const mutantEvidence: Array<{ name: string; outcomes: CriterionOutcome[] }> = [];
  for (const mutant of probe.mutants) {
    mutantEvidence.push({
      name: mutant.name,
      outcomes: await evaluateState(mutant.dir, contract, startHashes, signal),
    });
  }

  // The denominator counts every applicable executable criterion, so
  // one that errors or yields no observation on the reference still
  // counts against `referencePass` (without ever becoming kill
  // evidence, which is outcomes only). Browser probes are not
  // applicable here: this runner has no browser runtime.
  const executable = contract.criteria.filter((criterion) =>
    criterion.method.kind === "command"
    || criterion.method.kind === "named_test"
    || criterion.method.kind === "example"
    || criterion.method.kind === "unchanged"
    || criterion.method.kind === "file_present").length;
  const run = scoreMutationRun({
    probeId: probe.spec.id,
    arm,
    repeat,
    referenceOutcomes,
    mutants: mutantEvidence,
    executable,
  });
  return { run, evidence: { reference: referenceOutcomes, mutants: mutantEvidence } };
}

/** A failed repeat still records a run: no evidence, nothing killed. */
function errorMutationResult(
  probe: LoadedMutationProbe,
  arm: MutationArm,
  repeat: number,
  message: string,
): { run: MutationRun; evidence: MutationEvidence } {
  const mutants = probe.mutants.map((mutant) => ({ name: mutant.name, outcomes: [] as CriterionOutcome[] }));
  const run = scoreMutationRun({
    probeId: probe.spec.id,
    arm,
    repeat,
    referenceOutcomes: [],
    mutants,
  });
  return { run, evidence: { reference: [], mutants, error: message } };
}

async function main(): Promise<void> {
  const options = parseArgs(process.argv.slice(2));
  const probes = await loadMutationProbes(options.dir);
  if (probes.length === 0) usage(`No mutation probes found under ${options.dir}`);
  await mkdir(options.out, { recursive: true });
  const usesModel = options.arm !== "floor" && !options.fakeModel;
  const config = usesModel ? loadConfig() : null;
  for (const probe of probes) {
    for (let repeat = 1; repeat <= options.repeats; repeat += 1) {
      // The RAM floor guards only real model runs; floor and fake-model
      // runs load no model and skip it.
      if (usesModel) checkFreeRam(options.minFreeRamGb);
      const controller = new AbortController();
      let result: { run: MutationRun; evidence: MutationEvidence };
      try {
        result = await runMutationOnce({ probe, arm: options.arm, repeat, options, config, signal: controller.signal });
      } catch (error) {
        console.error(`${probe.spec.id} ${options.arm} ${repeat}: ${error instanceof Error ? error.stack : String(error)}`);
        process.exitCode = 1;
        const message = error instanceof Error ? error.message : String(error);
        result = errorMutationResult(probe, options.arm, repeat, message);
      }
      const { run, evidence } = result;
      await writeFile(
        path.join(options.out, `${probe.spec.id}-${options.arm}-${repeat}.json`),
        `${JSON.stringify({ ...run, evidence }, null, 2)}\n`,
      );
      const killed = run.mutants.filter((mutant) => mutant.killed).length;
      console.log(
        `${run.probeId} ${run.arm} ${run.repeat}: referencePass=${run.referencePass.toFixed(3)}, `
        + `executable=${run.executable}, killed=${killed}/${run.mutants.length}`,
      );
    }
  }
}

if (import.meta.main) {
  main().catch((error) => {
    console.error(error instanceof Error ? error.stack : String(error));
    process.exit(1);
  });
}
