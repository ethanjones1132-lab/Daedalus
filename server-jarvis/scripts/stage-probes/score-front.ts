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
  const record = run as unknown as Record<string, unknown>;
  for (const key of ["step1Observation", "firstStepObservation"]) {
    const value = record[key];
    if (typeof value === "string" && value.trim()) return value;
  }
  const first = run.steps?.[0]?.observation;
  return typeof first === "string" && first.trim() ? first : undefined;
}

/**
 * Fill `checks` for each `expect` key present on the spec. A run passes
 * only when every check holds, at least one criterion is executable, and
 * every step carries a prediction.
 */
export function scoreFrontRun(spec: FrontProbeSpec, run: FrontRunInput): FrontRun {
  const expect = spec.expect ?? {};
  const checks: Record<string, boolean> = {};

  if (expect.minCriteria !== undefined) {
    checks.minCriteria = run.criteria >= expect.minCriteria;
  }
  if (expect.methodsInclude !== undefined) {
    checks.methodsInclude = expect.methodsInclude.every((method) => (run.methods[method] ?? 0) >= 1);
  }
  if (expect.commandIncludes !== undefined) {
    // Each entry in `run.commands` is one joined argv (`argv.join(" ")`).
    checks.commandIncludes = expect.commandIncludes.every((needle) =>
      run.commands.some((command) => command.includes(needle)));
  }
  if (expect.stepOneObservation !== undefined) {
    checks.stepOneObservation = observationKind(stepOneObservationOf(run)) === expect.stepOneObservation;
  }
  if (expect.maxSteps !== undefined) {
    checks.maxSteps = run.stepCount <= expect.maxSteps;
  }

  const passed = run.executable >= 1
    && run.everyStepPredicted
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
  spread: number;
}

/**
 * Per-arm pass rates and medians, plus the repeat spread: for each probe,
 * the gap between its arms' pass rates (each averaged over that probe's
 * repeats in the arm), averaged over probes that ran in more than one arm.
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
  for (const arms of probeArms.values()) {
    if (arms.size < 2) continue;
    const rates = [...arms.values()].map((group) =>
      group.length === 0 ? 0 : group.filter((run) => run.passed).length / group.length);
    gaps.push(Math.max(...rates) - Math.min(...rates));
  }
  const spread = gaps.length === 0 ? 0 : gaps.reduce((sum, gap) => sum + gap, 0) / gaps.length;

  return { byArm, spread };
}
