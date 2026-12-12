import { expect, test } from "bun:test";
import { symlinkSync } from "node:fs";
import { mkdir, mkdtemp, readdir, rm, writeFile } from "node:fs/promises";
import path from "node:path";
import { createLedger, renderStateCard } from "../../src/harness/work-ledger";
import { loadFrontProbes, type FrontProbeSpec } from "./front-spec";
import { assertMakerStateCard, MAKER_STATE_CARD_LINE, makerRequestMessages } from "./maker-state-card-check";
import { copyWorkspaceToTemp, copyWorkspaceTree, readTextWorkspace, removeTree, runGrantedStartChecks } from "./run-probes";
import { parseArgs, renderReview } from "./run-front-probes";
import type { AcceptExample, ContractCommand, Criterion } from "../../src/harness/stages/types";
import type { FrontRun } from "./score-front";
import type { WorkLedger } from "../../src/harness/work-ledger";
import { completeSeedLedger, deliveredReport, loadProbes, probeApprovesCheck, stageDecisionCause, workspaceDelta } from "./probe-spec";

const serverRoot = path.resolve(import.meta.dir, "../..");

test("a one-line edit counts one added and one removed line", () => {
  const before = new Map([["a.ts", "x\ny\n"]]);
  const after = new Map([["a.ts", "x\nz\n"]]);
  expect(workspaceDelta(before, after)).toEqual({ added: 1, removed: 1, changedFiles: ["a.ts"] });
});

test("a new file counts every line as added", () => {
  const before = new Map<string, string>();
  const after = new Map([["b.ts", "1\n2\n3"]]);
  expect(workspaceDelta(before, after)).toEqual({ added: 3, removed: 0, changedFiles: ["b.ts"] });
});

test("unchanged files are not listed", () => {
  const files = new Map([["a.ts", "x\ny\n"], ["b.ts", "1\n2\n3"]]);
  expect(workspaceDelta(files, new Map(files))).toEqual({ added: 0, removed: 0, changedFiles: [] });
});

test("a deleted file counts every line as removed", () => {
  const before = new Map([["gone.ts", "1\n2\n"], ["dup.ts", "x\nx\n"]]);
  const after = new Map([["dup.ts", "x\nx\n"]]);
  expect(workspaceDelta(before, after)).toEqual({ added: 0, removed: 2, changedFiles: ["gone.ts"] });
});

test("workspaceDelta counts duplicate-line multiplicity per file", () => {
  const file = "dup.ts";
  expect(workspaceDelta(new Map([[file, "x\nx\nx\n"]]), new Map([[file, "x\n"]])))
    .toEqual({ added: 0, removed: 2, changedFiles: [file] });
  expect(workspaceDelta(new Map([[file, "x\n"]]), new Map([[file, "x\nx\nx\n"]])))
    .toEqual({ added: 2, removed: 0, changedFiles: [file] });
});

test("readTextWorkspace skips .venv contents and .tsbuildinfo files", async () => {
  const root = await mkdtemp(path.join(process.env.TEMP ?? "/tmp", "jarvis-probe-workspace-"));
  try {
    await writeFile(path.join(root, "normal.txt"), "hello\n");
    await mkdir(path.join(root, ".venv", "lib"), { recursive: true });
    await writeFile(path.join(root, ".venv", "lib", "site.txt"), "noise\n");
    await writeFile(path.join(root, "x.tsbuildinfo"), "{}\n");
    const files = await readTextWorkspace(root);
    expect([...files.keys()]).toEqual(["normal.txt"]);
    expect(files.get("normal.txt")).toBe("hello\n");
  } finally {
    await rm(root, { recursive: true, force: true });
  }
});

test("Step 1 probes accept an omitted budget with the one-segment defaults", async () => {
  const root = await mkdtemp(path.join(process.env.TEMP ?? "/tmp", "jarvis-probe-spec-"));
  try {
    const probeDir = path.join(root, "s1-default-budget");
    await mkdir(probeDir);
    await writeFile(path.join(probeDir, "probe.json"), JSON.stringify({
      id: "s1-default-budget",
      step: 1,
      source: "replay",
      catalogue: ["C1"],
      reconstruction: "synthetic Step 1 replay",
      request: "Complete the replay.",
      target: { delivered: true },
    }));
    await expect(loadProbes(root)).resolves.toMatchObject([{ budget: { requests: 40, wallMs: 900_000 } }]);
  } finally {
    await rm(root, { recursive: true, force: true });
  }
});

async function makeFrontProbeDir(id: string, probeJson: string): Promise<{ root: string; probesDir: string }> {
  const root = await mkdtemp(path.join(process.env.TEMP ?? "/tmp", "jarvis-front-spec-"));
  const probesDir = path.join(root, "probes");
  const probeDir = path.join(probesDir, id);
  await mkdir(probeDir, { recursive: true });
  await writeFile(path.join(probeDir, "probe.json"), probeJson);
  return { root, probesDir };
}

function frontProbeJson(id: string, overrides: Record<string, unknown> = {}): string {
  return JSON.stringify({
    id,
    step: 2,
    source: "sealed",
    catalogue: ["A1"],
    request: "Fix the failing check.",
    ...overrides,
  });
}

test("a malformed front probe.json error names the file", async () => {
  const { root, probesDir } = await makeFrontProbeDir("front-bad-json", "{not json");
  try {
    await expect(loadFrontProbes(probesDir)).rejects.toThrow(/probe\.json.*invalid JSON/);
  } finally {
    await rm(root, { recursive: true, force: true });
  }
});

