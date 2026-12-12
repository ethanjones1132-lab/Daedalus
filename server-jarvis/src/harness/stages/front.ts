/** The front stages: Frame, Survey and Plan at session start.
 *
 * Survey runs first so Frame's draft can be checked against what this machine
 * can actually run. Unrunnable commands get one repair turn; whatever is still
 * unrunnable afterwards is downgraded instead of trusted. Drafted commands
 * join the session grant only with the owner's approval. Plan then drafts
 * small steps; a plan that fails validation twice leaves no steps rather than
 * bad ones. Abort and stop-cause errors propagate only when the session
 * itself was cancelled; a stalled model is an ordinary model failure (the
 * floor contract for Frame, no steps for Plan).
 */

import { StopCauseError, stopCauseFrom } from "../../orchestration/turn-budget";
import {
  FRAME_SCHEMA,
  buildFramePrompt,
  downgradeUnrunnable,
  parseFrame,
  validateFrame,
  type FrameResult,
} from "./frame";
import { PLAN_SCHEMA, buildPlanPrompt, parsePlan, validatePlan, type PlanValidation } from "./plan";
import { qualityFor } from "./quality";
import { confirmCommands, renderFacts, scanWorkspace, type ToolProbe } from "./survey";
import type {
  CommandCheck,
  ContractCommand,
  Criterion,
  FactSheet,
  PlanStep,
  SessionGrant,
  StageName,
  TaskKind,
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
  askGrantAddendum: (commands: ContractCommand[]) => Promise<boolean>;
  now?: () => number;
}

