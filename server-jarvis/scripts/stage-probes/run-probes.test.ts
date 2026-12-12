import { expect, test } from "bun:test";
import { mkdir, mkdtemp, readdir, rm, writeFile } from "node:fs/promises";
import path from "node:path";
import { createLedger, renderStateCard } from "../../src/harness/work-ledger";
import { assertMakerStateCard, MAKER_STATE_CARD_LINE, makerRequestMessages } from "./maker-state-card-check";
import { readTextWorkspace } from "./run-probes";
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
        flags: { quickFixes: boolean; midWorkChecks: boolean; stageEngine: boolean; qualityCore: boolean; frontStages: boolean };
        grantPreaccepted: boolean;
        approvalDecisions: Array<{ name: string; target: string; decision: string }>;
      },
    ));
    expect(results).toHaveLength(4);
    for (const result of results) {
      expect(result.arm).toBe("stage");
      expect(result.flags).toEqual({ quickFixes: true, midWorkChecks: true, stageEngine: true, qualityCore: false, frontStages: false });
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
  flags: { quickFixes: boolean; midWorkChecks: boolean; stageEngine: boolean; qualityCore: boolean; frontStages: boolean };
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
    expect(results[0]!.flags).toEqual({ quickFixes: true, midWorkChecks: true, stageEngine: true, qualityCore: false, frontStages: true });
    expect(results[0]!.grantPreaccepted).toBe(true);
    expect(results[0]!.approvalDecisions).toContainEqual({ name: "session_grant", target: expect.any(String), decision: "approve" });
  } finally {
    await rm(root, { recursive: true, force: true });
  }
}, 120_000);

test("session_grant_addendum is pre-accepted and recorded in stage arms only", async () => {
  const { root, probesDir } = await makeSingleStageProbe();
  const stageOut = path.join(root, "out-stage-front");
  const candidateOut = path.join(root, "out-candidate");
  try {
    const stage = await spawnFakeRunProbes(probesDir, "stage-front", stageOut);
    expect(stage.exitCode).toBe(0);
    const stageResults = await readSpawnedRuns(stageOut);
    expect(stageResults).toHaveLength(1);
    expect(stageResults[0]!.approvalDecisions).toContainEqual({ name: "session_grant_addendum", target: expect.any(String), decision: "approve" });
    expect(stageResults[0]!.grantAddendumPreaccepted).toBe(true);

    const candidate = await spawnFakeRunProbes(probesDir, "candidate", candidateOut);
    expect(candidate.exitCode).toBe(0);
    const candidateResults = await readSpawnedRuns(candidateOut);
    expect(candidateResults).toHaveLength(1);
    expect(candidateResults[0]!.flags.stageEngine).toBe(false);
    expect(candidateResults[0]!.approvalDecisions.some((decision) => decision.name === "session_grant_addendum")).toBe(false);
    expect(candidateResults[0]!.grantAddendumPreaccepted).toBe(false);
  } finally {
    await rm(root, { recursive: true, force: true });
  }
}, 180_000);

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
    const run = JSON.parse(await Bun.file(path.join(out, "front-smoke-front-1.json")).text()) as { passed: boolean };
    expect(run.passed).toBe(true);
  } finally {
    await rm(root, { recursive: true, force: true });
  }
}, 60_000);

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