test("front workspace must be a plain folder name", async () => {
  for (const workspace of ["../escape", "a/b", "a\\b", "..", ".", "C:evil", "C:\\evil", "", "  ", " starting-files", "starting-files ", "\tstarting-files"]) {
    const { root, probesDir } = await makeFrontProbeDir(
      "front-ws",
      frontProbeJson("front-ws", { workspace }),
    );
    try {
      await expect(loadFrontProbes(probesDir)).rejects.toThrow(/workspace must be a plain folder name/);
    } finally {
      await rm(root, { recursive: true, force: true });
    }
  }

  const { root, probesDir } = await makeFrontProbeDir(
    "front-ws-ok",
    frontProbeJson("front-ws-ok", { workspace: "starting-files" }),
  );
  try {
    const loaded = await loadFrontProbes(probesDir);
    expect(loaded).toHaveLength(1);
    expect(loaded[0]!.spec.workspace).toBe("starting-files");
  } finally {
    await rm(root, { recursive: true, force: true });
  }
});

function reviewRun(overrides: Partial<FrontRun> = {}): FrontRun {
  return {
    probeId: "front-review",
    arm: "front",
    repeat: 1,
    taskKind: "fix",
    criteria: 1,
    executable: 1,
    methods: { command: 1 },
    commands: ["bun test"],
    commandsRunnable: true,
    stepCount: 1,
    everyStepPredicted: true,
    stepOneRunnable: true,
    gaps: [],
    frameMs: 10,
    planMs: 20,
    promptTokens: 100,
    completionTokens: 10,
    wallMs: 1_000,
    checks: { minCriteria: true },
    passed: true,
    criteriaDetail: [],
    steps: [{ id: "S1", intent: "Run the tests", files: [], prediction: "tests pass", observation: "command:test" }],
    factsLine: "facts",
    request: "Fix the failing check.",
    workspaceFiles: ["src/main.ts"],
    ...overrides,
  };
}

test("contract review shows the spec, workspace tree and both arms side by side without mechanical labels", () => {
  const spec: FrontProbeSpec = {
    id: "front-review",
    step: 2,
    source: "sealed",
    catalogue: ["A1", "C2"],
    request: "Fix the failing check.",
    hideTools: ["cargo"],
    expect: { minCriteria: 2, commandIncludes: ["bun test"], maxSteps: 4 },
  };
  const manyFiles = Array.from({ length: 65 }, (_, index) => `file-${String(index).padStart(3, "0")}.ts`);
  const baseline = reviewRun({
    arm: "baseline",
    steps: [],
    stepCount: 0,
    everyStepPredicted: false,
    stepOneRunnable: false,
    workspaceFiles: manyFiles,
  });
  const front = reviewRun({ arm: "front", workspaceFiles: manyFiles });
  const errored = reviewRun({
    arm: "front",
    repeat: 2,
    passed: false,
    checks: {},
    criteria: 0,
    executable: 0,
    commands: [],
    criteriaDetail: [],
    steps: [],
    stepCount: 0,
    workspaceFiles: [],
    error: "model exploded",
  });
  const review = renderReview([
    { spec, run: front },
    { spec, run: baseline },
    { spec, run: errored },
  ]);

  expect(review).toContain("## front-review");
  expect(review).toContain("Source: sealed");
  expect(review).toContain("Catalogue: A1, C2");
  expect(review).toContain("Hide tools: cargo");
  expect(review).toContain('"minCriteria": 2');
  expect(review).toContain('"commandIncludes"');
  expect(review).toContain("file-000.ts");
  expect(review).toContain("file-059.ts");
  expect(review).not.toContain("file-060.ts");
  expect(review).toContain("5 more files not shown");
  // Baseline is shown before the front runs, under the one probe heading.
  expect(review.indexOf("### baseline repeat 1")).toBeGreaterThan(-1);
  expect(review.indexOf("### front repeat 1")).toBeGreaterThan(review.indexOf("### baseline repeat 1"));
  expect(review).toContain("Error: model exploded");
  expect(review).not.toContain("Checks:");
  expect(review).not.toContain("— passed");
  expect(review).not.toContain("— failed");
});

test("the state-card guard accepts the real maker card and rejects a task-only prompt", () => {
  const objective = "Fix the failing probe check.";
  const card = renderStateCard(createLedger({ workId: "w", sessionId: "s", objective, workspace: "/tmp" }), {
    audience: "maker",
    budget: { segmentsLeft: 1, segmentMsLeft: 60_000, sessionMsLeft: 180_000 },
  });
  expect(card).toMatch(MAKER_STATE_CARD_LINE);

  const oldMessages = [
    { role: "system", content: "You are the Harness maker." },
    { role: "user", content: objective },
  ];
  expect(() => assertMakerStateCard(oldMessages)).toThrow(/missing the selector state card/);
  expect(() => assertMakerStateCard([
    oldMessages[0],
    { role: "user", content: `[Harness brief]\n${objective}\n\n${card}` },
  ])).not.toThrow();
});

test("the guard reads model-request messages but ignores probe requests", () => {
  const messages = [{ role: "user", content: "Objective: hello" }];
  expect(makerRequestMessages({ method: "POST", body: JSON.stringify({ messages }) })).toEqual(messages);
  expect(makerRequestMessages({ method: "GET", headers: { Accept: "application/json" } })).toBeUndefined();
  expect(makerRequestMessages({ method: "POST", body: "not json" })).toBeUndefined();
});

test("fake-model probes run makers through the production execution with the selector state card", async () => {
  const out = await mkdtemp(path.join(process.env.TEMP ?? "/tmp", "jarvis-probe-state-card-"));
  try {
    const child = Bun.spawn({
      cmd: [
        process.execPath,
        path.join(serverRoot, "scripts/stage-probes/run-probes.ts"),
        "--dir", "scripts/stage-probes/step0",
        "--arm", "candidate",
        "--repeats", "1",
        "--out", out,
        "--min-free-ram-gb", "0",
        "--fake-model",
      ],
      cwd: serverRoot,
      stdout: "pipe",
      stderr: "pipe",
    });
    const [stdout, stderr, exitCode] = await Promise.all([
      child.stdout.text(),
      child.stderr.text(),
      child.exited,
    ]);
    expect(stderr).not.toContain("not used by local probe makers");
    expect(exitCode).toBe(0);
    expect(await readdir(out)).toHaveLength(4);
    // The hand-built maker passed a no-op recordEvent; production execution records this.
    expect(stdout).toContain('"event_type":"maker_selected"');
    expect(stdout).toContain('"provider":"llama_cpp"');
    expect(stdout).toContain("fake-model maker state card: ok");
  } finally {
    await rm(out, { recursive: true, force: true });
  }
}, 60_000);

