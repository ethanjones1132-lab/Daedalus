/** S1 Frame: a validated model draft of the contract criteria and check commands.
 *
 * The derived floor criteria and the detected commands are kept unchanged and
 * first. A drafted criterion can only widen the contract, and a drafted
 * command can only join it when command vetting would let it run unattended.
 * Anything the draft cannot observe is downgraded to `judged_at_review`
 * instead of being trusted.
 */

import { basename, isAbsolute } from "node:path";
import { classifyCommand } from "./commands";
import type { CommandCheck, ContractCommand, Criterion, TaskKind } from "./types";

export type FrameCriterionMethod = "command" | "browser_probe" | "file_present" | "judged_at_review";

export interface FrameDraft {
  criteria: Array<{
    text: string;
    method: FrameCriterionMethod;
    commandId: string;
    path: string;
  }>;
  commands: Array<{ id: string; argv: string[] }>;
}

export const FRAME_SCHEMA = {
  type: "object",
  additionalProperties: false,
  required: ["criteria", "commands"],
  properties: {
    criteria: {
      type: "array",
      minItems: 1,
      maxItems: 10,
      items: {
        type: "object",
        additionalProperties: false,
        required: ["text", "method", "commandId", "path"],
        properties: {
          text: { type: "string", minLength: 1, maxLength: 200 },
          method: {
            type: "string",
            enum: ["command", "browser_probe", "file_present", "judged_at_review"],
          },
          commandId: { type: "string", maxLength: 120 },
          path: { type: "string", maxLength: 120 },
        },
      },
    },
    commands: {
      type: "array",
      minItems: 0,
      maxItems: 3,
      items: {
        type: "object",
        additionalProperties: false,
        required: ["id", "argv"],
        properties: {
          id: { type: "string", minLength: 2, maxLength: 24 },
          argv: {
            type: "array",
            minItems: 1,
            maxItems: 8,
            items: { type: "string", minLength: 1, maxLength: 120 },
          },
        },
      },
    },
  },
} as const;

const FRAME_METHODS: ReadonlySet<string> = new Set([
  "command",
  "browser_probe",
  "file_present",
  "judged_at_review",
]);

function isRecord(value: unknown): value is Record<string, unknown> {
  return typeof value === "object" && value !== null && !Array.isArray(value);
}

function hasExactlyKeys(value: Record<string, unknown>, keys: readonly string[]): boolean {
  const actual = Object.keys(value);
  return actual.length === keys.length && keys.every((key) => Object.hasOwn(value, key));
}

function isBoundedString(value: unknown, min: number, max: number): value is string {
  return typeof value === "string" && value.length >= min && value.length <= max;
}

/** Parse a structured Frame reply; any shape violation yields `undefined`. */
export function parseFrame(raw: string): FrameDraft | undefined {
  let parsed: unknown;
  try {
    parsed = JSON.parse(raw);
  } catch {
    return undefined;
  }
  if (!isRecord(parsed) || !hasExactlyKeys(parsed, ["criteria", "commands"])) return undefined;

  const rawCriteria = parsed["criteria"];
  if (!Array.isArray(rawCriteria) || rawCriteria.length < 1 || rawCriteria.length > 10) {
    return undefined;
  }
  const criteria: FrameDraft["criteria"] = [];
  for (const item of rawCriteria) {
    if (!isRecord(item) || !hasExactlyKeys(item, ["text", "method", "commandId", "path"])) {
      return undefined;
    }
    const text = item["text"];
    const method = item["method"];
    const commandId = item["commandId"];
    const path = item["path"];
    if (!isBoundedString(text, 1, 200)) return undefined;
    if (typeof method !== "string" || !FRAME_METHODS.has(method)) return undefined;
    if (!isBoundedString(commandId, 0, 120) || !isBoundedString(path, 0, 120)) return undefined;
    criteria.push({ text, method: method as FrameCriterionMethod, commandId, path });
  }

  const rawCommands = parsed["commands"];
  if (!Array.isArray(rawCommands) || rawCommands.length > 3) return undefined;
  const commands: FrameDraft["commands"] = [];
  for (const item of rawCommands) {
    if (!isRecord(item) || !hasExactlyKeys(item, ["id", "argv"])) return undefined;
    const id = item["id"];
    const argv = item["argv"];
    if (!isBoundedString(id, 2, 24)) return undefined;
    if (!Array.isArray(argv) || argv.length < 1 || argv.length > 8) return undefined;
    if (!argv.every((part) => isBoundedString(part, 1, 120))) return undefined;
    commands.push({ id, argv: [...argv] });
  }

  return { criteria, commands };
}

