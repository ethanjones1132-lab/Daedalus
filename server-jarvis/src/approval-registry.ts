// ── Tool Approval Registry ──────────────────────────────────────────────────
// Tracks in-flight tool-approval requests by call id so the streaming tool loop
// can pause on an "ask" policy decision and resume once the UI POSTs a decision
// back to `/tool/decision`. Pending requests auto-deny after a timeout so a
// disconnected client can never wedge a stream forever.
//
// Every request now writes a durable audit record (request_id, tool name,
// argument hash, expiry, policy source, resolution) so decisions can be reviewed
// and replayed across Bun restarts.

import { ApprovalStore, type ApprovalRecord } from "./approval-store";
import type { ToolCall, ToolResult } from "./tool-types";

export interface TurnApprovalRequest {
  call_id: string;
  name: string;
  arguments: Record<string, unknown>;
  policy_source: string;
}

/**
 * Remember only affirmative approvals for byte-identical tool/argument pairs
 * during one chat turn. Any tool that is not known to be read-only can change
 * what a command would do, so running one forgets every other approval.
 */
const NON_MUTATING_TOOLS = new Set([
  "read_file", "list_directory", "glob", "grep", "workspace_read",
  "git_metadata", "git_log", "git_diff", "web_fetch",
]);

function stableJson(value: unknown): string | undefined {
  try {
    const normalize = (item: unknown): unknown => {
      if (Array.isArray(item)) return item.map(normalize);
      if (item && typeof item === "object") {
        return Object.fromEntries(
          Object.entries(item as Record<string, unknown>)
            .sort(([left], [right]) => left.localeCompare(right))
            .map(([key, child]) => [key, normalize(child)]),
        );
      }
      return item;
    };
    const serialized = JSON.stringify(normalize(value));
    return serialized === undefined ? undefined : serialized;
  } catch {
    return undefined;
  }
}

/** Identity of the inputs that can change a tool's execution. */
export function toolExecutionIdentity(
  name: string,
  args: Record<string, unknown> | undefined,
): string | undefined {
  let executionArgs = args;
  // bash's description is UI text only; command, cwd, timeout_ms, and any
  // future execution argument remain part of the approval identity.
  if (name === "bash" && args && Object.hasOwn(args, "description")) {
    executionArgs = Object.fromEntries(
      Object.entries(args).filter(([key]) => key !== "description"),
    );
  }
  const serialized = stableJson(executionArgs);
  return serialized === undefined ? undefined : `${name.length}:${name}${serialized}`;
}

export function createTurnApprovalMemo(
  request: (details: TurnApprovalRequest) => Promise<boolean>,
): {
  request: (details: TurnApprovalRequest) => Promise<boolean>;
  forgetAfter: (call: { name: string; arguments?: Record<string, unknown> }) => void;
} {
  const approved = new Set<string>();
  const pending = new Map<string, Promise<boolean>>();
  const keyFor = (details: { name: string; arguments?: Record<string, unknown> }) =>
    toolExecutionIdentity(details.name, details.arguments);
  return {
    async request(details) {
      const key = keyFor(details);
      if (key !== undefined && approved.has(key)) return true;
      if (key !== undefined) {
        const inFlight = pending.get(key);
        if (inFlight) return inFlight;
      }
      const decision = request(details).then((result) => {
        if (key !== undefined) {
          pending.delete(key);
          if (result) approved.add(key);
        }
        return result;
      }, (error) => {
        if (key !== undefined) pending.delete(key);
        throw error;
      });
      if (key !== undefined) pending.set(key, decision);
      return decision;
    },
    forgetAfter(call) {
      if (NON_MUTATING_TOOLS.has(call.name)) return;
      // Re-running the approved command keeps its own approval; a write, a
      // different command or an unknown tool (failed or not) drops the rest.
      const own = call.name === "bash" ? keyFor(call) : undefined;
      for (const key of approved) {
        if (key !== own) approved.delete(key);
      }
    },
  };
}

export function installTurnApprovalMemo(
  context: {
    requestApproval?: (details: TurnApprovalRequest) => Promise<boolean>;
    onToolResult?: (call: ToolCall, result: ToolResult) => void;
  },
  request: (details: TurnApprovalRequest) => Promise<boolean>,
): ReturnType<typeof createTurnApprovalMemo> {
  const memo = createTurnApprovalMemo(request);
  context.requestApproval = memo.request;
  const observedToolResult = context.onToolResult;
  context.onToolResult = (call, result) => {
    memo.forgetAfter(call);
    observedToolResult?.(call, result);
  };
  return memo;
}
import { registerAbortHandler } from "./stream-control";

const DEFAULT_TIMEOUT_MS = 5 * 60 * 1000; // 5 minutes

export interface ApprovalRequestDetails {
  call_id: string;
  tool_name: string;
  arguments: Record<string, unknown>;
  policy_source: string;
  session_id?: string;
  surface?: string;
  signal?: AbortSignal;
}

/** How an approval request settled. Only `user` is an actual decision. */
export interface ApprovalOutcome {
  approved: boolean;
  reason: "user" | "timeout" | "aborted";
}

interface PendingApproval {
  /** Durable audit row this pending entry settles. */
  audit_id: string;
  resolve: (outcome: ApprovalOutcome) => void;
  timer: ReturnType<typeof setTimeout>;
  cleanup: () => void;
}

