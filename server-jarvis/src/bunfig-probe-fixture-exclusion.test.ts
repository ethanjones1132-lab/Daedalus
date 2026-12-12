import { expect, test } from "bun:test";
import { mkdtemp, readFile, rm } from "node:fs/promises";
import path from "node:path";

const serverRoot = path.resolve(import.meta.dir, "..");

test("bun test skips probe replay workspaces but keeps the probe kit tests", async () => {
  const out = await mkdtemp(path.join(process.env.TEMP ?? "/tmp", "jarvis-probe-test-discovery-"));
  const report = path.join(out, "junit.xml");
  try {
    const child = Bun.spawn({
      cmd: [
        process.execPath,
        "test",
        "scripts/stage-probes",
        "--reporter=junit",
        `--reporter-outfile=${report}`,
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
    const output = `${stdout}\n${stderr}`;

    expect(exitCode).toBe(0);
    expect(output).not.toContain("Unhandled error");

    const xml = await readFile(report, "utf8");
    const suites = [...xml.matchAll(/<testsuite name="([^"]+)"/g)]
      .map((match) => match[1].replaceAll("\\", "/"))
      .sort();
    expect(suites).toEqual([
      "scripts/stage-probes/run-probes.test.ts",
      "scripts/stage-probes/score-front.test.ts",
      "scripts/stage-probes/score.test.ts",
    ]);
  } finally {
    await rm(out, { recursive: true, force: true });
  }
}, 120_000);
