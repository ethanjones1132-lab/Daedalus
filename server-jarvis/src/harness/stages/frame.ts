/** S1 Frame: a validated model draft of acceptance examples and checks.
 *
 * The derived floor criteria and the detected commands are kept unchanged and
 * first. A drafted example or named test can only widen the contract; the app
 * mints every id and vets every model-supplied path and argument. Anything the
 * draft cannot observe is downgraded to `judged_at_review` instead of trusted.
 */

import { parseStrictSchemaValue } from "./schema-size";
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

function isRecord(value: unknown): value is Record<string, unknown> {
  return typeof value === "object" && value !== null && !Array.isArray(value);
}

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


// ---- Frame: flat arrays, app-minted ids, honest repair ----------------------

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


/** Parse a structured v2 reply; any shape violation yields `undefined`. */
export function parseFrameV2(raw: string, schema: object): FrameDraftV2 | undefined {
  let parsed: unknown;
  try {
    parsed = JSON.parse(raw);
  } catch {
    return undefined;
  }
  const result = parseStrictSchemaValue(parsed, schema);
  return result === undefined ? undefined : result as FrameDraftV2;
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

/** Downgrade criteria pinned to commands that cannot run here, and drop those commands.
 * Named tests are pinned to an app-built command just like plain commands, so a
 * denied or unavailable named test cannot stay falsely executable.
 */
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
    const method = criterion.method;
    if (method.kind !== "command" && method.kind !== "named_test") return criterion;
    const reason = blocked.get(method.commandId);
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
