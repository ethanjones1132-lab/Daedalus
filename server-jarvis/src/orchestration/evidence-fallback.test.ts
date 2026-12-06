import { describe, expect, test } from "bun:test";
import {
  composeEvidenceFallbackAnswer,
  composeLimitAnswer,
  hasVerifiedWriteAtLimit,
  shouldCutToSynthesis,
  SYNTHESIS_RUNWAY_MS,
} from "./pipeline";
import type { PipelineStageState, ToolCallRecord } from "./stage-output";

function call(partial: Partial<ToolCallRecord> & Pick<ToolCallRecord, "name" | "output">): ToolCallRecord {
  return {
    arguments: {},
    is_error: false,
    duration_ms: 10,
    ...partial,
  } as ToolCallRecord;
}

function stateWith(toolCalls: ToolCallRecord[], reviewerFeedback?: string): PipelineStageState {
  return {
    executor: { ok: true, narrative: "did things", toolCalls },
    ...(reviewerFeedback !== undefined
      ? { reviewer: { ok: true, feedback: reviewerFeedback, hasIssues: false } }
      : {}),
  } as PipelineStageState;
}

describe("composeEvidenceFallbackAnswer", () => {
  test("composes a short status from trusted writes and the last check, without raw output", () => {
    const digest = composeEvidenceFallbackAnswer(stateWith([
      call({ name: "write_file", arguments: { path: "pricing.py" }, output: "Wrote pricing.py" }),
      call({ name: "bash", arguments: { command: "python test_pricing.py" }, output: "Ran 3 tests: OK" }),
      call({ name: "read_file", arguments: { path: "pricing.py" }, output: "secret raw source body" }),
    ]));
    expect(digest).toContain("**Changes recorded:** `pricing.py`");
    expect(digest).toContain("**Last check:** test_pricing.py");
    expect(digest).toContain("passed");
    expect(digest).toContain("Not completed:");
    expect(digest).not.toContain("secret raw source body");
    expect(digest.length).toBeLessThan(600);
  });

  test("returns empty string when there is no usable evidence", () => {
    expect(composeEvidenceFallbackAnswer({} as PipelineStageState)).toBe("");
    expect(composeEvidenceFallbackAnswer(stateWith([]))).toBe("");
    expect(
      composeEvidenceFallbackAnswer(
        stateWith([call({ name: "read_file", output: "boom", is_error: true })]),
      ),
    ).toBe("");
    expect(
      composeEvidenceFallbackAnswer(stateWith([call({ name: "read_file", output: "   " })])),
    ).toBe("");
  });

  test("keeps a large evidence set summarized instead of dumping read excerpts", () => {
    const reads = Array.from({ length: 10 }, (_, i) =>
      call({
        name: "read_file",
        arguments: { path: `src/file-${i}.ts` },
        output: "x".repeat(5_000),
      }),
    );
    const digest = composeEvidenceFallbackAnswer(stateWith(reads));
    expect(digest).toContain("**Changes recorded:** no successful workspace changes were recorded");
    expect(digest.length).toBeLessThan(600);
    expect(digest).not.toContain("x".repeat(200));
  });
});

describe("limit answers and verified completion", () => {
  test("deadline status names the limit, and stays empty without tool evidence", () => {
    expect(composeLimitAnswer({} as PipelineStageState, "turn_deadline")).toBe("");
    const answer = composeLimitAnswer(
      stateWith([call({ name: "write_file", arguments: { path: "pricing.py" }, output: "Wrote pricing.py" })]),
      "turn_deadline",
    );
    expect(answer).toContain("turn deadline expired");
    expect(answer).toContain("**Last check:** none recorded");
    const python = composeLimitAnswer(
      stateWith([
        call({ name: "bash", arguments: { command: "python -m unittest 2>&1" }, output: "FAIL", is_error: true }),
        call({ name: "edit_file", arguments: { path: "stock.py" }, output: "edited" }),
      ]),
      "turn_deadline",
    );
    expect(python).toContain("**Last check:** unittest — failed, before a later edit");
    expect(python).not.toContain("`-m`");
    expect(answer).toContain("Not completed:");
  });

  test("only a passing check after the last write with no later mutation is verified at the limit", () => {
    const write = call({ name: "write_file", arguments: { path: "pricing.py" }, output: "Wrote pricing.py" });
    const pass = call({ name: "bash", arguments: { command: "python test_pricing.py" }, output: "OK" });
    const fail = { ...pass, is_error: true, output: "tests failed" };
    const edit = call({ name: "edit_file", arguments: { path: "pricing.py" }, output: "Edited pricing.py" });
    expect(hasVerifiedWriteAtLimit([write, pass])).toBe(true);
    expect(hasVerifiedWriteAtLimit([write, pass, fail])).toBe(false);
    expect(hasVerifiedWriteAtLimit([write, pass, edit])).toBe(false);
    expect(hasVerifiedWriteAtLimit([pass, write])).toBe(false);
  });
});

describe("shouldCutToSynthesis", () => {
  const base = { wantsSynthesizer: true, hasEvidence: true, reserveMs: 30_000 };

  test("cuts inside the danger zone (reserve + runway)", () => {
    expect(shouldCutToSynthesis({ ...base, remainingMs: 30_000 + SYNTHESIS_RUNWAY_MS })).toBe(true);
    expect(shouldCutToSynthesis({ ...base, remainingMs: 40_000 })).toBe(true);
  });

  test("does not cut with ample budget", () => {
    expect(shouldCutToSynthesis({ ...base, remainingMs: 30_001 + SYNTHESIS_RUNWAY_MS })).toBe(false);
    expect(shouldCutToSynthesis({ ...base, remainingMs: 120_000 })).toBe(false);
  });

  test("never cuts without a queued synthesizer, evidence, or a budget", () => {
    expect(shouldCutToSynthesis({ ...base, wantsSynthesizer: false, remainingMs: 10_000 })).toBe(false);
    expect(shouldCutToSynthesis({ ...base, hasEvidence: false, remainingMs: 10_000 })).toBe(false);
    expect(shouldCutToSynthesis({ ...base, remainingMs: undefined })).toBe(false);
    expect(shouldCutToSynthesis({ ...base, remainingMs: 10_000, reserveMs: undefined })).toBe(false);
  });
});