// Strictly under the 3,500-character cap for the Frame user text.
const MAX_FRAME_USER_CHARS = 3_499;
const MAX_FRAME_FILES = 60;
const COMMAND_ID_PATTERN = /^[a-z][a-z0-9_]{1,23}$/;

function methodLabel(criterion: Criterion): string {
  switch (criterion.method.kind) {
    case "command":
      return `command:${criterion.method.commandId}`;
    case "browser_probe":
      return "browser_probe";
    case "file_present":
      return `file_present:${criterion.method.path}`;
    case "judged_at_review":
      return "judged_at_review";
  }
}

/** Build the Frame turn. The user text is capped, truncating the file list first. */
export function buildFramePrompt(input: {
  request: string;
  kind: TaskKind;
  floor: Criterion[];
  commands: ContractCommand[];
  files: string[];
  repair?: string;
}): { system: string; user: string } {
  const system = [
    "You draft acceptance criteria and check commands for a coding task. Reply with the structured draft only.",
    "Draft only what the request asks for plus what a user expects to work; do not add unrelated features or checks.",
    "Give every criterion a method: command, browser_probe, file_present, or judged_at_review.",
    "Use judged_at_review for anything no command, browser probe or file check can observe.",
    "Only propose commands of these forms: bun test; bun run <script>; npm test; npm run <script>; node --test; python -m unittest …; python -m pytest …; python -m <package>; python <file>; node <file>; tsc --noEmit; cargo test.",
    "Never propose installs, downloads, shells or deletions: no package installs, no network fetches, no shell operators, and no delete commands.",
  ].join("\n");

  const render = (files: string[]): string => {
    const lines: string[] = [
      `Request: ${input.request}`,
      `Kind: ${input.kind}`,
      "",
      "Floor criteria (already required; do not repeat them):",
    ];
    if (input.floor.length === 0) {
      lines.push("- none");
    } else {
      for (const criterion of input.floor) {
        lines.push(`- ${criterion.id} · ${methodLabel(criterion)} · ${criterion.text}`);
      }
    }
    lines.push("", "Detected commands:");
    if (input.commands.length === 0) {
      lines.push("- none");
    } else {
      for (const command of input.commands) {
        lines.push(`- ${command.id}: ${command.argv.join(" ")}`);
      }
    }
    lines.push("", "Files:");
    if (files.length === 0) {
      lines.push("- none");
    } else {
      for (const file of files) lines.push(`- ${file}`);
    }
    if (input.repair !== undefined) {
      lines.push("", `Fix this: ${input.repair}`);
    }
    return lines.join("\n");
  };

  const shown = input.files.slice(0, MAX_FRAME_FILES);
  let user = render(shown);
  while (user.length > MAX_FRAME_USER_CHARS && shown.length > 0) {
    shown.pop();
    user = render(shown);
  }
  if (user.length > MAX_FRAME_USER_CHARS) {
    if (input.repair !== undefined) {
      const suffix = `\nFix this: ${input.repair}`;
      const room = Math.max(0, MAX_FRAME_USER_CHARS - suffix.length);
      const base = render(shown);
      const baseWithoutSuffix = base.endsWith(suffix) ? base.slice(0, -suffix.length) : base;
      user = baseWithoutSuffix.slice(0, room) + suffix;
      if (user.length > MAX_FRAME_USER_CHARS) user = user.slice(0, MAX_FRAME_USER_CHARS);
    } else {
      user = user.slice(0, MAX_FRAME_USER_CHARS);
    }
  }

  return { system, user };
}

export interface FrameResult {
  criteria: Criterion[];
  commands: ContractCommand[];
  notes: string[];
  executable: boolean;
}

function normalizeText(text: string): string {
  return text.toLowerCase().replace(/\s+/g, " ").trim();
}

function executableName(argv0: string): string {
  return basename(argv0.replace(/\\/g, "/")).replace(/\.(?:cmd|bat|exe)$/i, "").toLowerCase();
}

function familyFor(argv: string[]): ContractCommand["family"] {
  const name = executableName(argv[0] ?? "");
  if (name === "python" || name === "python3" || name === "py") return "python";
  if (name === "tsc") return "typescript";
  if (name === "cargo") return "rust";
  return "node";
}

function argvKey(argv: string[]): string {
  return argv.join("\u0000");
}

function isAbsolutePath(path: string): boolean {
  return isAbsolute(path) || /^[a-zA-Z]:/.test(path) || path.startsWith("/") || path.startsWith("\\");
}

