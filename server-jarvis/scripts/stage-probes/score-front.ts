import type { FrontProbeSpec } from "./front-spec";
import type {
  AcceptExample,
  Criterion,
  PlanStep,
  TaskKind,
  Tier,
} from "../../src/harness/stages/types";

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
  /**
   * Task 15 front metrics. Optional so records written before the wiring
   * pass (and callers that have not adopted `deriveFrontMetrics` yet) stay
   * readable: absent means "not measured", never a measured zero. The later
   * caller pass fills these from `deriveFrontMetrics`; `scoreFrontRun`
   * fills the counts it can derive from recorded `criteriaDetail` and
   * enforces the `planAccepted` null rule below.
   */
  tier?: Tier | null;
  frameTurns?: number;
  truncated?: boolean;
  /** Final Frame validation problem count (see `deriveFrontMetrics`). */
  problems?: number;
  droppedItems?: number;
  itemsByMethod?: Record<string, number>;
  /** Accepted acceptance examples (`FrontResult.examples`), not example criteria downgraded to judged. */
  examples?: number;
  judged?: number;
  implied?: number;
  extras?: number;
  /** Quote-origin criteria already green at start, build kind only; see `deriveFrontMetrics`. */
  greenAtStartQuoted?: number;
  /** Null when the tier/arm plans nothing (baseline, XS, S); absent when not measured. */
  planAccepted?: boolean | null;
  startCheckMs?: number | null;
}

type FrontRunInput = Omit<FrontRun, "checks" | "passed">;

/**
 * Task 15 metrics returned by `deriveFrontMetrics`. A field is present
 * only when measured evidence for it was supplied (explicit fact, actual
 * criteria/examples/extras, or a trace value); absent means "not
 * measured", never a measured zero. The exceptions are structural:
 * `tier` is null when no classification was supplied and `planAccepted`
 * is null exactly when the arm/tier plans nothing.
 */
export interface FrontMetrics {
  tier: Tier | null;
  frameTurns?: number;
  truncated?: boolean;
  problems?: number;
  droppedItems?: number;
  itemsByMethod?: Record<string, number>;
  examples?: number;
  judged?: number;
  implied?: number;
  extras?: number;
  greenAtStartQuoted?: number;
  planAccepted?: boolean | null;
  startCheckMs?: number | null;
}

/**
 * Minimal structural trace shape accepted by `deriveFrontMetrics`. The real
 * `FrontTraceRow` is assignable to it; `output` is read defensively because
 * frame/plan outputs are stage-specific.
 */
export interface FrontTraceLike {
  stage: string;
  output?: unknown;
  usage?: { promptTokens?: number; completionTokens?: number; durationMs?: number };
}

/**
 * Measured facts for `deriveFrontMetrics`. Pass the real `FrontResult`
 * fields (`criteria`, `examples`, `extras`, `greenAtStart`, `traces`,
 * `frameTurns`, `droppedItems`, `startCheckMs`) plus `taskKind` and the
 * wrapper-observed truncation. Two facts need care because no trace
 * carries them:
 * - `truncated`: any-truncation across Frame *and* Plan — the OR of the
 *   `truncated` flag on every ask reply the caller's wrapper sent (plan
 *   traces carry no such flag today). It is ORed with any frame/plan
 *   trace flag that is present, never inferred from problem text.
 * - `startCheckMs`: pass `FrontResult.startCheckMs`, which `front.ts`
 *   times around the start-check callback.
 * `droppedItems` likewise should be passed from `FrontResult` (the frame
 * trace's measured `droppedItems` is also read directly); it is never
 * derived from validation-message text. Arrays/numbers are counts of
 * actual objects, never estimates from prose.
 */
export interface FrontTraceFacts {
  arm?: FrontRun["arm"];
  tier?: Tier | null;
  taskKind?: TaskKind;
  criteria?: readonly Criterion[];
  examples?: readonly AcceptExample[] | number;
  extras?: readonly string[] | number;
  greenAtStart?: readonly string[];
  traces?: readonly FrontTraceLike[];
  frameTurns?: number;
  truncated?: boolean;
  problems?: readonly string[] | number;
  droppedItems?: number;
  planAccepted?: boolean | null;
  startCheckMs?: number | null;
}

