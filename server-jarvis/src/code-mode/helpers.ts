import { Database } from "bun:sqlite";
import { createHash } from "node:crypto";
import { mkdirSync } from "node:fs";
import path, { dirname } from "node:path";
import { serverStateDbPath } from "../harness/store";
import type { DefineHelperResult, HelperDefinition, HelperLibrary, HelperSummary } from "./helper-types";
import { validateScript } from "./sandbox";

const HELPER_NAME = /^[a-z][A-Za-z0-9]{1,39}$/;
const MAX_SOURCE_CHARS = 4_000;
const MAX_DOC_CHARS = 300;
const MAX_ACTIVE_HELPERS = 32;
const MIGRATION_VERSION = 1;

const forbiddenReferences = /\b(?:globalThis|host|Function|eval|import|require|process|Bun|fetch|constructor|__proto__|prototype)\b/;

type HelperRow = Omit<HelperSummary, "signature" | "quarantined"> & { source: string; quarantined: number };

/** Binds the durable helper library to one normalized absolute workspace path. */
export function openHelperLibrary(workspace: string, dbPath = serverStateDbPath()): HelperLibrary {
  const workspaceKey = normalizeWorkspace(workspace);
  return {
    list() {
      using db = openHelperDb(dbPath);
      return latestHelpers(db, workspaceKey).map(({ source: _source, ...summary }) => summary);
    },

    source(name) {
      using db = openHelperDb(dbPath);
      const row = db.query(
        `SELECT source FROM code_helpers WHERE workspace = ? AND name = ?
         ORDER BY version DESC LIMIT 1`,
      ).get(workspaceKey, name) as { source: string } | null;
      return row?.source;
    },

    define(input) {
      return defineHelper(input, (validated) => {
        using db = openHelperDb(dbPath);
        return saveHelper(db, workspaceKey, validated);
      });
    },

    recordFailure(name) {
      using db = openHelperDb(dbPath);
      recordHelperFailure(db, workspaceKey, name);
    },

    async withRun(run) {
      using db = openHelperDb(dbPath);
      return await run({
        helpers: latestHelpers(db, workspaceKey),
        define: (input, deadline) => defineHelper(input, (validated) => saveHelper(db, workspaceKey, validated), deadline),
        recordFailure: (name, version, count) => recordHelperFailure(db, workspaceKey, name, version, count),
      });
    },
  };
}

async function defineHelper(
  input: HelperDefinition,
  save: (input: HelperDefinition) => DefineHelperResult,
  wallDeadlineAt?: () => number,
): Promise<DefineHelperResult> {
  const invalid = validateDefinition(input);
  if (invalid) return { ok: false, error: invalid };
  const definition = { ...input, doc: input.doc.slice(0, MAX_DOC_CHARS) };
  const compiled = await validateScript(`(${definition.source}\n)`, wallDeadlineAt);
  if (!compiled.ok) return { ok: false, error: compiled.error ?? "helper source does not compile" };
  return save(definition);
}

function saveHelper(db: Database, workspace: string, input: HelperDefinition): DefineHelperResult {
  return db.transaction((): DefineHelperResult => {
    const current = db.query(
      `SELECT version, quarantined FROM code_helpers WHERE workspace = ? AND name = ?
       ORDER BY version DESC LIMIT 1`,
    ).get(workspace, input.name) as { version: number; quarantined: number } | null;
    if (!current || current.quarantined !== 0) {
      const active = db.query(
        `SELECT COUNT(*) AS count FROM code_helpers AS current
         WHERE current.workspace = ? AND current.quarantined = 0
           AND current.version = (SELECT MAX(latest.version) FROM code_helpers AS latest
                                  WHERE latest.workspace = current.workspace AND latest.name = current.name)`,
      ).get(workspace) as { count: number };
      if (active.count >= MAX_ACTIVE_HELPERS) {
        return { ok: false, error: `workspace already has ${MAX_ACTIVE_HELPERS} active helpers` };
      }
    }

    const version = (current?.version ?? 0) + 1;
    db.run(
      `INSERT INTO code_helpers
        (workspace, name, version, source, doc, sha256, failures, quarantined, created_at)
       VALUES (?, ?, ?, ?, ?, ?, 0, 0, ?)`,
      [workspace, input.name, version, input.source, input.doc,
        createHash("sha256").update(input.source).digest("hex"), new Date().toISOString()],
    );
    return { ok: true, version };
  }).immediate();
}

function recordHelperFailure(db: Database, workspace: string, name: string, version?: number, count = 1): void {
  db.run(
    `UPDATE code_helpers
     SET failures = failures + ?, quarantined = CASE WHEN failures + ? >= 2 THEN 1 ELSE quarantined END
     WHERE workspace = ? AND name = ?
       AND version = COALESCE(?, (SELECT MAX(latest.version) FROM code_helpers AS latest
                                  WHERE latest.workspace = ? AND latest.name = ?))`,
    [count, count, workspace, name, version ?? null, workspace, name],
  );
}