test("stage arms enable the stage flags and pre-accept the session grant", async () => {
  const out = await mkdtemp(path.join(process.env.TEMP ?? "/tmp", "jarvis-probe-stage-arm-"));
  try {
    const child = Bun.spawn({
      cmd: [
        process.execPath,
        path.join(serverRoot, "scripts/stage-probes/run-probes.ts"),
        "--dir", "scripts/stage-probes/step1",
        "--arm", "stage",
        "--repeats", "1",
        "--out", out,
        "--min-free-ram-gb", "0",
        "--fake-model",
      ],
      cwd: serverRoot,
      stdout: "pipe",
      stderr: "pipe",
    });
    const [stdout, stderr, exitCode] = await Promise.all([
      child.stdout.text(),
      child.stderr.text(),
      child.exited,
    ]);
    expect(stderr).not.toContain("not used by local probe makers");
    expect(exitCode).toBe(0);
    const results = await Promise.all((await readdir(out)).map(async (file) =>
      JSON.parse(await Bun.file(path.join(out, file)).text()) as {
        arm: string;
        flags: { quickFixes: boolean; midWorkChecks: boolean; stageEngine: boolean; qualityCore: boolean; frontStages: boolean; frontExamples: boolean; reviewVerdicts: boolean };
        grantPreaccepted: boolean;
        approvalDecisions: Array<{ name: string; target: string; decision: string }>;
      },
    ));
    expect(results).toHaveLength(4);
    for (const result of results) {
      expect(result.arm).toBe("stage");
      expect(result.flags).toEqual({ quickFixes: true, midWorkChecks: true, stageEngine: true, qualityCore: false, frontStages: false, frontExamples: false, reviewVerdicts: false });
      expect(result.grantPreaccepted).toBe(true);
      expect(result.approvalDecisions).toContainEqual({ name: "session_grant", target: expect.any(String), decision: "approve" });
    }
    expect(stdout).toContain("fake-model maker state card: ok");
  } finally {
    await rm(out, { recursive: true, force: true });
  }
}, 180_000);

async function makeSingleStageProbe(): Promise<{ root: string; probesDir: string }> {
  const root = await mkdtemp(path.join(process.env.TEMP ?? "/tmp", "jarvis-probe-single-"));
  const probesDir = path.join(root, "probes");
  const probeDir = path.join(probesDir, "s2-front-single");
  await mkdir(path.join(probeDir, "workspace"), { recursive: true });
  await writeFile(path.join(probeDir, "workspace", "index.html"), "<!doctype html><title>probe</title><script>const score = 5;</script>\n");
  await writeFile(path.join(probeDir, "probe.json"), JSON.stringify({
    id: "s2-front-single",
    step: 1,
    source: "replay",
    catalogue: ["C1"],
    reconstruction: "synthetic single-file stage probe",
    request: "Repair the known scoring bug in this single-file browser game. Run the checks and report the result.",
    target: { delivered: true },
  }));
  return { root, probesDir };
}

async function spawnFakeRunProbes(probesDir: string, arm: string, out: string): Promise<{ stdout: string; stderr: string; exitCode: number }> {
  const child = Bun.spawn({
    cmd: [
      process.execPath,
      path.join(serverRoot, "scripts/stage-probes/run-probes.ts"),
      "--dir", probesDir,
      "--arm", arm,
      "--repeats", "1",
      "--out", out,
      "--min-free-ram-gb", "0",
      "--fake-model",
    ],
    cwd: serverRoot,
    stdout: "pipe",
    stderr: "pipe",
  });
  const [stdout, stderr, exitCode] = await Promise.all([
    child.stdout.text(),
    child.stderr.text(),
    child.exited,
  ]);
  return { stdout, stderr, exitCode };
}

interface SpawnedProbeRun {
  arm: string;
  flags: { quickFixes: boolean; midWorkChecks: boolean; stageEngine: boolean; qualityCore: boolean; frontStages: boolean; frontExamples: boolean; reviewVerdicts: boolean };
  grantPreaccepted: boolean;
  grantAddendumPreaccepted?: boolean;
  approvalDecisions: Array<{ name: string; target: string; decision: string }>;
}

async function readSpawnedRuns(out: string): Promise<SpawnedProbeRun[]> {
  return Promise.all((await readdir(out))
    .filter((file) => file.endsWith(".json"))
    .map(async (file) => JSON.parse(await Bun.file(path.join(out, file)).text()) as SpawnedProbeRun));
}

test("the stage-front arm turns on stageEngine and frontStages and leaves qualityCore off", async () => {
  const { root, probesDir } = await makeSingleStageProbe();
  const out = path.join(root, "out-stage-front");
  try {
    const { stdout, stderr, exitCode } = await spawnFakeRunProbes(probesDir, "stage-front", out);
    expect(stderr).not.toContain("not used by local probe makers");
    expect(exitCode).toBe(0);
    expect(stdout).toContain("fake-model maker state card: ok");
    const results = await readSpawnedRuns(out);
    expect(results).toHaveLength(1);
    expect(results[0]!.arm).toBe("stage-front");
    expect(results[0]!.flags).toEqual({ quickFixes: true, midWorkChecks: true, stageEngine: true, qualityCore: false, frontStages: true, frontExamples: false, reviewVerdicts: false });
    expect(results[0]!.grantPreaccepted).toBe(true);
    expect(results[0]!.approvalDecisions).toContainEqual({ name: "session_grant", target: expect.any(String), decision: "approve" });
  } finally {
    await rm(root, { recursive: true, force: true });
  }
}, 120_000);