function isRecord(value: unknown): value is Record<string, unknown> {
  return typeof value === "object" && value !== null && !Array.isArray(value);
}

function traceOutput(trace: FrontTraceLike | undefined): Record<string, unknown> | undefined {
  return trace && isRecord(trace.output) ? trace.output : undefined;
}

function nonNegativeInt(value: unknown): number | undefined {
  return typeof value === "number" && Number.isFinite(value) && value >= 0
    ? Math.floor(value)
    : undefined;
}

/** Count from an actual array or an already-measured number; undefined when neither. */
function countOf(value: readonly unknown[] | number | undefined): number | undefined {
  if (Array.isArray(value)) return value.length;
  return nonNegativeInt(value);
}

function stringArrayOf(value: unknown): string[] | undefined {
  return Array.isArray(value) && value.every((entry) => typeof entry === "string")
    ? value
    : undefined;
}

/** Criteria actually present, counting only entries with a usable method kind. */
function usableCriteria(criteria: readonly Criterion[]): Criterion[] {
  return criteria.filter((criterion) =>
    isRecord(criterion) && isRecord(criterion.method) && typeof criterion.method.kind === "string");
}

function itemsByMethodOf(criteria: readonly Criterion[]): Record<string, number> {
  const counts: Record<string, number> = {};
  for (const criterion of usableCriteria(criteria)) {
    const kind = criterion.method.kind;
    counts[kind] = (counts[kind] ?? 0) + 1;
  }
  return counts;
}

function hasOriginKey(criterion: Criterion, key: "quote" | "implied"): boolean {
  return isRecord(criterion.origin) && key in criterion.origin;
}

/**
 * Pure reducer from measured front facts to the Task 15 `FrontRun` metrics,
 * so the probe caller and the scorer never count the same thing twice.
 * Every field is emitted only from measured evidence: explicit facts
 * (the `FrontResult`/wrapper values documented on `FrontTraceFacts`)
 * first, then actual trace values, then counts over actual
 * criteria/examples/extras arrays. Nothing is inferred from message
 * text: `droppedItems` is the explicit fact or the frame trace's measured
 * `droppedItems`, `frameTurns` the explicit fact or a frame trace's
 * measured `attempts`, and `truncated` the OR of measured flags (wrapper
 * fact, frame trace, plan trace when present). With no evidence a field
 * stays undefined rather than claiming a zero. `planAccepted` is null for
 * the baseline arm and XS/S tiers (they plan nothing by construction),
 * else the explicit fact or the last plan trace's `accepted`.
 * `greenAtStartQuoted` is emitted only when criteria and `greenAtStart`
 * were both supplied, and counts, once per criterion, quote-origin
 * criteria in `greenAtStart` — on build kind only, otherwise 0.
 */
