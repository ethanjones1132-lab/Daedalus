/**
 * Contract mutation scoring (Task 15, independent portion).
 *
 * A mutation run holds one generated contract fixed and evaluates its
 * executable criteria against the reference workspace and each mutant
 * workspace. A mutant is killed only by a criterion that passes on the
 * reference and fails on the mutant, matched by exact criterion id: a
 * mutant failing a criterion the reference also fails proves nothing
 * about the contract, and a criterion with no outcome on the mutant is
 * missing evidence, not a kill. The runner that produces outcomes lives
 * in the later CLI piece; this module owns the kill predicate and the
 * per-arm aggregation so every arm is scored the same way.
 */
export type MutationArm = "floor" | "front" | "front-ex";

/** One executable criterion's verdict on one workspace. `passed` is true only on a pass. */
export interface CriterionOutcome {
  criterionId: string;
  passed: boolean;
}

export interface MutationMutantResult {
  name: string;
  killed: boolean;
}

/** One probe/arm/repeat mutation result, as written by the mutation runner. */
export interface MutationRun {
  probeId: string;
  arm: MutationArm;
  repeat: number;
  /** Share (0..1) of applicable executable criteria passing on the reference. */
  referencePass: number;
  mutants: MutationMutantResult[];
  /**
   * Applicable executable criteria: the denominator for `referencePass`.
   * It counts criteria that errored or produced no outcome too, so a
   * missing observation never inflates the share; such criteria simply
   * have no outcome anywhere and therefore cannot kill a mutant.
   */
  executable: number;
}

export interface MutationArmSummary {
  mutationScore: number;
  referencePass: number;
  spread: number;
}

export interface MutationSummary {
  byArm: Record<string, MutationArmSummary>;
}

/**
 * Outcome by criterion id. Ids are expected unique within one evaluation;
 * if a caller repeats an id, the last outcome wins, deterministically.
 */
function outcomesById(outcomes: CriterionOutcome[]): Map<string, boolean> {
  const byId = new Map<string, boolean>();
  for (const outcome of outcomes) byId.set(outcome.criterionId, outcome.passed);
  return byId;
}

/**
 * The criteria that kill a mutant: ids passing on the reference whose
 * mutant outcome exists and fails, in reference-outcome order. A
 * criterion the reference fails never kills, and neither does a
 * criterion the mutant was not evaluated on.
 */
export function killingCriteria(
  referenceOutcomes: CriterionOutcome[],
  mutantOutcomes: CriterionOutcome[],
): string[] {
  const mutantById = outcomesById(mutantOutcomes);
  const killedBy: string[] = [];
  for (const [criterionId, referencePassed] of outcomesById(referenceOutcomes)) {
    if (!referencePassed) continue;
    const mutantPassed = mutantById.get(criterionId);
    if (mutantPassed === undefined || mutantPassed) continue;
    killedBy.push(criterionId);
  }
  return killedBy;
}

/** A mutant is killed only by a criterion that passes on the reference. */
export function mutantKilled(
  referenceOutcomes: CriterionOutcome[],
  mutantOutcomes: CriterionOutcome[],
): boolean {
  return killingCriteria(referenceOutcomes, mutantOutcomes).length > 0;
}

/**
 * Build one run from criterion-level evidence. `referencePass` is the
 * passing share of the reference outcomes over `executable`. Kill
 * evidence is outcomes only: a criterion with no outcome (errored,
 * unobserved, unsupported) never kills, but when the caller supplies
 * the full applicable count as `executable` it still counts in that
 * denominator instead of inflating the share. Without `executable`,
 * the denominator defaults to the measured reference outcomes.
 */
export function scoreMutationRun(input: {
  probeId: string;
  arm: MutationArm;
  repeat: number;
  referenceOutcomes: CriterionOutcome[];
  mutants: Array<{ name: string; outcomes: CriterionOutcome[] }>;
  executable?: number;
}): MutationRun {
  if (!input.probeId.trim()) throw new Error("probeId must not be empty");
  if (!Number.isInteger(input.repeat) || input.repeat < 1) {
    throw new Error("repeat must be a positive integer");
  }
  if (input.executable !== undefined && (!Number.isInteger(input.executable) || input.executable < 0)) {
    throw new Error("executable must be a non-negative integer");
  }
  const referenceById = outcomesById(input.referenceOutcomes);
  const executable = input.executable ?? referenceById.size;
  const passed = [...referenceById.values()].filter(Boolean).length;
  if (passed > executable) {
    throw new Error("executable must cover every passing reference outcome");
  }
  return {
    probeId: input.probeId,
    arm: input.arm,
    repeat: input.repeat,
    referencePass: executable === 0 ? 0 : passed / executable,
    executable,
    mutants: input.mutants.map((mutant) => ({
      name: mutant.name,
      killed: mutantKilled(input.referenceOutcomes, mutant.outcomes),
    })),
  };
}

/**
 * Killed share of one run, or null when the run has no mutants to
 * score. The per-arm `mutationScore` pools counts instead of averaging
 * this; this per-run ratio is what the repeat spread ranges over.
 */
export function mutationScoreOfRun(run: MutationRun): number | null {
  if (run.mutants.length === 0) return null;
  return run.mutants.filter((mutant) => mutant.killed).length / run.mutants.length;
}

function mean(values: number[]): number {
  return values.reduce((sum, value) => sum + value, 0) / values.length;
}

/**
 * Per-arm aggregation. `mutationScore` pools the arm's runs: total
 * killed mutants over total mutants, so a run with more mutants weighs
 * more (it is not the mean of per-run ratios). `referencePass` is the
 * conventional mean of per-run reference shares over runs with at
 * least one executable criterion; a run with an empty denominator
 * contributes no evidence to that mean instead of counting as a zero.
 * `spread` is the repeat spread: per arm per probe, max minus min
 * per-run mutation score across scored repeats (one scored repeat
 * spreads 0), averaged over probes with at least one scored run; a
 * probe with no scored run contributes no evidence. Empty denominators
 * fall back to 0, and no runs gives `{ byArm: {} }`.
 */
export function scoreMutation(runs: MutationRun[]): MutationSummary {
  const byArmRuns = new Map<string, MutationRun[]>();
  for (const run of runs) {
    const group = byArmRuns.get(run.arm) ?? [];
    group.push(run);
    byArmRuns.set(run.arm, group);
  }

  const byArm: Record<string, MutationArmSummary> = {};
  for (const [arm, group] of byArmRuns) {
    let killed = 0;
    let mutants = 0;
    for (const run of group) {
      killed += run.mutants.filter((mutant) => mutant.killed).length;
      mutants += run.mutants.length;
    }
    const mutationScore = mutants === 0 ? 0 : killed / mutants;

    const referencePasses = group.filter((run) => run.executable > 0).map((run) => run.referencePass);
    const referencePass = referencePasses.length === 0 ? 0 : mean(referencePasses);

    const scoresByProbe = new Map<string, number[]>();
    for (const run of group) {
      const score = mutationScoreOfRun(run);
      if (score === null) continue;
      const probeScores = scoresByProbe.get(run.probeId) ?? [];
      probeScores.push(score);
      scoresByProbe.set(run.probeId, probeScores);
    }
    const spreads = [...scoresByProbe.values()]
      .map((probeScores) => Math.max(...probeScores) - Math.min(...probeScores));
    const spread = spreads.length === 0 ? 0 : mean(spreads);

    byArm[arm] = { mutationScore, referencePass, spread };
  }

  return { byArm };
}
