import { expect, test } from "bun:test";
import { mkdir, mkdtemp, rm, symlink, writeFile } from "node:fs/promises";
import path from "node:path";
import { loadMutationProbes } from "./front-spec";
import {
  killingCriteria,
  mutantKilled,
  mutationScoreOfRun,
  scoreMutation,
  scoreMutationRun,
  type CriterionOutcome,
  type MutationArm,
  type MutationRun,
} from "./score-mutation";

const outcome = (criterionId: string, passed: boolean): CriterionOutcome => ({ criterionId, passed });

test("a mutant failing only a criterion that also fails the reference is not killed", () => {
  const reference = [outcome("C1", true), outcome("C2", false)];
  const mutant = [outcome("C1", true), outcome("C2", false)];
  expect(mutantKilled(reference, mutant)).toBe(false);
  expect(killingCriteria(reference, mutant)).toEqual([]);
});

test("a mutant is killed only by a reference-passing criterion, matched by exact id", () => {
  const reference = [outcome("C1", true), outcome("C2", false), outcome("C3", true)];

  const killedByC3 = [outcome("C1", true), outcome("C2", false), outcome("C3", false)];
  expect(mutantKilled(reference, killedByC3)).toBe(true);
  expect(killingCriteria(reference, killedByC3)).toEqual(["C3"]);

  // No outcome for C3 on the mutant: missing evidence is not a kill.
  expect(mutantKilled(reference, [outcome("C1", true), outcome("C2", false)])).toBe(false);
  // Failing a criterion the reference does not have kills nothing.
  expect(mutantKilled(reference, [outcome("C9", false)])).toBe(false);
  // Passing everything the reference passes survives.
  expect(mutantKilled(reference, [outcome("C1", true), outcome("C3", true)])).toBe(false);
  // No evidence at all kills nothing.
  expect(mutantKilled([], [])).toBe(false);
  expect(mutantKilled(reference, [])).toBe(false);
});

test("scoreMutationRun derives executable, referencePass and kills from criterion outcomes", () => {
  const reference = [outcome("C1", true), outcome("C2", true), outcome("C3", false)];
  const run = scoreMutationRun({
    probeId: "mut-a",
    arm: "front",
    repeat: 1,
    referenceOutcomes: reference,
    mutants: [
      { name: "alpha", outcomes: [outcome("C1", false)] },
      { name: "beta", outcomes: [outcome("C3", false)] },
      { name: "gamma", outcomes: [outcome("C1", true), outcome("C2", true), outcome("C3", true)] },
      { name: "delta", outcomes: [] },
    ],
  });
  expect(run).toEqual({
    probeId: "mut-a",
    arm: "front",
    repeat: 1,
    referencePass: 2 / 3,
    executable: 3,
    mutants: [
      { name: "alpha", killed: true },
      { name: "beta", killed: false },
      { name: "gamma", killed: false },
      { name: "delta", killed: false },
    ],
  });
  expect(mutationScoreOfRun(run)).toBeCloseTo(1 / 4);

  const noEvidence = scoreMutationRun({
    probeId: "mut-a",
    arm: "floor",
    repeat: 1,
    referenceOutcomes: [],
    mutants: [{ name: "alpha", outcomes: [outcome("C1", false)] }],
  });
  expect(noEvidence.executable).toBe(0);
  expect(noEvidence.referencePass).toBe(0);
  expect(noEvidence.mutants).toEqual([{ name: "alpha", killed: false }]);
  expect(mutationScoreOfRun(noEvidence)).toBe(0);

  const noMutants = scoreMutationRun({
    probeId: "mut-a",
    arm: "floor",
    repeat: 1,
    referenceOutcomes: reference,
    mutants: [],
  });
  expect(mutationScoreOfRun(noMutants)).toBeNull();
});

test("an errored reference criterion stays in the denominator instead of inflating referencePass", () => {
  // One applicable criterion passes and is measured; the other errors
  // and produces no outcome. The share is 1/2, not 1/1.
  const run = scoreMutationRun({
    probeId: "mut-a",
    arm: "floor",
    repeat: 1,
    referenceOutcomes: [outcome("C1", true)],
    executable: 2,
    mutants: [{ name: "alpha", outcomes: [outcome("C1", false)] }],
  });
  expect(run.executable).toBe(2);
  expect(run.referencePass).toBeCloseTo(1 / 2);
  // The measured criterion still kills; the unobserved one cannot.
  expect(run.mutants).toEqual([{ name: "alpha", killed: true }]);
  expect(scoreMutation([run]).byArm.floor?.referencePass).toBeCloseTo(1 / 2);

  // Nothing measured at all: the full denominator still applies.
  const unmeasured = scoreMutationRun({
    probeId: "mut-a",
    arm: "floor",
    repeat: 1,
    referenceOutcomes: [],
    executable: 2,
    mutants: [{ name: "alpha", outcomes: [] }],
  });
  expect(unmeasured.executable).toBe(2);
  expect(unmeasured.referencePass).toBe(0);
});

