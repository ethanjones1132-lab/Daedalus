import { Database } from "bun:sqlite";
import { lstatSync, mkdirSync, opendirSync, readFileSync, realpathSync, type Dir } from "node:fs";
import path, { dirname } from "node:path";
import { contentSha256 } from "../orchestration/content-fingerprint";
import type { RouteDecision, UnfinishedWork } from "./selector-gate";
import { serverStateDbPath } from "./store";
import { migrateStageTraces } from "./stages/traces";
import { createLedger, observeFile, renderStateCard, type SeenRange, type WorkLedger } from "./work-ledger";

const JOURNAL_VERSION = 2;
const SUMMARY_LIMIT = 500;
const RECORD_CAP = 60;
const DECISION_CAP = 40;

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
    CREATE TABLE IF NOT EXISTS selector_work_ledger (
      work_id TEXT PRIMARY KEY,
      session_id TEXT NOT NULL,
      workspace TEXT NOT NULL,
      version INTEGER NOT NULL,
      payload_json TEXT NOT NULL,
      updated_at TEXT NOT NULL
    );
    CREATE TABLE IF NOT EXISTS selector_work_files (
      work_id TEXT NOT NULL,
      path TEXT NOT NULL,
      sha256 TEXT NOT NULL,
      PRIMARY KEY (work_id, path)
    );
    CREATE INDEX IF NOT EXISTS selector_work_files_path ON selector_work_files (path);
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
  migrateStageTraces(db);
  const version = db.query("SELECT version FROM selector_journal_meta").get() as { version: number } | null;
  if (!version) db.run("INSERT INTO selector_journal_meta (version) VALUES (?)", [JOURNAL_VERSION]);
  else if (version.version < JOURNAL_VERSION) {
    db.run("UPDATE selector_journal_meta SET version = ?", [JOURNAL_VERSION]);
  }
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
    const savedLedger = db.query(
      `SELECT CASE WHEN json_valid(payload_json) THEN json_extract(payload_json, '$.terminalSubtype') END AS terminal
       FROM selector_work_ledger WHERE work_id = ? AND session_id = ?`,
    ).get(row.work_id, sessionId) as { terminal: string | null } | null;
    if (savedLedger?.terminal === "success") return undefined;
    if (!savedLedger?.terminal) {
      const savedHandoff = db.query(
        `SELECT CASE WHEN json_valid(payload_json) THEN json_extract(payload_json, '$.stopReason') END AS stop_reason
         FROM selector_work_handoff WHERE work_id = ? AND session_id = ?`,
      ).get(row.work_id, sessionId) as { stop_reason: string | null } | null;
      if (savedHandoff?.stop_reason === "success") return undefined;
    }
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

/** Convert the bounded v1 summary into the current durable work ledger shape. */
export function ledgerFromHandoffV1(handoff: WorkHandoff): WorkLedger {
  const ledger = createLedger({
    workId: handoff.workId ?? "legacy-work",
    sessionId: handoff.sessionId ?? "legacy-session",
    objective: handoff.objective ?? "",
    workspace: handoff.workspace,
  });
  const files = new Map<string, WorkLedger["files"][number]>();
  const written = handoff.stopReason !== "unjournaled";
  for (const observed of handoff.observed) {
    const filePath = observed.path.replace(/\\/g, "/");
    files.set(filePath, {
      path: filePath,
      lines: 0,
      sha256: observed.sha256,
      outline: [],
      seen: [],
      written,
      changedOutside: false,
      writtenHashes: written ? [observed.sha256] : [],
    });
  }
  ledger.files = [...files.values()];
  ledger.deliverables = handoff.completed.map((text, index) => ({
    id: /^D\d+$/i.test(text) ? text.toUpperCase() : `D${index + 1}`,
    text,
    status: "done",
  }));
  ledger.requirements = [
    ...handoff.missing.map((text, index) => ({
      id: `legacy-missing-${index + 1}`,
      text,
      state: "open" as const,
      evidence: null,
    })),
    ...handoff.unverified.map((text, index) => ({
      id: `legacy-unverified-${index + 1}`,
      text,
      state: "open" as const,
      evidence: null,
    })),
  ];
  ledger.nextAction = handoff.nextAction || null;
  ledger.terminalSubtype = handoff.stopReason === "success" ? "success" : "partial";
  ledger.usage = {
    requests: handoff.modelRequestCount ?? 0,
    toolCalls: handoff.toolCount ?? 0,
    promptTokens: handoff.tokenUsage === "unavailable" ? null : handoff.tokenUsage.prompt,
    completionTokens: handoff.tokenUsage === "unavailable" ? null : handoff.tokenUsage.completion,
  };
  return ledger;
}