function isUsableFilePath(path: string): boolean {
  if (typeof path !== "string" || !path || path !== path.trim() || path.startsWith("-")) return false;
  if (isAbsolutePath(path)) return false;
  return !path.split(/[\\/]+/).includes("..");
}

function absoluteOrParentArg(argv: string[]): string | undefined {
  for (const arg of argv.slice(1)) {
    if (isAbsolutePath(arg)) return arg;
    if (arg.split(/[\\/]+/).includes("..")) return arg;
  }
  return undefined;
}

const SHELL_METACHARACTER = /[;&|<>\`$()%^\n\r]/;
const DANGEROUS_ARGS: ReadonlySet<string> = new Set([
  "-c", "-e", "-p", "-r", "--eval", "--print", "--import", "--require",
  "--preload", "--loader", "--config", "--manifest-path", "--target-dir",
  "--experimental-loader", "--cwd", "--env-file",
]);

function dangerousArg(argv: string[]): string | undefined {
  const runner = executableName(argv[0] ?? "");
  // `-p` is a legitimate package/project flag for cargo and tsc.
  const allowShortP = runner === "cargo" || runner === "tsc";
  for (const arg of argv) {
    const eq = arg.indexOf("=");
    const head = eq > 0 ? arg.slice(0, eq) : arg;
    if (DANGEROUS_ARGS.has(head) && !(allowShortP && head === "-p")) return arg;
    // Attached short form, e.g. `-cfoo`, matching /^-[cepr]./ but with the
    // third character allowed to be a line terminator such as `\r`, which
    // `.` would not match.
    if (arg.length >= 3 && arg[0] === "-" && "cepr".includes(arg[1] ?? "")) {
      if (allowShortP && arg[1] === "p") continue;
      return arg;
    }
  }
  return undefined;
}

/** A structurally malformed draft is treated as no draft at all: the floor wins. */
function sanitizedDraft(draft: unknown): FrameDraft | undefined {
  if (!isRecord(draft)) return undefined;
  const criteria = draft["criteria"];
  const commands = draft["commands"];
  if (!Array.isArray(criteria) || !Array.isArray(commands)) return undefined;
  for (const criterion of criteria) {
    if (!isRecord(criterion)) return undefined;
    if (typeof criterion["text"] !== "string") return undefined;
    if (typeof criterion["method"] !== "string") return undefined;
    if (typeof criterion["commandId"] !== "string") return undefined;
    if (typeof criterion["path"] !== "string") return undefined;
  }
  for (const command of commands) {
    if (!isRecord(command)) return undefined;
    if (typeof command["id"] !== "string") return undefined;
    const argv = command["argv"];
    if (!Array.isArray(argv) || !argv.every((part) => typeof part === "string")) return undefined;
  }
  return draft as unknown as FrameDraft;
}

/** Validate a Frame draft against the floor contract. The floor always wins. */
export function validateFrame(input: {
  draft: FrameDraft | undefined;
  floor: Criterion[];
  detected: ContractCommand[];
  packageJson: { scripts?: Record<string, string> } | null;
  root: string;
  browserAllowed: boolean;
}): FrameResult {
  const notes: string[] = [];
  const commands: ContractCommand[] = [...input.detected];
  const draft = sanitizedDraft(input.draft);

  if (draft === undefined) {
    notes.push("frame draft unavailable; using the floor contract");
    return {
      criteria: [...input.floor],
      commands,
      notes,
      executable: input.floor.some((criterion) => criterion.method.kind !== "judged_at_review"),
    };
  }

  const takenIds = new Set(input.detected.map((command) => command.id));
  const takenArgv = new Set(input.detected.map((command) => argvKey(command.argv)));
  const usableCommandIds = new Set(takenIds);
  let acceptedDrafted = 0;

  for (const command of draft.commands) {
    const label = command.argv.join(" ");
    if (!COMMAND_ID_PATTERN.test(command.id)) {
      notes.push(`dropped command ${command.id}: id does not match ^[a-z][a-z0-9_]{1,23}$ (${label})`);
      continue;
    }
    if (takenIds.has(command.id)) {
      notes.push(`dropped command ${command.id}: id is already taken (${label})`);
      continue;
    }
    if (takenArgv.has(argvKey(command.argv))) {
      notes.push(`dropped command ${command.id}: argv duplicates an existing command (${label})`);
      continue;
    }
    // Drafted commands run unattended once approved, so they are vetted harder
    // than detected ones: only a bare executable name may be proposed.
    const executable = command.argv[0] ?? "";
    if (/[/\\:]/.test(executable)) {
      notes.push(`dropped command ${command.id}: executable "${executable}" is not a bare executable name (${label})`);
      continue;
    }
    if (command.argv.some((part) => SHELL_METACHARACTER.test(part))) {
      notes.push(`dropped command ${command.id}: argv contains a shell metacharacter (${label})`);
      continue;
    }
    const dangerous = dangerousArg(command.argv);
    if (dangerous !== undefined) {
      notes.push(`dropped command ${command.id}: argv contains dangerous argument "${dangerous}" (${label})`);
      continue;
    }
    const absoluteArg = absoluteOrParentArg(command.argv);
    if (absoluteArg !== undefined) {
      notes.push(`dropped command ${command.id}: argv contains absolute or parent path argument "${absoluteArg}" (${label})`);
      continue;
    }
    if (classifyCommand(command.argv, input.packageJson, input.root) !== "allowlisted") {
      notes.push(`dropped command ${command.id}: not allowlisted (${label})`);
      continue;
    }
    if (acceptedDrafted >= 3) {
      notes.push(`dropped command ${command.id}: already accepted 3 drafted commands (${label})`);
      continue;
    }
    const accepted: ContractCommand = {
      id: command.id,
      argv: [...command.argv],
      label,
      timeoutMs: 180_000,
      family: familyFor(command.argv),
    };
    commands.push(accepted);
    takenIds.add(accepted.id);
    takenArgv.add(argvKey(command.argv));
    usableCommandIds.add(accepted.id);
    acceptedDrafted++;
  }

  const floorTexts = new Set(input.floor.map((criterion) => normalizeText(criterion.text)));
  const draftedTexts = new Set<string>();
  const criteria: Criterion[] = [...input.floor];
  let nextNumber = 1;

  for (const drafted of draft.criteria) {
    const normalized = normalizeText(drafted.text);
    if (floorTexts.has(normalized)) {
      const clash = input.floor.find(
        (criterion) => normalizeText(criterion.text) === normalized,
      );
      notes.push(
        `dropped frame criterion${clash ? ` duplicating ${clash.id}` : ""}: "${drafted.text}" repeats a floor criterion`,
      );
      continue;
    }
    if (draftedTexts.has(normalized)) {
      notes.push(`dropped frame criterion: "${drafted.text}" duplicates an earlier drafted criterion`);
      continue;
    }
    draftedTexts.add(normalized);

    let method: Criterion["method"];
    switch (drafted.method) {
      case "command":
        if (usableCommandIds.has(drafted.commandId)) {
          method = { kind: "command", commandId: drafted.commandId };
        } else {
          method = { kind: "judged_at_review" };
          notes.push(
            `downgraded frame criterion "${drafted.text}": command "${drafted.commandId}" is unknown or was rejected`,
          );
        }
        break;
      case "file_present":
        if (isUsableFilePath(drafted.path)) {
          method = { kind: "file_present", path: drafted.path };
        } else {
          method = { kind: "judged_at_review" };
          notes.push(
            `downgraded frame criterion "${drafted.text}": file path "${drafted.path}" is empty, absolute, contains .., starts with -, or has surrounding whitespace`,
          );
        }
        break;
      case "browser_probe":
        if (input.browserAllowed) {
          method = { kind: "browser_probe" };
        } else {
          method = { kind: "judged_at_review" };
          notes.push(
            `downgraded frame criterion "${drafted.text}": browser_probe is not allowed here`,
          );
        }
        break;
      default:
        method = { kind: "judged_at_review" };
        break;
    }

    criteria.push({
      id: `F${nextNumber++}`,
      text: drafted.text,
      method,
      source: "frame",
    });
  }

  return {
    criteria,
    commands,
    notes,
    executable: criteria.some((criterion) => criterion.method.kind !== "judged_at_review"),
  };
}

/** Downgrade criteria pinned to commands that cannot run here, and drop those commands. */
export function downgradeUnrunnable(
  input: { criteria: Criterion[]; commands: ContractCommand[] },
  unrunnable: CommandCheck[],
): { criteria: Criterion[]; commands: ContractCommand[] } {
  const blocked = new Map<string, string>();
  for (const check of unrunnable) {
    if (!check.runnable) {
      blocked.set(check.commandId, check.reason ?? "not runnable");
    }
  }

  const criteria = input.criteria.map((criterion) => {
    if (criterion.method.kind !== "command") return criterion;
    const reason = blocked.get(criterion.method.commandId);
    if (reason === undefined) return criterion;
    return {
      ...criterion,
      text: `${criterion.text} [cannot be run here: ${reason}]`,
      method: { kind: "judged_at_review" } as Criterion["method"],
    };
  });
  const commands = input.commands.filter((command) => !blocked.has(command.id));

  return { criteria, commands };
}