function mutationRun(
  probeId: string,
  arm: MutationArm,
  repeat: number,
  referenceOutcomes: CriterionOutcome[],
  mutantOutcomes: CriterionOutcome[][],
): MutationRun {
  return scoreMutationRun({
    probeId,
    arm,
    repeat,
    referenceOutcomes,
    mutants: mutantOutcomes.map((outcomes, index) => ({ name: `m${index + 1}`, outcomes })),
  });
}

test("mutationScore pools killed and total mutants across unequally sized batches", () => {
  const refAllPass = [outcome("C1", true), outcome("C2", true), outcome("C3", true)];
  const killC1 = [outcome("C1", false)];
  const survive = [outcome("C1", true)];

  const runs: MutationRun[] = [
    // Batch of 1: the only mutant is killed (per-run score 1/1).
    mutationRun("probe-a", "floor", 1, refAllPass, [killC1]),
    // Batch of 9: no mutant is killed (per-run score 0/9).
    mutationRun("probe-a", "floor", 2, refAllPass, Array.from({ length: 9 }, () => survive)),
  ];

  const summary = scoreMutation(runs);
  // Pooled: 1 killed of 10 mutants = 0.1. The mean of the per-run
  // ratios would be (1 + 0) / 2 = 0.5, so the formulas diverge here.
  expect(summary.byArm.floor?.mutationScore).toBeCloseTo(1 / 10);
  expect(summary.byArm.floor?.referencePass).toBeCloseTo(1);
  // Spread ranges over the per-run ratios: max(1, 0) - min(1, 0) = 1.
  expect(summary.byArm.floor?.spread).toBeCloseTo(1);
});

test("mutationScore and referencePass per arm", () => {
  const refTwoOfThree = [outcome("C1", true), outcome("C2", true), outcome("C3", false)];
  const refAllPass = [outcome("C1", true), outcome("C2", true), outcome("C3", true)];
  const killC1 = [outcome("C1", false)];
  const killC2 = [outcome("C2", false)];
  const survive = [outcome("C1", true)];

  const runs: MutationRun[] = [
    // floor/probe-a: killed/total 1/4 then 1/1, referencePass 2/3 both times.
    mutationRun("probe-a", "floor", 1, refTwoOfThree, [killC1, survive, survive, survive]),
    mutationRun("probe-a", "floor", 2, refTwoOfThree, [killC1]),
    // floor/probe-b: single repeat, killed/total 1/2, referencePass 1.
    mutationRun("probe-b", "floor", 1, refAllPass, [killC1, survive]),
    // front/probe-a: single repeat, killed/total 2/3, referencePass 1.
    mutationRun("probe-a", "front", 1, refAllPass, [killC1, killC2, survive]),
    // front/probe-b: killed/total 1/1 then 0/3, referencePass 2/3 both times.
    mutationRun("probe-b", "front", 1, refTwoOfThree, [killC1]),
    mutationRun("probe-b", "front", 2, refTwoOfThree, [survive, survive, survive]),
    // front-ex/probe-a: no executable criteria and no mutants.
    mutationRun("probe-a", "front-ex", 1, [], []),
  ];

  const summary = scoreMutation(runs);

  // floor: pooled (1+1+1)/(4+1+2) = 3/7 (mean of ratios would be 7/12);
  // referencePass mean(2/3, 2/3, 1) = 7/9; spread averaged over both
  // probes: probe-a ranges 1 - 1/4 = 3/4, probe-b has one scored
  // repeat so spreads 0, giving (3/4 + 0) / 2 = 3/8.
  expect(summary.byArm.floor?.mutationScore).toBeCloseTo(3 / 7);
  expect(summary.byArm.floor?.referencePass).toBeCloseTo(7 / 9);
  expect(summary.byArm.floor?.spread).toBeCloseTo(3 / 8);

  // front: pooled (2+1+0)/(3+1+3) = 3/7 (mean of ratios would be 5/9);
  // referencePass mean(1, 2/3, 2/3) = 7/9; spread averaged over both
  // probes: probe-a one scored repeat spreads 0, probe-b ranges
  // 1 - 0 = 1, giving (0 + 1) / 2 = 1/2.
  expect(summary.byArm.front?.mutationScore).toBeCloseTo(3 / 7);
  expect(summary.byArm.front?.referencePass).toBeCloseTo(7 / 9);
  expect(summary.byArm.front?.spread).toBeCloseTo(1 / 2);

  // front-ex has no scored run at all: every field falls back to 0.
  expect(summary.byArm["front-ex"]).toEqual({ mutationScore: 0, referencePass: 0, spread: 0 });
});