test("session_grant_addendum is recorded only when the product asks, and stage-front-ex turns on frontExamples and reviewVerdicts", async () => {
  const { root, probesDir } = await makeSingleStageProbe();
  try {
    for (const arm of ["baseline", "candidate", "stage", "stage-quality", "stage-front", "stage-front-ex"] as const) {
      const out = path.join(root, `out-${arm}`);
      const spawned = await spawnFakeRunProbes(probesDir, arm, out);
      expect(spawned.exitCode).toBe(0);
      const results = await readSpawnedRuns(out);
      expect(results).toHaveLength(1);
      expect(results[0]!.arm).toBe(arm);
      expect(results[0]!.flags.stageEngine).toBe(["stage", "stage-quality", "stage-front", "stage-front-ex"].includes(arm));
      expect(results[0]!.flags.qualityCore).toBe(arm === "stage-quality");
      expect(results[0]!.flags.frontExamples).toBe(arm === "stage-front-ex");
      expect(results[0]!.flags.reviewVerdicts).toBe(arm === "stage-front-ex");
      const addenda = results[0]!.approvalDecisions.filter((decision) => decision.name === "session_grant_addendum");
      if (arm === "stage-front" || arm === "stage-front-ex") {
        // The fake front draft asks for the addendum (its app-built suite
        // command), and the product callback records exactly that one
        // request — never an additional up-front recording.
        expect(results[0]!.flags.frontStages).toBe(true);
        expect(results[0]!.grantAddendumPreaccepted).toBe(true);
        expect(addenda).toHaveLength(1);
        expect(addenda[0]).toEqual({ name: "session_grant_addendum", target: expect.any(String), decision: "approve" });
      } else {
        // Arms whose product never asks record nothing: no addendum
        // approval entry and no field at all.
        expect(results[0]!.flags.frontStages).toBe(false);
        expect("grantAddendumPreaccepted" in results[0]!).toBe(false);
        expect(addenda).toHaveLength(0);
      }
    }
  } finally {
    await rm(root, { recursive: true, force: true });
  }
}, 600_000);

test("stage-front-ex turns on frontExamples and reviewVerdicts", async () => {
  const { root, probesDir } = await makeSingleStageProbe();
  const out = path.join(root, "out-stage-front-ex");
  try {
    const { stdout, stderr, exitCode } = await spawnFakeRunProbes(probesDir, "stage-front-ex", out);
    expect(stderr).not.toContain("not used by local probe makers");
    expect(exitCode).toBe(0);
    expect(stdout).toContain("fake-model maker state card: ok");
    const results = await readSpawnedRuns(out);
    expect(results).toHaveLength(1);
    expect(results[0]!.flags).toEqual({
      quickFixes: true, midWorkChecks: true, stageEngine: true, qualityCore: false,
      frontStages: true, frontExamples: true, reviewVerdicts: true,
    });
  } finally {
    await rm(root, { recursive: true, force: true });
  }
}, 120_000);

test("run-front-probes --fake-model writes a run JSON and contract-review.md on a temp probe folder", async () => {
  const root = await mkdtemp(path.join(process.env.TEMP ?? "/tmp", "jarvis-front-probe-"));
  try {
    const probesDir = path.join(root, "probes");
    const probeDir = path.join(probesDir, "front-smoke");
    await mkdir(path.join(probeDir, "workspace"), { recursive: true });
    await writeFile(path.join(probeDir, "workspace", "main.ts"), "export const answer = 42;\n");
    await writeFile(path.join(probeDir, "probe.json"), JSON.stringify({
      id: "front-smoke",
      step: 2,
      source: "replay",
      catalogue: ["A1"],
      request: "Fix the failing check in main.ts.",
      expect: { minCriteria: 1, methodsInclude: ["command"], stepOneObservation: "file", maxSteps: 3 },
    }));
    const out = path.join(root, "out");
    const child = Bun.spawn({
      cmd: [
        process.execPath,
        path.join(serverRoot, "scripts/stage-probes/run-front-probes.ts"),
        "--dir", probesDir,
        "--arm", "front",
        "--repeats", "1",
        "--out", out,
        "--min-free-ram-gb", "0",
        "--fake-model",
      ],
      cwd: serverRoot,
      stdout: "pipe",
      stderr: "pipe",
    });
    const [stdout, stderr, exitCode] = await Promise.all([
      child.stdout.text(),
      child.stderr.text(),
      child.exited,
    ]);
    expect(exitCode).toBe(0);
    expect(stdout).toContain("front-smoke");
    expect(stderr).not.toContain("not used by local probe makers");
    const files = await readdir(out);
    expect(files).toContain("front-smoke-front-1.json");
    expect(files).toContain("contract-review.md");
    const review = await Bun.file(path.join(out, "contract-review.md")).text();
    expect(review).toContain("front-smoke");
    expect(review).toContain("Fix the failing check in main.ts.");
    // Measured telemetry on the emitted record: a fix request classifies
    // tier S, which plans nothing, and the fake turns were counted.
    const run = JSON.parse(await Bun.file(path.join(out, "front-smoke-front-1.json")).text()) as FrontRun;
    expect(run.tier).toBe("S");
    expect(run.planAccepted).toBeNull();
    expect(run.frameTurns).toBeGreaterThanOrEqual(1);
    expect(run.truncated).toBe(false);
    expect(typeof run.droppedItems).toBe("number");
    expect(typeof run.problems).toBe("number");
    expect(typeof run.startCheckMs).toBe("number");
    expect(run.startCheckMs!).toBeGreaterThanOrEqual(0);
    expect(run.greenAtStartQuoted).toBe(0);
    expect(review).toContain("Metrics: tier=S");
  } finally {
    await rm(root, { recursive: true, force: true });
  }
}, 60_000);