export function deriveFrontMetrics(facts: FrontTraceFacts): FrontMetrics {
  const traces = facts.traces ?? [];
  const frameTraces = traces.filter((trace) => trace.stage === "frame");
  const planTraces = traces.filter((trace) => trace.stage === "plan");
  const lastFrame = traceOutput(frameTraces[frameTraces.length - 1]);
  const traceCriteria = lastFrame && Array.isArray(lastFrame["criteria"])
    ? (lastFrame["criteria"] as Criterion[])
    : undefined;
  const criteriaEvidence = facts.criteria ?? traceCriteria;
  const criteria = criteriaEvidence ? usableCriteria(criteriaEvidence) : undefined;

  const problems = countOf(facts.problems) ?? stringArrayOf(lastFrame?.["problems"])?.length;
  const droppedItems = nonNegativeInt(facts.droppedItems)
    ?? nonNegativeInt(lastFrame?.["droppedItems"]);

  let frameTurns = nonNegativeInt(facts.frameTurns);
  if (frameTurns === undefined) {
    for (let index = frameTraces.length - 1; index >= 0; index -= 1) {
      frameTurns = nonNegativeInt(traceOutput(frameTraces[index])?.["attempts"]);
      if (frameTurns !== undefined) break;
    }
  }

  const truncatedFlags: boolean[] = [];
  if (typeof facts.truncated === "boolean") truncatedFlags.push(facts.truncated);
  for (const trace of [...frameTraces, ...planTraces]) {
    const flag = traceOutput(trace)?.["truncated"];
    if (typeof flag === "boolean") truncatedFlags.push(flag);
  }
  const truncated = truncatedFlags.length === 0 ? undefined : truncatedFlags.some(Boolean);

  const traceExamples = lastFrame && Array.isArray(lastFrame["examples"])
    ? lastFrame["examples"].length
    : undefined;
  const examples = countOf(facts.examples)
    ?? traceExamples
    ?? criteria?.filter((criterion) => criterion.method.kind === "example").length;

  const greenSet = facts.greenAtStart ? new Set(facts.greenAtStart) : undefined;
  const greenAtStartQuoted = criteria && greenSet && facts.taskKind
    ? (facts.taskKind === "build"
      ? criteria.filter((criterion) =>
        greenSet.has(criterion.id) && hasOriginKey(criterion, "quote")).length
      : 0)
    : undefined;

  let planAccepted: boolean | null | undefined;
  if (facts.arm === "baseline" || facts.tier === "XS" || facts.tier === "S") {
    planAccepted = null;
  } else if (typeof facts.planAccepted === "boolean") {
    planAccepted = facts.planAccepted;
  } else {
    for (let index = planTraces.length - 1; index >= 0; index -= 1) {
      const accepted = traceOutput(planTraces[index])?.["accepted"];
      if (typeof accepted === "boolean") {
        planAccepted = accepted;
        break;
      }
    }
  }

  return {
    tier: facts.tier ?? null,
    frameTurns,
    truncated,
    problems,
    droppedItems,
    itemsByMethod: criteria ? itemsByMethodOf(criteria) : undefined,
    examples,
    judged: criteria?.filter((criterion) => criterion.method.kind === "judged_at_review").length,
    implied: criteria?.filter((criterion) => hasOriginKey(criterion, "implied")).length,
    extras: countOf(facts.extras),
    greenAtStartQuoted,
    planAccepted,
    startCheckMs: typeof facts.startCheckMs === "number" && Number.isFinite(facts.startCheckMs) && facts.startCheckMs >= 0
      ? facts.startCheckMs
      : undefined,
  };
}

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
  // Legacy records carry `observation` on the step; current `PlanStep` has none.
  const first: unknown = run.steps?.[0];
  const observation = isRecord(first) ? first["observation"] : undefined;
  return typeof observation === "string" && observation.trim() ? observation : undefined;
}

const EXECUTABLE_METHODS: ReadonlySet<string> = new Set([
  "command", "example", "named_test", "browser_probe",
]);

/** V2 step-one closes, when the first step is V2-shaped and criteria are recorded. */
function v2StepOneCloses(run: FrontRunInput): string[] | undefined {
  const first: unknown = run.steps?.[0];
  if (!isRecord(first) || !Array.isArray(first["closes"]) || !Array.isArray(run.criteriaDetail)) {
    return undefined;
  }
  return first["closes"].filter((id): id is string => typeof id === "string");
}

function criteriaById(run: FrontRunInput): Map<string, Criterion> {
  const byId = new Map<string, Criterion>();
  for (const criterion of run.criteriaDetail ?? []) {
    if (isRecord(criterion) && typeof criterion.id === "string") byId.set(criterion.id, criterion);
  }
  return byId;
}

/**
 * Actual V2 step-one runnability: step 1 is runnable only when its `closes`
 * name a recorded executable criterion. Undefined for legacy-shaped steps
 * or runs without recorded criteria, where the caller's flag stands.
 */
function v2StepOneRunnable(run: FrontRunInput): boolean | undefined {
  const closes = v2StepOneCloses(run);
  if (closes === undefined) return undefined;
  const byId = criteriaById(run);
  return closes.some((id) => {
    const criterion = byId.get(id);
    return criterion !== undefined
      && isRecord(criterion.method)
      && EXECUTABLE_METHODS.has(criterion.method.kind);
  });
}

/**
 * Method kinds actually closed by V2 step 1. Legacy observation kinds map
 * exactly: `command`→`command`, `browser_probe`→`browser_probe`,
 * `file`→`file_present`; broader runnability is `stepOneRunnable`'s job.
 */
