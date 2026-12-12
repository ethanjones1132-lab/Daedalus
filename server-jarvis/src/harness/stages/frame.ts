/** S1 Frame: a validated model draft of the contract criteria and check commands.
 *
 * The derived floor criteria and the detected commands are kept unchanged and
 * first. A drafted criterion can only widen the contract, and a drafted
 * command can only join it when command vetting would let it run unattended.
 * Anything the draft cannot observe is downgraded to `judged_at_review`
 * instead of being trusted.
 */

import { basename, isAbsolute } from "node:path";
import { classifyCommand, unsafeArgvArgument } from "./commands";
import { TIER_BUDGET, impliedCap, impliedMenu } from "./tier";
import type {
  AcceptExample,
  CliExample,
  CommandCheck,
  ContractCommand,
  Criterion,
  FactSheet,
  ImpliedWhy,
  TaskKind,
  Tier,
} from "./types";
import {
  namedTestCommand,
  suiteCommand,
  vetCallExample,
  vetCliExample,
  vetPath,
  type SuiteRunner,
} from "./vetting";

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
    default:
      return criterion.method.kind;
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
    "Only propose commands of these forms: bun test; bun run <script>; node --test; python -m unittest …; python -m pytest …; cargo test.",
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

const SHELL_METACHARACTER = /[;&|<>\`$()%^\n\r]/;

/** Ids already owned by the run_check tool itself; a drafted command may not claim them. */
const RESERVED_COMMAND_IDS: ReadonlySet<string> = new Set(["browser", "consumer", "readme", "adhoc"]);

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
    if (RESERVED_COMMAND_IDS.has(command.id)) {
      notes.push(`dropped command ${command.id}: id is reserved (${label})`);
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
    const unsafe = unsafeArgvArgument(command.argv);
    if (unsafe !== undefined) {
      notes.push(`dropped command ${command.id}: argv contains unsafe argument "${unsafe}" (${label})`);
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

// ---- Frame v2: flat arrays, app-minted ids, honest repair -------------------
//
// Added alongside v1: the current front-stage caller still uses v1 until the
// later task rewrites it. Nothing here mutates the v1 schema or validators.

export type FrameEntryRuntime = "python" | "node" | "bun" | "none";
export type PlannedFileRole = "entry" | "module" | "test" | "doc" | "config";

export interface FrameDraftV2 {
  entry: { runtime: FrameEntryRuntime; path: string };
  suite: SuiteRunner;
  plannedFiles: Array<{ path: string; role: PlannedFileRole }>;
  cliExamples: Array<{
    from: string;
    args: string[];
    stdin: string;
    exit: "zero" | "nonzero";
    stdoutHas: string[];
    stderrHas: string[];
  }>;
  callExamples: Array<{
    from: string;
    module: string;
    exportName: string;
    argsJson: string;
    outcome: "returns" | "throws";
    valueJson: string;
    messageHas: string;
  }>;
  namedTests: Array<{ from: string; file: string; name: string }>;
  judged: Array<{ from: string; question: string }>;
  constraints: Array<{ from: string; kind: "unchanged" | "minimal"; path: string }>;
  extras: string[];
}

export interface FrameV2Result {
  criteria: Criterion[];
  commands: ContractCommand[];
  examples: AcceptExample[];
  entry: { runtime: "python" | "node" | "bun"; path: string } | null;
  plannedFiles: FrameDraftV2["plannedFiles"];
  extras: string[];
  sizeHint?: "minimal";
  problems: string[];
  notes: string[];
  executable: boolean;
}

const RUNTIMES: readonly FrameEntryRuntime[] = ["python", "node", "bun", "none"];
const SUITE_RUNNERS: readonly SuiteRunner[] = [
  "bun_test", "node_test", "python_unittest", "python_pytest", "cargo_test", "none",
];
const PLANNED_ROLES: readonly PlannedFileRole[] = ["entry", "module", "test", "doc", "config"];
const EXITS: readonly FrameDraftV2["cliExamples"][number]["exit"][] = ["zero", "nonzero"];
const OUTCOMES: readonly FrameDraftV2["callExamples"][number]["outcome"][] = ["returns", "throws"];
const CONSTRAINT_KINDS: readonly FrameDraftV2["constraints"][number]["kind"][] = ["unchanged", "minimal"];

function stringSchema(maxLength: number): object {
  return { type: "string", maxLength };
}

function enumSchema(values: readonly string[]): object {
  return { type: "string", enum: [...values] };
}

function arraySchema(items: object, maxItems: number): object {
  return { type: "array", minItems: 0, maxItems, items };
}

function objectSchema(properties: Record<string, object>): object {
  return { type: "object", additionalProperties: false, required: Object.keys(properties), properties };
}

/** The strict reply shape for the given tier and kind. */
export function frameSchema(tier: Exclude<Tier, "XS">, kind: TaskKind): object {
  const budget = TIER_BUDGET[tier];
  return objectSchema({
    entry: objectSchema({ runtime: enumSchema(RUNTIMES), path: stringSchema(120) }),
    suite: enumSchema(SUITE_RUNNERS),
    plannedFiles: arraySchema(objectSchema({
      path: stringSchema(120),
      role: enumSchema(PLANNED_ROLES),
    }), 6),
    cliExamples: arraySchema(objectSchema({
      from: stringSchema(100),
      args: arraySchema(stringSchema(40), 4),
      stdin: stringSchema(200),
      exit: enumSchema(EXITS),
      stdoutHas: arraySchema(stringSchema(40), 2),
      stderrHas: arraySchema(stringSchema(40), 2),
    }), budget.examples),
    callExamples: arraySchema(objectSchema({
      from: stringSchema(100),
      module: stringSchema(120),
      exportName: stringSchema(64),
      argsJson: stringSchema(400),
      outcome: enumSchema(OUTCOMES),
      valueJson: stringSchema(400),
      messageHas: stringSchema(60),
    }), budget.examples),
    namedTests: arraySchema(objectSchema({
      from: stringSchema(100),
      file: stringSchema(120),
      name: stringSchema(120),
    }), budget.namedTests),
    judged: arraySchema(objectSchema({
      from: stringSchema(100),
      question: stringSchema(160),
    }), budget.judged),
    constraints: arraySchema(objectSchema({
      from: stringSchema(100),
      kind: enumSchema(CONSTRAINT_KINDS),
      path: stringSchema(120),
    }), budget.constraints),
    extras: arraySchema(stringSchema(120), kind === "build" ? budget.extras : 0),
  });
}

const INVALID_SCHEMA_VALUE = Symbol("invalid schema value");

/** Parse strictly against the supplied schema, so parser and schema cannot drift. */
function parseSchemaValue(value: unknown, schema: Record<string, unknown>): unknown | typeof INVALID_SCHEMA_VALUE {
  switch (schema["type"]) {
    case "object": {
      if (!isRecord(value) || schema["additionalProperties"] !== false) return INVALID_SCHEMA_VALUE;
      const properties = schema["properties"];
      if (!isRecord(properties)) return INVALID_SCHEMA_VALUE;
      const keys = Object.keys(properties);
      if (!hasExactlyKeys(value, keys)) return INVALID_SCHEMA_VALUE;
      const parsed: Record<string, unknown> = {};
      for (const key of keys) {
        const child = parseSchemaValue(value[key], properties[key] as Record<string, unknown>);
        if (child === INVALID_SCHEMA_VALUE) return INVALID_SCHEMA_VALUE;
        parsed[key] = child;
      }
      return parsed;
    }
    case "array": {
      if (!Array.isArray(value)) return INVALID_SCHEMA_VALUE;
      const maxItems = schema["maxItems"];
      const minItems = schema["minItems"];
      if (typeof maxItems !== "number" || value.length > maxItems) return INVALID_SCHEMA_VALUE;
      if (typeof minItems === "number" && value.length < minItems) return INVALID_SCHEMA_VALUE;
      const items = schema["items"];
      if (!isRecord(items)) return INVALID_SCHEMA_VALUE;
      const parsed: unknown[] = [];
      for (const item of value) {
        const child = parseSchemaValue(item, items);
        if (child === INVALID_SCHEMA_VALUE) return INVALID_SCHEMA_VALUE;
        parsed.push(child);
      }
      return parsed;
    }
    case "string": {
      if (typeof value !== "string") return INVALID_SCHEMA_VALUE;
      const enumValues = schema["enum"];
      if (Array.isArray(enumValues)) {
        return enumValues.includes(value) ? value : INVALID_SCHEMA_VALUE;
      }
      const maxLength = schema["maxLength"];
      const minLength = schema["minLength"];
      if (typeof maxLength !== "number" || value.length > maxLength) return INVALID_SCHEMA_VALUE;
      if (typeof minLength === "number" && value.length < minLength) return INVALID_SCHEMA_VALUE;
      return value;
    }
    case "integer":
      return typeof value === "number" && Number.isInteger(value) ? value : INVALID_SCHEMA_VALUE;
    case "boolean":
      return typeof value === "boolean" ? value : INVALID_SCHEMA_VALUE;
    default:
      return INVALID_SCHEMA_VALUE;
  }
}

/** Parse a structured v2 reply; any shape violation yields `undefined`. */
export function parseFrameV2(raw: string, schema: object): FrameDraftV2 | undefined {
  let parsed: unknown;
  try {
    parsed = JSON.parse(raw);
  } catch {
    return undefined;
  }
  const result = parseSchemaValue(parsed, schema as Record<string, unknown>);
  if (result === INVALID_SCHEMA_VALUE) return undefined;
  return result as FrameDraftV2;
}

export type FrameExampleShape = "cliExamples" | "callExamples";

/** One ordinary full reply: the named shape filled, the other shape empty. */
export function frameOrdinaryReplyTokens(schema: object, filled: FrameExampleShape): number {
  const empty = filled === "cliExamples" ? "callExamples" : "cliExamples";
  return Math.ceil(ordinaryReplyChars(schema, undefined, empty) / 2.5);
}

/** The ruling's "ordinary full reply" bound: whichever shape renders larger. */
export function frameWorstCaseTokens(schema: object): number {
  return Math.max(
    frameOrdinaryReplyTokens(schema, "cliExamples"),
    frameOrdinaryReplyTokens(schema, "callExamples"),
  );
}

function ordinaryReplyChars(node: unknown, key: string | undefined, emptyArray: string): number {
  if (!isRecord(node)) throw new Error("schema node must be an object");
  switch (node["type"]) {
    case "object": {
      const properties = node["properties"];
      if (!isRecord(properties) || node["additionalProperties"] !== false) {
        throw new Error("object schema needs a properties record and additionalProperties: false");
      }
      let total = 2;
      for (const [name, child] of Object.entries(properties)) {
        total += name.length + 4 + ordinaryReplyChars(child, key === undefined ? name : undefined, emptyArray);
      }
      return total;
    }
    case "array": {
      const maxItems = node["maxItems"];
      if (typeof maxItems !== "number" || !Number.isFinite(maxItems)) {
        throw new Error("array schema needs a finite maxItems");
      }
      const items = node["items"];
      const count = key === emptyArray ? 0 : maxItems;
      return 2 + count * (ordinaryReplyChars(items, undefined, emptyArray) + 1);
    }
    case "string": {
      const enumValues = node["enum"];
      if (Array.isArray(enumValues) && enumValues.length > 0
          && enumValues.every((value) => typeof value === "string")) {
        return Math.max(...(enumValues as string[]).map((value) => value.length)) + 2;
      }
      const maxLength = node["maxLength"];
      if (typeof maxLength !== "number" || !Number.isFinite(maxLength)) {
        throw new Error("string schema needs a finite maxLength");
      }
      return Math.min(maxLength, 40) + 2;
    }
    default:
      throw new Error(`unsupported schema type: ${String(node["type"])}`);
  }
}

const MAX_V2_USER_CHARS = 7_000;
const TRUNCATION_PROBLEM =
  "Your reply was cut off at the token limit. Use fewer items and one short sentence per text field.";
const EXECUTABLE_METHODS: ReadonlySet<string> = new Set(["command", "example", "named_test", "browser_probe"]);
const DETECTED_SUITE_IDS: ReadonlySet<string> = new Set(["test", "unittest", "pytest", "cargo_test"]);

/** Build the v2 Frame turn. The digest is shortened before any other text. */
export function buildFramePromptV2(input: {
  request: string;
  kind: TaskKind;
  tier: Tier;
  floor: Criterion[];
  detected: ContractCommand[];
  digest: string;
  menu: ImpliedWhy[];
  impliedCap: number;
  repair?: string[];
}): { system: string; user: string } {
  const system = [
    "You draft acceptance examples and checks for a coding task. Reply with the structured draft only.",
    "Write one runnable example per behaviour the request asks for, written so a person could run it and see the result.",
    `Mark every item with the exact words from the request it comes from, or \`implied:<reason>\` using only the menu reasons given; use at most ${input.impliedCap} implied items.`,
    "Put a question in `judged` only when no runnable example can settle it.",
    "Add a constraint only when the request states a limit. Never propose installs, downloads or setup steps.",
    "Choose `suite` only when the project should have its own tests.",
    "Add `extras` only when the schema allows them.",
  ].join("\n");

  const repairBlock = (repair: string[]): string =>
    ["Fix these problems:", ...repair.map((problem, index) => `${index + 1}. ${problem}`)].join("\n");

  const render = (digest: string): string => {
    const lines: string[] = [
      `Request: ${input.request}`,
      `Kind: ${input.kind}`,
      `Tier: ${input.tier}`,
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
    if (input.detected.length === 0) {
      lines.push("- none");
    } else {
      for (const command of input.detected) lines.push(`- ${command.id}: ${command.label}`);
    }
    lines.push("", "Implied menu:");
    if (input.menu.length === 0) {
      lines.push("- none");
    } else {
      for (const reason of input.menu) lines.push(`- implied:${reason}`);
    }
    lines.push("", `Implied cap: ${input.impliedCap}`, "", "Digest:", digest);
    const repair = input.repair ?? [];
    if (repair.length > 0) lines.push("", repairBlock(repair));
    return lines.join("\n");
  };

  let digest = input.digest;
  let user = render(digest);
  while (user.length > MAX_V2_USER_CHARS && digest.length > 0) {
    const excess = user.length - MAX_V2_USER_CHARS;
    digest = digest.slice(0, Math.max(0, digest.length - excess - 1));
    user = render(digest);
  }
  if (user.length > MAX_V2_USER_CHARS) {
    const repair = input.repair ?? [];
    const suffix = repair.length > 0 ? `\n\n${repairBlock(repair)}` : "";
    if (suffix.length < MAX_V2_USER_CHARS) {
      const base = user.endsWith(suffix) ? user.slice(0, -suffix.length) : user;
      user = base.slice(0, MAX_V2_USER_CHARS - suffix.length) + suffix;
    } else {
      user = suffix.slice(0, MAX_V2_USER_CHARS);
    }
  }
  return { system, user };
}

