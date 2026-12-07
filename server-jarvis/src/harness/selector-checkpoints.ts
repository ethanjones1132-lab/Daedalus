import { Database } from "bun:sqlite";
import { mkdirSync } from "fs";
import { dirname } from "path";
import type { RouteDecision, UnfinishedWork } from "./selector-gate";
import { serverStateDbPath } from "./store";

const JOURNAL_VERSION = 1;
const SUMMARY_LIMIT = 500;

export type JournalKind = "intent" | "effect" | "check" | "finding" | "denial" | "conflict" | "maker_activity";

export interface JournalEvent {
  eventKey: string;
  kind: JournalKind;
  payload: Record<string, unknown>;
}

export interface JournalRow {
  seq: number;
  eventKey: string;
  kind: JournalKind;
  payload: Record<string, unknown>;
}

export interface WriteIntentRecord {
  path: string;
  beforeSha256: string | null;
  afterSha256: string | null;
  toolName?: string;
}

export interface JournalCheckpoint {
  sessionId: string;
  turnId: string;
  seq: number;
  intents: WriteIntentRecord[];
  effects: Array<{ path: string; beforeSha256: string | null; afterSha256: string | null; observed: boolean }>;
  checks: Array<Record<string, unknown>>;
  findings: string[];
  denials: Array<Record<string, unknown>>;
  conflicts: Array<Record<string, unknown>>;
  makerActivity: {
    toolCalls: number;
    requests: number;
    promptTokens: number | null;
    completionTokens: number | null;
  };
}

interface StoredEvent {
  seq: number;
  sessionId: string;
  turnId: string;
  eventKey: string;
  kind: JournalKind;
  payload: Record<string, unknown>;
}

export interface TurnJournal {
  readonly sessionId: string;
  readonly turnId: string;
  record(event: JournalEvent): JournalRow | undefined;
  read(afterSeq?: number): JournalRow[];
  checkpoint(): JournalCheckpoint;
  reconcile(path: string, observedSha256: string | null): void;
  close(): void;
}

export function createTurnJournal(input: {
  sessionId: string;
  turnId: string;
  db?: Database;
  dbPath?: string;
}): TurnJournal {
  const owned = input.db ? undefined : input.dbPath ? openJournalDb(input.dbPath) : undefined;
  const db = input.db ?? owned;
  const store = db ? new SqliteJournalStore(db, () => owned?.close()) : new MemoryJournalStore();
  return new BoundJournal(input.sessionId, input.turnId, store);
}

/** Latest checkpoint for a session, including one recorded before a restart. */
export function recoverCheckpoint(sessionId: string, dbPath = serverStateDbPath()): JournalCheckpoint | undefined {
  const db = openJournalDb(dbPath);
  try {
    migrateSelectorJournal(db);
    const row = db.query("SELECT turn_id FROM selector_journal_latest WHERE session_id = ?").get(sessionId) as
      | { turn_id: string }
      | null;
    if (!row) return undefined;
    return createTurnJournal({ sessionId, turnId: row.turn_id, db }).checkpoint();
  } finally {
    db.close();
  }
}

export function migrateSelectorJournal(db: Database): void {
  db.exec(`
    CREATE TABLE IF NOT EXISTS selector_journal_meta (version INTEGER NOT NULL);
    CREATE TABLE IF NOT EXISTS selector_journal (
      session_id TEXT NOT NULL,
      turn_id TEXT NOT NULL,
      seq INTEGER NOT NULL,
      event_key TEXT NOT NULL,
      kind TEXT NOT NULL,
      payload_json TEXT NOT NULL,
      PRIMARY KEY (session_id, turn_id, seq),
      UNIQUE (session_id, turn_id, event_key)
    );
    CREATE TABLE IF NOT EXISTS selector_journal_latest (
      session_id TEXT PRIMARY KEY,
      turn_id TEXT NOT NULL
    );
    CREATE TABLE IF NOT EXISTS selector_work_handoff (
      work_id TEXT PRIMARY KEY,
      session_id TEXT NOT NULL,
      objective TEXT NOT NULL,
      workspace TEXT NOT NULL,
      payload_json TEXT NOT NULL,
      updated_at TEXT NOT NULL
    );
    CREATE TABLE IF NOT EXISTS selector_dispatch (
      session_id TEXT NOT NULL,
      seq INTEGER NOT NULL,
      work_id TEXT,
      route TEXT NOT NULL,
      reason TEXT NOT NULL,
      objective TEXT,
      workspace TEXT NOT NULL,
      read_only INTEGER NOT NULL,
      recorded_at TEXT NOT NULL,
      PRIMARY KEY (session_id, seq)
    );
  `);
  const version = db.query("SELECT version FROM selector_journal_meta").get() as { version: number } | null;
  if (!version) db.run("INSERT INTO selector_journal_meta (version) VALUES (?)", [JOURNAL_VERSION]);
}

