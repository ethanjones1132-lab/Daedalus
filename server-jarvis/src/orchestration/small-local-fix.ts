import { basename } from "path";
import { toolExecutionIdentity } from "../approval-registry";
import type { CheckResult } from "./check-runner";
import type { ToolCallRecord } from "./stage-output";

/**
 * When a local model has demonstrably fixed something small, a second local
 * inference pass (the Reviewer) costs a minute or more and cannot add evidence.
 * "Demonstrably" is decided from the runtime's own tool records, never from the
 * wording of the request: one test command failed, one small source edit was
 * made, and that same command then passed.
 */

const TEST_COMMAND = /^\s*(?:bun(?:x)?\s+(?:run\s+)?test|pytest|npm\s+(?:run\s+)?test|pnpm\s+test|yarn\s+test|cargo\s+test|go\s+test|py(?:thon3?)?\s+(?:-\S+\s+)*\S*test\S*)(?:\s|$)/i;
// A compound or redirected command can do anything besides testing.
const SHELL_CONTROL = /[;&|<>`\r\n]|\$\(/;
const READ_ONLY_TOOLS = new Set(["read_file", "list_directory", "glob", "grep"]);
const MAX_EDIT_CHARS = 2_000;
const MAX_EDIT_LINES = 8;

function isTestOrConfigPath(path: string): boolean {
  const parts = path.replace(/\\/g, "/").toLowerCase().split("/").filter(Boolean);
  const name = basename(parts.join("/"));
  if (parts.some((part) => ["test", "tests", "spec", "specs", "__tests__", "config", "configs", "settings"].includes(part))) return true;
  if (/^(?:test[-_].*|conftest\.py|setup\.py|build\.rs)$|[-_.](?:test|spec)\.[a-z]+$/.test(name)) return true;
  if (/^\.|(?:^|[._-])(?:config|settings)(?:[._-]|$)|^requirements/.test(name)) return true;
  return /\.(?:json|jsonc|toml|ya?ml|ini|cfg|conf|properties|lock)$/.test(name);
}

export function shouldSkipReviewerForVerifiedSmallLocalFix(input: {
  request: string;
  modelKey?: string;
  toolCalls: readonly ToolCallRecord[];
  checkResult?: CheckResult;
  executorSucceeded: boolean;
  taskPlanRequiresReviewer?: boolean;
}): boolean {
  if (!input.executorSucceeded || input.taskPlanRequiresReviewer) return false;
  if (!/^(?:llama_cpp|ollama):/i.test(input.modelKey ?? "")) return false;
  if (/\b(?:review|audit)/i.test(input.request)) return false;
  if (input.checkResult && (!input.checkResult.ran || input.checkResult.passed !== true)) return false;

  const calls = input.toolCalls;
  if (!calls.every((call) => READ_ONLY_TOOLS.has(call.name) || call.name === "edit_file" || call.name === "bash")) {
    return false;
  }

  const edits = calls.filter((call) => call.name === "edit_file");
  if (edits.length !== 1 || edits[0]!.is_error) return false;
  const { path, old_string: oldText, new_string: newText } = edits[0]!.arguments;
  if (typeof path !== "string" || typeof oldText !== "string" || typeof newText !== "string") return false;
  if (!path.trim() || !oldText || !newText || oldText === newText || isTestOrConfigPath(path.trim())) return false;
  if (oldText.length + newText.length > MAX_EDIT_CHARS) return false;
  if (Math.max(oldText.split("\n").length, newText.split("\n").length) > MAX_EDIT_LINES) return false;

  const editIndex = calls.indexOf(edits[0]!);
  const shell = calls.map((call, index) => ({ call, index })).filter(({ call }) => call.name === "bash");
  if (shell.length === 0) return false;
  const identity = toolExecutionIdentity("bash", shell[0]!.call.arguments);
  const sameTest = shell.every(({ call }) => {
    const command = call.arguments.command;
    return typeof command === "string"
      && TEST_COMMAND.test(command)
      && !SHELL_CONTROL.test(command)
      && toolExecutionIdentity("bash", call.arguments) === identity;
  });
  if (!identity || !sameTest) return false;

  const before = shell.filter(({ index }) => index < editIndex);
  const after = shell.filter(({ index }) => index > editIndex);
  return before.some(({ call }) => call.is_error)
    && after.length > 0
    && after.every(({ call }) => !call.is_error);
}