function normalizeHint(value: string): string {
  return value.replace(/["'`‘’“”]/g, "").toLowerCase().replace(/\s+/g, " ").trim();
}

function oneLine(value: string): string {
  return value.replace(/[\r\n]+/g, " ").trim();
}

function originFor(from: string): Criterion["origin"] {
  return from.startsWith("implied:")
    ? { implied: from.slice("implied:".length).trim() as ImpliedWhy }
    : { quote: from };
}

function renderCli(item: {
  entry: string;
  args: string[];
  stdin: string;
  exit: string;
  stdoutHas: string[];
  stderrHas: string[];
}): string {
  const parts = [oneLine(`${item.entry} ${item.args.join(" ")}`.trim())];
  if (item.stdin !== "") parts.push(`stdin ${oneLine(JSON.stringify(item.stdin))}`);
  parts.push(`exit ${item.exit}`);
  if (item.stdoutHas.length > 0) {
    parts.push(`stdout has ${item.stdoutHas.map((value) => oneLine(JSON.stringify(value))).join(", ")}`);
  }
  if (item.stderrHas.length > 0) {
    parts.push(`stderr has ${item.stderrHas.map((value) => oneLine(JSON.stringify(value))).join(", ")}`);
  }
  return parts.join("; ");
}

function renderCall(item: {
  module: string;
  exportName: string;
  argsJson: string;
  outcome: string;
  valueJson: string;
  messageHas: string;
}): string {
  const head = oneLine(`${item.exportName}(${item.argsJson}) in ${item.module}`);
  return item.outcome === "returns"
    ? `${head}; returns ${oneLine(item.valueJson)}`
    : `${head}; throws ${oneLine(item.messageHas)}`;
}

function hasWord(text: string, name: string): boolean {
  const escaped = name.replace(/[.*+?^${}()|[\]\\]/g, "\\$&");
  return new RegExp(`(^|[^A-Za-z0-9_$])${escaped}(?![A-Za-z0-9_$])`).test(text);
}

type V2ArrayName = "cliExamples" | "callExamples" | "namedTests" | "constraints" | "judged";

interface V2Hint {
  from: string;
  implied: boolean;
}

/** Validate a Frame v2 draft against the floor contract. The floor always wins. */
export function validateFrameV2(input: {
  draft: FrameDraftV2 | undefined;
  truncated: boolean;
  request: string;
  kind: TaskKind;
  tier: Tier;
  floor: Criterion[];
  detected: ContractCommand[];
  facts: FactSheet;
  root: string;
  examplesEnabled: boolean;
  startHash: (path: string) => string | null;
}): FrameV2Result {
  const criteria: Criterion[] = [...input.floor];
  const commands: ContractCommand[] = [...input.detected];
  const examples: AcceptExample[] = [];
  const problems: string[] = [];
  const notes: string[] = [];
  let sizeHint: "minimal" | undefined;
  let impliedAccepted = 0;
  let nextId = 1;
  const mintId = (): string => `F${nextId++}`;
  const seen = new Map<V2ArrayName, Set<string>>();
  const ended = new Set<V2ArrayName>();

  const makeResult = (
    entry: FrameV2Result["entry"],
    plannedFiles: FrameV2Result["plannedFiles"],
    extras: string[],
  ): FrameV2Result => ({
    criteria,
    commands,
    examples,
    entry,
    plannedFiles,
    extras,
    ...(sizeHint !== undefined ? { sizeHint } : {}),
    problems,
    notes,
    executable: criteria.some((criterion) => EXECUTABLE_METHODS.has(criterion.method.kind)),
  });

  if (input.truncated) {
    problems.push(TRUNCATION_PROBLEM);
    return makeResult(null, [], []);
  }
  if (input.draft === undefined) {
    problems.push("Your reply was not valid JSON for the schema.");
    return makeResult(null, [], []);
  }

  const draft = input.draft;
  const normalizedRequest = normalizeHint(input.request);
  const hint = (array: V2ArrayName, index: number, from: string, mainText: string): V2Hint | undefined => {
    if (ended.has(array)) return undefined;
    let implied = false;
    if (from.startsWith("implied:")) {
      const reason = from.slice("implied:".length).trim();
      const cap = impliedCap(input.kind, input.tier);
      if (!(impliedMenu(input.kind) as string[]).includes(reason) || impliedAccepted >= cap) {
        problems.push(
          `${array}[${index}]: implied reason "${reason}" is not allowed here or the implied limit (${cap}) is reached`,
        );
        return undefined;
      }
      implied = true;
    } else {
      const quote = normalizeHint(from);
      if (quote.length === 0 || !normalizedRequest.includes(quote)) {
        problems.push(`${array}[${index}]: "${from}" is not words from the request`);
        return undefined;
      }
    }
    const key = normalizeHint(mainText).slice(0, 60);
    const alreadySeen = seen.get(array) ?? new Set<string>();
    seen.set(array, alreadySeen);
    if (alreadySeen.has(key)) {
      if (!ended.has(array)) {
        notes.push("repeated item; list ended");
        ended.add(array);
      }
      return undefined;
    }
    alreadySeen.add(key);
    return { from, implied };
  };
  const keep = (itemHint: V2Hint): void => {
    if (itemHint.implied) impliedAccepted++;
  };

  let entry: FrameV2Result["entry"] = null;
  if (draft.entry.runtime !== "none" && vetPath(draft.entry.path) === null) {
    entry = { runtime: draft.entry.runtime, path: draft.entry.path };
  }

  const plannedFiles: FrameDraftV2["plannedFiles"] = [];
  for (const [index, file] of draft.plannedFiles.entries()) {
    const problem = vetPath(file.path);
    if (problem !== null) {
      problems.push(`plannedFiles[${index}]: ${problem}`);
      continue;
    }
    plannedFiles.push(file);
  }

  const addExampleCriterion = (id: string, from: string, rendering: string, itemHint: V2Hint): void => {
    if (input.examplesEnabled) {
      criteria.push({
        id,
        text: `${from}: ${rendering}`,
        method: { kind: "example", exampleId: id },
        source: "frame",
        origin: originFor(from),
      });
    } else {
      criteria.push({
        id,
        text: `Does it do this: ${rendering}?`,
        method: { kind: "judged_at_review" },
        source: "frame",
        origin: originFor(from),
      });
    }
    keep(itemHint);
  };

  for (const [index, item] of draft.cliExamples.entries()) {
    const itemHint = hint("cliExamples", index, item.from, item.args.join(" ") + item.stdin);
    if (itemHint === undefined) continue;
    const prefix = `cliExamples[${index}]: `;
    if (draft.entry.runtime === "none") {
      problems.push(`${prefix}entry runtime is "none"`);
      continue;
    }
    const pathProblem = vetPath(draft.entry.path);
    if (pathProblem !== null) {
      problems.push(prefix + pathProblem);
      continue;
    }
    const problem = vetCliExample({
      runtime: draft.entry.runtime,
      entry: draft.entry.path,
      args: item.args,
      stdin: item.stdin,
    });
    if (problem !== null) {
      problems.push(prefix + problem);
      continue;
    }
    const id = mintId();
    const rendering = renderCli({ ...item, entry: draft.entry.path });
    if (input.examplesEnabled) {
      const example: CliExample = {
        id,
        kind: "cli",
        runtime: draft.entry.runtime,
        entry: draft.entry.path,
        args: [...item.args],
        stdin: item.stdin,
        exit: item.exit,
        stdoutHas: [...item.stdoutHas],
        stderrHas: [...item.stderrHas],
      };
      examples.push(example);
    }
    addExampleCriterion(id, item.from, rendering, itemHint);
  }

  for (const [index, item] of draft.callExamples.entries()) {
    const itemHint = hint("callExamples", index, item.from, item.exportName + item.argsJson);
    if (itemHint === undefined) continue;
    const prefix = `callExamples[${index}]: `;
    // Both acceptance runners refuse dunder exports; never offer one as runnable.
    if (/^__.*__$/.test(item.exportName)) {
      problems.push(`${prefix}"${item.exportName}" is a refused dunder export`);
      continue;
    }
    const runtime: "bun" | "python" = draft.entry.runtime === "bun" || draft.entry.runtime === "python"
      ? draft.entry.runtime
      : item.module.toLowerCase().endsWith(".py") ? "python" : "bun";
    const problem = vetCallExample({
      runtime,
      module: item.module,
      exportName: item.exportName,
      argsJson: item.argsJson,
      outcome: item.outcome,
      valueJson: item.valueJson,
    });
    if (problem !== null) {
      problems.push(prefix + problem);
      continue;
    }
    const surveyed = (input.facts.files ?? []).some(
      (file) => file.path === item.module && hasWord((file.outline ?? []).join(" "), item.exportName),
    );
    const isPlanned = plannedFiles.some((file) => file.path === item.module);
    if (!surveyed && !isPlanned) {
      problems.push(`${prefix}${item.module} has no export ${item.exportName}`);
      continue;
    }
    const id = mintId();
    if (input.examplesEnabled) {
      const example: AcceptExample = {
        id,
        kind: "call",
        runtime,
        module: item.module,
        exportName: item.exportName,
        argsJson: item.argsJson,
        outcome: item.outcome,
        valueJson: item.valueJson,
        messageHas: item.messageHas,
      };
      examples.push(example);
    }
    addExampleCriterion(id, item.from, renderCall(item), itemHint);
  }

  let namedIndex = 0;
  for (const [index, item] of draft.namedTests.entries()) {
    const itemHint = hint("namedTests", index, item.from, item.file + item.name);
    if (itemHint === undefined) continue;
    const command = namedTestCommand({ file: item.file, name: item.name }, input.facts, namedIndex++);
    if ("problem" in command) {
      problems.push(`namedTests[${index}]: ${command.problem}`);
      continue;
    }
    const id = mintId();
    commands.push(command.command);
    criteria.push({
      id,
      text: `${item.from}: ${oneLine(item.file)} :: ${oneLine(item.name)}`,
      method: { kind: "named_test", commandId: command.command.id },
      source: "frame",
      origin: originFor(item.from),
    });
    keep(itemHint);
  }

  for (const [index, item] of draft.constraints.entries()) {
    const itemHint = hint("constraints", index, item.from, item.path);
    if (itemHint === undefined) continue;
    const prefix = `constraints[${index}]: `;
    if (item.kind === "unchanged") {
      const pathProblem = vetPath(item.path);
      if (pathProblem !== null) {
        problems.push(prefix + pathProblem);
        continue;
      }
      const sampled = input.startHash(item.path);
      if (sampled === null) {
        problems.push(`${prefix}${item.path} does not exist at start`);
        continue;
      }
      const id = mintId();
      criteria.push({
        id,
        text: `${item.from}: ${oneLine(item.path)} is unchanged`,
        method: { kind: "unchanged", path: item.path, sha256: sampled },
        source: "frame",
        origin: originFor(item.from),
      });
      keep(itemHint);
    } else {
      sizeHint = "minimal";
      keep(itemHint);
    }
  }

  for (const [index, item] of draft.judged.entries()) {
    const itemHint = hint("judged", index, item.from, item.question);
    if (itemHint === undefined) continue;
    const id = mintId();
    criteria.push({
      id,
      text: item.question,
      method: { kind: "judged_at_review" },
      source: "frame",
      origin: originFor(item.from),
    });
    keep(itemHint);
  }

  if (!input.detected.some((command) => DETECTED_SUITE_IDS.has(command.id)) && draft.suite !== "none") {
    const built = suiteCommand(draft.suite, input.facts, input.root);
    if ("problem" in built) {
      notes.push(built.problem);
    } else {
      commands.push(built.command);
      criteria.push({
        id: "C-suite",
        text: `\`${built.command.label}\` passes`,
        method: { kind: "command", commandId: built.command.id },
        source: "derived",
      });
    }
  }

  const extras = input.kind === "build" && TIER_BUDGET[input.tier].extras > 0 ? [...draft.extras] : [];
  return makeResult(entry, plannedFiles, extras);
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