function v2StepOneMethodKinds(run: FrontRunInput): Set<string> | undefined {
  const closes = v2StepOneCloses(run);
  if (closes === undefined) return undefined;
  const byId = criteriaById(run);
  const kinds = new Set<string>();
  for (const id of closes) {
    const criterion = byId.get(id);
    if (criterion && isRecord(criterion.method) && typeof criterion.method.kind === "string") {
      kinds.add(criterion.method.kind);
    }
  }
  return kinds;
}

const LEGACY_OBSERVATION_METHOD: Record<string, string> = {
  command: "command",
  browser_probe: "browser_probe",
  file: "file_present",
};

/**
 * Counts `scoreFrontRun` can fill without inventing measurements, using
 * the same single reducer as the wiring pass: explicit caller metrics
 * win, otherwise counts over the actual `criteriaDetail` when recorded.
 * There is deliberately no fallback to the recorded `methods` map — that
 * field stays on the record as-is, and a run without recorded criteria
 * claims no new metrics. `planAccepted` is forced null on arms/tiers
 * that plan nothing and is never inferred from steps alone, so scoring
 * an old record never claims a new plan ran.
 */
function filledMetrics(run: FrontRunInput): Partial<FrontRun> {
  const filled: Partial<FrontRun> = {};
  if (Array.isArray(run.criteriaDetail)) {
    const derived = deriveFrontMetrics({ criteria: run.criteriaDetail });
    if (run.itemsByMethod === undefined) filled.itemsByMethod = derived.itemsByMethod;
    if (run.examples === undefined) filled.examples = derived.examples;
    if (run.judged === undefined) filled.judged = derived.judged;
    if (run.implied === undefined) filled.implied = derived.implied;
  }
  if (run.arm === "baseline" || run.tier === "XS" || run.tier === "S") {
    filled.planAccepted = null;
  }
  return filled;
}

/**
 * Fill `checks` for each `expect` key present on the spec. A run passes
 * only when every check holds and at least one criterion is executable.
 * Runs that plan nothing — the baseline arm and front tiers XS/S — are
 * scored like the baseline: the step-only expectations
 * (`stepOneObservation`, `maxSteps`, the every-step-predicted rule and
 * `stepOneRunnable`) are omitted from `checks` entirely (the v1 key set
 * for those records) and the run passes on contract-only checks.
 * Planning runs (M/L, and legacy front records with no tier recorded,
 * which keep their v1 keys) require step evidence: `stepOneRunnable`
 * is always checked and every step must be predicted. `commandsRunnable`
 * gates every arm and `commandIncludes` matches the final contract
 * commands (`run.commands`) in both arms.
 *
 * Step-one scoring is V2-aware: when step 1 is V2-shaped (`closes`) and
 * criteria are recorded, `stepOneRunnable` and a `stepOneObservation`
 * expectation use the actual closes and criterion methods, never a legacy
 * observation string. Legacy-shaped steps keep the old observation checks
 * unchanged, so old records remain readable and score the same as before.
 * The Task 15 metrics are filled by `filledMetrics` (see its precedence);
 * no check key is added for them.
 */
export function scoreFrontRun(spec: FrontProbeSpec, run: FrontRunInput): FrontRun {
  const expect = spec.expect ?? {};
  const plansNothing = run.arm === "baseline" || run.tier === "XS" || run.tier === "S";
  const checks: Record<string, boolean> = {};
  const stepOneRunnable = v2StepOneRunnable(run) ?? run.stepOneRunnable;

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
  if (!plansNothing && expect.stepOneObservation !== undefined) {
    const v2Kinds = v2StepOneMethodKinds(run);
    checks.stepOneObservation = v2Kinds !== undefined
      ? v2Kinds.has(LEGACY_OBSERVATION_METHOD[expect.stepOneObservation] ?? "")
      : observationKind(stepOneObservationOf(run)) === expect.stepOneObservation;
  }
  if (!plansNothing && expect.maxSteps !== undefined) {
    checks.maxSteps = run.stepCount <= expect.maxSteps;
  }
  checks.commandsRunnable = run.commandsRunnable;
  if (!plansNothing) {
    checks.stepOneRunnable = stepOneRunnable;
  }

  const passed = run.executable >= 1
    && (plansNothing || run.everyStepPredicted)
    && Object.values(checks).every(Boolean);
  return {
    ...run,
    ...filledMetrics(run),
    stepOneRunnable,
    checks,
    passed,
  };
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
