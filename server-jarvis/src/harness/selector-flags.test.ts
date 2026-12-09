import { expect, test } from "bun:test";
import { resolveSelectorFlags } from "./selector-flags";

test("quickFixes and midWorkChecks are off by default", () => {
  const flags = resolveSelectorFlags();
  expect(flags.quickFixes).toBe(false);
  expect(flags.midWorkChecks).toBe(false);
});

test("enabling quickFixes keeps every other default", () => {
  const defaults = resolveSelectorFlags();
  expect(resolveSelectorFlags({ quickFixes: true })).toEqual({
    ...defaults,
    quickFixes: true,
  });
});