function validateDefinition(input: HelperDefinition): string | undefined {
  if (!input || typeof input !== "object") return "expected a helper definition";
  if (typeof input.name !== "string" || !HELPER_NAME.test(input.name)) {
    return "helper name must match /^[a-z][A-Za-z0-9]{1,39}$/";
  }
  if (typeof input.source !== "string" || input.source.length === 0) return "helper source must be a non-empty function expression";
  if (input.source.length > MAX_SOURCE_CHARS) return `helper source exceeds ${MAX_SOURCE_CHARS} characters`;
  if (containsForbiddenReference(input.source)) return "helper source contains a forbidden reference";
  if (!parameterList(input.source) || !isSingleExpression(input.source)) return "helper source must be a single function expression";
  if (typeof input.doc !== "string") return "helper doc must be a string";
}

function containsForbiddenReference(source: string): boolean {
  const decoded = source.replace(/\\u(?:\{([\da-f]{1,6})\}|([\da-f]{4}))/gi, (escape, codePoint: string | undefined, fourDigits: string | undefined) => {
    const value = Number.parseInt(codePoint ?? fourDigits ?? "", 16);
    return value <= 0x10ffff ? String.fromCodePoint(value) : escape;
  });
  return forbiddenReferences.test(decoded);
}

/** Check that source stays inside its expression wrapper. QuickJS checks the grammar. */
function isSingleExpression(source: string): boolean {
  const closing = new Map([["(", ")"], ["[", "]"], ["{", "}"]]);
  const stack: string[] = [];
  const token = /[\p{ID_Continue}$]+|\+\+|--|./suy;
  const regexLiteral = /\/(?:\\.|\[(?:\\.|[^\]\\\r\n\u2028\u2029])*\]|[^/\\[\r\n\u2028\u2029])+\/[a-z]*/iy;
  let expectsOperand = true;
  for (let index = 0; index < source.length;) {
    const char = source[index]!;
    const next = source[index + 1];
    const end = stack.at(-1);
    if (end === "'" || end === '"' || end === "`") {
      if (char === "\\") index += 2;
      else if (char === end) { stack.pop(); index++; expectsOperand = false; }
      else if (end === "`" && char === "$" && next === "{") {
        stack.push("}");
        index += 2;
        expectsOperand = true;
      } else index++;
      continue;
    }
    if (/\s/.test(char)) { index++; continue; }
    if (char === "/" && next === "/") {
      index += 2;
      while (index < source.length && !/[\r\n\u2028\u2029]/.test(source[index]!)) index++;
      continue;
    }
    if (char === "/" && next === "*") {
      const close = source.indexOf("*/", index + 2);
      if (close === -1) return false;
      index = close + 2;
      continue;
    }
    if (char === "/" && expectsOperand) {
      regexLiteral.lastIndex = index;
      if (!regexLiteral.test(source)) return false;
      index = regexLiteral.lastIndex;
      expectsOperand = false;
      continue;
    }
    if (char === "'" || char === '"' || char === "`" || closing.has(char)) {
      stack.push(closing.get(char) ?? char);
      expectsOperand = true;
    } else if (char === ")" || char === "]" || char === "}") {
      if (stack.pop() !== char) return false;
      expectsOperand = false;
    } else {
      if (stack.length === 0 && (char === ";" || char === ",")) return false;
      token.lastIndex = index;
      const word = token.exec(source)![0];
      if (word !== "++" && word !== "--") {
        expectsOperand = /^[=,:;!?~+\-*/%&|^<>]$/.test(word) ||
          /^(?:return|throw|case|typeof|void|delete|yield|await|in|of|instanceof)$/.test(word);
      }
      index = token.lastIndex;
      continue;
    }
    index++;
  }
  return stack.length === 0;
}

function parameterList(source: string): string | undefined {
  const text = source.trim();
  const arrow = text.match(/^(?:async\s+)?(?:\(([^)]*)\)|([A-Za-z_$][\w$]*))\s*=>/);
  if (arrow) return `(${arrow[1] ?? arrow[2] ?? ""})`;
  const fn = text.match(/^(?:async\s+)?function(?:\s+[A-Za-z_$][\w$]*)?\s*\(([^)]*)\)/);
  if (fn) return `(${fn[1] ?? ""})`;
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

function latestHelpers(db: Database, workspace: string): Array<HelperSummary & { source: string }> {
  const rows = db.query(
    `SELECT current.name, current.source, current.doc, current.version, current.quarantined
     FROM code_helpers AS current
     WHERE current.workspace = ?
       AND current.version = (SELECT MAX(latest.version) FROM code_helpers AS latest
                              WHERE latest.workspace = current.workspace AND latest.name = current.name)
     ORDER BY current.name`,
  ).all(workspace) as HelperRow[];
  return rows.map((row) => ({
    ...row,
    quarantined: row.quarantined !== 0,
    signature: parameterList(row.source) ?? "(…)",
  }));
}
