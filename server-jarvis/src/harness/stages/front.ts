/** The front stages: Survey, Frame and Plan at session start.
 *
 * Survey runs first so Frame's draft can be checked against what this machine
 * can actually run. Unrunnable commands get one repair turn; whatever is still
 * unrunnable afterwards is downgraded instead of trusted. Acceptance examples
 * and app-built commands join the session grant only with the owner's approval.
 * Start-of-run checks establish which criteria were already green before the
 * worker starts. Plan then drafts small steps that close the remaining red
 * criteria; a plan that fails validation twice leaves no steps rather than bad
 * ones. Abort and stop-cause errors propagate only when the session itself was
 * cancelled; a stalled model is an ordinary model failure.
 */

import { createHash } from "node:crypto";
import { lstatSync, readFileSync, realpathSync } from "node:fs";
import { isAbsolute, relative, resolve, sep } from "node:path";
import { StopCauseError, stopCauseFrom } from "../../orchestration/turn-budget";
import {
  buildFramePromptV2,
  downgradeUnrunnable,
  frameSchema,
  parseFrameV2,
  validateFrameV2,
  type FrameDraftV2,
  type FrameV2Result,
} from "./frame";
import { impliedCap, impliedMenu, TIER_BUDGET } from "./tier";
import {
  confirmCommands,
  probeModules,
  renderFrameDigest,
  scanWorkspace,
  type ToolProbe,
} from "./survey";
import type {
  AcceptExample,
  ContractCommand,
  Criterion,
  FactSheet,
  PlanStep,
  SessionGrant,
  StageName,
  TaskKind,
  Tier,
} from "./types";

export interface FrontTurn {
  stage: "frame" | "plan";
  system: string;
  user: string;
  schemaName: string;
  schema: object;
  maxTokens: number;
}

export type FrontAsk = (
  turn: FrontTurn,
) => Promise<{ raw: string; truncated: boolean; promptTokens?: number; completionTokens?: number }>;

export interface FrontTraceRow {
  stage: StageName;
  refs: string[];
  output: unknown;
  usage?: { promptTokens?: number; completionTokens?: number; durationMs?: number };
}

export interface FrontPlanArgs {
  tier: "M" | "L";
  request: string;
  kind: TaskKind;
  criteria: Criterion[];
  greenAtStart: string[];
  digest: string;
}

export type FrontPlan = (
  args: FrontPlanArgs,
) => Promise<{ steps: PlanStep[]; traces: FrontTraceRow[] }>;

export interface FrontInput {
  request: string;
  kind: TaskKind;
  root: string;
  files: string[];
  floor: Criterion[];
  detected: ContractCommand[];
  packageJson: { scripts?: Record<string, string> } | null;
  browserAllowed: boolean;
  qualityCore: boolean;
  contentHash: string;
  probe: ToolProbe;
  ask: FrontAsk;
  /** True only when the session itself was cancelled (not a model stall). */
  isCancelled: () => boolean;
  /** Baseline-check summary computed before this run, kept on the survey trace. */
  baseline?:
    | { ran: false; reason: string }
    | { ran: true; check: string; outcome: string; durationMs: number; recorded: boolean };
  grant: SessionGrant | null;
  /** Labels of everything that wants to join the grant, including the acceptance line. */
  askGrantAddendum: (labels: string[]) => Promise<boolean>;
  tier: Tier;
  examplesEnabled: boolean;
  /**
   * Runs the authorized checks only: `commands` is already filtered to the
   * effective grant and `examples` is empty unless `accept` was granted.
   * Returns the criterion ids still passing after the checks, at the final hash.
   */
  runStartChecks: (
    criteria: Criterion[],
    commands: ContractCommand[],
    examples: AcceptExample[],
  ) => Promise<string[]>;
  plan: FrontPlan;
  now?: () => number;
}