test("a failed front repeat records an error run JSON and review entry and exits 1", async () => {
  const root = await mkdtemp(path.join(process.env.TEMP ?? "/tmp", "jarvis-front-error-"));
  try {
    const probesDir = path.join(root, "probes");
    const probeDir = path.join(probesDir, "front-error");
    await mkdir(path.join(probeDir, "workspace"), { recursive: true });
    await writeFile(path.join(probeDir, "workspace", "main.ts"), "export const answer = 42;\n");
    await writeFile(path.join(probeDir, "probe.json"), JSON.stringify({
      id: "front-error",
      step: 2,
      source: "replay",
      catalogue: ["A1"],
      request: "Fix the failing check in main.ts.",
      expect: { minCriteria: 1 },
    }));
    // A regular file as TEMP makes the temp-workspace copy fail inside the run.
    const blocker = path.join(root, "not-a-directory");
    await writeFile(blocker, "blocker\n");
    const out = path.join(root, "out");
    const child = Bun.spawn({
      cmd: [
        process.execPath,
        path.join(serverRoot, "scripts/stage-probes/run-front-probes.ts"),
        "--dir", probesDir,
        "--arm", "baseline",
        "--repeats", "1",
        "--out", out,
        "--min-free-ram-gb", "0",
      ],
      cwd: serverRoot,
      stdout: "pipe",
      stderr: "pipe",
      env: { ...process.env, TEMP: blocker },
    });
    const [stdout, stderr, exitCode] = await Promise.all([
      child.stdout.text(),
      child.stderr.text(),
      child.exited,
    ]);
    expect(exitCode).toBe(1);
    expect(stderr).toContain("front-error");
    expect(stdout).not.toContain("passed=true");
    const files = await readdir(out);
    expect(files).toContain("front-error-baseline-1.json");
    expect(files).toContain("contract-review.md");
    const run = JSON.parse(await Bun.file(path.join(out, "front-error-baseline-1.json")).text()) as FrontRun;
    expect(run.passed).toBe(false);
    expect(typeof run.error).toBe("string");
    expect(run.error!.length).toBeGreaterThan(0);
    const review = await Bun.file(path.join(out, "contract-review.md")).text();
    expect(review).toContain("front-error");
    expect(review).toContain("Error:");
  } finally {
    await rm(root, { recursive: true, force: true });
  }
}, 60_000);

test("contract review merges arms written by two run-front-probes invocations into one side-by-side review", async () => {
  const root = await mkdtemp(path.join(process.env.TEMP ?? "/tmp", "jarvis-front-merge-"));
  try {
    const probesDir = path.join(root, "probes");
    const probeDir = path.join(probesDir, "front-merge");
    await mkdir(path.join(probeDir, "workspace"), { recursive: true });
    await writeFile(path.join(probeDir, "workspace", "main.ts"), "export const answer = 42;\n");
    await writeFile(path.join(probeDir, "probe.json"), JSON.stringify({
      id: "front-merge",
      step: 2,
      source: "replay",
      catalogue: ["A1"],
      request: "Fix the failing check in main.ts.",
      expect: { minCriteria: 1 },
    }));
    const out = path.join(root, "out");
    const spawnFront = async (arm: string): Promise<{ stdout: string; stderr: string; exitCode: number }> => {
      const child = Bun.spawn({
        cmd: [
          process.execPath,
          path.join(serverRoot, "scripts/stage-probes/run-front-probes.ts"),
          "--dir", probesDir,
          "--arm", arm,
          "--repeats", "1",
          "--out", out,
          "--min-free-ram-gb", "0",
          "--fake-model",
        ],
        cwd: serverRoot,
        stdout: "pipe",
        stderr: "pipe",
      });
      const [stdout, stderr, exitCode] = await Promise.all([
        child.stdout.text(),
        child.stderr.text(),
        child.exited,
      ]);
      return { stdout, stderr, exitCode };
    };

    const baselineRun = await spawnFront("baseline");
    expect(baselineRun.exitCode).toBe(0);
    expect(await readdir(out)).toContain("front-merge-baseline-1.json");
    const baselineReview = await Bun.file(path.join(out, "contract-review.md")).text();
    expect(baselineReview).toContain("### baseline repeat 1");
    expect(baselineReview).not.toContain("### front repeat 1");

    const frontRun = await spawnFront("front");
    expect(frontRun.exitCode).toBe(0);
    const files = await readdir(out);
    expect(files).toContain("front-merge-baseline-1.json");
    expect(files).toContain("front-merge-front-1.json");
    const review = await Bun.file(path.join(out, "contract-review.md")).text();
    // Both arms from the two invocations sit side by side under the one
    // probe heading, each exactly once (the just-written front file is not
    // duplicated by also being collected in memory).
    expect(review.split("## front-merge")).toHaveLength(2);
    expect(review.split("### baseline repeat 1")).toHaveLength(2);
    expect(review.split("### front repeat 1")).toHaveLength(2);
    expect(review.indexOf("### front repeat 1")).toBeGreaterThan(review.indexOf("### baseline repeat 1"));
  } finally {
    await rm(root, { recursive: true, force: true });
  }
}, 120_000);

test("front review drops a stale repeat from an earlier front invocation into the same out", async () => {
  const root = await mkdtemp(path.join(process.env.TEMP ?? "/tmp", "jarvis-front-stale-repeat-"));
  try {
    const probesDir = path.join(root, "probes");
    const probeDir = path.join(probesDir, "front-stale-repeat");
    await mkdir(path.join(probeDir, "workspace"), { recursive: true });
    await writeFile(path.join(probeDir, "workspace", "main.ts"), "export const answer = 42;\n");
    await writeFile(path.join(probeDir, "probe.json"), JSON.stringify({
      id: "front-stale-repeat",
      step: 2,
      source: "replay",
      catalogue: ["A1"],
      request: "Fix the failing check in main.ts.",
      expect: { minCriteria: 1 },
    }));
    const out = path.join(root, "out");
    const spawnFront = async (repeats: string): Promise<{ stdout: string; stderr: string; exitCode: number }> => {
      const child = Bun.spawn({
        cmd: [
          process.execPath,
          path.join(serverRoot, "scripts/stage-probes/run-front-probes.ts"),
          "--dir", probesDir,
          "--arm", "front",
          "--repeats", repeats,
          "--out", out,
          "--min-free-ram-gb", "0",
          "--fake-model",
        ],
        cwd: serverRoot,
        stdout: "pipe",
        stderr: "pipe",
      });
      const [stdout, stderr, exitCode] = await Promise.all([
        child.stdout.text(),
        child.stderr.text(),
        child.exited,
      ]);
      return { stdout, stderr, exitCode };
    };

    const twoRepeats = await spawnFront("2");
    expect(twoRepeats.exitCode).toBe(0);
    const firstReview = await Bun.file(path.join(out, "contract-review.md")).text();
    expect(firstReview).toContain("### front repeat 1");
    expect(firstReview).toContain("### front repeat 2");

    const oneRepeat = await spawnFront("1");
    expect(oneRepeat.exitCode).toBe(0);
    const review = await Bun.file(path.join(out, "contract-review.md")).text();
    expect(review).toContain("### front repeat 1");
    expect(review).not.toContain("### front repeat 2");
  } finally {
    await rm(root, { recursive: true, force: true });
  }
}, 120_000);