/** Merge same-hash read ranges before bounding persisted history. */
export function compactLedger(ledger: WorkLedger): WorkLedger {
  const files = ledger.files.map((file) => ({
    ...file,
    path: normalizeWorkspacePath(ledger.workspace, file.path),
    outline: file.outline.map((entry) => ({ ...entry })),
    seen: compactSeenRanges(file.seen),
    writtenHashes: [...file.writtenHashes],
  }));
  return {
    ...ledger,
    requirements: ledger.requirements.map((requirement) => ({ ...requirement })),
    deliverables: ledger.deliverables.map((deliverable) => ({ ...deliverable })),
    ...(ledger.suggestion ? { suggestion: { ...ledger.suggestion } } : {}),
    ...(ledger.gaps ? { gaps: [...ledger.gaps] } : {}),
    ...(ledger.writeConflicts ? { writeConflicts: ledger.writeConflicts.slice(-30) } : {}),
    files,
    failedAttempts: ledger.failedAttempts.slice(-30).map((attempt) => ({ ...attempt })),
    checks: ledger.checks.slice(-50).map((check) => ({ ...check })),
    blockers: ledger.blockers.map((blocker) => ({ ...blocker })),
    ...(ledger.criteria ? {
      criteria: ledger.criteria.map((criterion) => ({
        ...criterion,
        method: { ...criterion.method },
        ...(criterion.origin ? { origin: { ...criterion.origin } } : {}),
      })),
    } : {}),
    ...(ledger.commands ? { commands: ledger.commands.map((command) => ({ ...command, argv: [...command.argv] })) } : {}),
    ...(ledger.records ? {
      records: ledger.records.slice(-RECORD_CAP).map((record) => ({
        ...record,
        errors: record.errors.map((error) => ({ ...error })),
        criterionIds: [...record.criterionIds],
        ...(record.screenshots ? { screenshots: [...record.screenshots] } : {}),
      })),
    } : {}),
    ...(ledger.decisions ? { decisions: ledger.decisions.slice(-DECISION_CAP).map((decision) => ({ ...decision })) } : {}),
    ...(ledger.facts ? {
      facts: {
        ...ledger.facts,
        files: ledger.facts.files.map((file) => ({ ...file, outline: [...file.outline] })),
        toolchain: ledger.facts.toolchain.map((tool) => ({ ...tool })),
        commandChecks: ledger.facts.commandChecks.map((check) => ({ ...check })),
      },
    } : {}),
    ...(ledger.steps ? {
      steps: ledger.steps.map((step) => ({
        ...step,
        files: [...step.files],
        ...(step.closes ? { closes: [...step.closes] } : {}),
        ...(step.redAtStart ? { redAtStart: [...step.redAtStart] } : {}),
      })),
    } : {}),
    ...(ledger.tier ? { tier: ledger.tier } : {}),
    ...(ledger.examples ? {
      examples: ledger.examples.map((example) => example.kind === "cli"
        ? {
          ...example,
          args: [...example.args],
          stdoutHas: [...example.stdoutHas],
          stderrHas: [...example.stderrHas],
        }
        : { ...example }),
    } : {}),
    ...(ledger.verdicts ? { verdicts: ledger.verdicts.map((verdict) => ({ ...verdict })) } : {}),
    ...(ledger.plannedFiles ? { plannedFiles: ledger.plannedFiles.map((file) => ({ ...file })) } : {}),
    ...(ledger.greenAtStart ? { greenAtStart: [...ledger.greenAtStart] } : {}),
    ...(ledger.sizeHint ? { sizeHint: ledger.sizeHint } : {}),
    ...(ledger.entry ? { entry: { ...ledger.entry } } : {}),
    ...(ledger.extras ? { extras: [...ledger.extras] } : {}),
    ...(ledger.grant !== undefined
      ? { grant: ledger.grant ? { ...ledger.grant, commandIds: [...ledger.grant.commandIds] } : null }
      : {}),
    usage: { ...ledger.usage },
  };
}

/** Persist only bounded ledger state and exact written-file ownership. */
export function saveLedger(ledger: WorkLedger, dbPath = serverStateDbPath()): void {
  const db = openJournalDb(dbPath);
  try {
    saveLedgerToDb(db, ledger);
  } finally {
    db.close();
  }
}