export interface FrontResult {
  criteria: Criterion[];
  commands: ContractCommand[];
  facts: FactSheet;
  steps: PlanStep[];
  extras: string[];
  grant: SessionGrant | null;
  gaps: string[];
  traces: FrontTraceRow[];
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

function parseFailureMessage(raw: string): string {
  try {
    JSON.parse(raw);
  } catch (error) {
    return errorMessage(error);
  }
  return "unparseable frame reply";
}

interface PlanAttemptArgs {
  request: string;
  kind: TaskKind;
  criteria: Criterion[];
  commands: ContractCommand[];
  factsText: string;
  quality: string;
  statuses?: string;
  reason?: string;
  ask: FrontAsk;
  isCancelled: () => boolean;
  now: () => number;
  repair?: string;
}

interface PlanAttempt {
  validation: PlanValidation;
  usage: UsageAcc;
  thrown: boolean;
}

async function attemptPlan(args: PlanAttemptArgs): Promise<PlanAttempt> {
  const prompt = buildPlanPrompt({
    request: args.request,
    kind: args.kind,
    criteria: args.criteria,
    commands: args.commands,
    facts: args.factsText,
    quality: args.quality,
    ...(args.statuses !== undefined ? { statuses: args.statuses } : {}),
    ...(args.reason !== undefined ? { reason: args.reason } : {}),
    ...(args.repair !== undefined ? { repair: args.repair } : {}),
  });
  const usage = newUsage();
  const startedAt = args.now();
  try {
    const response = await args.ask({
      stage: "plan",
      system: prompt.system,
      user: prompt.user,
      schemaName: "stage_plan",
      schema: PLAN_SCHEMA,
      maxTokens: 900,
    });
    recordUsage(usage, args.now() - startedAt, response.promptTokens, response.completionTokens);
    const draft = parsePlan(response.raw);
    const validation = validatePlan(draft, {
      criteria: args.criteria,
      commands: args.commands,
      browserCriterion: args.criteria.some((criterion) => criterion.method.kind === "browser_probe"),
    });
    return { validation, usage, thrown: false };
  } catch (error) {
    recordUsage(usage, args.now() - startedAt);
    if (isAbortError(error) && args.isCancelled()) throw error;
    return {
      validation: { ok: false, problems: [`plan failed: ${errorMessage(error)}`] },
      usage,
      thrown: true,
    };
  }
}

interface PlanOutcome {
  steps: PlanStep[];
  extras: string[];
  accepted: boolean;
  problems: string[];
  usage: UsageAcc;
}

async function runPlanAttempts(args: Omit<PlanAttemptArgs, "repair">): Promise<PlanOutcome> {
  const first = await attemptPlan(args);
  const usage = first.usage;
  if (first.validation.ok) {
    return {
      steps: first.validation.steps,
      extras: first.validation.extras,
      accepted: true,
      problems: [],
      usage,
    };
  }
  if (first.thrown) {
    return { steps: [], extras: [], accepted: false, problems: first.validation.problems, usage };
  }
  const second = await attemptPlan({ ...args, repair: first.validation.problems.join("; ") });
  foldUsage(usage, second.usage);
  if (second.validation.ok) {
    return {
      steps: second.validation.steps,
      extras: second.validation.extras,
      accepted: true,
      problems: [],
      usage,
    };
  }
  return { steps: [], extras: [], accepted: false, problems: second.validation.problems, usage };
}

function planTraceRow(outcome: PlanOutcome): FrontTraceRow {
  return {
    stage: "plan",
    refs: outcome.steps.map((step) => step.id),
    output: {
      steps: outcome.steps,
      extras: outcome.extras,
      accepted: outcome.accepted,
      problems: outcome.problems,
    },
    usage: usageOf(outcome.usage),
  };
}

function repairReasons(
  frame: { commands: ContractCommand[]; executable: boolean },
  checks: CommandCheck[],
): string[] {
  const reasons: string[] = [];
  for (const check of checks) {
    if (check.runnable) continue;
    const command = frame.commands.find((candidate) => candidate.id === check.commandId);
    reasons.push(`${command?.label ?? check.commandId}: ${check.reason ?? "not runnable"}`);
  }
  if (!frame.executable) reasons.push("no criterion has an executable observation");
  return reasons;
}

export async function runFront(input: FrontInput): Promise<FrontResult> {
  const now = input.now ?? Date.now;
  const traces: FrontTraceRow[] = [];
  const gaps: string[] = [];

  const floorResult = (note: string): FrameResult => ({
    criteria: [...input.floor],
    commands: [...input.detected],
    notes: [note],
    executable: input.floor.some((criterion) => criterion.method.kind !== "judged_at_review"),
  });

  const attemptFrame = async (
    repair?: string,
  ): Promise<{ result: FrameResult; usage: UsageAcc; failed: boolean }> => {
    const prompt = buildFramePrompt({
      request: input.request,
      kind: input.kind,
      floor: input.floor,
      commands: input.detected,
      files: input.files,
      ...(repair !== undefined ? { repair } : {}),
    });
    const usage = newUsage();
    const startedAt = now();
    let raw: string;
    try {
      const response = await input.ask({
        stage: "frame",
        system: prompt.system,
        user: prompt.user,
        schemaName: "stage_frame",
        schema: FRAME_SCHEMA,
        maxTokens: 700,
      });
      recordUsage(usage, now() - startedAt, response.promptTokens, response.completionTokens);
      raw = response.raw;
    } catch (error) {
      recordUsage(usage, now() - startedAt);
      if (isAbortError(error) && input.isCancelled()) throw error;
      return { result: floorResult(`frame failed: ${errorMessage(error)}`), usage, failed: true };
    }
    const draft = parseFrame(raw);
    if (draft === undefined) {
      return { result: floorResult(`frame failed: ${parseFailureMessage(raw)}`), usage, failed: true };
    }
    const result = validateFrame({
      draft,
      floor: input.floor,
      detected: input.detected,
      packageJson: input.packageJson,
      root: input.root,
      browserAllowed: input.browserAllowed,
    });
    return { result, usage, failed: false };
  };

  // (1) Survey the workspace.
  const scanStartedAt = now();
  let facts = await scanWorkspace({
    root: input.root,
    contentHash: input.contentHash,
    probe: input.probe,
  });
  const scanDurationMs = Math.max(0, now() - scanStartedAt);

  // (2) Frame turn, validated against the floor contract.
  const firstFrame = await attemptFrame();
  let frameResult = firstFrame.result;
  const frameUsage = firstFrame.usage;

  // (3) Confirm the framed commands can run here; collect repair reasons.
  facts = confirmCommands(facts, frameResult.commands, input.root);
  const reasons = repairReasons(frameResult, facts.commandChecks);

  // (4) One repair Frame turn when anything cannot run. A failed first attempt
  // stands on the floor with its note; a failed repair keeps the first-pass
  // validated result rather than falling back to the floor.
  let repaired = false;
  if (!firstFrame.failed && reasons.length > 0) {
    repaired = true;
    const repairAttempt = await attemptFrame(reasons.join("; "));
    foldUsage(frameUsage, repairAttempt.usage);
    if (!repairAttempt.failed) {
      frameResult = repairAttempt.result;
      facts = confirmCommands(facts, frameResult.commands, input.root);
    }
  }

  // (5) Downgrade whatever is still unrunnable; record the gap when nothing
  // executable remains.
  let criteria = frameResult.criteria;
  let commands = frameResult.commands;
  const unrunnable = facts.commandChecks.filter((check) => !check.runnable);
  if (unrunnable.length > 0) {
    const downgraded = downgradeUnrunnable({ criteria, commands }, unrunnable);
    criteria = downgraded.criteria;
    commands = downgraded.commands;
  }
  let executable = criteria.some((criterion) => criterion.method.kind !== "judged_at_review");
  const recordExecutableGap = (): void => {
    executable = criteria.some((criterion) => criterion.method.kind !== "judged_at_review");
    if (!executable && !gaps.includes("G-no-executable-check")) {
      gaps.push("G-no-executable-check");
    }
  };
  recordExecutableGap();

  // (6) Drafted commands join an existing grant only with the owner's approval.
  let grant = input.grant;
  const detectedIds = new Set(input.detected.map((command) => command.id));
  const draftedAccepted = commands.filter((command) => !detectedIds.has(command.id));
  if (grant !== null && draftedAccepted.length > 0) {
    const approved = await input.askGrantAddendum(draftedAccepted);
    if (approved) {
      grant = {
        ...grant,
        commandIds: [...new Set([...grant.commandIds, ...draftedAccepted.map((command) => command.id)])],
      };
    } else {
      const declined = downgradeUnrunnable(
        { criteria, commands },
        draftedAccepted.map((command) => ({
          commandId: command.id,
          runnable: false,
          reason: "the owner did not approve it",
        })),
      );
      criteria = declined.criteria;
      commands = declined.commands;
    }
  }

  // A declined addendum may have downgraded the last executable criterion, so
  // recompute before recording the frame trace.
  recordExecutableGap();

  traces.push({
    stage: "frame",
    refs: criteria.map((criterion) => criterion.id),
    output: {
      criteria,
      commands,
      notes: frameResult.notes,
      executable,
      repaired,
    },
    usage: usageOf(frameUsage),
  });
  traces.push({
    stage: "survey",
    refs: [],
    output: {
      toolchain: facts.toolchain,
      files: facts.files.length,
      fileCount: facts.files.length,
      commandChecks: facts.commandChecks,
      ...(input.baseline ? { baseline: input.baseline } : {}),
    },
    usage: { durationMs: scanDurationMs },
  });

  // (7) Plan the steps.
  const labels: Record<string, string> = {};
  for (const command of commands) labels[command.id] = command.label;
  const factsText = renderFacts(facts, input.contentHash, 1200, labels);
  const quality = input.qualityCore ? qualityFor("planner", input.kind).text : "";
  const plan = await runPlanAttempts({
    request: input.request,
    kind: input.kind,
    criteria,
    commands,
    factsText,
    quality,
    ask: input.ask,
    isCancelled: input.isCancelled,
    now,
  });
  traces.push(planTraceRow(plan));

  return { criteria, commands, facts, steps: plan.steps, extras: plan.extras, grant, gaps, traces };
}

export async function replanFront(input: {
  request: string;
  kind: TaskKind;
  criteria: Criterion[];
  commands: ContractCommand[];
  facts: FactSheet;
  factsText: string;
  statuses: string;
  reason: string;
  qualityCore: boolean;
  browserAllowed: boolean;
  ask: FrontAsk;
  isCancelled: () => boolean;
  now?: () => number;
}): Promise<{ steps: PlanStep[]; extras: string[]; accepted: boolean; traces: FrontTraceRow[] }> {
  const now = input.now ?? Date.now;
  const quality = input.qualityCore ? qualityFor("planner", input.kind).text : "";
  const plan = await runPlanAttempts({
    request: input.request,
    kind: input.kind,
    criteria: input.criteria,
    commands: input.commands,
    factsText: input.factsText,
    quality,
    statuses: input.statuses,
    reason: input.reason,
    ask: input.ask,
    isCancelled: input.isCancelled,
    now,
  });
  return { steps: plan.steps, extras: plan.extras, accepted: plan.accepted, traces: [planTraceRow(plan)] };
}
