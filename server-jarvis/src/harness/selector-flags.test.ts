import { expect, test } from "bun:test";
import { resolveSelectorFlags } from "./selector-flags";

test("quickFixes and midWorkChecks are off by default", () => {
  const flags = resolveSelectorFlags();
  expect(flags.quickFixes).toBe(false);
  expect(flags.midWorkChecks).toBe(false);
  expect(flags.stageEngine).toBe(false);
  expect(flags.qualityCore).toBe(false);
});

test("frontStages defaults to false and resolves from a partial", () => {
  expect(resolveSelectorFlags({}).frontStages).toBe(false);
  expect(resolveSelectorFlags({ frontStages: true }).frontStages).toBe(true);
});

test("frontExamples and reviewVerdicts default to false and resolve from a partial", () => {
  expect(resolveSelectorFlags({}).frontExamples).toBe(false);
  expect(resolveSelectorFlags({}).reviewVerdicts).toBe(false);
  expect(resolveSelectorFlags({ frontExamples: true }).frontExamples).toBe(true);
  expect(resolveSelectorFlags({ reviewVerdicts: true }).reviewVerdicts).toBe(true);
  expect(resolveSelectorFlags({ frontStages: true }).frontExamples).toBe(false);
  expect(resolveSelectorFlags({ frontStages: true }).reviewVerdicts).toBe(false);
});

test("enabling quickFixes keeps every other default", () => {
  const defaults = resolveSelectorFlags();
  expect(resolveSelectorFlags({ quickFixes: true })).toEqual({
    ...defaults,
    quickFixes: true,
  });
});
