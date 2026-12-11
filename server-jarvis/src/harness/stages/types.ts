import type { LocatedError } from "../locate-errors";

export type StageName = "frame" | "survey" | "plan" | "build" | "experiment" | "analyze" | "decide" | "review" | "deliver";

export type TaskKind = "build" | "fix" | "change" | "review" | "answer";

export type ObservationMethod =
  | { kind: "command"; commandId: string }
  | { kind: "browser_probe" }
  | { kind: "file_present"; path: string }
  | { kind: "judged_at_review" };

export interface Criterion {
  id: string;
  text: string;
  method: ObservationMethod;
  source: "derived" | "command";
}

export interface ContractCommand {
  id: string;
  argv: string[];
  label: string;
  timeoutMs: number;
  family: "python" | "typescript" | "rust" | "node";
}

export interface ExperimentRecord {
  id: string;
  kind: "command" | "browser";
  checkId: string;
  label: string;
  contentHash: string;
  outcome: "pass" | "fail" | "error" | "timeout" | "missing";
  exitCode: number | null;
  durationMs: number;
  errors: LocatedError[];
  errorsOmitted: number;
  tail: string;
  boundary: string;
  criterionIds: string[];
  screenshots?: string[];
}

export type RecordDraft = Omit<ExperimentRecord, "id" | "boundary" | "criterionIds">;

export type StageMove = "next_step" | "fix" | "replan" | "ask" | "review" | "deliver_partial";

export interface StageDecision {
  move: StageMove;
  reason: string;
  causeRef: string;
  question: string;
  ownerOnly: "permission" | "credential" | "fact" | "none";
  summary: string;
  howToUse: string;
}

export interface DecisionEntry extends StageDecision {
  boundary: string;
  accepted: boolean;
  refusal: string | null;
  recordCount: number;
  passingCount: number;
}

export interface SessionGrant {
  workspace: string;
  edits: true;
  commandIds: string[];
  grantedAt: string;
}