export interface ApprovalRegistryOptions {
  /** In-memory SQLite path for tests; defaults to CONFIG_DIR/server-state.db */
  dbPath?: string;
  defaultTimeoutMs?: number;
}

export interface ApprovalRegistry {
  /**
   * Register a pending approval for `details.call_id`. Returns a promise that
   * resolves to the user's decision (true = approve, false = reject).
   * Auto-resolves to `false` if no decision arrives within `timeoutMs`.
   */
  request(details: ApprovalRequestDetails, timeoutMs?: number): Promise<boolean>;
  /**
   * Same as `request`, but reports how the request settled so a timeout can be
   * re-asked and an abort can be treated as cancellation rather than rejection.
   */
  requestWithReason(details: ApprovalRequestDetails, timeoutMs?: number): Promise<ApprovalOutcome>;
  /**
   * Resolve a pending approval. Returns `true` if a matching pending request
   * existed (and was resolved), `false` otherwise.
   */
  resolve(callId: string, approved: boolean): boolean;
  /** Count of currently-pending approvals. */
  pending(): number;
  /** Retrieve the most recent durable audit record for a call id. */
  getRecord(callId: string): ApprovalRecord | undefined;
}

export function createApprovalRegistry(opts: ApprovalRegistryOptions = {}): ApprovalRegistry {
  const store = new ApprovalStore({ dbPath: opts.dbPath });
  const pending = new Map<string, PendingApproval>();
  // Durable audit key currently associated with each call id. Call ids are
  // only unique within one stream turn; a later turn that legitimately reuses
  // (or replays) a call id gets a fresh audit row (`<call_id>#<n>`) instead of
  // colliding with the previous turn's row on the PRIMARY KEY. `resolve` and
  // `getRecord` address the row through this map, so callers keep using plain
  // call ids.
  const auditIds = new Map<string, string>();
  const defaultTimeoutMs = opts.defaultTimeoutMs ?? DEFAULT_TIMEOUT_MS;

  /** Choose the durable row id for a new request, namespacing reused ids. */
  function auditKeyFor(callId: string): string {
    if (!store.get(callId)) return callId;
    let generation = 1;
    while (store.get(`${callId}#${generation}`)) generation += 1;
    return `${callId}#${generation}`;
  }

  function settle(callId: string, outcome: ApprovalOutcome): boolean {
    const entry = pending.get(callId);
    if (!entry) return false;
    clearTimeout(entry.timer);
    entry.cleanup();
    pending.delete(callId);
    entry.resolve(outcome);
    return true;
  }

  function expiresAt(timeoutMs: number): string {
    return new Date(Date.now() + timeoutMs).toISOString();
  }

  function requestWithReason(
    details: ApprovalRequestDetails,
    timeoutMs: number = defaultTimeoutMs,
  ): Promise<ApprovalOutcome> {
    if (pending.has(details.call_id)) {
      // Re-requesting a still-pending call id is not expected. Keep it a
      // rejection rather than swallowing it: `execute()` owns the error
      // envelope that tells the model approval was unavailable.
      return Promise.reject(new Error(`Approval already pending for ${details.call_id}`));
    }
    // Storage failures (including a PRIMARY KEY conflict) also propagate as
    // throws; `execute()` converts them into an `approval_unavailable`
    // ToolResult so the turn continues instead of aborting.
    const auditId = auditKeyFor(details.call_id);
    store.create({
      request_id: auditId,
      tool_name: details.tool_name,
      arguments: details.arguments,
      policy_source: details.policy_source,
      session_id: details.session_id,
      surface: details.surface,
      expires_at: expiresAt(timeoutMs),
    });
    auditIds.set(details.call_id, auditId);
    if (details.signal?.aborted) {
      store.resolve(auditId, "expired");
      return Promise.resolve({ approved: false, reason: "aborted" });
    }
    return new Promise<ApprovalOutcome>((resolve) => {
      const timer = setTimeout(() => {
        store.resolve(auditId, "expired");
        settle(details.call_id, { approved: false, reason: "timeout" });
      }, timeoutMs);
      const cleanupSignal = details.signal
        ? registerAbortHandler(details.signal, () => {
          store.resolve(auditId, "expired");
          settle(details.call_id, { approved: false, reason: "aborted" });
        })
        : () => {};
      pending.set(details.call_id, { audit_id: auditId, resolve, timer, cleanup: cleanupSignal });
    });
  }

  return {
    async request(details: ApprovalRequestDetails, timeoutMs?: number): Promise<boolean> {
      const outcome = await requestWithReason(details, timeoutMs);
      return outcome.approved;
    },
    requestWithReason,
    resolve(callId: string, approved: boolean): boolean {
      const found = pending.has(callId);
      const resolution = approved ? "approved" : "rejected";
      // Always update the durable record, even if the pending entry was already
      // cleared by timeout, so the audit trail reflects the operator's intent.
      store.resolve(pending.get(callId)?.audit_id ?? auditIds.get(callId) ?? callId, resolution);
      return settle(callId, { approved, reason: "user" }) || found;
    },
    pending(): number {
      return pending.size;
    },
    getRecord(callId: string): ApprovalRecord | undefined {
      return store.get(pending.get(callId)?.audit_id ?? auditIds.get(callId) ?? callId);
    },
  };
}
