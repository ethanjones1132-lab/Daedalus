import { expect, test } from "bun:test";
import { lstat, mkdir, mkdtemp, readFile, symlink, writeFile } from "node:fs/promises";
import path from "node:path";
import { copyStateToTemp, removeOwnedTempTree } from "./run-mutation";

const serverRoot = path.resolve(import.meta.dir, "../..");
const SECRET = "do-not-leak-12345";

function greetingSource(returnValue: string): string {
  return `export function greeting(): string {\n  return "${returnValue}";\n}\n`;
}

const packageJson = JSON.stringify({ name: "mutation-smoke", private: true, scripts: { test: "bun test" } });
const greetingTest = [
  'import { expect, test } from "bun:test";',
  'import { greeting } from "./src/message";',
  'test("greets with hello", () => {',
  '  expect(greeting()).toBe("hello");',
  "});",
  "",
].join("\n");

/** One synthetic mutation probe: broken start, fixed reference, one broken mutant. */
async function makeSmokeProbe(root: string): Promise<string> {
  const probesDir = path.join(root, "probes");
  const probeDir = path.join(probesDir, "smoke-probe");
  const states = [
    { name: "workspace", greeting: "bye" },
    { name: "reference", greeting: "hello" },
    { name: path.join("mutants", "broken"), greeting: "bye" },
  ];
  for (const state of states) {
    const dir = path.join(probeDir, state.name);
    await mkdir(path.join(dir, "src"), { recursive: true });
    await writeFile(path.join(dir, "package.json"), `${packageJson}\n`);
    await writeFile(path.join(dir, "src", "message.ts"), greetingSource(state.greeting));
    await writeFile(path.join(dir, "message.test.ts"), greetingTest);
    // R3: secret-looking files must never be copied or leak into output.
    await writeFile(path.join(dir, ".env"), `SMOKE_SECRET=${SECRET}\n`);
    await writeFile(path.join(dir, ".ENV.local"), `SMOKE_SECRET=${SECRET}\n`);
  }
  // A nested symbolic link inside the mutant state must be skipped by
  // the safe copy, never followed into the reference.
  await symlink(path.join(probeDir, "reference"), path.join(probeDir, "mutants", "broken", "alias-ref"), "junction");
  await writeFile(path.join(probeDir, "probe.json"), `${JSON.stringify({
    id: "smoke-probe",
    step: 2,
    source: "replay",
    catalogue: ["A1"],
    request: "Fix the failing greeting check so it returns hello.",
    expect: {},
  }, null, 2)}\n`);
  await writeFile(
    path.join(probeDir, "required.md"),
    "Explicit: greeting returns hello.\nImplied: none.\nOut of scope: documentation.\n",
  );
  return probesDir;
}

interface MutationRunFile {
  probeId: string;
  arm: string;
  repeat: number;
  referencePass: number;
  executable: number;
  mutants: Array<{ name: string; killed: boolean }>;
  evidence: {
    reference: Array<{ criterionId: string; passed: boolean }>;
    mutants: Array<{ name: string; outcomes: Array<{ criterionId: string; passed: boolean }> }>;
  };
}

const exists = async (target: string): Promise<boolean> =>
  lstat(target).then(() => true).catch(() => false);

test("safe copy omits case variants of secret files and symbolic links", async () => {
  const root = await mkdtemp(path.join(process.env.TEMP ?? "/tmp", "jarvis-mutation-copy-"));
  try {
    const source = path.join(root, "source");
    await mkdir(path.join(source, "sub"), { recursive: true });
    await writeFile(path.join(source, "keep.txt"), "keep\n");
    await writeFile(path.join(source, "sub", "real.txt"), "real\n");
    await writeFile(path.join(source, ".ENV.local"), `SMOKE_SECRET=${SECRET}\n`);
    await writeFile(path.join(source, ".env"), `SMOKE_SECRET=${SECRET}\n`);
    await writeFile(path.join(source, "sub", "apiToken.txt"), `SMOKE_SECRET=${SECRET}\n`);
    await symlink(path.join(source, "sub"), path.join(source, "linkdir"), "junction");

    const { tempRoot, root: copyRoot } = await copyStateToTemp(source);
    try {
      expect(await readFile(path.join(copyRoot, "keep.txt"), "utf8")).toBe("keep\n");
      expect(await readFile(path.join(copyRoot, "sub", "real.txt"), "utf8")).toBe("real\n");
      for (const omitted of [".ENV.local", ".env", path.join("sub", "apiToken.txt"), "linkdir"]) {
        expect(await exists(path.join(copyRoot, omitted)), omitted).toBe(false);
      }
    } finally {
      removeOwnedTempTree(tempRoot);
    }
    expect(await exists(tempRoot)).toBe(false);
  } finally {
    removeOwnedTempTree(root);
  }
});