export interface FrontResult {
  criteria: Criterion[];
  commands: ContractCommand[];
  facts: FactSheet;
  examples: AcceptExample[];
  entry: { runtime: "python" | "node" | "bun"; path: string } | null;
  plannedFiles: FrameDraftV2["plannedFiles"];
  sizeHint?: "minimal";
  steps: PlanStep[];
  extras: string[];
  grant: SessionGrant | null;
  gaps: string[];
  greenAtStart: string[];
  tier: Tier;
  traces: FrontTraceRow[];
  /** Frame turns actually sent (0 on XS, 1 or 2 otherwise). */
  frameTurns: number;
  /** True when any Frame attempt was clipped, even if a later turn recovered. */
  truncated: boolean;
  /** Parsed draft items that validation did not accept into the contract. */
  droppedItems: number;
  /** Wall-clock time spent in the start-check callback. */
  startCheckMs: number;
}

interface UsageAcc {
  promptTokens?: number;
  completionTokens?: number;
  durationMs: number;
}

function newUsage(): UsageAcc {
  return { durationMs: 0 };
}

function recordUsage(
  acc: UsageAcc,
  durationMs: number,
  promptTokens?: number,
  completionTokens?: number,
): void {
  acc.durationMs += Math.max(0, durationMs);
  if (typeof promptTokens === "number") acc.promptTokens = (acc.promptTokens ?? 0) + promptTokens;
  if (typeof completionTokens === "number") {
    acc.completionTokens = (acc.completionTokens ?? 0) + completionTokens;
  }
}

function foldUsage(into: UsageAcc, from: UsageAcc): void {
  recordUsage(into, from.durationMs, from.promptTokens, from.completionTokens);
}

function usageOf(acc: UsageAcc): NonNullable<FrontTraceRow["usage"]> {
  const usage: NonNullable<FrontTraceRow["usage"]> = { durationMs: acc.durationMs };
  if (acc.promptTokens !== undefined) usage.promptTokens = acc.promptTokens;
  if (acc.completionTokens !== undefined) usage.completionTokens = acc.completionTokens;
  return usage;
}

function errorMessage(error: unknown): string {
  return error instanceof Error ? error.message : String(error);
}

/** Abort and stop-cause errors propagate only on the session's own cancellation. */
function isAbortError(error: unknown): boolean {
  if (error instanceof StopCauseError) return true;
  if (stopCauseFrom(error) !== undefined) return true;
  const seen = new Set<object>();
  let current: unknown = error;
  while (current !== null && typeof current === "object" && !seen.has(current)) {
    seen.add(current);
    const name = (current as { name?: unknown }).name;
    if (name === "AbortError" || name === "StopCauseError") return true;
    current = (current as { cause?: unknown }).cause;
  }
  return false;
}

const EXECUTABLE_METHODS: ReadonlySet<string> = new Set([
  "command", "example", "named_test", "browser_probe",
]);

function isExecutable(criteria: Criterion[]): boolean {
  return criteria.some((criterion) => EXECUTABLE_METHODS.has(criterion.method.kind));
}

function acceptedCount(result: FrameV2Result): number {
  return result.criteria.length + result.examples.length;
}

/** Every item the model put into a parsed Frame draft, one count each. */
function candidateItemCount(draft: FrameDraftV2 | undefined): number {
  if (draft === undefined) return 0;
  return draft.cliExamples.length
    + draft.callExamples.length
    + draft.namedTests.length
    + draft.judged.length
    + draft.constraints.length
    + draft.plannedFiles.length
    + draft.extras.length
    + (draft.entry.runtime === "none" ? 0 : 1)
    + (draft.suite === "none" ? 0 : 1);
}

/** Items validation actually admitted, excluding the unchanged floor/detected contract. */
function admittedItemCount(result: FrameV2Result, floor: number, detected: number): number {
  return Math.max(0, result.criteria.length - floor)
    + result.examples.length
    + Math.max(0, result.commands.length - detected)
    + result.plannedFiles.length
    + (result.sizeHint !== undefined ? 1 : 0);
}