/** Read a work ledger, lazily migrating its v1 handoff row when needed. */
export function loadLedger(workId: string, dbPath = serverStateDbPath()): WorkLedger | undefined {
  const db = openJournalDb(dbPath);
  try {
    const row = db.query(
      "SELECT payload_json FROM selector_work_ledger WHERE work_id = ?",
    ).get(workId) as { payload_json: string } | null;
    let ledger: WorkLedger | undefined;
    if (row) {
      // Both v2 selector ledgers and v3 stage ledgers use this shape; v3 only adds optional fields.
      ledger = JSON.parse(row.payload_json) as WorkLedger;
    } else {
      const legacy = db.query(
        "SELECT payload_json FROM selector_work_handoff WHERE work_id = ?",
      ).get(workId) as { payload_json: string } | null;
      if (!legacy) return undefined;
      ledger = ledgerFromHandoffV1(JSON.parse(legacy.payload_json) as WorkHandoff);
      ledger.workId = workId;
      saveLedgerToDb(db, ledger);
    }
    return observeLedgerFiles(ledger);
  } finally {
    db.close();
  }
}

/** A resume can proceed with the original objective even if its ledger is unavailable. */
export async function resolveResumeLedger(input: UnfinishedWork & {
  sessionId: string;
  dbPath?: string;
  onProgress?: (line: string) => void | Promise<void>;
}): Promise<WorkLedger | undefined> {
  const { workId, workspace, sessionId, objective, dbPath, onProgress } = input;
  let operation: "load" | "save" = "load";
  try {
    const saved = loadLedger(workId, dbPath);
    if (saved) return saved;
    const recovered = ledgerFromHandoffV1({
      ...recoverLegacyWorkspace({ workspace }),
      workId, sessionId, objective,
    });
    operation = "save";
    saveLedger(recovered, dbPath);
    return recovered;
  } catch (error) {
    await reportLedgerPersistenceFailure(operation, workId, error, onProgress);
    return undefined;
  }
}

export async function reportLedgerPersistenceFailure(
  operation: "load" | "save",
  workId: string,
  error: unknown,
  onProgress?: (line: string) => void | Promise<void>,
): Promise<void> {
  console.warn(`[selector] Could not ${operation} the work ledger for ${workId}`, error);
  const message = operation === "save"
    ? "Could not save the work ledger. Resume may use older state."
    : "Could not load the work ledger. Continuing without saved state.";
  try {
    await onProgress?.(message);
  } catch {
    // The progress stream may already be closed.
  }
}

function saveLedgerToDb(db: Database, value: WorkLedger): void {
  const ledger = compactLedger(value);
  const updatedAt = new Date().toISOString();
  db.transaction(() => {
    db.run(
      `INSERT INTO selector_work_ledger (work_id, session_id, workspace, version, payload_json, updated_at)
       VALUES (?, ?, ?, ?, ?, ?)
       ON CONFLICT(work_id) DO UPDATE SET
         session_id = excluded.session_id,
         workspace = excluded.workspace,
         version = excluded.version,
         payload_json = excluded.payload_json,
         updated_at = excluded.updated_at`,
      [ledger.workId, ledger.sessionId, ledger.workspace, ledger.version, JSON.stringify(ledger), updatedAt],
    );
    db.run("DELETE FROM selector_work_files WHERE work_id = ?", [ledger.workId]);
    for (const file of ledger.files) {
      if (!file.written || !file.path) continue;
      const writtenHash = file.writtenHashes.at(-1) ?? file.sha256;
      if (!writtenHash) continue;
      db.run(
        `INSERT INTO selector_work_files (work_id, path, sha256) VALUES (?, ?, ?)
         ON CONFLICT(work_id, path) DO UPDATE SET sha256 = excluded.sha256`,
        [ledger.workId, file.path, writtenHash],
      );
    }
  })();
}

function compactSeenRanges(ranges: SeenRange[]): SeenRange[] {
  const sorted = [...ranges].sort((left, right) => left.sha256.localeCompare(right.sha256)
    || left.from - right.from || left.to - right.to);
  const merged: SeenRange[] = [];
  for (const range of sorted) {
    const previous = merged.at(-1);
    if (previous && previous.sha256 === range.sha256 && range.from <= previous.to + 1) {
      previous.to = Math.max(previous.to, range.to);
      previous.boundary = range.boundary;
    } else merged.push({ ...range });
  }
  return merged.sort((left, right) => left.from - right.from || left.to - right.to).slice(-20);
}

