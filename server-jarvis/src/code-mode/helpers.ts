import { createHash } from "node:crypto";
import { mkdirSync } from "node:fs";
import { Database } from "bun:sqlite";
import path, { dirname } from "node:path";
import { serverStateDbPath } from "../harness/store";
import type { HelperLibrary, HelperSummary } from "./helper-types";

const HELPER_NAME = /^[a-z][A-Za-z0-9]{1,39}$/;
const MAX_SOURCE_CHARS = 4_000;
const MAX_ACTIVE_HELPERS = 32;
const MIGRATION_VERSION = 1;

const forbiddenReferences = /\b(?:globalThis|host|Function|eval|import|require|process|Bun|fetch|constructor|__proto__|prototype)\b/;

interface HelperRow {
  name: string;
  signature: string;
  doc: string;
  version: number;
  quarantined: number;
  source: string;
}

/** Opens the durable helper library bound to one normalized absolute workspace path. */
export function openHelperLibrary(workspace: string, dbPath = serverStateDbPath()): HelperLibrary {
  const workspaceKey = normalizeWorkspace(workspace);
  const owned = openHelperDb(dbPath);
  owned.close();

  return {
    list(): HelperSummary[] {
      const db = openHelperDb(dbPath);
      try {
        return latestHelpers(db, workspaceKey).map(({ name, signature, doc, version, quarantined }) => ({
          name, signature, doc, version, quarantined: quarantined !== 0,
        }));
      } finally { db.close(); }
    },

    source(name: string): string | undefined {
      const db = openHelperDb(dbPath);
      try {
        const row = db.query(
          `SELECT source FROM code_helpers WHERE workspace = ? AND name = ?
           ORDER BY version DESC LIMIT 1`,
        ).get(workspaceKey, name) as { source: string } | null;
        return row?.source;
      } finally { db.close(); }
    },

    define(input): { ok: true; version: number } | { ok: false; error: string } {
      const invalid = validateDefinition(input);
      if (invalid) return { ok: false, error: invalid };

      const db = openHelperDb(dbPath);
      try {
        return db.transaction((): { ok: true; version: number } | { ok: false; error: string } => {
          const current = db.query(
            `SELECT version, quarantined FROM code_helpers WHERE workspace = ? AND name = ?
             ORDER BY version DESC LIMIT 1`,
          ).get(workspaceKey, input.name) as { version: number; quarantined: number } | null;
          const active = db.query(
            `SELECT COUNT(*) AS count FROM code_helpers AS current
             WHERE current.workspace = ? AND current.quarantined = 0
               AND current.version = (SELECT MAX(latest.version) FROM code_helpers AS latest
                                      WHERE latest.workspace = current.workspace AND latest.name = current.name)`,
          ).get(workspaceKey) as { count: number };
          if (active.count >= MAX_ACTIVE_HELPERS && (!current || current.quarantined !== 0)) {
            return { ok: false, error: `workspace already has ${MAX_ACTIVE_HELPERS} active helpers` };
          }

          const version = (current?.version ?? 0) + 1;
          db.run(
            `INSERT INTO code_helpers
              (workspace, name, version, source, doc, sha256, failures, quarantined, created_at)
             VALUES (?, ?, ?, ?, ?, ?, 0, 0, ?)`,
            [
              workspaceKey,
              input.name,
              version,
              input.source,
              input.doc,
              createHash("sha256").update(input.source).digest("hex"),
              new Date().toISOString(),
            ],
          );
          return { ok: true, version };
        })();
      } finally { db.close(); }
    },

    recordFailure(name: string): void {
      const db = openHelperDb(dbPath);
      try {
        db.run(
          `UPDATE code_helpers
           SET failures = failures + 1,
               quarantined = CASE WHEN failures + 1 >= 2 THEN 1 ELSE quarantined END
           WHERE workspace = ? AND name = ?
             AND version = (SELECT MAX(latest.version) FROM code_helpers AS latest
                            WHERE latest.workspace = ? AND latest.name = ?)`,
          [workspaceKey, name, workspaceKey, name],
        );
      } finally { db.close(); }
    },
  };
}

