import { expect, test } from "bun:test";
import { spawnSync } from "node:child_process";
import { mkdtemp, rm, writeFile } from "node:fs/promises";
import { tmpdir } from "node:os";
import path from "node:path";
import { evaluateContract, type TaskContract } from "./selector-contract";
import { fingerprintVerifierInput, runCheckpointChecks } from "./selector-verify";

const contract: TaskContract = {
  revision: 1,
  request: "pricing",
  requirements: [{ id: "R-python_unittest", source: "request", mode: "implementation", verifierIds: ["python_unittest"] }],
};

test("cache files stay out of the verifier fingerprint", () => {
  const source = [{ path: "pricing.py", sha256: "abc" }];
  const withCache = [...source, { path: "pkg/__pycache__/pricing.cpython-312.pyc", sha256: "noise" }];
  expect(fingerprintVerifierInput(withCache)).toBe(fingerprintVerifierInput(source));
});

test("a later edit invalidates a pass, and a zero-test exit cannot certify", async () => {
  let now = 0;
  const files = [{ path: "pricing.py", sha256: "v1" }];
  const fingerprint = fingerprintVerifierInput(files);
  const first = await runCheckpointChecks({
    files,
    budgetMs: 50,
    now: () => now,
    verifiers: [{
      id: "python_unittest",
      requirementIds: ["R-python_unittest"],
      costMs: 10,
      run: async () => ({ code: 0, discovered: 4 }),
    }],
  });
  expect(first[0]?.outcome).toBe("pass");
  const edited = await runCheckpointChecks({
    files: [{ path: "pricing.py", sha256: "v2" }],
    budgetMs: 0,
    now: () => now,
    prior: first,
    verifiers: [{
      id: "python_unittest",
      requirementIds: ["R-python_unittest"],
      costMs: 10,
      run: async () => ({ code: 0, discovered: 4 }),
    }],
  });
  expect(edited[0]?.outcome).toBe("missing");
  const decision = evaluateContract(contract, {
    writes: ["pricing.py"], reads: [], findings: "", fingerprint: fingerprintVerifierInput([{ path: "pricing.py", sha256: "v2" }]),
  }, edited);
  expect(decision.states["R-python_unittest"]).not.toBe("verified");

  const empty = await runCheckpointChecks({
    files,
    budgetMs: 20,
    now: () => now,
    verifiers: [{
      id: "python_unittest",
      requirementIds: ["R-python_unittest"],
      costMs: 5,
      run: async () => ({ code: 0, discovered: 0 }),
    }],
  });
  expect(empty[0]?.outcome).toBe("zero_tests");
  expect(evaluateContract(contract, { writes: [], reads: [], findings: "" }, empty).terminal).toBe("partial");
});

test("a real Python unittest certifies only a discovered run", async () => {
  const root = await mkdtemp(path.join(tmpdir(), "jarvis-check-"));
  try {
    await writeFile(path.join(root, "test_price.py"), [
      "import unittest",
      "class Price(unittest.TestCase):",
      "    def test_half_up(self):",
        "        self.assertEqual(1, 1)",
      "if __name__ == '__main__':",
      "    unittest.main()",
      "",
    ].join("\n"));
    const ran = spawnSync("python", ["-m", "unittest", "test_price"], { cwd: root, encoding: "utf8" });
    const discovered = Number(/^Ran (\d+) tests?/m.exec(`${ran.stdout}\n${ran.stderr}`)?.[1] ?? 0);
    expect(ran.status).toBe(0);
    expect(discovered).toBeGreaterThan(0);
    const receipt = await runCheckpointChecks({
      files: [{ path: "test_price.py", sha256: "live" }],
      budgetMs: 10_000,
      verifiers: [{
        id: "python_unittest",
        requirementIds: ["R-python_unittest"],
        costMs: 1,
        run: async () => ({ code: ran.status, discovered }),
      }],
    });
    expect(receipt[0]?.outcome).toBe("pass");

    const none = spawnSync("python", ["-m", "unittest", "discover", "-s", path.join(root, "missing"), "-q"], { encoding: "utf8" });
    const found = Number(/^Ran (\d+) tests?/m.exec(`${none.stdout}\n${none.stderr}`)?.[1] ?? 0);
    expect(found).toBe(0);
  } finally {
    await rm(root, { recursive: true, force: true });
  }
});