function normalizeWorkspacePath(workspace: string, filePath: string): string {
  const normalized = filePath.replace(/\\/g, "/");
  const root = path.resolve(workspace || ".");
  const target = path.isAbsolute(filePath) ? path.resolve(filePath) : path.resolve(root, filePath);
  const relative = path.relative(root, target);
  if (relative && relative !== ".." && !relative.startsWith(`..${path.sep}`) && !path.isAbsolute(relative)) {
    return relative.replace(/\\/g, "/");
  }
  return normalized.replace(/^\.\//, "");
}

function observeLedgerFiles(ledger: WorkLedger): WorkLedger {
  let observed = ledger;
  for (const file of ledger.files) {
    const bytes = readWorkspaceBytes(ledger.workspace, file.path);
    if (bytes) observed = observeFile(observed, { path: file.path, bytes });
  }
  return observed;
}

function readWorkspaceBytes(workspace: string, filePath: string): Buffer | undefined {
  try {
    const root = realpathSync(workspace);
    const target = realpathSync(path.resolve(root, normalizeWorkspacePath(workspace, filePath)));
    const relative = path.relative(root, target);
    if (!relative || relative === ".." || relative.startsWith(`..${path.sep}`) || path.isAbsolute(relative)) return undefined;
    if (!lstatSync(target).isFile()) return undefined;
    return readFileSync(target);
  } catch {
    return undefined;
  }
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
    const currentWork = db.query("SELECT workspace FROM selector_work_ledger WHERE work_id = ?")
      .get(input.workId) as { workspace: string } | null;
    const legacyWork = db.query("SELECT workspace FROM selector_work_handoff WHERE work_id = ?")
      .get(input.workId) as { workspace: string } | null;
    const workspace = currentWork?.workspace ?? legacyWork?.workspace ?? ".";
    const exactPath = normalizeWorkspacePath(workspace, input.path);
    // saveLedgerToDb stores the workspace verbatim, so compare ownership against that exact value.
    const ownedRows = db.query("SELECT f.work_id, f.sha256 FROM selector_work_files f JOIN selector_work_ledger l ON l.work_id = f.work_id WHERE f.path = ? AND l.workspace = ?")
      .all(exactPath, workspace) as Array<{ work_id: string; sha256: string }>;
    const legacyRows = db.query("SELECT work_id, workspace, payload_json FROM selector_work_handoff WHERE workspace = ?")
      .all(workspace) as Array<{ work_id: string; workspace: string; payload_json: string }>;
    const legacyOwners = legacyRows.flatMap((row) => {
      const handoff = JSON.parse(row.payload_json) as WorkHandoff;
      if (handoff.stopReason === "unjournaled") return [];
      const file = handoff.observed.find((item) => normalizeWorkspacePath(row.workspace, item.path) === exactPath);
      return file ? [{ work_id: row.work_id, sha256: file.sha256, handoff }] : [];
    });
    const foreign = ownedRows.find((row) => row.work_id !== input.workId)
      ?? legacyOwners.find((row) => row.work_id !== input.workId);
    if (foreign) return { apply: false, reason: "different_work" };
    const current = ownedRows.find((row) => row.work_id === input.workId)
      ?? legacyOwners.find((row) => row.work_id === input.workId);
    if (!current) return { apply: true, reason: "new_write" };
    if (current.sha256 === input.sha256) return { apply: false, reason: "already_applied" };
    db.run("DELETE FROM selector_work_files WHERE work_id = ? AND path = ?", [input.workId, exactPath]);
    const legacyCurrent = legacyOwners.find((row) => row.work_id === input.workId);
    if (legacyCurrent) {
      const handoff = legacyCurrent.handoff;
      handoff.observed = handoff.observed.filter((file) => normalizeWorkspacePath(workspace, file.path) !== exactPath);
      db.run("UPDATE selector_work_handoff SET payload_json = ? WHERE work_id = ?", [JSON.stringify(handoff), input.workId]);
    }
    return { apply: false, reason: "invalidated" };
  } finally {
    db.close();
  }
}