test("a stale result file for a probe id not in the current dir is ignored in the review", async () => {
  const root = await mkdtemp(path.join(process.env.TEMP ?? "/tmp", "jarvis-front-stale-probe-"));
  try {
    const probesDir = path.join(root, "probes");
    const probeDir = path.join(probesDir, "front-current");
    await mkdir(path.join(probeDir, "workspace"), { recursive: true });
    await writeFile(path.join(probeDir, "workspace", "main.ts"), "export const answer = 42;\n");
    await writeFile(path.join(probeDir, "probe.json"), JSON.stringify({
      id: "front-current",
      step: 2,
      source: "replay",
      catalogue: ["A1"],
      request: "Fix the failing check in main.ts.",
      expect: { minCriteria: 1 },
    }));
    const out = path.join(root, "out");
    await mkdir(out, { recursive: true });
    const stale = reviewRun({ probeId: "stale-probe", arm: "baseline", repeat: 1, steps: [], stepCount: 0 });
    await writeFile(
      path.join(out, "stale-probe-baseline-1.json"),
      `${JSON.stringify(stale, null, 2)}\n`,
    );
    const child = Bun.spawn({
      cmd: [
        process.execPath,
        path.join(serverRoot, "scripts/stage-probes/run-front-probes.ts"),
        "--dir", probesDir,
        "--arm", "front",
        "--repeats", "1",
        "--out", out,
        "--min-free-ram-gb", "0",
        "--fake-model",
      ],
      cwd: serverRoot,
      stdout: "pipe",
      stderr: "pipe",
    });
    const [stdout, stderr, exitCode] = await Promise.all([
      child.stdout.text(),
      child.stderr.text(),
      child.exited,
    ]);
    expect(exitCode).toBe(0);
    expect(stdout).toContain("front-current");
    const review = await Bun.file(path.join(out, "contract-review.md")).text();
    expect(review).toContain("## front-current");
    expect(review).toContain("### front repeat 1");
    expect(review).not.toContain("stale-probe");
    expect(review).not.toContain("### baseline repeat 1");
  } finally {
    await rm(root, { recursive: true, force: true });
  }
}, 120_000);

test("a hand-written seed ledger that names only ids and outcomes is completed", () => {
  const seed = {
    version: 2, workId: "w", sessionId: "s", objective: "o", workspace: "/w",
    requirements: [{ id: "R-a" }], checks: [{ id: "c", outcome: "pass" }],
    criteria: [{ id: "C-test", method: "command", source: "command" }],
    records: [{ id: "X1", kind: "command", checkId: "test", label: "bun test", contentHash: "abc", outcome: "pass" }],
  } as unknown as WorkLedger;
  const ledger = completeSeedLedger(seed);
  expect(ledger.usage).toBeUndefined();
  expect(ledger.requirements[0]).toEqual({ id: "R-a", text: "R-a", state: "open", evidence: null });
  expect(ledger.checks[0]).toMatchObject({ excerpt: "", fingerprint: null, boundary: "" });
  expect(ledger.criteria?.[0]?.text).toBe("C-test");
  expect(ledger.records?.[0]).toMatchObject({ errors: [], errorsOmitted: 0, tail: "", criterionIds: [], outcome: "pass" });
});

test("an accepted stage deliver_partial with a cause counts as a recorded cause", () => {
  const base = createLedger({ workId: "w", sessionId: "s", objective: "o", workspace: "/w" });
  const entry = { move: "deliver_partial" as const, reason: "", causeRef: "X9", question: "", ownerOnly: "none" as const,
    summary: "", howToUse: "", accepted: true, refusal: null, recordCount: 1, passingCount: 0 };
  expect(stageDecisionCause({ ...base, decisions: [entry] })).toBe(true);
  expect(stageDecisionCause({ ...base, decisions: [{ ...entry, accepted: false, refusal: "no cause" }] })).toBe(false);
  expect(stageDecisionCause({ ...base, decisions: [{ ...entry, move: "next_step" }] })).toBe(false);
  expect(stageDecisionCause({ ...base, decisions: [{ ...entry, causeRef: " " }] })).toBe(false);
  expect(stageDecisionCause(base)).toBe(false);
});

test("a delivered report is recognised in either engine's words", () => {
  expect(deliveredReport("Done D1: the page loads")).toBe(true);
  expect(deliveredReport("Delivered the CLI.")).toBe(true);
  expect(deliveredReport("Night Shift ships as one file.\nOutcome: done\nCriteria:")).toBe(true);
  expect(deliveredReport("Outcome: partial — The attachment cap was reached.")).toBe(false);
  expect(deliveredReport("The work is not done yet.")).toBe(false);
});