/** Draft items dropped by validation, computed from the candidate and its result. */
function droppedItemCount(
  draft: FrameDraftV2 | undefined,
  result: FrameV2Result,
  floor: number,
  detected: number,
): number {
  return Math.max(0, candidateItemCount(draft) - admittedItemCount(result, floor, detected));
}

/** Hash a vetted, regular file inside the workspace; never follow a link out. */
function startHashFor(root: string): (path: string) => string | null {
  return (path) => {
    try {
      const base = realpathSync(root);
      const target = realpathSync(resolve(base, path));
      const relativePath = relative(base, target);
      if (!relativePath || relativePath === ".." || relativePath.startsWith(`..${sep}`)) return null;
      if (isAbsolute(relativePath)) return null;
      if (!lstatSync(target).isFile()) return null;
      return createHash("sha256").update(readFileSync(target)).digest("hex");
    } catch {
      return null;
    }
  };
}

function judgedFromExample(criterion: Criterion): Criterion {
  if (criterion.method.kind !== "example") return criterion;
  const quote = criterion.origin && "quote" in criterion.origin ? criterion.origin.quote : undefined;
  const rendering = quote !== undefined && criterion.text.startsWith(`${quote}: `)
    ? criterion.text.slice(quote.length + 2)
    : criterion.text;
  return {
    ...criterion,
    text: `Does it do this: ${rendering}?`,
    method: { kind: "judged_at_review" },
  };
}

