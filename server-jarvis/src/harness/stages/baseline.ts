import { classifyCommand } from "./commands";
import type { ContractCommand, RecordDraft, SessionGrant } from "./types";

export interface BaselineCheckInput {
  commands: ContractCommand[];
  grant: SessionGrant | null;
  packageJson: { scripts?: Record<string, string> } | null;
  root: string;
  run: (command: ContractCommand) => Promise<RecordDraft>;
  remainingMs: number;
}

export type BaselineCheckResult =
  | { ran: false; reason: string }
  | { ran: true; command: ContractCommand; draft: RecordDraft };

const BASELINE_TIMEOUT_MS = 60_000;
const MIN_REMAINING_MS = 300_000;

/** Run the first contract check before any attachment, when the owner already granted it. */
export async function runBaselineCheck(input: BaselineCheckInput): Promise<BaselineCheckResult> {
  const command = input.commands[0];
  if (!command) return { ran: false, reason: "no-command" };
  if (!input.grant) return { ran: false, reason: "no-grant" };
  if (!input.grant.commandIds.includes(command.id)) return { ran: false, reason: "not-granted" };
  if (classifyCommand(command.argv, input.packageJson, input.root) !== "allowlisted") {
    return { ran: false, reason: "not-allowlisted" };
  }
  if (input.remainingMs < MIN_REMAINING_MS) return { ran: false, reason: "insufficient-time" };
  const draft = await input.run({ ...command, timeoutMs: Math.min(command.timeoutMs, BASELINE_TIMEOUT_MS) });
  return { ran: true, command, draft };
}
