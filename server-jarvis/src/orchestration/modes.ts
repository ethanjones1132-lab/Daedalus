import type { ToolDefinition } from "../tool-types";
import type { ExecutionProfile } from "./route-normalization";
import { isReadOnlyProfileTool } from "../tool-capabilities";
import { defaultCapabilityIndex } from "../tool-capabilities-default";

/**
 * Tools permitted under the `read_only` execution profile. A `workspace_read`
 * turn (and an `answer_only` turn that opts into the executor) is capped to
 * these — so a misclassified read can never mutate the workspace.
 *
 * Derived from `capability.read_only_profile`. This is deliberately NARROWER
 * than "does not mutate": `web_fetch` is non-mutating and parallel-safe but
 * still reaches the network, so it is not admitted into a read-only workspace
 * turn. That distinction is why this set and the pipeline's parallel-batch set
 * are two different predicates rather than one drifting list.
 */
export const READ_ONLY_TOOLS: readonly string[] = [...defaultCapabilityIndex().readOnlyProfile];

export interface AgentMode {
  id: string;
  name: string;
  tools_filter: string[]; // "*" matches all, specific names, or empty
  temperature: number;
  max_tokens: number;
  requires_memory: boolean;
  is_final: boolean;
  max_turns: number;
}

export const BUILTIN_MODES: Record<string, AgentMode> = {
  planner: {
    id: "planner",
    name: "Planner",
    tools_filter: [],
    temperature: 0.2,
    max_tokens: 2048,
    requires_memory: true,
    is_final: false,
    max_turns: 1,
  },
  executor: {
    id: "executor",
    name: "Executor",
    tools_filter: [
      "read_file", "write_file", "edit_file", "multi_edit", "apply_patch",
      "glob", "grep", "list_directory",
      "git_metadata", "git_diff", "git_log",
      "bash",
      // win32-only registry entry (shell-bundle); intersection with the live
      // registry drops it on non-win32, so no platform branch is needed here.
      "powershell",
      "web_search", "web_fetch",
      "agent", "run_background_command",
      // MCP discovery/resource reads are safe for the executor; tool calls
      // remain approval-gated by the MCP client bundle's capability metadata.
      "mcp_list_tools", "mcp_call_tool", "mcp_read_resource",
      "run_code",
    ],
    temperature: 0.3,
    max_tokens: 4096,
    requires_memory: true,
    is_final: false,
    max_turns: 4,
  },
  reviewer: {
    id: "reviewer",
    name: "Reviewer",
    tools_filter: ["read_file", "grep", "glob", "list_directory"],
    temperature: 0.2,
    max_tokens: 2048,
    requires_memory: true,
    is_final: false,
    max_turns: 1,
  },
  rewriter: {
    id: "rewriter",
    name: "Rewriter",
    tools_filter: [
      "read_file", "grep", "glob", "list_directory", "edit_file", "write_file", "multi_edit",
      "powershell",
    ],
    temperature: 0.3,
    max_tokens: 4096,
    requires_memory: true,
    is_final: false,
    max_turns: 3,
  },
  synthesizer: {
    id: "synthesizer",
    name: "Synthesizer",
    tools_filter: [],
    temperature: 0.3,
    // Reasoning-capable worker providers account for hidden reasoning inside
    // max_tokens. The former 2K cap routinely left only ~250-750 visible
    // tokens, forcing a second full prompt round-trip and still cutting off
    // user-visible answers. One 8K allowance is both faster in practice and
    // materially less likely to truncate than two capped 2K generations.
    max_tokens: 8192,
    requires_memory: true,
    is_final: true,
    max_turns: 1,
  },
};

/**
 * Read-only inspection previously capped at 2 turns (one tool attempt plus
 * one correction/final pass) — combined with the 25s workspace_read stage
 * budget, that structurally starved deep reads (2026-07-12 incident). The
 * cap now matches the standard executor limit; the progress-scaled turn
 * budget (turn-budget.ts, Task 2.4) is the binding constraint instead of
 * an arbitrary turn count, so a stalled read-only executor still exits
 * quickly while a progressing one can keep reading.
 */
export function executorTurnLimit(
  profile: ExecutionProfile,
  context: { deepRead?: boolean; writeIntent?: boolean; complexity?: "low" | "medium" | "high" } = {},
): number {
  // Deep reads carry the 600s/420s-executor contract (turn-budget.ts,
  // 2026-07-16): 8 turns of ~20-30s each would exit the loop long before the
  // budget binds, so the ceiling scales with the window. The loop still ends
  // early when the model stops emitting tool calls or the budget runs out.
  if (context.deepRead) return 16;
  if (profile === "full" && context.writeIntent) return 12;
  if (context.complexity === "high") return 8;
  return profile === "read_only" ? 4 : BUILTIN_MODES.executor.max_turns;
}

export function getToolsForMode(
  modeId: string,
  allTools: ToolDefinition[],
  profile: ExecutionProfile = "full",
): ToolDefinition[] {
  const mode = BUILTIN_MODES[modeId];
  if (!mode) return [];
  // `none` profile removes ALL tools regardless of the mode's own filter.
  if (profile === "none") return [];
  const filter = mode.tools_filter;
  let selected = filter.includes("*") ? allTools : allTools.filter((t) => filter.includes(t.function.name));
  // `read_only` caps the mode's tools to the read-only allowlist. This is the
  // least-authority intersection: a mode can never gain a tool it lacks, and the
  // read-only cap can only remove mutating tools it would otherwise have.
  if (profile === "read_only") {
    selected = selected.filter((tool) =>
      READ_ONLY_TOOLS.includes(tool.function.name) ||
      (tool.function.name === "run_code" && isReadOnlyProfileTool(tool)));
  }
  return selected;
}