/** Persist the route before a model call. A direct turn leaves the unfinished selector objective in place. */
export function recordDispatchRoute(input: {
  sessionId: string;
  workspace: string;
  decision: RouteDecision;
  dbPath?: string;
}): { workId: string | null } {
  const db = openJournalDb(input.dbPath ?? serverStateDbPath());
  try {
    const workId = input.decision.route === "selector"
      ? input.decision.workId ?? crypto.randomUUID()
      : null;
    const seq = db.query("SELECT COALESCE(MAX(seq), 0) + 1 AS seq FROM selector_dispatch WHERE session_id = ?")
      .get(input.sessionId) as { seq: number };
    db.run(
      `INSERT INTO selector_dispatch
        (session_id, seq, work_id, route, reason, objective, workspace, read_only, recorded_at)
       VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?)`,
      [
        input.sessionId,
        seq.seq,
        workId,
        input.decision.route,
        input.decision.reason,
        input.decision.objective,
        input.workspace,
        input.decision.readOnly ? 1 : 0,
        new Date().toISOString(),
      ],
    );
    return { workId };
  } finally {
    db.close();
  }
}

/** Latest selector objective for this session, only when it is bound to the workspace. */
export function recoverUnfinishedWork(sessionId: string, workspace: string, dbPath = serverStateDbPath()): UnfinishedWork | undefined {
  const db = openJournalDb(dbPath);
  try {
    const row = db.query(
      `SELECT work_id, objective, workspace FROM selector_dispatch
       WHERE session_id = ? AND route = 'selector' AND work_id IS NOT NULL AND objective IS NOT NULL
       ORDER BY seq DESC LIMIT 1`,
    ).get(sessionId) as { work_id: string; objective: string; workspace: string } | null;
    if (!row || !sameWorkspace(row.workspace, workspace)) return undefined;
    const saved = db.query("SELECT payload_json FROM selector_work_handoff WHERE work_id = ? AND session_id = ?")
      .get(row.work_id, sessionId) as { payload_json: string } | null;
    if (saved && (JSON.parse(saved.payload_json) as WorkHandoff).stopReason === "success") return undefined;
    return { workId: row.work_id, objective: row.objective, workspace: row.workspace };
  } finally {
    db.close();
  }
}

export interface ObservedFile {
  path: string;
  sha256: string;
}

export interface WorkHandoff {
  workId: string | null;
  sessionId?: string;
  objective?: string;
  workspace: string;
  completed: string[];
  observed: ObservedFile[];
  lastCheck: string | null;
  nextAction: string;
  stopReason: string;
  startedAt?: string;
  endedAt?: string;
  model?: string;
  toolCount?: number;
  modelRequestCount?: number;
  tokenUsage: { prompt: number | null; completion: number | null } | "unavailable";
  missing: string[];
  unverified: string[];
}

export function recordWorkHandoff(input: WorkHandoff & {
  workId: string;
  sessionId: string;
  objective: string;
  dbPath?: string;
}): void {
  const db = openJournalDb(input.dbPath ?? serverStateDbPath());
  try {
    const { dbPath: _dbPath, ...handoff } = input;
    db.run(
      `INSERT INTO selector_work_handoff (work_id, session_id, objective, workspace, payload_json, updated_at)
       VALUES (?, ?, ?, ?, ?, ?)
       ON CONFLICT(work_id) DO UPDATE SET
         session_id = excluded.session_id,
         objective = excluded.objective,
         workspace = excluded.workspace,
         payload_json = excluded.payload_json,
         updated_at = excluded.updated_at`,
      [input.workId, input.sessionId, input.objective, input.workspace, JSON.stringify(handoff), input.endedAt ?? new Date().toISOString()],
    );
  } finally {
    db.close();
  }
}

export function readWorkHandoff(workId: string, dbPath = serverStateDbPath()): WorkHandoff | undefined {
  const db = openJournalDb(dbPath);
  try {
    const row = db.query("SELECT payload_json FROM selector_work_handoff WHERE work_id = ?").get(workId) as { payload_json: string } | null;
    return row ? JSON.parse(row.payload_json) as WorkHandoff : undefined;
  } finally {
    db.close();
  }
}

