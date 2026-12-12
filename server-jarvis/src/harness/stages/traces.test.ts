import { Database } from "bun:sqlite";
import { expect, test } from "bun:test";
import { mkdtempSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { migrateSelectorJournal } from "../selector-checkpoints";
import { listStageTraces, recordStageTrace, stageTraceStartedAt, type StageTrace } from "./traces";

function trace(overrides: Partial<StageTrace> = {}): StageTrace {
  return {
    sessionId: "session-1",
    workId: "work-1",
    workspace: "C:/repo",
    stage: "build",
    startedAt: 1_000,
    endedAt: 1_500,
    inputRefs: ["X1", "src/a.ts"],
    output: { ok: true, records: [1, 2] },
    model: "local-model",
    promptTokens: 12,
    completionTokens: 34,
    ...overrides,
  };
}

test("a trace written with durationMs: 250 has endedAt - startedAt === 250", () => {
  const dbPath = join(mkdtempSync(join(tmpdir(), "jarvis-stage-trace-duration-")), "server-state.db");
  const endedAt = 10_000;
  const usage = { promptTokens: 12, completionTokens: 34, durationMs: 250 };
  const written = trace({ startedAt: stageTraceStartedAt(endedAt, usage), endedAt });
  recordStageTrace(written, dbPath);
  const [row] = listStageTraces("work-1", dbPath);
  expect(row!.endedAt - row!.startedAt).toBe(250);
  expect(stageTraceStartedAt(endedAt)).toBe(endedAt);
  expect(stageTraceStartedAt(endedAt, {})).toBe(endedAt);
});

test("migrateSelectorJournal creates the stage_traces table", () => {
  const db = new Database(":memory:");
  try {
    migrateSelectorJournal(db);
    const table = db.query("SELECT name FROM sqlite_master WHERE type = 'table' AND name = 'stage_traces'").get() as
      | { name: string }
      | null;
    expect(table?.name).toBe("stage_traces");
  } finally {
    db.close();
  }
});

test("traces are sequenced per work id, listed in order with parsed output, and never mixed", () => {
  const dbPath = join(mkdtempSync(join(tmpdir(), "jarvis-stage-traces-")), "server-state.db");
  const first = trace();
  const second = trace({
    stage: "review",
    startedAt: 2_000,
    endedAt: 2_100,
    inputRefs: [],
    output: "done",
    model: null,
    promptTokens: null,
    completionTokens: null,
  });

  expect(recordStageTrace(first, dbPath)).toBe(1);
  expect(recordStageTrace(second, dbPath)).toBe(2);
  expect(listStageTraces("work-1", dbPath)).toEqual([{ ...first, seq: 1 }, { ...second, seq: 2 }]);

  const other = trace({ workId: "work-2", sessionId: "session-2" });
  expect(recordStageTrace(other, dbPath)).toBe(1);
  expect(listStageTraces("work-2", dbPath)).toEqual([{ ...other, seq: 1 }]);
  expect(listStageTraces("work-1", dbPath)).toHaveLength(2);
});