test("the headless owner approves plain toolchain checks and refuses shell operators", () => {
  expect(probeApprovesCheck("bun test")).toBe(true);
  expect(probeApprovesCheck("python -m unittest discover -s tests")).toBe(true);
  expect(probeApprovesCheck("tsc --noEmit")).toBe(true);
  expect(probeApprovesCheck("node src/cli.ts fixtures/sample.md")).toBe(true);
  expect(probeApprovesCheck("bun test && rm -rf ..")).toBe(false);
  expect(probeApprovesCheck("bun test; curl example.com")).toBe(false);
  expect(probeApprovesCheck("rm -rf src")).toBe(false);
  expect(probeApprovesCheck("bunyan")).toBe(false);
  expect(probeApprovesCheck("")).toBe(false);
});

test("run-front-probes honors JARVIS_FRONT_EXAMPLES=1 only", () => {
  const previous = process.env.JARVIS_FRONT_EXAMPLES;
  const argv = ["--dir", "probes", "--arm", "front", "--out", "out"];
  try {
    delete process.env.JARVIS_FRONT_EXAMPLES;
    expect(parseArgs(argv).examplesEnabled).toBe(false);
    process.env.JARVIS_FRONT_EXAMPLES = "1";
    expect(parseArgs(argv).examplesEnabled).toBe(true);
    process.env.JARVIS_FRONT_EXAMPLES = "0";
    expect(parseArgs(argv).examplesEnabled).toBe(false);
    process.env.JARVIS_FRONT_EXAMPLES = "yes";
    expect(parseArgs(argv).examplesEnabled).toBe(false);
  } finally {
    if (previous === undefined) delete process.env.JARVIS_FRONT_EXAMPLES;
    else process.env.JARVIS_FRONT_EXAMPLES = previous;
  }
});

test("copyWorkspaceToTemp skips secret-like files and links without following them", async () => {
  const root = await mkdtemp(path.join(process.env.TEMP ?? "/tmp", "jarvis-probe-copy-"));
  const source = path.join(root, "src");
  const outside = path.join(root, "outside");
  try {
    await mkdir(path.join(source, "sub"), { recursive: true });
    await mkdir(outside, { recursive: true });
    await writeFile(path.join(source, "normal.txt"), "normal\n");
    await writeFile(path.join(source, "sub", "ok.txt"), "ok\n");
    await writeFile(path.join(source, ".env"), "SECRET=do-not-copy\n");
    await writeFile(path.join(source, "api-token.txt"), "do-not-copy\n");
    await writeFile(path.join(outside, "sentinel.txt"), "outside\n");
    symlinkSync(outside, path.join(source, "linked"), "junction");

    const { tempRoot, workspace } = await copyWorkspaceToTemp(source);
    try {
      const files = await readTextWorkspace(workspace);
      expect([...files.keys()].sort()).toEqual(["normal.txt", "sub/ok.txt"]);
      expect(files.get("normal.txt")).toBe("normal\n");
      expect(await Bun.file(path.join(workspace, ".env")).exists()).toBe(false);
      expect(await Bun.file(path.join(workspace, "api-token.txt")).exists()).toBe(false);
      expect(await Bun.file(path.join(workspace, "linked", "sentinel.txt")).exists()).toBe(false);
    } finally {
      await removeTree(tempRoot);
    }
  } finally {
    await rm(root, { recursive: true, force: true });
  }
});

test("runGrantedStartChecks runs granted checks for real and attributes green to the final hash", async () => {
  const root = await mkdtemp(path.join(process.env.TEMP ?? "/tmp", "jarvis-probe-startchecks-"));
  try {
    await writeFile(path.join(root, "main.ts"), "console.log(\"hi\");\n");
    const command = (id: string, script: string): ContractCommand => ({
      id,
      argv: [process.execPath, "-e", script],
      label: id,
      timeoutMs: 10_000,
      family: "node",
    });
    const criteria: Criterion[] = [
      { id: "C-pass", text: "pass", method: { kind: "command", commandId: "pass" }, source: "derived" },
      { id: "C-fail", text: "fail", method: { kind: "command", commandId: "fail" }, source: "derived" },
      { id: "C-mut", text: "mut", method: { kind: "command", commandId: "mutate" }, source: "derived" },
      { id: "F1", text: "example", method: { kind: "example", exampleId: "ex1" }, source: "frame", origin: { quote: "greeting" } },
    ];
    const examples: AcceptExample[] = [{
      id: "ex1", kind: "cli", runtime: "bun", entry: "main.ts", args: [], stdin: "",
      exit: "zero", stdoutHas: ["hi"], stderrHas: [],
    }];
    const green = await runGrantedStartChecks({
      root,
      criteria,
      // Mutate first: its pass is recorded at the pre-run hash, so the
      // final-hash attribution must not count it green. The later plain
      // pass is recorded at the final hash and counts.
      commands: [
        command("mutate", "import('node:fs').then((m) => m.writeFileSync('mutated.txt', 'x'))"),
        command("pass", "process.exit(0)"),
        command("fail", "process.exit(3)"),
      ],
      examples,
      signal: new AbortController().signal,
    });
    expect(green).toEqual(["C-pass", "F1"]);
    expect(await Bun.file(path.join(root, "mutated.txt")).exists()).toBe(true);
  } finally {
    await rm(root, { recursive: true, force: true });
  }
}, 60_000);

test("copyWorkspaceTree refuses a linked or non-directory root but copies a missing root as empty", async () => {
  const root = await mkdtemp(path.join(process.env.TEMP ?? "/tmp", "jarvis-probe-copy-root-"));
  try {
    const outside = path.join(root, "outside");
    await mkdir(outside, { recursive: true });
    await writeFile(path.join(outside, "sentinel.txt"), "outside\n");
    const linkedRoot = path.join(root, "workspace-link");
    symlinkSync(outside, linkedRoot, "junction");
    const refusedDest = path.join(root, "dest-refused");
    await expect(copyWorkspaceTree(linkedRoot, refusedDest)).rejects.toThrow(/refusing to copy from a non-directory or linked workspace root/);
    expect(await Bun.file(path.join(refusedDest, "sentinel.txt")).exists()).toBe(false);

    const plainFile = path.join(root, "plain-file");
    await writeFile(plainFile, "not a directory\n");
    await expect(copyWorkspaceTree(plainFile, path.join(root, "dest-file"))).rejects.toThrow(/refusing to copy/);

    const emptyDest = path.join(root, "dest-empty");
    await copyWorkspaceTree(path.join(root, "no-such-workspace"), emptyDest);
    expect(await readdir(emptyDest)).toEqual([]);
  } finally {
    await removeTree(root).catch(() => rm(root, { recursive: true, force: true }));
  }
});

