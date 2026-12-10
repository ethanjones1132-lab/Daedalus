/** The one-time session grant: with a grant, file edits inside the workspace
 * run without an approval prompt; everything else still asks. An approval
 * that times out is re-asked exactly once; an abort is a denial, not a
 * rejection the owner can be re-prompted for.
 */

import { realpathSync } from "node:fs";
import { isAbsolute, relative, resolve, sep } from "node:path";
import type { ApprovalOutcome } from "../../approval-registry";
import type { ContractCommand, SessionGrant } from "./types";

export type ApprovalRequest = {
  call_id: string;
  name: string;
  arguments: Record<string, unknown>;
  policy_source: string;
};

const EDIT_TOOLS = new Set(["write_file", "edit_lines"]);

export function grantRequest(workspace: string, commands: ContractCommand[]): ApprovalRequest {
  return {
    call_id: "session-grant",
    name: "session_grant",
    arguments: {
      workspace,
      commands: commands.map((command) => command.label),
      edits_inside_workspace: true,
    },
    policy_source: "session_grant",
  };
}

/** True when `target` resolves inside `workspace`: the relative path from the
 * workspace is not absolute, not empty (the workspace itself), and does not
 * climb out with a leading `..` segment. Windows compares case-insensitively,
 * so both sides are normalised before relativising there.
 */
function insideWorkspace(workspace: string, target: string): boolean {
  const resolvedWorkspace = resolve(workspace);
  const resolvedTarget = resolve(resolvedWorkspace, target);
  let root = resolvedWorkspace;
  let realTarget = resolvedTarget;
  try { root = realpathSync(resolvedWorkspace); } catch { /* The workspace is not on disk yet. */ }
  try { realTarget = realpathSync(resolvedTarget); } catch { /* A new file has no real path yet. */ }
  const rel = process.platform === "win32"
    ? relative(root.toLowerCase(), realTarget.toLowerCase())
    : relative(root, realTarget);
  if (!rel || isAbsolute(rel)) return false;
  return rel !== ".." && !rel.startsWith(`..${sep}`);
}

export function createGrantedApproval(input: {
  workspace: string;
  grant: () => SessionGrant | null;
  ask: (req: ApprovalRequest) => Promise<ApprovalOutcome>;
}): (req: ApprovalRequest) => Promise<boolean> {
  return async (req) => {
    const target = req.arguments.path;
    if (
      EDIT_TOOLS.has(req.name) &&
      typeof target === "string" &&
      input.grant() !== null &&
      insideWorkspace(input.workspace, target)
    ) {
      return true;
    }
    const outcome = await input.ask(req);
    if (outcome.reason === "timeout") {
      const retry = await input.ask({ ...req, call_id: `${req.call_id}:retry` });
      return retry.reason === "aborted" ? false : retry.approved;
    }
    return outcome.reason === "aborted" ? false : outcome.approved;
  };
}