export function projectWorkHandoff(source: WorkHandoff | WorkLedger): { journal: string; nativeMessage: string; rendered: string } {
  const ledger = isWorkLedger(source) ? source : ledgerFromHandoffV1(source);
  const card = renderStateCard(ledger, {
    audience: "selector",
    budget: { segmentsLeft: 1, segmentMsLeft: 0, sessionMsLeft: 0 },
  });
  const rendered = `${card}\nTool calls: ${ledger.usage.toolCalls}`;
  return { journal: `${rendered}\nWork: ${ledger.workId}.`, nativeMessage: rendered, rendered };
}

const SCRIPT_SRC = /<script[^>]+src=["']([^"']+)["']/gi;

/** No journal: claim only files that are present and references those files do not satisfy. */
export function recoverLegacyWorkspace(input: {
  workspace: string;
  files?: Array<{ path: string; sha256: string; text?: string }>;
}): WorkHandoff {
  const files = input.files ?? inspectLegacyWorkspaceFiles(input.workspace);
  const present = new Set(files.map((file) => file.path.replace(/\\/g, "/")));
  const missing = new Set<string>();
  for (const file of files) {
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
    observed: files.map((file) => ({ path: file.path, sha256: file.sha256 })),
    lastCheck: null,
    nextAction: missing.size > 0
      ? `Resolve legacy-missing-1: ${[...missing][0]}`
      : files.some((file) => file.path.endsWith(".html")) ? "Resolve legacy-unverified-1: browser behavior" : "",
    stopReason: "unjournaled",
    tokenUsage: "unavailable",
    missing: [...missing],
    unverified: files.some((file) => file.path.endsWith(".html")) ? ["browser behavior"] : [],
  };
}

function isWorkLedger(value: WorkHandoff | WorkLedger): value is WorkLedger {
  return "version" in value && (value.version === 2 || value.version === 3) && "requirements" in value;
}

function inspectLegacyWorkspaceFiles(workspace: string): Array<{ path: string; sha256: string; text?: string }> {
  const files: Array<{ path: string; sha256: string; text?: string }> = [];
  const skippedNames = new Set([".git", "node_modules", "target", "dist", ".venv", "venv", "__pycache__", "build", "out", ".next"]);
  const maxDepth = 8;
  let entriesLeft = 10_000;
  let bytesLeft = 4 * 1024 * 1024;
  let root: string;
  try { root = realpathSync(workspace); }
  catch { return files; }
  const visit = (directory: string, depth: number): void => {
    let entries: Dir;
    try { entries = opendirSync(directory); }
    catch { return; }
    try {
      while (entriesLeft > 0 && files.length < 2_000 && bytesLeft > 0) {
        const entry = entries.readSync();
        if (!entry) break;
        entriesLeft--;
        if (skippedNames.has(entry.name.toLowerCase())) continue;
        const target = path.join(directory, entry.name);
        if (entry.isDirectory()) {
          if (depth < maxDepth && entriesLeft > 0) visit(target, depth + 1);
          continue;
        }
        if (!entry.isFile()) continue;
        try {
          const info = lstatSync(target);
          if (!info.isFile() || info.size > 200_000 || info.size > bytesLeft) continue;
          const canonical = realpathSync(target);
          const relative = path.relative(root, canonical);
          if (!relative || relative === ".." || relative.startsWith(`..${path.sep}`) || path.isAbsolute(relative)) continue;
          const bytes = readFileSync(canonical);
          bytesLeft -= bytes.byteLength;
          const item: { path: string; sha256: string; text?: string } = {
            path: relative.replace(/\\/g, "/"),
            sha256: contentSha256(bytes),
          };
          if (!bytes.includes(0)) item.text = bytes.toString("utf8");
          files.push(item);
        } catch { /* Ignore files that changed or disappeared during inspection. */ }
      }
    } catch {
      // Retain the evidence gathered before the directory became unreadable.
    } finally {
      entries.closeSync();
    }
  };
  visit(root, 0);
  return files.sort((left, right) => left.path.localeCompare(right.path));
}

function sameWorkspace(left: string, right: string): boolean {
  return process.platform === "win32" ? left.toLowerCase() === right.toLowerCase() : left === right;
}

function openJournalDb(dbPath: string): Database {
  if (dbPath !== ":memory:") mkdirSync(dirname(path.resolve(dbPath)), { recursive: true });
  const db = new Database(dbPath);
  try {
    db.exec("PRAGMA busy_timeout = 5000; PRAGMA journal_mode = WAL;");
    migrateSelectorJournal(db);
    return db;
  } catch (error) {
    db.close();
    throw error;
  }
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