export async function runFront(input: FrontInput): Promise<FrontResult> {
  const now = input.now ?? Date.now;
  const traces: FrontTraceRow[] = [];
  const gaps: string[] = [];

  // (1) Survey the workspace, including the module probes the Frame digest needs.
  const scanStartedAt = now();
  let facts = await scanWorkspace({
    root: input.root,
    contentHash: input.contentHash,
    probe: input.probe,
    probeModules,
  });
  const scanDurationMs = Math.max(0, now() - scanStartedAt);
  const schema = frameSchema(input.tier === "XS" ? "S" : input.tier, input.kind);

  const surveyTrace = (): FrontTraceRow => ({
    stage: "survey",
    refs: [],
    output: {
      toolchain: facts.toolchain,
      modules: facts.modules,
      tests: facts.tests.length,
      files: facts.files.length,
      fileCount: facts.files.length,
      commandChecks: facts.commandChecks,
      ...(input.baseline ? { baseline: input.baseline } : {}),
    },
    usage: { durationMs: scanDurationMs },
  });

  // (2) Tier XS uses the derived floor with no model turn.
  if (input.tier === "XS") {
    const criteria = [...input.floor];
    if (!isExecutable(criteria)) gaps.push("G-no-executable-check");
    traces.push({
      stage: "frame",
      refs: criteria.map((criterion) => criterion.id),
      output: {
        skipped: "tier XS",
        criteria,
        examples: [],
        problems: [],
        notes: [],
        executable: isExecutable(criteria),
        repaired: false,
        truncated: false,
        attempts: 0,
        droppedItems: 0,
      },
      usage: usageOf(newUsage()),
    });
    traces.push(surveyTrace());
    return {
      criteria,
      commands: [...input.detected],
      facts,
      examples: [],
      entry: null,
      plannedFiles: [],
      steps: [],
      extras: [],
      grant: input.grant,
      gaps,
      greenAtStart: [],
      tier: input.tier,
      traces,
      frameTurns: 0,
      truncated: false,
      droppedItems: 0,
      startCheckMs: 0,
    };
  }

  // Tier XS makes no model turn, so no Frame digest is needed.
  const digest = renderFrameDigest(facts, input.root, 4_000);

  const floorResult = (note: string): FrameV2Result => ({
    criteria: [...input.floor],
    commands: [...input.detected],
    examples: [],
    entry: null,
    plannedFiles: [],
    extras: [],
    problems: [note],
    notes: [note],
    executable: isExecutable(input.floor),
  });

  const attemptFrame = async (repair?: string[]): Promise<{
    result: FrameV2Result;
    usage: UsageAcc;
    failed: boolean;
    truncated: boolean;
    dropped: number;
  }> => {
    const prompt = buildFramePromptV2({
      request: input.request,
      kind: input.kind,
      tier: input.tier,
      floor: input.floor,
      detected: input.detected,
      digest,
      menu: impliedMenu(input.kind),
      impliedCap: impliedCap(input.kind, input.tier),
      ...(repair !== undefined ? { repair } : {}),
    });
    const usage = newUsage();
    const startedAt = now();
    let raw: string;
    let truncated = false;
    try {
      const response = await input.ask({
        stage: "frame",
        system: prompt.system,
        user: prompt.user,
        schemaName: "stage_frame",
        schema,
        maxTokens: TIER_BUDGET[input.tier].frameMaxTokens,
      });
      recordUsage(usage, now() - startedAt, response.promptTokens, response.completionTokens);
      raw = response.raw;
      truncated = response.truncated === true;
    } catch (error) {
      recordUsage(usage, now() - startedAt);
      if (isAbortError(error) && input.isCancelled()) throw error;
      return {
        result: floorResult(`frame failed: ${errorMessage(error)}`), usage,
        failed: true, truncated: false, dropped: 0,
      };
    }
    const draft = parseFrameV2(raw, schema);
    const result = validateFrameV2({
      draft,
      truncated,
      request: input.request,
      kind: input.kind,
      tier: input.tier,
      floor: input.floor,
      detected: input.detected,
      facts,
      root: input.root,
      examplesEnabled: input.examplesEnabled,
      startHash: startHashFor(input.root),
    });
    const dropped = droppedItemCount(draft, result, input.floor.length, input.detected.length);
    return { result, usage, failed: false, truncated, dropped };
  };

  // (3) One Frame turn against the floor contract and the surveyed digest.
  const firstFrame = await attemptFrame();
  let frameResult = firstFrame.result;
  const frameUsage = firstFrame.usage;
  let frameTurns = 1;
  // Any clipped attempt is recorded, even when a later turn recovers the draft.
  let frameTruncated = firstFrame.truncated;
  let droppedItems = firstFrame.dropped;

  // (4) One repair when validation found problems, or when nothing can be run
  // and a runtime exists. A failed first attempt stands on the floor.
  let repaired = false;
  const runtimeAvailable = facts.toolchain.some((entry) => entry.available);
  if (!firstFrame.failed && (frameResult.problems.length > 0 || (!frameResult.executable && runtimeAvailable))) {
    const repair = [...frameResult.problems];
    if (!frameResult.executable) {
      repair.push("no item can be run by the app; add an example or choose a suite");
    }
    repaired = true;
    frameTurns = 2;
    const second = await attemptFrame(repair);
    foldUsage(frameUsage, second.usage);
    frameTruncated = frameTruncated || second.truncated;
    // A clipped repair never replaces an initial usable draft, however many
    // items it appears to carry.
    if (!second.failed && !second.truncated && acceptedCount(second.result) >= acceptedCount(frameResult)) {
      frameResult = second.result;
      droppedItems = second.dropped;
    }
  }

  // (5) Confirm the framed commands can run here, then downgrade whatever is
  // still unrunnable. Named tests are pinned to their command and covered too.
  facts = confirmCommands(facts, frameResult.commands, input.root);
  const unrunnable = facts.commandChecks.filter((check) => !check.runnable);
  if (unrunnable.length > 0) {
    const downgraded = downgradeUnrunnable({ criteria: frameResult.criteria, commands: frameResult.commands }, unrunnable);
    frameResult = { ...frameResult, criteria: downgraded.criteria, commands: downgraded.commands };
  }

  let executable = isExecutable(frameResult.criteria);
  const recomputeExecutable = (): void => {
    executable = isExecutable(frameResult.criteria);
    if (!executable && !gaps.includes("G-no-executable-check")) gaps.push("G-no-executable-check");
  };
  recomputeExecutable();

  // (6) Addendum: app-built commands and acceptance examples join an existing
  // grant only with the owner's approval. Nothing ungranted runs later.
  let grant = input.grant;
  const detectedIds = new Set(input.detected.map((command) => command.id));
  const appBuilt = frameResult.commands.filter((command) => !detectedIds.has(command.id));
  const wantsAddendum = grant !== null && (appBuilt.length > 0 || frameResult.examples.length > 0);
  if (wantsAddendum && grant !== null) {
    const labels = appBuilt.map((command) => command.label);
    if (frameResult.examples.length > 0) {
      labels.push(
        `acceptance examples: ${frameResult.examples.length} checks, offline, in a temporary copy`,
      );
    }
    const approved = await input.askGrantAddendum(labels);
    if (approved) {
      grant = {
        ...grant,
        commandIds: [...new Set([
          ...grant.commandIds,
          ...appBuilt.map((command) => command.id),
          ...(frameResult.examples.length > 0 ? ["accept"] : []),
        ])],
      };
    } else {
      const declined = downgradeUnrunnable(
        { criteria: frameResult.criteria, commands: frameResult.commands },
        appBuilt.map((command) => ({
          commandId: command.id,
          runnable: false,
          reason: "the owner did not approve it",
        })),
      );
      frameResult = {
        ...frameResult,
        criteria: declined.criteria.map(judgedFromExample),
        commands: declined.commands,
        examples: [],
      };
    }
  }
  // A declined addendum may have downgraded the last executable criterion.
  recomputeExecutable();

  traces.push({
    stage: "frame",
    refs: frameResult.criteria.map((criterion) => criterion.id),
    output: {
      criteria: frameResult.criteria,
      examples: frameResult.examples,
      problems: frameResult.problems,
      notes: frameResult.notes,
      executable,
      repaired,
      truncated: frameTruncated,
      attempts: frameTurns,
      droppedItems,
    },
    usage: usageOf(frameUsage),
  });
  traces.push(surveyTrace());

  // (7) Start-of-run checks establish the criteria already green. The
  // effective grant (including the approved addendum) is enforced here: the
  // callback receives only authorized commands and examples. With no grant,
  // or nothing authorized, the callback is not invoked at all. The full
  // contract is still returned unchanged to the caller.
  let greenAtStart: string[] = [];
  const startCheckStartedAt = now();
  if (grant !== null) {
    const grantedIds = new Set(grant.commandIds);
    const authorizedCommands = frameResult.commands.filter((command) => grantedIds.has(command.id));
    const authorizedExamples = grantedIds.has("accept") ? frameResult.examples : [];
    if (authorizedCommands.length > 0 || authorizedExamples.length > 0) {
      greenAtStart = await input.runStartChecks(
        frameResult.criteria,
        authorizedCommands,
        authorizedExamples,
      );
    }
  }
  const startCheckMs = Math.max(0, now() - startCheckStartedAt);

  // (8) Only tiers M and L get a plan; S stays on the checked contract.
  let steps: PlanStep[] = [];
  if (input.tier === "M" || input.tier === "L") {
    const planned = await input.plan({
      tier: input.tier,
      request: input.request,
      kind: input.kind,
      criteria: frameResult.criteria,
      greenAtStart,
      digest,
    });
    steps = planned.steps;
    traces.push(...planned.traces);
  }

  return {
    criteria: frameResult.criteria,
    commands: frameResult.commands,
    facts,
    examples: frameResult.examples,
    entry: frameResult.entry,
    plannedFiles: frameResult.plannedFiles,
    ...(frameResult.sizeHint !== undefined ? { sizeHint: frameResult.sizeHint } : {}),
    steps,
    extras: frameResult.extras,
    grant,
    gaps,
    greenAtStart,
    tier: input.tier,
    traces,
    frameTurns,
    truncated: frameTruncated,
    droppedItems,
    startCheckMs,
  };
}
