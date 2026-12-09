import { classifyCommand } from "./commands";
import type { ApprovalRequest } from "./grant";
import { renderLocated } from "../locate-errors";
import type { HarnessMakerTool } from "../inkling-maker";
import type { ContractCommand, ExperimentRecord, RecordDraft, SessionGrant } from "./types";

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
}

const ADHOC_TIMEOUT_MS = 180_000;
const MAX_OUTPUT_CHARS = 2_500;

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

export function createRunCheckTool(input: RunCheckToolInput): HarnessMakerTool {
  const commands = input.commands();
  const libraries = input.libraryIds();
  const offered = [
    ...commands.map(({ id, label }) => `${id} (${label})`),
    ...(input.runBrowser ? ["browser (browser probe)"] : []),
    ...libraries.map((id) => `${id} (library check)`),
  ];
  const description = `Run one verification check. Contract checks: ${offered.join(", ") || "none"}. Any other check string is treated as a command and requires owner approval.`;

  const recordDraft = async (draft: RecordDraft) => ({ ok: true, output: renderRecord(input.onRecord(draft)) });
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
      const command = commands.find((item) => item.id === check);
      if (command) {
        const grant = input.grant();
        const granted = Boolean(grant?.commandIds.includes(command.id));
        const classification = classifyCommand(command.argv, input.packageJson(), input.root);
        if (!(granted && classification === "allowlisted") && !(await input.ask(approvalRequest(check, callId)))) {
          return { ok: false, errorCode: "command_denied", output: `Not run: ${command.label} was denied by the owner.` };
        }
        return recordDraft(await input.run(command, input.signal));
      }

      if (check === "browser" && input.runBrowser) return recordDraft(await input.runBrowser(input.signal));
      if ((check === "consumer" || check === "readme") && libraries.includes(check) && input.runLibrary) {
        if (!input.grant()) {
          if (!(await input.ask(approvalRequest(check, callId)))) {
            return { ok: false, errorCode: "command_denied", output: `Not run: ${check} was denied by the owner.` };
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
        return { ok: false, errorCode: "command_denied", output: `Not run: ${label} was denied by the owner.` };
      }
      return recordDraft(await input.run(adHoc, input.signal));
    },
  };
}
