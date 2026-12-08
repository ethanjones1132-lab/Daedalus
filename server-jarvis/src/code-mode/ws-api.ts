import type { HelperSummary } from "./helper-types";

export type ToolInvoker = (name: string, args: Record<string, unknown>) => Promise<{
  ok: boolean;
  output: string;
  /** An authority refusal must stop the script before another host call. */
  abortScript?: boolean;
}>;

export function isCodeModePolicyRefusal(errorCode: string | undefined): boolean {
  switch (errorCode) {
    case "approval_required":
    case "approval_rejected":
    case "approval_unavailable":
    case "policy_denied":
    case "workspace_escape_denied":
    case "non_fixture_write_denied":
      return true;
    default:
      return false;
  }
}

const methods = {
  read: { tool: "read_file", signature: "path, { offset?, limit? }?", args: "(path, { offset, limit } = {}) => ({ path, offset, limit })" },
  list: { tool: "list_directory", signature: "path", args: "path => ({ path })" },
  glob: { tool: "glob", signature: "pattern", args: "pattern => ({ pattern })" },
  grep: {
    tool: "grep",
    signature: 'pattern, { path?, mode?: "files_with_matches" | "content" | "count", limit? }?',
    args: "(pattern, { path, mode, limit } = {}) => ({ pattern, path, output_mode: mode, head_limit: limit })",
  },
  edit: {
    tool: "edit_file", mutating: true, signature: "path, oldText, newText",
    args: "(path, oldText, newText) => ({ path, old_string: oldText, new_string: newText })",
  },
  multiEdit: {
    tool: "multi_edit", mutating: true, signature: "path, [{ old, new }]",
    args: "(path, edits) => ({ path, edits: edits.map(edit => ({ old_string: edit.old, new_string: edit.new })) })",
  },
  write: { tool: "write_file", mutating: true, signature: "path, content", args: "(path, content) => ({ path, content })" },
  gitStatus: {
    tool: "git_metadata", signature: '{ include?: ("head" | "branch" | "dirty")[] }?',
    args: "({ include } = {}) => ({ include })",
  },
  gitDiff: {
    tool: "git_diff", signature: '{ mode?: "names" | "stat" | "patch", staged?, maxFiles? }?',
    args: "({ mode, staged, maxFiles } = {}) => ({ mode, staged, max_files: maxFiles })",
  },
  gitLog: { tool: "git_log", signature: "{ limit?, path? }?", args: "({ limit, path } = {}) => ({ limit, path })" },
  check: { tool: "run_sensors", mutating: true, signature: "", args: "() => ({})" },
  outline: { tool: "outline", signature: "path", args: "path => ({ path })" },
} as const;

export type WsMethod = keyof typeof methods;
const methodEntries = Object.entries(methods);
export const CODE_MODE_TOOLS: readonly string[] = Object.freeze(
  methodEntries.filter(([name]) => name !== "outline").map(([, method]) => method.tool),
);

export function describeWsMethods(available: ReadonlySet<string>): string[] {
  return methodEntries.filter(([, { tool }]) => available.has(tool))
    .map(([name, { signature }]) => `ws.${name}(${signature})`);
}

export function hasMutatingWsMethod(available: ReadonlySet<string>): boolean {
  return methodEntries.some(([, method]) => "mutating" in method && available.has(method.tool));
}

export function buildWsPrelude(available: ReadonlySet<string>, _helpers: HelperSummary[]): string {
  const wrappers = methodEntries.filter(([, { tool }]) => available.has(tool))
    .map(([name, { tool, args }]) => `ws.${name} = (...args) => invoke(${JSON.stringify(tool)}, (${args})(...args));`);
  return `(() => {
    const call = globalThis.host.call;
    const failures = new WeakMap();
    const markFailure = failures.set.bind(failures);
    const failureIndex = failures.get.bind(failures);
    class WsError extends Error {
      name = "WsError";
    }
    const invoke = (tool, args) => {
      const reply = call(tool, args);
      if (reply.ok) return reply.value;
      const error = new WsError(reply.message);
      markFailure(error, reply.index);
      throw error;
    };
    const ws = Object.create(null);
    ${wrappers.join("\n    ")}
    // QuickJS installs these globals in addition to the ECMAScript builtins.
    for (const name of ["InternalError", "queueMicrotask", "DOMException", "btoa", "atob", "performance"]) {
      delete globalThis[name];
    }
    delete globalThis[Symbol.toStringTag];
    Object.defineProperties(globalThis, {
      ws: { value: Object.freeze(ws) },
      WsError: { value: WsError },
    });
    return failureIndex;
  })();`;
}
