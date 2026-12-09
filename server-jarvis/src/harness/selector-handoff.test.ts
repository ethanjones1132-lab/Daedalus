import { spawnSync } from "node:child_process";
import { mkdirSync, mkdtempSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { expect, test } from "bun:test";
import type { HarnessSensorBatch } from "./controller";
import { renderSensorEvidence } from "./selector-handoff";

function failingBatch(stderr: string): HarnessSensorBatch {
  return {
    counter_vector: { bun_test: 1 },
    sensors: [{ sensor_id: "bun_test", status: "nonzero", counter: 2, exit_code: 1, stderr }],
  };
}

const TODAY_EXCERPT = "bun_test: failed (2 reported failures, exit 1). error: bad thing";

test("with located, a failing batch shows the file, line and message from held-out B", () => {
  const root = mkdtempSync(join(tmpdir(), "jarvis handoff located "));
  try {
    mkdirSync(join(root, "tests"), { recursive: true });
    writeFileSync(join(root, "tests", "render.test.mts"), [
      'import { expect, test } from "bun:test";',
      'test("render", () => {',
      '  expect(1).toBe(1);',
      '  const broken = "unterminated;',
      '});',
      "",
    ].join("\n"));
    const result = spawnSync(process.execPath, ["test", "tests/render.test.mts"], {
      cwd: root, encoding: "utf8", shell: false, windowsHide: true,
    });
    const stderr = `${result.stdout ?? ""}\n${result.stderr ?? ""}`;
    const batch = failingBatch(stderr);
    const rendered = renderSensorEvidence(batch, true, { located: { root } });
    expect(rendered).toStartWith("bun_test: failed (2 reported failures, exit 1). tests/render.test.mts:4:");
    expect(rendered).toContain("Unterminated string literal");
    expect(renderSensorEvidence(batch, true)).not.toContain("tests/render.test.mts");
  } finally {
    rmSync(root, { recursive: true, force: true });
  }
});

test("without located the excerpt stays exactly as it is today", () => {
  const batch = failingBatch("error: bad thing\n    at wherever\n");
  expect(renderSensorEvidence(batch, true)).toBe(TODAY_EXCERPT);
  expect(renderSensorEvidence(batch)).toBe("bun_test: failed (2 reported failures, exit 1)");
});

test("located falls back to today's excerpt when nothing can be located", () => {
  const root = mkdtempSync(join(tmpdir(), "jarvis handoff fallback "));
  try {
    const batch = failingBatch("error: bad thing\n    at wherever\n");
    expect(renderSensorEvidence(batch, true, { located: { root } })).toBe(TODAY_EXCERPT);
  } finally {
    rmSync(root, { recursive: true, force: true });
  }
});

test("a passing sensor shows no excerpt even with located", () => {
  const root = mkdtempSync(join(tmpdir(), "jarvis handoff pass "));
  try {
    const batch: HarnessSensorBatch = {
      counter_vector: { bun_test: 0 },
      sensors: [{ sensor_id: "bun_test", status: "zero", counter: 0, exit_code: 0, stderr: "error: bad thing\n" }],
    };
    expect(renderSensorEvidence(batch, true, { located: { root } })).toBe("bun_test: passed (exit 0)");
  } finally {
    rmSync(root, { recursive: true, force: true });
  }
});