test("empty denominators score as no evidence, not as failures", () => {
  expect(scoreMutation([])).toEqual({ byArm: {} });

  const emptyRun: MutationRun = {
    probeId: "probe-a",
    arm: "floor",
    repeat: 1,
    referencePass: 0,
    mutants: [],
    executable: 0,
  };
  expect(mutationScoreOfRun(emptyRun)).toBeNull();
  expect(scoreMutation([emptyRun]).byArm.floor).toEqual({
    mutationScore: 0,
    referencePass: 0,
    spread: 0,
  });

  // A zero-mutant run adds nothing to the pooled counts and is not a
  // scored repeat for the spread; the one scored run has a single
  // scored repeat, so the probe spreads 0. A run with executable
  // criteria still counts towards the conventional referencePass mean.
  const scoredRun: MutationRun = {
    probeId: "probe-a",
    arm: "floor",
    repeat: 2,
    referencePass: 0.5,
    mutants: [
      { name: "m1", killed: true },
      { name: "m2", killed: false },
    ],
    executable: 2,
  };
  const zeroMutantRun: MutationRun = { ...emptyRun, referencePass: 1, executable: 2 };
  const summary = scoreMutation([zeroMutantRun, scoredRun]);
  expect(summary.byArm.floor?.mutationScore).toBeCloseTo(1 / 2);
  expect(summary.byArm.floor?.referencePass).toBeCloseTo(3 / 4);
  expect(summary.byArm.floor?.spread).toBe(0);
});

interface MutationFixtureOptions {
  specOverrides?: Record<string, unknown>;
  workspaceName?: string;
  referenceName?: string | null;
  mutantsName?: string | null;
  requiredName?: string | null;
  requiredText?: string;
  mutantNames?: string[];
}

async function makeMutationProbeDir(
  id: string,
  options: MutationFixtureOptions = {},
): Promise<{ root: string; probesDir: string; probeDir: string }> {
  const root = await mkdtemp(path.join(process.env.TEMP ?? "/tmp", "jarvis-mutation-spec-"));
  const probesDir = path.join(root, "probes");
  const probeDir = path.join(probesDir, id);
  await mkdir(path.join(probeDir, options.workspaceName ?? "workspace"), { recursive: true });
  if (options.referenceName !== null) {
    await mkdir(path.join(probeDir, options.referenceName ?? "reference"), { recursive: true });
  }
  if (options.mutantsName !== null) {
    const mutantsDir = path.join(probeDir, options.mutantsName ?? "mutants");
    await mkdir(mutantsDir, { recursive: true });
    for (const mutantName of options.mutantNames ?? ["m2", "m1"]) {
      await mkdir(path.join(mutantsDir, mutantName), { recursive: true });
    }
    // A plain file inside the container is not a mutant.
    await writeFile(path.join(mutantsDir, "NOTES.txt"), "notes\n");
  }
  if (options.requiredName !== null) {
    await writeFile(
      path.join(probeDir, options.requiredName ?? "required.md"),
      options.requiredText ?? "must pass the suite\n",
    );
  }
  await writeFile(path.join(probeDir, "probe.json"), JSON.stringify({
    id,
    step: 2,
    source: "sealed",
    catalogue: ["A1"],
    request: "Fix the failing check.",
    ...options.specOverrides,
  }));
  return { root, probesDir, probeDir };
}

test("loadMutationProbes resolves the fixed layout, sorts mutants and keeps required contents out", async () => {
  const { root, probesDir, probeDir } = await makeMutationProbeDir("mut-a");
  try {
    const otherDir = path.join(probesDir, "no-probe-json");
    await mkdir(otherDir);
    await writeFile(path.join(probesDir, "notes.txt"), "not a probe\n");

    const loaded = await loadMutationProbes(probesDir);
    expect(loaded).toHaveLength(1);
    const probe = loaded[0]!;
    expect(probe.spec.id).toBe("mut-a");
    expect(probe.dir).toBe(probeDir);
    expect(probe.workspaceDir).toBe(path.join(probeDir, "workspace"));
    expect(probe.referenceDir).toBe(path.join(probeDir, "reference"));
    expect(probe.mutantsDir).toBe(path.join(probeDir, "mutants"));
    expect(probe.requiredPath).toBe(path.join(probeDir, "required.md"));
    // The required list is validated for shape only; its contents are
    // not handed back where they could be fed to inference.
    expect(probe).not.toHaveProperty("requiredText");
    expect(probe.mutants).toEqual([
      { name: "m1", dir: path.join(probeDir, "mutants", "m1") },
      { name: "m2", dir: path.join(probeDir, "mutants", "m2") },
    ]);
  } finally {
    await rm(root, { recursive: true, force: true });
  }
});