test("owned temp cleanup unlinks junctions planting inside a copy without touching their targets", async () => {
  const root = await mkdtemp(path.join(process.env.TEMP ?? "/tmp", "jarvis-mutation-clean-"));
  try {
    const source = path.join(root, "source");
    await mkdir(source, { recursive: true });
    await writeFile(path.join(source, "keep.txt"), "keep\n");
    const sentinel = path.join(root, "sentinel");
    await mkdir(sentinel);
    await writeFile(path.join(sentinel, "sentinel.txt"), "keep me\n");

    const { tempRoot, root: copyRoot } = await copyStateToTemp(source);
    await symlink(sentinel, path.join(copyRoot, "planted-link"), "junction");
    removeOwnedTempTree(tempRoot);

    expect(await exists(tempRoot)).toBe(false);
    expect(await readFile(path.join(sentinel, "sentinel.txt"), "utf8")).toBe("keep me\n");
  } finally {
    removeOwnedTempTree(root);
  }
});

test("run-mutation --fake-model smoke kills the broken mutant on floor and front-ex", async () => {
  const root = await mkdtemp(path.join(process.env.TEMP ?? "/tmp", "jarvis-mutation-smoke-"));
  try {
    const probesDir = await makeSmokeProbe(root);
    const runs = new Map<string, MutationRunFile>();
    for (const arm of ["floor", "front-ex"] as const) {
      const out = path.join(root, `out-${arm}`);
      const child = Bun.spawn({
        cmd: [
          process.execPath,
          path.join(serverRoot, "scripts/stage-probes/run-mutation.ts"),
          "--dir", probesDir,
          "--arm", arm,
          "--repeats", "1",
          "--out", out,
          "--fake-model",
          "--min-free-ram-gb", "0",
        ],
        cwd: serverRoot,
        stdout: "pipe",
        stderr: "pipe",
      });
      const [stdout, stderr, exitCode] = await Promise.all([
        new Response(child.stdout).text(),
        new Response(child.stderr).text(),
        child.exited,
      ]);
      expect(stderr, `${arm} stderr`).not.toContain(SECRET);
      expect(exitCode, `${arm} exit code: ${stdout} ${stderr}`).toBe(0);
      expect(stdout).toContain(`smoke-probe ${arm} 1:`);

      const fileText = await readFile(path.join(out, `smoke-probe-${arm}-1.json`), "utf8");
      expect(fileText).not.toContain(SECRET);
      const run = JSON.parse(fileText) as MutationRunFile;
      runs.set(arm, run);
      expect(run.probeId).toBe("smoke-probe");
      expect(run.arm).toBe(arm);
      expect(run.repeat).toBe(1);
      expect(run.executable).toBeGreaterThanOrEqual(1);
      expect(run.referencePass).toBeCloseTo(1);
      expect(run.mutants).toEqual([{ name: "broken", killed: true }]);

      // The kill rests on measured evidence: one criterion id passes on
      // the reference and fails on the mutant.
      const referencePassed = new Set(
        run.evidence.reference.filter((outcome) => outcome.passed).map((outcome) => outcome.criterionId),
      );
      expect(referencePassed.size).toBeGreaterThanOrEqual(1);
      const mutant = run.evidence.mutants.find((entry) => entry.name === "broken")!;
      expect(mutant.outcomes.some((outcome) => !outcome.passed && referencePassed.has(outcome.criterionId))).toBe(true);
    }

    // front-ex measures one more applicable criterion than floor: the
    // deterministic fake draft's call example, evaluated through
    // acceptance on reference (pass) and mutant (fail) copies.
    const floorRun = runs.get("floor")!;
    const frontExRun = runs.get("front-ex")!;
    expect(frontExRun.executable).toBeGreaterThan(floorRun.executable);
    expect(frontExRun.evidence.reference.filter((outcome) => outcome.passed).length).toBeGreaterThanOrEqual(2);
  } finally {
    removeOwnedTempTree(root);
  }
}, 120_000);
