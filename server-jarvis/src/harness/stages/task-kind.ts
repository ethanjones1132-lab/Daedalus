import { isArtifactRequest, isPlanningRequest } from "../selector-gate";
import type { WorkLedger } from "../work-ledger";
import type { TaskKind } from "./types";

const DEFECT = /\b(fix|fixes|fixing|repair|bug|bugs|broken|failing|fails|error|crash|crashes|wrong|regression)\b/i;

export function classifyTaskKind(input: {
  message: string;
  fileCount: number;
  readOnly: boolean;
  audit: boolean;
  question: boolean;
  seededFailingCheck: boolean;
}): TaskKind {
  if (input.readOnly || input.audit) return input.question ? "answer" : "review";
  if (isArtifactRequest(input.message) && !isPlanningRequest(input.message) && input.fileCount === 0) return "build";
  if (input.seededFailingCheck || DEFECT.test(input.message)) return "fix";
  return "change";
}

export function upgradedTaskKind(ledger: WorkLedger): TaskKind | undefined {
  if (ledger.taskKind !== "change") return undefined;
  const first = ledger.records?.[0];
  if (!first || (first.outcome !== "fail" && first.outcome !== "error")) return undefined;
  if (ledger.files.some((file) => file.written)) return undefined;
  return "fix";
}
