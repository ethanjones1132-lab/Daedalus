import type { FrontProbeSpec } from "./front-spec";
import type { Criterion, PlanStep, TaskKind } from "../../src/harness/stages/types";

export interface FrontRun {
  probeId: string;
  arm: "baseline" | "front";
  repeat: number;
  taskKind: TaskKind;
  criteria: number;
  executable: number;
  methods: Record<string, number>;
  commands: string[];
  commandsRunnable: boolean;
  stepCount: number;
  everyStepPredicted: boolean;
  stepOneRunnable: boolean;
  gaps: string[];
  frameMs: number | null;
  planMs: number | null;
  promptTokens: number;
  completionTokens: number;
  wallMs: number;
  checks: Record<string, boolean>;
  passed: boolean;
  /** Full criteria for the contract review; counts above derive from it. */
  criteriaDetail?: Criterion[];
  /** Planned steps for the contract review; `[]` on the baseline arm. */
  steps?: PlanStep[];
  /** Step 1 observation string (for example `file:README.md`), when known. */
  stepOneObservation?: string;
  /** Rendered survey facts text for the contract review. */
  factsLine?: string;
  /** The probe request, kept with the run for the contract review. */
  request?: string;
  /** Workspace file paths (paths only) for the contract review file tree. */
  workspaceFiles?: string[];
  /** Failure message when the run errored before producing a contract. */
  error?: string;
}

type FrontRunInput = Omit<FrontRun, "checks" | "passed">;

function observationKind(observation: string | undefined): "command" | "browser_probe" | "file" | undefined {
  if (!observation) return undefined;
  const trimmed = observation.trim();
  if (trimmed.startsWith("command:")) return "command";
  if (trimmed === "browser_probe") return "browser_probe";
  if (trimmed.startsWith("file:")) return "file";
  return undefined;
}

function stepOneObservationOf(run: FrontRunInput): string | undefined {
  if (typeof run.stepOneObservation === "string" && run.stepOneObservation.trim()) return run.stepOneObservation;
  const first = run.steps?.[0]?.observation;
  return typeof first === "string" && first.trim() ? first : undefined;
}

/**
 * Fill `checks` for each `expect` key present on the spec. A run passes
 * only when every check holds and at least one criterion is executable.
 * The baseline arm plans no steps, so the step-based expectations
 * (`stepOneObservation`, `maxSteps`, the every-step-predicted rule and
 * `stepOneRunnable`) never apply to it: it passes on contract-only
 * checks. `commandsRunnable` gates both arms and `commandIncludes`
 * matches the final contract commands (`run.commands`) in both arms.
 */
export function scoreFrontRun(spec: FrontProbeSpec, run: FrontRunInput): FrontRun {
  const expect = spec.expect ?? {};
  const isBaseline = run.arm === "baseline";
  const checks: Record<string, boolean> = {};

  if (expect.minCriteria !== undefined) {
    checks.minCriteria = run.criteria >= expect.minCriteria;
  }
  if (expect.methodsInclude !== undefined) {
    checks.methodsInclude = expect.methodsInclude.every((method) => (run.methods[method] ?? 0) >= 1);
  }
  if (expect.commandIncludes !== undefined) {
    // Each entry in `run.commands` is one joined argv (`argv.join(" ")`):
    // the arm's final contract commands in both arms.
    checks.commandIncludes = expect.commandIncludes.every((needle) =>
      run.commands.some((command) => command.includes(needle)));
  }
  if (!isBaseline && expect.stepOneObservation !== undefined) {
    checks.stepOneObservation = observationKind(stepOneObservationOf(run)) === expect.stepOneObservation;
  }
  if (!isBaseline && expect.maxSteps !== undefined) {
    checks.maxSteps = run.stepCount <= expect.maxSteps;
  }
  checks.commandsRunnable = run.commandsRunnable;
  if (!isBaseline) {
    checks.stepOneRunnable = run.stepOneRunnable;
  }

  const passed = run.executable >= 1
    && (isBaseline || run.everyStepPredicted)
    && Object.values(checks).every(Boolean);
  return { ...run, checks, passed };
}

function median(values: number[]): number {
  if (values.length === 0) return 0;
  const sorted = [...values].sort((a, b) => a - b);
  const middle = Math.floor(sorted.length / 2);
  return sorted.length % 2 === 1
    ? sorted[middle]!
    : (sorted[middle - 1]! + sorted[middle]!) / 2;
}

function medianOrNull(values: Array<number | null>): number | null {
  const present = values.filter((value): value is number => typeof value === "number" && Number.isFinite(value));
  return present.length === 0 ? null : median(present);
}

export interface FrontArmSummary {
  runs: number;
  passRate: number;
  medianFrameMs: number | null;
  medianPlanMs: number | null;
  medianPromptTokens: number;
}

export interface FrontSummary {
  byArm: Record<string, FrontArmSummary>;
  /** Null when no probe/arm group has 2+ repeats to spread over. */
  spread: number | null;
  armGap: number;
}

/**
 * Per-arm pass rates and medians, plus two spreads. `spread` is the repeat
 * spread: per arm per probe, max minus min pass (1/0) across the repeats,
 * averaged over probe/arm groups with at least 2 repeats (a single repeat
 * cannot spread); `null` when no group has 2+. `armGap` is the between-arm
 * gap: per probe that ran in more than one arm, max minus min arm pass rate
 * (each averaged over that probe's repeats in the arm), averaged over probes.
 */
export function summarizeFront(runs: FrontRun[]): FrontSummary {
  const byArmRuns = new Map<string, FrontRun[]>();
  for (const run of runs) {
    const group = byArmRuns.get(run.arm) ?? [];
    group.push(run);
    byArmRuns.set(run.arm, group);
  }

  const byArm: Record<string, FrontArmSummary> = {};
  for (const [arm, group] of byArmRuns) {
    byArm[arm] = {
      runs: group.length,
      passRate: group.length === 0 ? 0 : group.filter((run) => run.passed).length / group.length,
      medianFrameMs: medianOrNull(group.map((run) => run.frameMs)),
      medianPlanMs: medianOrNull(group.map((run) => run.planMs)),
      medianPromptTokens: median(group.map((run) => run.promptTokens)),
    };
  }

  const probeArms = new Map<string, Map<string, FrontRun[]>>();
  for (const run of runs) {
    let arms = probeArms.get(run.probeId);
    if (!arms) {
      arms = new Map();
      probeArms.set(run.probeId, arms);
    }
    const group = arms.get(run.arm) ?? [];
    group.push(run);
    arms.set(run.arm, group);
  }
  const gaps: number[] = [];
  const repeatSpreads: number[] = [];
  for (const arms of probeArms.values()) {
    for (const group of arms.values()) {
      if (group.length < 2) continue;
      const outcomes = group.map((run) => (run.passed ? 1 : 0));
      repeatSpreads.push(Math.max(...outcomes) - Math.min(...outcomes));
    }
    if (arms.size < 2) continue;
    const rates = [...arms.values()].map((group) =>
      group.length === 0 ? 0 : group.filter((run) => run.passed).length / group.length);
    gaps.push(Math.max(...rates) - Math.min(...rates));
  }
  const armGap = gaps.length === 0 ? 0 : gaps.reduce((sum, gap) => sum + gap, 0) / gaps.length;
  const spread = repeatSpreads.length === 0
    ? null
    : repeatSpreads.reduce((sum, value) => sum + value, 0) / repeatSpreads.length;

  return { byArm, spread, armGap };
}
