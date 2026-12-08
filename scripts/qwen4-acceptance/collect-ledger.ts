// Read-only: print the saved work ledgers for one acceptance workspace as JSON.
// Usage: bun scripts/qwen4-acceptance/collect-ledger.ts <workspace-path> [server-state.db]
import { Database } from "bun:sqlite";
import { existsSync } from "node:fs";
import { join, resolve } from "node:path";

const workspace = process.argv[2];
if (!workspace) {
  console.error("usage: collect-ledger.ts <workspace-path> [server-state.db]");
  process.exit(2);
}
const dbPath = process.argv[3] ?? join(process.env.USERPROFILE ?? process.env.HOME ?? "", ".openclaw", "jarvis", "server-state.db");
if (!existsSync(dbPath)) {
  console.error(`server state database not found: ${dbPath}`);
  process.exit(3);
}

const normalize = (value: string) => resolve(value).replace(/\\/g, "/").replace(/\/+$/, "").toLowerCase();
const target = normalize(workspace);
const db = new Database(dbPath, { readonly: true });
const hasLedgerTable = db.query("SELECT name FROM sqlite_master WHERE type = 'table' AND name = 'selector_work_ledger'").get();
if (!hasLedgerTable) {
  db.close();
  console.error(`${dbPath} has no selector_work_ledger table: the installed Jarvis build predates work sessions. Install a build from this branch first.`);
  process.exit(4);
}
try {
  const rows = db.query("SELECT work_id, session_id, workspace, payload_json, updated_at FROM selector_work_ledger").all() as Array<{
    work_id: string; session_id: string; workspace: string; payload_json: string; updated_at: string;
  }>;
  const ledgers = rows
    .filter((row) => normalize(row.workspace) === target)
    .map((row) => {
      const ledger = JSON.parse(row.payload_json) as {
        terminalSubtype?: string; segment?: number; nextAction?: string | null;
        requirements?: Array<{ id: string; state: string }>;
        usage?: Record<string, number | null>;
        files?: Array<{ path: string; written?: boolean }>;
      };
      const usage = ledger.usage ?? {};
      const requests = Number(usage.requests ?? 0);
      const toolCalls = Number(usage.toolCalls ?? 0);
      return {
        workId: row.work_id,
        sessionId: row.session_id,
        updatedAt: row.updated_at,
        terminal: ledger.terminalSubtype ?? null,
        segments: ledger.segment ?? null,
        nextAction: ledger.nextAction ?? null,
        requirements: (ledger.requirements ?? []).map(({ id, state }) => ({ id, state })),
        writtenFiles: (ledger.files ?? []).filter((file) => file.written).map((file) => file.path),
        metrics: {
          requests,
          toolCalls,
          promptTokens: usage.promptTokens ?? null,
          completionTokens: usage.completionTokens ?? null,
          reads: usage.reads ?? 0,
          rereads: usage.rereads ?? 0,
          writes: usage.writes ?? 0,
          checkRuns: usage.checkRuns ?? 0,
          runCodeCalls: usage.runCodeCalls ?? 0,
          toolCallsPerRequest: Math.round((toolCalls / Math.max(1, requests)) * 100) / 100,
        },
      };
    });
  console.log(JSON.stringify({ workspace: resolve(workspace), dbPath, ledgers }, null, 2));
} finally {
  db.close();
}