/** A verified write is not applied again. A changed hash drops that evidence. Another work cannot overwrite it. */
export function resumeWorkWrite(input: {
  workId: string;
  path: string;
  sha256: string;
  dbPath?: string;
}): { apply: boolean; reason: "already_applied" | "invalidated" | "different_work" | "new_write" } {
  const db = openJournalDb(input.dbPath ?? serverStateDbPath());
  try {
    const owner = db.query(
      "SELECT work_id, payload_json FROM selector_work_handoff WHERE payload_json LIKE ?",
    ).all(`%${input.path}%`) as Array<{ work_id: string; payload_json: string }>;
    const foreign = owner.find((row) => row.work_id !== input.workId);
    if (foreign) return { apply: false, reason: "different_work" };
    const current = owner.find((row) => row.work_id === input.workId);
    if (!current) return { apply: true, reason: "new_write" };
    const handoff = JSON.parse(current.payload_json) as WorkHandoff;
    const known = handoff.observed.find((file) => file.path === input.path);
    if (!known) return { apply: true, reason: "new_write" };
    if (known.sha256 === input.sha256) return { apply: false, reason: "already_applied" };
    handoff.observed = handoff.observed.filter((file) => file.path !== input.path);
    db.run("UPDATE selector_work_handoff SET payload_json = ? WHERE work_id = ?", [JSON.stringify(handoff), input.workId]);
    return { apply: false, reason: "invalidated" };
  } finally {
    db.close();
  }
}

export function projectWorkHandoff(handoff: WorkHandoff): { journal: string; nativeMessage: string; rendered: string } {
  const usage = handoff.tokenUsage === "unavailable"
    ? "Token usage: unavailable."
    : `Token usage: prompt ${handoff.tokenUsage.prompt ?? "unavailable"}, completion ${handoff.tokenUsage.completion ?? "unavailable"}.`;
  const rendered = [
    `Stopped: ${handoff.stopReason}.`,
    `Files observed on disk: ${handoff.observed.map((file) => file.path).join(", ") || "none"}.`,
    handoff.missing.length > 0 ? `Missing: ${handoff.missing.join(", ")}.` : "",
    handoff.unverified.length > 0 ? `Unverified: ${handoff.unverified.join(", ")}.` : "",
    handoff.lastCheck ? `Last check: ${handoff.lastCheck.replace(/[.]$/, "")}.` : "",
    `Model requests: ${handoff.modelRequestCount ?? 0}.`,
    `Tool calls: ${handoff.toolCount ?? 0}.`,
    `Next: ${handoff.nextAction}`,
    usage,
  ].filter(Boolean).join("\n");
  return { journal: `${rendered}\nWork: ${handoff.workId ?? "none"}.`, nativeMessage: rendered, rendered };
}

const SCRIPT_SRC = /<script[^>]+src=["']([^"']+)["']/gi;

/** No journal: claim only files that are present and references those files do not satisfy. */
export function recoverLegacyWorkspace(input: {
  workspace: string;
  files: Array<{ path: string; sha256: string; text?: string }>;
}): WorkHandoff {
  const present = new Set(input.files.map((file) => file.path.replace(/\\/g, "/")));
  const missing = new Set<string>();
  for (const file of input.files) {
    const text = file.text ?? "";
    for (const match of text.matchAll(SCRIPT_SRC)) {
      const src = match[1]!;
      if (/^https?:/i.test(src)) continue;
      const resolved = file.path.replace(/\\/g, "/").split("/").slice(0, -1).concat(src).join("/");
      if (!present.has(resolved)) missing.add(resolved);
    }
  }
  return {
    workId: null,
    workspace: input.workspace,
    completed: [],
    observed: input.files.map((file) => ({ path: file.path, sha256: file.sha256 })),
    lastCheck: null,
    nextAction: missing.size > 0 ? `Inspect the missing referenced file ${[...missing].join(", ")}.` : "Inspect the files that are present.",
    stopReason: "unjournaled",
    tokenUsage: "unavailable",
    missing: [...missing],
    unverified: input.files.some((file) => file.path.endsWith(".html")) ? ["browser behavior"] : [],
  };
}

function sameWorkspace(left: string, right: string): boolean {
  return process.platform === "win32" ? left.toLowerCase() === right.toLowerCase() : left === right;
}

