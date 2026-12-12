import { classifyCommand } from "./commands";
import type { ApprovalRequest } from "./grant";
import { renderLocated } from "../locate-errors";
import type { HarnessMakerTool } from "../inkling-maker";
import type { ToolParameter } from "../../tool-types";
import type { AcceptExample, ContractCommand, ExperimentRecord, RecordDraft, SessionGrant } from "./types";

export interface RunCheckToolInput {
  root: string;
  commands: () => ContractCommand[];
  packageJson: () => { scripts?: Record<string, string> } | null;
  grant: () => SessionGrant | null;
  ask: (req: ApprovalRequest) => Promise<boolean>;
  run: (command: ContractCommand, signal: AbortSignal) => Promise<RecordDraft>;
  runBrowser?: (signal: AbortSignal) => Promise<RecordDraft>;
  libraryIds: () => Array<"consumer" | "readme">;
  runLibrary?: (id: "consumer" | "readme", signal: AbortSignal) => Promise<RecordDraft>;
  onRecord: (draft: RecordDraft) => ExperimentRecord;
  signal: AbortSignal;
  /** Acceptance examples drafted by the frame; absent or empty means accept is not offered. */
  examples?: () => AcceptExample[];
  /** Runs the app-owned acceptance harness and returns one draft per example. */
  runAccept?: (signal: AbortSignal) => Promise<RecordDraft[]>;
  /** The current plan line, derived from ledger state after the records are stored. */
  afterRecords?: () => string;
  /** Paired contest tool's durable eligibility/state hook; unused by run_check itself. */
  onContest?: (criterionId: string, reason: string) => string | null;
}

export interface ContestToolInput {
  /** Returns a refusal string, or null once the contest has been accepted. */
  onContest: (criterionId: string, reason: string) => string | null;
}

const ADHOC_TIMEOUT_MS = 180_000;
const MAX_OUTPUT_CHARS = 2_500;
const MAX_DETAIL_CHARS = 200;

const CONTEST_REASON_PARAMETER = {
  type: "string",
  description: "Why the expected result is wrong, at most 200 characters.",
  maxLength: MAX_DETAIL_CHARS,
} as unknown as ToolParameter;

