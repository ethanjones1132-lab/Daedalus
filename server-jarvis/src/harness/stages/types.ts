import type { LocatedError } from "../locate-errors";

export type StageName = "frame" | "survey" | "plan" | "build" | "experiment" | "analyze" | "decide" | "review" | "deliver";

export type TaskKind = "build" | "fix" | "change" | "review" | "answer";

export type Tier = "XS" | "S" | "M" | "L";

export type ImpliedWhy =
  | "first_run"
  | "empty_input"
  | "bad_input"
  | "error_message"
  | "help"
  | "persistence"
  | "install_and_import"
  | "phone_width"
  | "restart"
  | "existing_behaviour";

export type ObservationMethod =
  | { kind: "command"; commandId: string }
  | { kind: "browser_probe" }
  | { kind: "file_present"; path: string }
  | { kind: "judged_at_review" }
  | { kind: "example"; exampleId: string }
  | { kind: "named_test"; commandId: string }
  | { kind: "unchanged"; path: string; sha256: string | null };

export interface Criterion {
  id: string;
  text: string;
  method: ObservationMethod;
  source: "derived" | "command" | "frame";
  origin?: { quote: string } | { implied: ImpliedWhy } | { clause: string };
  contested?: string;
}

export interface CliExample {
  id: string;
  kind: "cli";
  runtime: "python" | "node" | "bun";
  entry: string;
  args: string[];
  stdin: string;
  exit: "zero" | "nonzero";
  stdoutHas: string[];
  stderrHas: string[];
}

export interface CallExample {
  id: string;
  kind: "call";
  runtime: "bun" | "python";
  module: string;
  exportName: string;
  argsJson: string;
  outcome: "returns" | "throws";
  valueJson: string;
  messageHas: string;
}

export type AcceptExample = CliExample | CallExample;

export interface JudgedVerdict {
  criterionId: string;
  verdict: "yes" | "no" | "unclear";
  file: string;
  line: number;
  quote: string;
  verified: boolean;
  contentHash: string;
}

export interface FactFile {
  path: string;
  bytes: number;
  sha8: string;
  outline: string[];
}

export interface ToolFact {
  tool: "bun" | "node" | "python" | "cargo";
  available: boolean;
  version: string | null;
}

export interface CommandCheck {
  commandId: string;
  runnable: boolean;
  reason: string | null;
}

export interface FactSheet {
  contentHash: string;
  files: FactFile[];
  filesOmitted: number;
  truncated?: boolean;
  toolchain: ToolFact[];
  commandChecks: CommandCheck[];
  tests: Array<{ file: string; name: string; runner: "bun" | "python" }>;
  modules: { pytest: boolean; localTsc: boolean };
}

export interface PlanStep {
  id: string;
  intent: string;
  files: string[];
  prediction: string;
  observation: string;
  closes?: string[];
  redAtStart?: string[];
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
  kind: "command" | "browser" | "example";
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