function openJournalDb(dbPath: string): Database {
  mkdirSync(dirname(dbPath), { recursive: true });
  const db = new Database(dbPath);
  migrateSelectorJournal(db);
  return db;
}

class BoundJournal implements TurnJournal {
  constructor(
    readonly sessionId: string,
    readonly turnId: string,
    private readonly store: JournalStore,
  ) {}

  record(event: JournalEvent): JournalRow | undefined {
    const row = this.store.insert({
      sessionId: this.sessionId,
      turnId: this.turnId,
      eventKey: event.eventKey,
      kind: event.kind,
      payload: boundPayload(event.payload),
    });
    if (row) this.store.remember(this.sessionId, this.turnId);
    return row;
  }

  close(): void {
    this.store.close();
  }

  read(afterSeq = 0): JournalRow[] {
    return this.store.read(this.sessionId, this.turnId, afterSeq);
  }

  checkpoint(): JournalCheckpoint {
    const rows = this.read();
    const intents: WriteIntentRecord[] = [];
    const effects: JournalCheckpoint["effects"] = [];
    const checks: Array<Record<string, unknown>> = [];
    const findings: string[] = [];
    const denials: Array<Record<string, unknown>> = [];
    const conflicts: Array<Record<string, unknown>> = [];
    const makerActivity = { toolCalls: new Set<string>(), requests: new Set<string>(), promptTokens: 0, completionTokens: 0, sawPrompt: false, sawCompletion: false };
    for (const row of rows) {
      if (row.kind === "intent") intents.push(intentFrom(row.payload));
      else if (row.kind === "effect") effects.push(effectFrom(row.payload));
      else if (row.kind === "check") checks.push(row.payload);
      else if (row.kind === "finding" && typeof row.payload.text === "string") findings.push(row.payload.text);
      else if (row.kind === "denial") denials.push(row.payload);
      else if (row.kind === "conflict") conflicts.push(row.payload);
      else if (row.kind === "maker_activity") {
        if (row.payload.activityType === "tool_started" && typeof row.payload.callId === "string") {
          makerActivity.toolCalls.add(`${row.payload.round}:${row.payload.request}:${row.payload.callId}`);
        }
        if (row.payload.activityType === "usage" && typeof row.payload.requestKey === "string") {
          makerActivity.requests.add(row.payload.requestKey);
          if (typeof row.payload.inputCount === "number" && Number.isFinite(row.payload.inputCount)) {
            makerActivity.promptTokens += row.payload.inputCount;
            makerActivity.sawPrompt = true;
          }
          if (typeof row.payload.completionCount === "number" && Number.isFinite(row.payload.completionCount)) {
            makerActivity.completionTokens += row.payload.completionCount;
            makerActivity.sawCompletion = true;
          }
        }
      }
    }
    return {
      sessionId: this.sessionId,
      turnId: this.turnId,
      seq: rows.at(-1)?.seq ?? 0,
      intents,
      effects,
      checks,
      findings,
      denials,
      conflicts,
      makerActivity: {
        toolCalls: makerActivity.toolCalls.size,
        requests: makerActivity.requests.size,
        promptTokens: makerActivity.sawPrompt ? makerActivity.promptTokens : null,
        completionTokens: makerActivity.sawCompletion ? makerActivity.completionTokens : null,
      },
    };
  }

  /**
   * An intent is not an effect. A matching after-hash is only an observed write.
   * A missing or different hash stays a conflict and does not become verified work.
   */
  reconcile(path: string, observedSha256: string | null): void {
    const intent = [...this.checkpoint().intents].reverse().find((item) => item.path === path);
    if (!intent) return;
    if (observedSha256 && observedSha256 === intent.afterSha256) {
      this.record({
        kind: "effect",
        eventKey: `effect:${path}:${observedSha256}`,
        payload: {
          path,
          beforeSha256: intent.beforeSha256,
          afterSha256: observedSha256,
          observed: true,
        },
      });
      return;
    }
    this.record({
      kind: "conflict",
      eventKey: `conflict:${path}:${observedSha256 ?? "missing"}`,
      payload: { path, expectedSha256: intent.afterSha256, observedSha256 },
    });
  }
}

interface JournalStore {
  insert(event: Omit<StoredEvent, "seq">): JournalRow | undefined;
  read(sessionId: string, turnId: string, afterSeq: number): JournalRow[];
  remember(sessionId: string, turnId: string): void;
  close(): void;
}

class MemoryJournalStore implements JournalStore {
  private readonly rows: StoredEvent[] = [];
  private readonly latest = new Map<string, string>();