function commandLine(argv: string[]): string {
  return argv.map((part) => /[\s"]/.test(part) ? `"${part.replace(/\\/g, "\\\\").replace(/"/g, '\\"')}"` : part).join(" ");
}

/** Split on whitespace outside double quotes; escaped quotes stay inside the argument. */
function splitArgv(value: string): string[] {
  const argv: string[] = [];
  let current = "";
  let quoted = false;
  let escaped = false;
  let started = false;
  for (const character of value.trim()) {
    if (escaped) {
      current += character;
      escaped = false;
      started = true;
    } else if (character === "\\" && quoted) {
      escaped = true;
    } else if (character === '"') {
      quoted = !quoted;
      started = true;
    } else if (/\s/.test(character) && !quoted) {
      if (started) argv.push(current);
      current = "";
      started = false;
    } else {
      current += character;
      started = true;
    }
  }
  if (escaped) current += "\\";
  if (started) argv.push(current);
  return argv;
}

function familyFor(argv: string[]): ContractCommand["family"] {
  const executable = (argv[0] ?? "").split(/[\\/]/).pop()?.replace(/\.(?:cmd|bat|exe)$/i, "").toLowerCase();
  if (executable === "python" || executable === "python3") return "python";
  if (executable === "tsc") return "typescript";
  if (executable === "cargo") return "rust";
  return "node";
}

function compactTail(tail: string): string {
  return tail.slice(-800);
}

export function renderRecord(record: ExperimentRecord): string {
  const exit = record.exitCode === null ? "exit —" : `exit ${record.exitCode}`;
  const first = `${record.id} · ${record.checkId} · ${record.outcome} · ${exit} · ${(record.durationMs / 1_000).toFixed(1)}s · content ${record.contentHash.slice(0, 8)}`;
  const located = renderLocated(record.errors, record.errorsOmitted);
  const body = located || `tail:\n${compactTail(record.tail)}`;
  return `${first}\n${body}`.slice(0, MAX_OUTPUT_CHARS);
}

interface ExampleLine {
  /** Criterion id and outcome; never trimmed away. */
  prefix: string;
  /** Label and detail; trimmed only as a whole when the batch is too long. */
  body: string;
}

function exampleLine(record: ExperimentRecord): ExampleLine {
  const id = String(record.checkId).replace(/\s+/g, " ").trim() || "?";
  const prefix = `${id} ${record.outcome}`;
  const label = record.label.replace(/\s+/g, " ").trim();
  const detail = record.tail.replace(/\s+/g, " ").trim().slice(0, MAX_DETAIL_CHARS);
  const body = [label, detail].filter(Boolean).join(" · ");
  return { prefix, body: body ? ` · ${body}` : "" };
}

/** Reserve the plan-line row first, then trim each example's body so every id/outcome survives. */
function renderAcceptOutput(records: ExperimentRecord[], after: string | undefined): string {
  const entries = records.map(exampleLine);
  const minimum = entries.reduce((total, entry) => total + entry.prefix.length, 0) + Math.max(0, entries.length - 1);
  const afterLine = after ? after.replace(/\s+/g, " ").trim().slice(0, Math.max(0, MAX_OUTPUT_CHARS - minimum - 1)) : "";
  const lineBudget = Math.max(0, MAX_OUTPUT_CHARS - (afterLine ? afterLine.length + 1 : 0));
  const bodyRoom = entries.length ? Math.max(0, Math.floor((lineBudget - minimum) / entries.length)) : 0;
  const lines = entries.map((entry) => entry.prefix + entry.body.slice(0, bodyRoom));
  const joined = lines.join("\n");
  return afterLine ? (joined ? `${joined}\n${afterLine}` : afterLine) : joined;
}

export function createContestTool(input: ContestToolInput): HarnessMakerTool {
  return {
    definition: {
      name: "contest_example",
      description: "Contest one acceptance example whose expected result is wrong. Allowed once per session and only for example criteria; the review decides whether the contest is upheld.",
      parameters: {
        type: "object",
        properties: {
          criterionId: { type: "string", description: "The example criterion id to contest." },
          reason: CONTEST_REASON_PARAMETER,
        },
        required: ["criterionId", "reason"],
      },
    },
    execute: async (args) => {
      const criterionId = typeof args.criterionId === "string" ? args.criterionId.trim() : "";
      const reason = typeof args.reason === "string" ? args.reason.trim() : "";
      if (!criterionId || !reason) {
        return { ok: false, errorCode: "invalid_arguments", output: "Provide a criterionId and a reason to contest an example." };
      }
      if (reason.length > MAX_DETAIL_CHARS) {
        return { ok: false, errorCode: "invalid_arguments", output: `The contest reason must be at most ${MAX_DETAIL_CHARS} characters.` };
      }
      const refusal = input.onContest(criterionId, reason);
      if (refusal) {
        return { ok: false, errorCode: "contest_refused", output: refusal };
      }
      return { ok: true, output: `Example ${criterionId} is contested: ${reason}` };
    },
  };
}

export function createRunCheckTool(input: RunCheckToolInput): HarnessMakerTool {
  const commands = input.commands();
  const libraries = input.libraryIds();
  const initialExamples = input.examples?.() ?? [];
  const acceptConfigured = typeof input.examples === "function" || typeof input.runAccept === "function";
  const initiallyEnabled = initialExamples.length > 0 && typeof input.runAccept === "function";
  const offered = [
    ...commands.map(({ id, label }) => `${id} (${label})`),
    ...(initiallyEnabled ? [`accept (${initialExamples.length} acceptance examples)`] : []),
    ...(input.runBrowser ? ["browser (browser probe)"] : []),
    ...libraries.map((id) => `${id} (library check)`),
  ];
  const description = `Run one verification check. Contract checks: ${offered.join(", ") || "none"}. Any other check string is treated as a command and requires owner approval.`;

  // Called only after onRecord has stored records, so a plan line sees the new ledger state.
  // Keep the first line (which carries the record id/outcome) even when the plan line is long.
  const finish = (result: { ok: boolean; output: string; errorCode?: string }) => {
    const text = result.output.slice(0, MAX_OUTPUT_CHARS);
    const after = input.afterRecords?.();
    if (!after) return { ...result, output: text };
    const header = text.split("\n", 1)[0] ?? "";
    const afterLine = after.replace(/\s+/g, " ").trim().slice(0, Math.max(0, MAX_OUTPUT_CHARS - header.length - 1));
    if (!afterLine) return { ...result, output: text };
    const room = Math.max(header.length, MAX_OUTPUT_CHARS - afterLine.length - 1);
    return { ...result, output: `${text.slice(0, room)}\n${afterLine}`.slice(0, MAX_OUTPUT_CHARS) };
  };
  const recordDraft = (draft: RecordDraft) => finish({ ok: true, output: renderRecord(input.onRecord(draft)) });
  const approvalRequest = (check: string, callId?: string): ApprovalRequest => ({
    call_id: callId ?? crypto.randomUUID(),
    name: "run_check",
    arguments: { check },
    policy_source: "harness_stage_check",
  });

  return {
    definition: {
      name: "run_check",
      description,
      parameters: { type: "object", properties: { check: { type: "string", description: "Contract check id, browser, library check id, or an owner-approved command." } }, required: ["check"] },
    },
    execute: async (args, callId) => {
      const check = typeof args.check === "string" ? args.check : "";
      if (check === "accept" && acceptConfigured) {
        // Re-read at execution: the example list may have been filled or emptied since definition.
        const current = input.examples?.() ?? [];
        if (current.length === 0 || typeof input.runAccept !== "function") {
          return finish({ ok: false, errorCode: "accept_unavailable", output: "Acceptance is unavailable: no examples or runner are configured for this session." });
        }
        if (!input.grant()?.commandIds.includes("accept") && !(await input.ask(approvalRequest("accept", callId)))) {
          return finish({ ok: false, errorCode: "command_denied", output: "Not run: accept was denied by the owner." });
        }
        const drafts = await input.runAccept!(input.signal);
        const records = drafts.map((draft) => input.onRecord(draft));
        return { ok: true, output: renderAcceptOutput(records, input.afterRecords?.()) };
      }
      const command = commands.find((item) => item.id === check);
      if (command) {
        const grant = input.grant();
        const granted = Boolean(grant?.commandIds.includes(command.id));
        const classification = classifyCommand(command.argv, input.packageJson(), input.root);
        if (!(granted && classification === "allowlisted") && !(await input.ask(approvalRequest(check, callId)))) {
          return finish({ ok: false, errorCode: "command_denied", output: `Not run: ${command.label} was denied by the owner.` });
        }
        return recordDraft(await input.run(command, input.signal));
      }

      if (check === "browser" && input.runBrowser) return recordDraft(await input.runBrowser(input.signal));
      if ((check === "consumer" || check === "readme") && libraries.includes(check) && input.runLibrary) {
        if (!input.grant()) {
          if (!(await input.ask(approvalRequest(check, callId)))) {
            return finish({ ok: false, errorCode: "command_denied", output: `Not run: ${check} was denied by the owner.` });
          }
        }
        return recordDraft(await input.runLibrary(check, input.signal));
      }

      const argv = splitArgv(check);
      const label = commandLine(argv);
      const adHoc: ContractCommand = { id: "adhoc", argv, label, timeoutMs: ADHOC_TIMEOUT_MS, family: familyFor(argv) };
      // Ad-hoc commands always cross the owner approval boundary, even if a
      // malformed or future grant happens to contain the reserved `adhoc` id.
      if (!(await input.ask(approvalRequest(label, callId)))) {
        return finish({ ok: false, errorCode: "command_denied", output: `Not run: ${label} was denied by the owner.` });
      }
      return recordDraft(await input.run(adHoc, input.signal));
    },
  };
}
