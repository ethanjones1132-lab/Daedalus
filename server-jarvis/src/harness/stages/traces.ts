import { Database } from "bun:sqlite";
import { mkdirSync } from "node:fs";
import path, { dirname } from "node:path";
import { serverStateDbPath } from "../store";
import type { StageName } from "./types";

/** Start time for a trace that ended at `endedAt` after lasting `usage.durationMs`. */
export function stageTraceStartedAt(endedAt: number, usage?: { durationMs?: number }): number {
  return endedAt - (usage?.durationMs ?? 0);
}

export interface StageTrace {
  sessionId: string;
  workId: string;
  workspace: string;
  stage: StageName;
  startedAt: number;
  endedAt: number;
  inputRefs: string[];
  output: unknown;
  model: string | null;
  promptTokens: number | null;
  completionTokens: number | null;
}

interface StoredStageTrace {
  work_id: string;
  seq: number;
  session_id: string;
  workspace: string;
  stage: string;
  started_at: number;
  ended_at: number;
  input_refs_json: string;
  output_json: string;
  model: string | null;
  prompt_tokens: number | null;
  completion_tokens: number | null;
}

export function migrateStageTraces(db: Database): void {
  db.exec(`
    CREATE TABLE IF NOT EXISTS stage_traces (
      work_id TEXT,
      seq INTEGER,
      session_id TEXT,
      workspace TEXT,
      stage TEXT,
      started_at INTEGER,
      ended_at INTEGER,
      input_refs_json TEXT,
      output_json TEXT,
      model TEXT,
      prompt_tokens INTEGER,
      completion_tokens INTEGER,
      PRIMARY KEY (work_id, seq)
    )
  `);
}

export function recordStageTrace(trace: StageTrace, dbPath = serverStateDbPath()): number {
  const db = openTracesDb(dbPath);
  try {
    const next = db.query("SELECT COALESCE(MAX(seq), 0) + 1 AS seq FROM stage_traces WHERE work_id = ?")
      .get(trace.workId) as { seq: number };
    db.run(
      `INSERT INTO stage_traces
        (work_id, seq, session_id, workspace, stage, started_at, ended_at, input_refs_json, output_json, model, prompt_tokens, completion_tokens)
       VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?)`,
      [
        trace.workId,
        next.seq,
        trace.sessionId,
        trace.workspace,
        trace.stage,
        trace.startedAt,
        trace.endedAt,
        JSON.stringify(trace.inputRefs),
        JSON.stringify(trace.output ?? null),
        trace.model,
        trace.promptTokens,
        trace.completionTokens,
      ],
    );
    return next.seq;
  } finally {
    db.close();
  }
}

export function listStageTraces(workId: string, dbPath = serverStateDbPath()): Array<StageTrace & { seq: number }> {
  const db = openTracesDb(dbPath);
  try {
    const rows = db.query(
      `SELECT work_id, seq, session_id, workspace, stage, started_at, ended_at,
              input_refs_json, output_json, model, prompt_tokens, completion_tokens
       FROM stage_traces WHERE work_id = ? ORDER BY seq`,
    ).all(workId) as StoredStageTrace[];
    return rows.map((row) => ({
      sessionId: row.session_id,
      workId: row.work_id,
      workspace: row.workspace,
      stage: row.stage as StageName,
      startedAt: row.started_at,
      endedAt: row.ended_at,
      inputRefs: JSON.parse(row.input_refs_json) as string[],
      output: JSON.parse(row.output_json) as unknown,
      model: row.model,
      promptTokens: row.prompt_tokens,
      completionTokens: row.completion_tokens,
      seq: row.seq,
    }));
  } finally {
    db.close();
  }
}

function openTracesDb(dbPath: string): Database {
  if (dbPath !== ":memory:") mkdirSync(dirname(path.resolve(dbPath)), { recursive: true });
  const db = new Database(dbPath);
  try {
    db.exec("PRAGMA busy_timeout = 5000; PRAGMA journal_mode = WAL;");
    migrateStageTraces(db);
    return db;
  } catch (error) {
    db.close();
    throw error;
  }
}