function validateDefinition(input: { name: string; source: string; doc: string }): string | undefined {
  if (!input || typeof input !== "object") return "expected a helper definition";
  if (typeof input.name !== "string" || !HELPER_NAME.test(input.name)) {
    return "helper name must match /^[a-z][A-Za-z0-9]{1,39}$/";
  }
  if (typeof input.source !== "string" || input.source.length === 0) return "helper source must be a non-empty function expression";
  if (input.source.length > MAX_SOURCE_CHARS) return `helper source exceeds ${MAX_SOURCE_CHARS} characters`;
  if (containsForbiddenReference(input.source)) return "helper source contains a forbidden reference";
  if (!parameterList(input.source)) return "helper source must be a function expression";
  if (typeof input.doc !== "string") return "helper doc must be a string";
}

function containsForbiddenReference(source: string): boolean {
  const decoded = source.replace(/\\u(?:\{([\da-f]{1,6})\}|([\da-f]{4}))/gi, (escape, codePoint: string | undefined, fourDigits: string | undefined) => {
    const value = Number.parseInt(codePoint ?? fourDigits ?? "", 16);
    return value <= 0x10ffff ? String.fromCodePoint(value) : escape;
  });
  return forbiddenReferences.test(decoded);
}

function parameterList(source: string): string | undefined {
  const text = source.trim();
  const arrow = text.match(/^(?:async\s+)?(?:\(([^)]*)\)|([A-Za-z_$][\w$]*))\s*=>/);
  if (arrow) return `(${arrow[1] ?? arrow[2] ?? ""})`;
  const fn = text.match(/^(?:async\s+)?function(?:\s+[A-Za-z_$][\w$]*)?\s*\(([^)]*)\)/);
  if (fn) return `(${fn[1] ?? ""})`;
  return undefined;
}

function normalizeWorkspace(workspace: string): string {
  const absolute = path.resolve(workspace);
  return process.platform === "win32" ? absolute.toLowerCase() : absolute;
}

function openHelperDb(dbPath: string): Database {
  if (dbPath !== ":memory:") mkdirSync(dirname(path.resolve(dbPath)), { recursive: true });
  const db = new Database(dbPath);
  try {
    db.exec("PRAGMA busy_timeout = 5000; PRAGMA journal_mode = WAL;");
    migrateHelperLibrary(db);
    return db;
  } catch (error) {
    db.close();
    throw error;
  }
}

function migrateHelperLibrary(db: Database): void {
  db.exec(`
    CREATE TABLE IF NOT EXISTS code_helpers_meta (version INTEGER NOT NULL);
    CREATE TABLE IF NOT EXISTS code_helpers (
      workspace TEXT NOT NULL,
      name TEXT NOT NULL,
      version INTEGER NOT NULL,
      source TEXT NOT NULL,
      doc TEXT NOT NULL,
      sha256 TEXT NOT NULL,
      failures INTEGER NOT NULL,
      quarantined INTEGER NOT NULL,
      created_at TEXT NOT NULL,
      PRIMARY KEY (workspace, name, version)
    );
  `);
  const version = db.query("SELECT version FROM code_helpers_meta").get() as { version: number } | null;
  if (!version) db.run("INSERT INTO code_helpers_meta (version) VALUES (?)", [MIGRATION_VERSION]);
  else if (version.version < MIGRATION_VERSION) {
    db.run("UPDATE code_helpers_meta SET version = ?", [MIGRATION_VERSION]);
  }
}

function latestHelpers(db: Database, workspace: string): HelperRow[] {
  const rows = db.query(
    `SELECT current.name, current.source, current.doc, current.version, current.quarantined
     FROM code_helpers AS current
     WHERE current.workspace = ?
       AND current.version = (SELECT MAX(latest.version) FROM code_helpers AS latest
                              WHERE latest.workspace = current.workspace AND latest.name = current.name)
     ORDER BY current.name`,
  ).all(workspace) as Array<Omit<HelperRow, "signature">>;
  return rows.map((row) => ({
    ...row,
    signature: parameterList(row.source) ?? "(…)",
  }));
}