test("runGrantedStartChecks never greens a frame-source command criterion or a same-id record of another kind", async () => {
  const root = await mkdtemp(path.join(process.env.TEMP ?? "/tmp", "jarvis-probe-startchecks-link-"));
  try {
    await writeFile(path.join(root, "main.ts"), "console.log(\"hi\");\n");
    const command = (id: string): ContractCommand => ({
      id,
      argv: [process.execPath, "-e", "process.exit(0)"],
      label: id,
      timeoutMs: 10_000,
      family: "node",
    });
    const criteria: Criterion[] = [
      { id: "C-frame", text: "frame command", method: { kind: "command", commandId: "shared" }, source: "frame" },
      { id: "C-derived", text: "derived command", method: { kind: "command", commandId: "shared" }, source: "derived" },
      { id: "F-collide", text: "example", method: { kind: "example", exampleId: "shared" }, source: "frame", origin: { quote: "greeting" } },
    ];
    const signal = new AbortController().signal;

    // Only a passing command draft exists: it greens the derived command
    // criterion, never the frame-source command criterion sharing its
    // command id, and never the example criterion sharing the same id.
    expect(await runGrantedStartChecks({
      root, criteria, commands: [command("shared")], examples: [], signal,
    })).toEqual(["C-derived"]);

    // Only a passing example draft exists: it greens the example
    // criterion, never either command criterion sharing its id.
    const examples: AcceptExample[] = [{
      id: "shared", kind: "cli", runtime: "bun", entry: "main.ts", args: [], stdin: "",
      exit: "zero", stdoutHas: ["hi"], stderrHas: [],
    }];
    expect(await runGrantedStartChecks({
      root, criteria, commands: [], examples, signal,
    })).toEqual(["F-collide"]);
  } finally {
    await rm(root, { recursive: true, force: true });
  }
}, 60_000);

test("run-front-probes emits measured telemetry for baseline and front, honoring JARVIS_FRONT_EXAMPLES", async () => {
  const root = await mkdtemp(path.join(process.env.TEMP ?? "/tmp", "jarvis-front-telemetry-"));
  try {
    const probesDir = path.join(root, "probes");
    const probeDir = path.join(probesDir, "front-greeting");
    await mkdir(path.join(probeDir, "workspace", "src"), { recursive: true });
    await writeFile(
      path.join(probeDir, "workspace", "src", "message.ts"),
      "export function greeting(): string { return \"hello\"; }\n",
    );
    await writeFile(path.join(probeDir, "probe.json"), JSON.stringify({
      id: "front-greeting",
      step: 2,
      source: "replay",
      catalogue: ["A1"],
      request: "Add a greeting helper in src/message.ts that returns hello when called.",
      expect: { minCriteria: 1 },
    }));
    const spawnFront = async (arm: string, examples: boolean): Promise<FrontRun> => {
      const out = path.join(root, `out-${arm}-${examples ? "ex" : "noex"}`);
      const env = { ...process.env };
      if (examples) env.JARVIS_FRONT_EXAMPLES = "1";
      else delete env.JARVIS_FRONT_EXAMPLES;
      const child = Bun.spawn({
        cmd: [
          process.execPath,
          path.join(serverRoot, "scripts/stage-probes/run-front-probes.ts"),
          "--dir", probesDir,
          "--arm", arm,
          "--repeats", "1",
          "--out", out,
          "--min-free-ram-gb", "0",
          "--fake-model",
        ],
        cwd: serverRoot,
        stdout: "pipe",
        stderr: "pipe",
        env,
      });
      const [stdout, stderr, exitCode] = await Promise.all([
        child.stdout.text(),
        child.stderr.text(),
        child.exited,
      ]);
      expect(exitCode).toBe(0);
      expect(stderr).not.toContain("not used by local probe makers");
      expect(stdout).toContain("front-greeting");
      return JSON.parse(await Bun.file(path.join(out, `front-greeting-${arm}-1.json`)).text()) as FrontRun;
    };

    const baseline = await spawnFront("baseline", false);
    expect(baseline.tier).toBeNull();
    expect(baseline.frameTurns).toBe(0);
    expect(baseline.truncated).toBe(false);
    expect(baseline.problems).toBe(0);
    expect(baseline.droppedItems).toBe(0);
    expect(baseline.examples).toBe(0);
    expect(baseline.planAccepted).toBeNull();
    expect(baseline.startCheckMs).toBe(0);

    const withExamples = await spawnFront("front", true);
    expect(withExamples.tier).toBe("S");
    expect(withExamples.planAccepted).toBeNull();
    expect(withExamples.examples).toBe(1);
    expect(withExamples.methods.example).toBe(1);
    expect(withExamples.criteriaDetail?.find((criterion) => criterion.id === "F1")?.method.kind).toBe("example");
    expect(withExamples.frameTurns).toBeGreaterThanOrEqual(1);
    expect(withExamples.truncated).toBe(false);
    expect(typeof withExamples.droppedItems).toBe("number");
    expect(typeof withExamples.problems).toBe("number");
    expect(typeof withExamples.startCheckMs).toBe("number");
    expect(withExamples.startCheckMs!).toBeGreaterThanOrEqual(0);

    const withoutExamples = await spawnFront("front", false);
    expect(withoutExamples.examples).toBe(0);
    expect(withoutExamples.methods.example).toBeUndefined();
    expect(withoutExamples.criteriaDetail?.find((criterion) => criterion.id === "F1")?.method.kind).toBe("judged_at_review");
  } finally {
    await rm(root, { recursive: true, force: true });
  }
}, 180_000);