  insert(event: Omit<StoredEvent, "seq">): JournalRow | undefined {
    if (this.rows.some((row) => row.sessionId === event.sessionId && row.turnId === event.turnId && row.eventKey === event.eventKey)) {
      return undefined;
    }
    const seq = this.rows.filter((row) => row.sessionId === event.sessionId && row.turnId === event.turnId)
      .reduce((max, row) => Math.max(max, row.seq), 0) + 1;
    const stored = { ...event, seq };
    this.rows.push(stored);
    return { seq, eventKey: stored.eventKey, kind: stored.kind, payload: stored.payload };
  }

  read(sessionId: string, turnId: string, afterSeq: number): JournalRow[] {
    return this.rows
      .filter((row) => row.sessionId === sessionId && row.turnId === turnId && row.seq > afterSeq)
      .map(({ seq, eventKey, kind, payload }) => ({ seq, eventKey, kind, payload }));
  }

  remember(sessionId: string, turnId: string): void {
    this.latest.set(sessionId, turnId);
  }

  close(): void {}
}

class SqliteJournalStore implements JournalStore {
  constructor(private readonly db: Database, private readonly onClose: () => void) {
    migrateSelectorJournal(db);
  }

  insert(event: Omit<StoredEvent, "seq">): JournalRow | undefined {
    const payload = JSON.stringify(event.payload);
    const inserted = this.db.transaction(() => {
      const current = this.db.query(
        "SELECT COALESCE(MAX(seq), 0) AS seq FROM selector_journal WHERE session_id = ? AND turn_id = ?",
      ).get(event.sessionId, event.turnId) as { seq: number };
      const seq = current.seq + 1;
      const result = this.db.prepare(
        `INSERT OR IGNORE INTO selector_journal (session_id, turn_id, seq, event_key, kind, payload_json)
         VALUES (?, ?, ?, ?, ?, ?)`,
      ).run(event.sessionId, event.turnId, seq, event.eventKey, event.kind, payload);
      return result.changes === 1 ? { seq, eventKey: event.eventKey, kind: event.kind, payload: event.payload } : undefined;
    });
    return inserted();
  }

  read(sessionId: string, turnId: string, afterSeq: number): JournalRow[] {
    const rows = this.db.query(
      `SELECT seq, event_key, kind, payload_json FROM selector_journal
       WHERE session_id = ? AND turn_id = ? AND seq > ? ORDER BY seq`,
    ).all(sessionId, turnId, afterSeq) as Array<{ seq: number; event_key: string; kind: JournalKind; payload_json: string }>;
    return rows.map((row) => ({
      seq: row.seq,
      eventKey: row.event_key,
      kind: row.kind,
      payload: JSON.parse(row.payload_json) as Record<string, unknown>,
    }));
  }

  remember(sessionId: string, turnId: string): void {
    this.db.prepare(
      `INSERT INTO selector_journal_latest (session_id, turn_id) VALUES (?, ?)
       ON CONFLICT(session_id) DO UPDATE SET turn_id = excluded.turn_id`,
    ).run(sessionId, turnId);
  }

  close(): void {
    this.onClose();
  }
}

function boundPayload(payload: Record<string, unknown>): Record<string, unknown> {
  const clean: Record<string, unknown> = {};
  for (const [key, value] of Object.entries(payload)) {
    if (/content|prompt|stdout|stderr|output|secret|token/i.test(key)) continue;
    if (typeof value === "string") clean[key] = value.slice(0, SUMMARY_LIMIT);
    else if (typeof value === "number" || typeof value === "boolean" || value === null) clean[key] = value;
  }
  return clean;
}

function intentFrom(payload: Record<string, unknown>): WriteIntentRecord {
  return {
    path: stringField(payload.path),
    beforeSha256: stringOrNull(payload.beforeSha256),
    afterSha256: stringOrNull(payload.afterSha256),
    ...(typeof payload.toolName === "string" ? { toolName: payload.toolName } : {}),
  };
}

function effectFrom(payload: Record<string, unknown>): JournalCheckpoint["effects"][number] {
  return {
    path: stringField(payload.path),
    beforeSha256: stringOrNull(payload.beforeSha256),
    afterSha256: stringOrNull(payload.afterSha256),
    observed: payload.observed === true,
  };
}

function stringField(value: unknown): string {
  return typeof value === "string" ? value : "";
}

function stringOrNull(value: unknown): string | null {
  return typeof value === "string" ? value : null;
}