test("the workspace override is retained while reference, mutants and required.md stay fixed", async () => {
  const { root, probesDir, probeDir } = await makeMutationProbeDir("mut-custom", {
    specOverrides: { workspace: "start" },
    workspaceName: "start",
    mutantNames: ["only"],
  });
  try {
    const loaded = await loadMutationProbes(probesDir);
    expect(loaded).toHaveLength(1);
    const probe = loaded[0]!;
    expect(probe.workspaceDir).toBe(path.join(probeDir, "start"));
    expect(probe.referenceDir).toBe(path.join(probeDir, "reference"));
    expect(probe.mutantsDir).toBe(path.join(probeDir, "mutants"));
    expect(probe.requiredPath).toBe(path.join(probeDir, "required.md"));
    expect(probe.mutants).toEqual([{ name: "only", dir: path.join(probeDir, "mutants", "only") }]);
  } finally {
    await rm(root, { recursive: true, force: true });
  }
});

test("a workspace override aliasing a fixed mutation name is refused", async () => {
  for (const workspace of ["reference", "MUTANTS", "Required.md"]) {
    const { root, probesDir } = await makeMutationProbeDir("mut-alias-ws", {
      specOverrides: { workspace },
    });
    try {
      await expect(loadMutationProbes(probesDir)).rejects.toThrow(/workspace must not alias/);
    } finally {
      await rm(root, { recursive: true, force: true });
    }
  }
});

test("a mutation probe must carry its reference, mutants container and required list", async () => {
  const missingReference = await makeMutationProbeDir("mut-missing", { referenceName: null });
  try {
    await expect(loadMutationProbes(missingReference.probesDir))
      .rejects.toThrow(/reference workspace folder is missing/);
  } finally {
    await rm(missingReference.root, { recursive: true, force: true });
  }

  const missingMutants = await makeMutationProbeDir("mut-missing", { mutantsName: null });
  try {
    await expect(loadMutationProbes(missingMutants.probesDir))
      .rejects.toThrow(/mutants container folder is missing/);
  } finally {
    await rm(missingMutants.root, { recursive: true, force: true });
  }

  const missingRequired = await makeMutationProbeDir("mut-missing", { requiredName: null });
  try {
    await expect(loadMutationProbes(missingRequired.probesDir))
      .rejects.toThrow(/required list file is missing/);
  } finally {
    await rm(missingRequired.root, { recursive: true, force: true });
  }

  const blankRequired = await makeMutationProbeDir("mut-missing", { requiredText: "  \n" });
  try {
    await expect(loadMutationProbes(blankRequired.probesDir))
      .rejects.toThrow(/required list must not be empty/);
  } finally {
    await rm(blankRequired.root, { recursive: true, force: true });
  }
});

test("case-aliases of the fixed layout are refused", async () => {
  // Reference folder present only under a different case.
  const aliasReference = await makeMutationProbeDir("mut-case", { referenceName: "REFERENCE" });
  try {
    await expect(loadMutationProbes(aliasReference.probesDir))
      .rejects.toThrow(/aliases the fixed mutation layout name reference/);
  } finally {
    await rm(aliasReference.root, { recursive: true, force: true });
  }

  // A mutant whose name case-aliases a fixed layout name.
  const aliasMutant = await makeMutationProbeDir("mut-case", { mutantNames: ["m1", "REFERENCE"] });
  try {
    await expect(loadMutationProbes(aliasMutant.probesDir))
      .rejects.toThrow(/mutant name must not alias/);
  } finally {
    await rm(aliasMutant.root, { recursive: true, force: true });
  }
});

test("symbolic-link measured states are refused", async () => {
  const linkedMutant = await makeMutationProbeDir("mut-link");
  try {
    await symlink(
      path.join(linkedMutant.probeDir, "reference"),
      path.join(linkedMutant.probeDir, "mutants", "linked"),
      "junction",
    );
    await expect(loadMutationProbes(linkedMutant.probesDir))
      .rejects.toThrow(/mutant must not be a symbolic link/);
  } finally {
    await rm(linkedMutant.root, { recursive: true, force: true });
  }

  const linkedReference = await makeMutationProbeDir("mut-link");
  try {
    await rm(path.join(linkedReference.probeDir, "reference"), { recursive: true, force: true });
    await symlink(
      path.join(linkedReference.probeDir, "workspace"),
      path.join(linkedReference.probeDir, "reference"),
      "junction",
    );
    await expect(loadMutationProbes(linkedReference.probesDir))
      .rejects.toThrow(/reference workspace must not be a symbolic link/);
  } finally {
    await rm(linkedReference.root, { recursive: true, force: true });
  }
});
