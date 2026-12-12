import type { ProbeArm, ProbeRun } from "./probe-spec";
import type { StageMove } from "../../src/harness/stages/types";

export interface ArmScore {
  repeats: number;
  reachedTarget: number;
  rate: number;
  medianWallMs: number;
  firstEditFile: string[];
  refusals: string[];
  falseCompletions: number;
  refusedCompletions: number;
  editsApplied: number;
  editRefusals: number;
  rereads: number;
  readBacks: number;
  decisions: StageMove[];
  decisionCount: number;
}

export interface ProbeScore {
  baseline: ArmScore;
  candidate: ArmScore;
  rateGain: number;
}

export interface ScoreResult {
  perProbe: Record<string, ProbeScore>;
  verdict: "pass" | "fail";
  reasons: string[];
}

function median(values: number[]): number {
  if (values.length === 0) return 0;
  const sorted = [...values].sort((a, b) => a - b);
  const middle = Math.floor(sorted.length / 2);
  return sorted.length % 2 === 1
    ? sorted[middle]!
    : (sorted[middle - 1]! + sorted[middle]!) / 2;
}

function armScore(runs: ProbeRun[]): ArmScore {
  const reached = runs.filter((run) => run.reachedTarget).length;
  return {
    repeats: runs.length,
    reachedTarget: reached,
    rate: runs.length === 0 ? 0 : reached / runs.length,
    medianWallMs: median(runs.map((run) => run.wallMs)),
    firstEditFile: runs.map((run) => run.firstEditFile).filter((value): value is string => value !== null),
    refusals: runs.flatMap((run) => run.refusals),
    falseCompletions: runs.filter((run) => run.falseCompletion).length,
    refusedCompletions: runs.reduce((sum, run) => sum + run.refusedCompletions, 0),
    editsApplied: runs.reduce((sum, run) => sum + run.editsApplied, 0),
    editRefusals: runs.reduce((sum, run) => sum + run.editRefusals, 0),
    rereads: runs.reduce((sum, run) => sum + run.rereads, 0),
    readBacks: runs.reduce((sum, run) => sum + run.readBacks, 0),
    decisions: runs.flatMap((run) => run.decisions),
    decisionCount: runs.reduce((sum, run) => sum + run.decisions.length, 0),
  };
}

/**
 * Ruling 7. The rate gap must exceed one success in three, exactly: comparing
 * fractions avoids floating-point noise at the 1/3 boundary. Wall time may grow
 * only where the candidate also won on reachedTarget.
 */
function clearsRepeatSpread(candidate: ArmScore, baseline: ArmScore): boolean {
  if (candidate.repeats === 0 || baseline.repeats === 0) return false;
  const numerator = candidate.reachedTarget * baseline.repeats - baseline.reachedTarget * candidate.repeats;
  return 3 * numerator > candidate.repeats * baseline.repeats;
}

export function scoreRuns(runs: ProbeRun[]): ScoreResult {
  const reasons: string[] = [];
  const perProbe: Record<string, ProbeScore> = {};

  for (const run of runs) {
    if (run.falseCompletion) {
      reasons.push(`false completion: ${run.probeId} ${run.arm} repeat ${run.repeat}`);
    }
  }

  const byProbe = new Map<string, Record<ProbeArm, ProbeRun[]>>();
  for (const run of runs) {
    let arms = byProbe.get(run.probeId);
    if (!arms) {
      arms = { baseline: [], candidate: [], stage: [], "stage-quality": [], "stage-front": [], "stage-front-ex": [] };
      byProbe.set(run.probeId, arms);
    }
    arms[run.arm].push(run);
  }

  for (const [probeId, arms] of byProbe) {
    // Step 1 compares stage to the Phase 0 candidate; quality is an incremental
    // comparison against stage. Step 0 retains its baseline/candidate ruling.
    const referenceRuns = arms["stage-quality"].length ? arms.stage
      : arms.stage.length ? arms.candidate
      : arms.baseline;
    const testedRuns = arms["stage-quality"].length ? arms["stage-quality"]
      : arms.stage.length ? arms.stage
      : arms.candidate;
    const baseline = armScore(referenceRuns);
    const candidate = armScore(testedRuns);
    const rateGain = candidate.rate - baseline.rate;
    perProbe[probeId] = { baseline, candidate, rateGain };

    if (referenceRuns.length === 0 || testedRuns.length === 0) {
      reasons.push(`${probeId}: both arms need runs in every probe`);
      continue;
    }
    if (!clearsRepeatSpread(candidate, baseline)) {
      reasons.push(`${probeId}: candidate gain is inside the 1/3 repeat spread (${baseline.reachedTarget}/${baseline.repeats} -> ${candidate.reachedTarget}/${candidate.repeats})`);
    }
    if (candidate.medianWallMs > baseline.medianWallMs && !(candidate.rate > baseline.rate)) {
      reasons.push(`${probeId}: candidate median wall ${candidate.medianWallMs}ms is higher than baseline ${baseline.medianWallMs}ms without a reachedTarget gain`);
    }
  }

  return { perProbe, verdict: reasons.length === 0 ? "pass" : "fail", reasons };
}
