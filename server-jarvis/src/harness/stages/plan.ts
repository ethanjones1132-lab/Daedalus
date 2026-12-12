/** S3 Plan: a validated model draft of small steps, plus tracking.
 *
 * Two generations live here until the front caller is rewritten (Task 10):
 * the legacy draft (intent/files/prediction/observation plus extras) still
 * backs `front.ts`, but its validated steps now carry the v2 shape with empty
 * `closes`/`redAtStart`. Plan v2 (below, added in Task 11) drafts steps that
 * close named criteria; the app tracks red at start to green at the current
 * content hash, so a change to the files makes earlier evidence stale.
 *
 * Steps persisted before v2 (prediction/observation, no closes) keep their
 * old tracking and rendering behaviour at the read boundaries below.
 */

import { isAbsolute } from "node:path";
import { StopCauseError, stopCauseFrom } from "../../orchestration/turn-budget";
import type { WorkLedger } from "../work-ledger";
import type { FrontAsk, FrontTraceRow } from "./front";
import { criterionStatus, filePresentUnder } from "./ledger";
import { parseStrictSchemaValue } from "./schema-size";
import { TIER_BUDGET } from "./tier";
import type { ContractCommand, Criterion, PlanStep, TaskKind } from "./types";

export interface PlanDraft {
  steps: Array<{ intent: string; files: string[]; prediction: string; observation: string }>;
  extras: string[];
}

export const PLAN_SCHEMA = {
  type: "object",
  additionalProperties: false,
  required: ["steps", "extras"],
  properties: {
    steps: {
      type: "array",
      minItems: 1,
      maxItems: 8,
      items: {
        type: "object",
        additionalProperties: false,
        required: ["intent", "files", "prediction", "observation"],
        properties: {
          intent: { type: "string", minLength: 1, maxLength: 160 },
          files: {
            type: "array",
            minItems: 0,
            maxItems: 4,
            items: { type: "string", minLength: 1, maxLength: 120 },
          },
          prediction: { type: "string", minLength: 1, maxLength: 200 },
          observation: { type: "string", minLength: 1, maxLength: 120 },
        },
      },
    },
    extras: {
      type: "array",
      minItems: 0,
      maxItems: 5,
      items: { type: "string", minLength: 1, maxLength: 120 },
    },
  },
} as const;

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

function singleLine(value: unknown): string {
  return typeof value === "string" ? value.replace(/\s+/g, " ").trim() : "";
}

/** Parse a structured Plan reply; any shape violation yields `undefined`. */
export function parsePlan(raw: string): PlanDraft | undefined {
  let parsed: unknown;
  try {
    parsed = JSON.parse(raw);
  } catch {
    return undefined;
  }
  if (!isRecord(parsed) || !hasExactlyKeys(parsed, ["steps", "extras"])) return undefined;

  const rawSteps = parsed["steps"];
  if (!Array.isArray(rawSteps) || rawSteps.length < 1 || rawSteps.length > 8) return undefined;
  const steps: PlanDraft["steps"] = [];
  for (const item of rawSteps) {
    if (!isRecord(item) || !hasExactlyKeys(item, ["intent", "files", "prediction", "observation"])) {
      return undefined;
    }
    const intent = item["intent"];
    const files = item["files"];
    const prediction = item["prediction"];
    const observation = item["observation"];
    if (!isBoundedString(intent, 1, 160)) return undefined;
    if (!isBoundedString(prediction, 1, 200)) return undefined;
    if (!isBoundedString(observation, 1, 120)) return undefined;
    if (!Array.isArray(files) || files.length > 4) return undefined;
    if (!files.every((file) => isBoundedString(file, 1, 120))) return undefined;
    steps.push({ intent, files: [...files], prediction, observation });
  }

  const rawExtras = parsed["extras"];
  if (!Array.isArray(rawExtras) || rawExtras.length > 5) return undefined;
  if (!rawExtras.every((extra) => isBoundedString(extra, 1, 120))) return undefined;

  return { steps, extras: [...rawExtras] };
}

// Strictly under the 4,000-character cap for the Plan user text.
const MAX_PLAN_USER_CHARS = 3_999;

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

/** Build the Plan turn. The user text is capped under 4,000 characters. */
export function buildPlanPrompt(input: {
  request: string;
  kind: TaskKind;
  criteria: Criterion[];
  commands: ContractCommand[];
  facts: string;
  quality: string;
  statuses?: string;
  reason?: string;
  repair?: string;
}): { system: string; user: string } {
  const system = [
    "You plan small coding steps for a task. Reply with the structured plan only.",
    "Each step has an intent, the files it touches, a prediction and an observation.",
    "Observation grammar: command:<id>, browser_probe, file:<path>, or review. Use exactly one observation form per step.",
    "Each step is small enough to finish and check inside one 15-minute segment.",
    "Put the riskiest unknown first.",
    "Step 1 must be runnable on its own.",
    "Plan craft into the steps; list feature extras in extras, for after the required criteria pass.",
    "Quality guidance comes after this system text in the user message when present: it is the existing plan page and task page, and it is empty when qualityCore is off.",
  ].join("\n");

  let requestText = input.request;
  let factsText = input.facts;
  let qualityText = input.quality;

  const statusesText = input.statuses !== undefined ? singleLine(input.statuses) : undefined;
  const reasonText = input.reason !== undefined ? singleLine(input.reason) : undefined;
  const repairText = input.repair !== undefined ? singleLine(input.repair) : undefined;

  const criteriaLines = input.criteria.map(
    (criterion) => `- ${criterion.id} · ${methodLabel(criterion)} · ${singleLine(criterion.text)}`,
  );
  const commandsLines = input.commands.map(
    (command) => `- ${command.id}: ${singleLine(command.argv.join(" "))}`,
  );
  let criteriaCount = criteriaLines.length;
  let commandsCount = commandsLines.length;

  const render = (includeSuffix = true): string => {
    const lines: string[] = [
      `Request: ${requestText}`,
      `Kind: ${input.kind}`,
      "",
      "Criteria:",
    ];
    if (criteriaLines.length === 0) {
      lines.push("- none");
    } else {
      for (let index = 0; index < criteriaCount; index += 1) {
        lines.push(criteriaLines[index]!);
      }
      if (criteriaCount < criteriaLines.length) lines.push("- …");
    }
    lines.push("", "Commands:");
    if (commandsLines.length === 0) {
      lines.push("- none");
    } else {
      for (let index = 0; index < commandsCount; index += 1) {
        lines.push(commandsLines[index]!);
      }
      if (commandsCount < commandsLines.length) lines.push("- …");
    }
    lines.push("", "Facts:");
    lines.push(factsText.trim() ? factsText : "- none");
    if (qualityText.trim()) {
      lines.push("", "Quality:", qualityText);
    }
    if (includeSuffix) {
      if (statusesText !== undefined) {
        lines.push("", "Current step statuses:", statusesText);
      }
      if (reasonText !== undefined) {
        lines.push("", `Replan reason: ${reasonText}`);
      }
      if (repairText !== undefined) {
        lines.push("", `Fix this: ${repairText}`);
      }
    }
    return lines.join("\n");
  };

  let user = render();
  while (user.length > MAX_PLAN_USER_CHARS && factsText.length > 0) {
    factsText = factsText.slice(0, Math.floor(factsText.length / 2));
    if (!factsText.trim()) factsText = "";
    user = render();
    if (factsText.length === 0) break;
  }
  while (user.length > MAX_PLAN_USER_CHARS && qualityText.length > 0) {
    qualityText = qualityText.slice(0, Math.floor(qualityText.length / 2));
    user = render();
    if (qualityText.length === 0) break;
  }
  while (user.length > MAX_PLAN_USER_CHARS && criteriaCount > 0) {
    criteriaCount -= 1;
    user = render();
  }
  while (user.length > MAX_PLAN_USER_CHARS && commandsCount > 0) {
    commandsCount -= 1;
    user = render();
  }
  while (user.length > MAX_PLAN_USER_CHARS && requestText.length > 0) {
    requestText = requestText.slice(0, Math.floor(requestText.length / 2));
    user = render();
    if (requestText.length === 0) break;
  }
  if (user.length > MAX_PLAN_USER_CHARS) {
    let suffix = "";
    if (statusesText !== undefined) suffix += `\n\nCurrent step statuses:\n${statusesText}`;
    if (reasonText !== undefined) suffix += `\n\nReplan reason: ${reasonText}`;
    if (repairText !== undefined) suffix += `\n\nFix this: ${repairText}`;
    if (suffix) {
      const room = Math.max(0, MAX_PLAN_USER_CHARS - suffix.length);
      user = (render(false).slice(0, room) + suffix).slice(0, MAX_PLAN_USER_CHARS);
    } else {
      user = user.slice(0, MAX_PLAN_USER_CHARS);
    }
  }

  return { system, user };
}

export type PlanValidation =
  | { ok: true; steps: PlanStep[]; extras: string[] }
  | { ok: false; problems: string[] };

function isAbsolutePath(path: string): boolean {
  return isAbsolute(path) || /^[a-zA-Z]:/.test(path) || path.startsWith("/") || path.startsWith("\\");
}

function isBadFilePath(path: string): boolean {
  if (!path) return true;
  if (isAbsolutePath(path)) return true;
  return path.split(/[\\/]+/).includes("..");
}

type ObservationKind =
  | { kind: "command"; commandId: string }
  | { kind: "browser_probe" }
  | { kind: "file"; path: string }
  | { kind: "review" }
  | { kind: "invalid" };

function classifyObservation(observation: string): ObservationKind {
  if (observation === "review") return { kind: "review" };
  if (observation === "browser_probe") return { kind: "browser_probe" };
  if (observation.startsWith("command:")) {
    return { kind: "command", commandId: observation.slice("command:".length).trim() };
  }
  if (observation.startsWith("file:")) {
    return { kind: "file", path: observation.slice("file:".length).trim() };
  }
  return { kind: "invalid" };
}

function normalizedObservation(observation: string): string {
  const parsed = classifyObservation(observation);
  switch (parsed.kind) {
    case "command":
      return `command:${parsed.commandId}`;
    case "file":
      return `file:${parsed.path}`;
    case "browser_probe":
      return "browser_probe";
    case "review":
      return "review";
    default:
      return observation;
  }
}

/** Validate a Plan draft. Valid output numbers steps S1… and trims whitespace. Never throws. */
export function validatePlan(
  draft: unknown,
  ctx: { criteria: Criterion[]; commands: ContractCommand[]; browserCriterion: boolean },
): PlanValidation {
  if (draft === undefined) {
    return { ok: false, problems: ["no plan draft was provided"] };
  }
  if (!isRecord(draft)) {
    return { ok: false, problems: ["plan draft is not an object"] };
  }
  const rawSteps = draft["steps"];
  if (!Array.isArray(rawSteps)) {
    return { ok: false, problems: ["plan steps are not an array"] };
  }
  if (rawSteps.length === 0) {
    return { ok: false, problems: ["plan has no steps"] };
  }

  const problems: string[] = [];
  const commands = Array.isArray(ctx?.commands) ? ctx.commands : [];
  const commandIds = new Set(
    commands.map((command) => command?.id).filter((id): id is string => typeof id === "string"),
  );
  const browserCriterion = ctx?.browserCriterion === true;

  rawSteps.forEach((rawStep, index) => {
    const label = `S${index + 1}`;
    if (!isRecord(rawStep)) {
      problems.push(`${label}: step is not an object`);
      return;
    }
    const intentRaw = rawStep["intent"];
    const predictionRaw = rawStep["prediction"];
    const observationRaw = rawStep["observation"];
    const intent = typeof intentRaw === "string" ? intentRaw.trim() : "";
    const prediction = typeof predictionRaw === "string" ? predictionRaw.trim() : "";
    const observation = typeof observationRaw === "string" ? observationRaw.trim() : "";

    if (!intent) problems.push(`${label}: missing intent`);
    if (!prediction) problems.push(`${label}: missing prediction`);

    const filesRaw = rawStep["files"];
    if (!Array.isArray(filesRaw)) {
      problems.push(`${label}: files is not an array`);
    } else if (filesRaw.some((file) => typeof file !== "string")) {
      problems.push(`${label}: files must contain only strings`);
    }

    if (!observation) {
      problems.push(`${label}: missing observation`);
      return;
    }

    const parsed = classifyObservation(observation);
    const step1Note = index === 0 ? "; step 1 must be executable" : "";
    switch (parsed.kind) {
      case "review":
        if (index === 0) {
          problems.push(`${label}: step 1 must be executable; a review observation is not executable`);
        }
        break;
      case "browser_probe":
        if (!browserCriterion) {
          problems.push(`${label}: browser_probe needs a browser criterion${step1Note}`);
        }
        break;
      case "command":
        if (!commandIds.has(parsed.commandId)) {
          problems.push(`${label}: command:${parsed.commandId} is not in the contract${step1Note}`);
        }
        break;
      case "file":
        if (isBadFilePath(parsed.path)) {
          problems.push(`${label}: file path "${parsed.path}" is empty, absolute, or contains ..${step1Note}`);
        }
        break;
      default:
        problems.push(
          `${label}: observation "${observation}" is outside the grammar (command:<id>, browser_probe, file:<path>, review)${step1Note}`,
        );
        break;
    }
  });

  const extrasRaw = draft["extras"];
  if (!Array.isArray(extrasRaw)) {
    problems.push("extras is not an array");
  } else if (extrasRaw.some((extra) => typeof extra !== "string")) {
    problems.push("extras must contain only strings");
  }

  if (problems.length > 0) return { ok: false, problems };

  // Legacy validation, genuinely working until Task 10 rewrites the front
  // caller: steps carry the typed v2 shape (empty closes/redAtStart) plus
  // their internal legacy prediction/observation values at runtime, so the
  // old card and step tracking keep working on them.
  const steps: Array<PlanStep & { prediction: string; observation: string }> = rawSteps.map((rawStep, index) => {
    const stepRecord = rawStep as Record<string, unknown>;
    const intentRaw = stepRecord["intent"];
    const predictionRaw = stepRecord["prediction"];
    const observationRaw = stepRecord["observation"];
    const filesRaw = stepRecord["files"];
    const files = Array.isArray(filesRaw)
      ? filesRaw.filter((file): file is string => typeof file === "string")
        .map((file) => file.trim())
        .filter((file) => file.length > 0)
      : [];
    return {
      id: `S${index + 1}`,
      intent: typeof intentRaw === "string" ? intentRaw.trim() : "",
      files,
      prediction: typeof predictionRaw === "string" ? predictionRaw.trim() : "",
      observation: normalizedObservation(typeof observationRaw === "string" ? observationRaw.trim() : ""),
      closes: [] as string[],
      redAtStart: [] as string[],
    };
  });
  const extras = Array.isArray(extrasRaw)
    ? extrasRaw.filter((extra): extra is string => typeof extra === "string")
      .map((extra) => extra.trim())
      .filter((extra) => extra.length > 0)
    : [];

  return { ok: true, steps, extras };
}

/** Criteria a plan step can close by turning them green at the current hash. */
const EXECUTABLE_CLOSABLE: ReadonlySet<string> = new Set(["example", "named_test", "command", "browser_probe"]);

/**
 * A step as persisted on a ledger, read defensively. V2 steps carry
 * `closes`/`redAtStart`; steps persisted before v2 carry a legacy
 * `prediction`/`observation` pair instead and are tracked the old way.
 */
interface PersistedPlanStep {
  id: string;
  intent: string;
  files: string[];
  closes: string[];
  redAtStart: string[];
  prediction: string;
  observation: string;
}

function stringList(value: unknown): string[] {
  return Array.isArray(value)
    ? value.filter((entry): entry is string => typeof entry === "string")
    : [];
}

function toPersistedStep(step: unknown): PersistedPlanStep {
  const record = isRecord(step) ? step : {};
  return {
    id: typeof record["id"] === "string" ? record["id"] : "",
    intent: typeof record["intent"] === "string" ? record["intent"] : "",
    files: stringList(record["files"]),
    closes: stringList(record["closes"]),
    redAtStart: stringList(record["redAtStart"]),
    prediction: typeof record["prediction"] === "string" ? record["prediction"] : "",
    observation: typeof record["observation"] === "string" ? record["observation"] : "",
  };
}

function toPlanStep(step: PersistedPlanStep): PlanStep {
  return {
    id: step.id,
    intent: step.intent,
    files: [...step.files],
    closes: [...step.closes],
    redAtStart: [...step.redAtStart],
  };
}

function persistedStepDone(ledger: WorkLedger, step: PersistedPlanStep, currentHash: string): boolean {
  if (step.closes.length > 0) {
    const byId = new Map<string, Criterion>();
    for (const criterion of ledger?.criteria ?? []) {
      if (criterion && typeof criterion.id === "string") byId.set(criterion.id, criterion);
    }
    const closable = step.closes
      .map((id) => byId.get(id))
      .filter((criterion): criterion is Criterion => criterion !== undefined && EXECUTABLE_CLOSABLE.has(criterion.method.kind));
    // A step whose closes are all judged (or unknown) is never done.
    if (closable.length === 0) return false;
    return closable.every((criterion) => criterionStatus(ledger, criterion, currentHash).status === "passed");
  }

  // Legacy persisted steps: the old observation grammar at the current hash.
  const observation = step.observation.trim();
  const rawRecords: unknown = ledger?.records;
  const records = Array.isArray(rawRecords)
    ? rawRecords.filter((candidate) => candidate !== null && typeof candidate === "object")
    : [];

  if (observation.startsWith("command:")) {
    const commandId = observation.slice("command:".length).trim();
    if (!commandId) return false;
    const newest = [...records].reverse().find(
      (candidate) => candidate.checkId === commandId && candidate.contentHash === currentHash,
    );
    return newest ? newest.outcome === "pass" : false;
  }

  if (observation === "browser_probe") {
    const newest = [...records].reverse().find(
      (candidate) => candidate.kind === "browser" && candidate.contentHash === currentHash,
    );
    return newest ? newest.outcome === "pass" : false;
  }

  if (observation.startsWith("file:")) {
    const path = observation.slice("file:".length).trim();
    const workspaceRaw: unknown = ledger?.workspace;
    const workspace = typeof workspaceRaw === "string" ? workspaceRaw : "";
    return path ? filePresentUnder(workspace, path) : false;
  }

  return false;
}

/**
 * Whether a step is done at the current content hash. V2 steps (non-empty
 * `closes`) need every executable-closable id they close passed at that
 * hash; legacy persisted steps fall back to their observation.
 */
export function stepDone(ledger: WorkLedger, step: PlanStep, currentHash: string): boolean {
  return persistedStepDone(ledger, toPersistedStep(step), currentHash);
}

function persistedSteps(ledger: WorkLedger): PersistedPlanStep[] {
  const rawSteps: unknown = ledger?.steps;
  if (!Array.isArray(rawSteps)) return [];
  const steps: PersistedPlanStep[] = [];
  for (const entry of rawSteps) {
    if (!isRecord(entry)) continue;
    steps.push(toPersistedStep(entry));
  }
  return steps;
}

/** The first step that is not a legacy `review` step and not done, or `null`. */
export function currentStep(
  ledger: WorkLedger,
  currentHash: string,
): { step: PlanStep; index: number } | null {
  const steps = persistedSteps(ledger);
  for (let index = 0; index < steps.length; index += 1) {
    const candidate = steps[index]!;
    if (candidate.closes.length === 0 && candidate.observation.trim() === "review") continue;
    if (persistedStepDone(ledger, candidate, currentHash)) continue;
    return { step: toPlanStep(candidate), index };
  }
  return null;
}

function cutTo80(value: string): string {
  return value.length <= 80 ? value : value.slice(0, 80);
}

function boundedText(lines: string[], maxChars: number): string {
  const limit = typeof maxChars === "number" && Number.isFinite(maxChars) ? Math.max(0, maxChars) : 900;
  const rendered = lines.join("\n");
  return rendered.length > limit ? rendered.slice(0, limit) : rendered;
}

/** The v2 plan card (tiered ledgers): current step, what it turns green, done/next. No extras. */
function renderPlanCardV2(ledger: WorkLedger, steps: PersistedPlanStep[], currentHash: string, maxChars: number): string {
  const byId = new Map<string, Criterion>();
  for (const criterion of ledger.criteria ?? []) {
    if (criterion && typeof criterion.id === "string") byId.set(criterion.id, criterion);
  }
  const doneFlags = steps.map((candidate) => persistedStepDone(ledger, candidate, currentHash));
  const doneSteps = steps.filter((_, index) => doneFlags[index]);
  const currentIndex = doneFlags.findIndex((done) => !done);
  const current = currentIndex >= 0 ? steps[currentIndex]! : null;

  const lines: string[] = [];
  if (current) {
    lines.push(`Plan (tracked by the app): step ${currentIndex + 1} of ${steps.length}.`);
    const filesText = current.files.length > 0 ? current.files.join(", ") : "none";
    lines.push(`${current.id} · ${singleLine(current.intent)} · files: ${filesText}`);
    const stillRed = current.closes.filter((id) => {
      const criterion = byId.get(id);
      return criterion !== undefined && criterionStatus(ledger, criterion, currentHash).status !== "passed";
    });
    lines.push(
      stillRed.length > 0
        ? `  Turns green: ${current.closes.join(", ")} (still red: ${stillRed.join(", ")})`
        : `  Turns green: ${current.closes.join(", ") || "none"}`,
    );
  } else {
    lines.push("Plan (tracked by the app): all steps done.");
  }

  const summary: string[] = [];
  if (doneSteps.length > 0) summary.push(`Done: ${doneSteps.map((candidate) => candidate.id).join(", ")}.`);
  if (current) summary.push(`Next: ${current.id} ${cutTo80(singleLine(current.intent))}.`);
  if (summary.length > 0) lines.push(summary.join(" "));

  return boundedText(lines, maxChars);
}

/**
 * Render the tracked plan for a worker brief; `""` when the ledger has no steps.
 * Tiered ledgers (the new front stages) get the v2 card with no extras line;
 * other ledgers keep the legacy card, extras included, unchanged.
 */
export function renderPlanCard(ledger: WorkLedger, currentHash: string, maxChars = 900): string {
  const steps = persistedSteps(ledger);
  if (steps.length === 0) return "";
  if (ledger?.tier !== undefined) return renderPlanCardV2(ledger, steps, currentHash, maxChars);

  const isLegacyReview = (candidate: PersistedPlanStep): boolean =>
    candidate.closes.length === 0 && candidate.observation.trim() === "review";
  const doneSteps = steps.filter(
    (candidate) => !isLegacyReview(candidate) && persistedStepDone(ledger, candidate, currentHash),
  );
  const reviewSteps = steps.filter((candidate) => isLegacyReview(candidate));
  const current = currentStep(ledger, currentHash);

  const lines: string[] = [];
  if (current) {
    const { step: currentStepValue, index } = current;
    const persisted = steps[index]!;
    lines.push(`Plan (tracked by the app): step ${index + 1} of ${steps.length} is current.`);
    const filesText = currentStepValue.files.length > 0 ? currentStepValue.files.join(", ") : "none";
    lines.push(`${currentStepValue.id} · ${singleLine(currentStepValue.intent)} · files: ${filesText}`);
    lines.push(`  Expect: ${singleLine(persisted.prediction)}`);
    lines.push(`  Observe: ${persisted.observation}`);
    if (doneSteps.length > 0) {
      const nextSteps = steps.filter(
        (candidate, candidateIndex) =>
          candidateIndex >= index
          && !isLegacyReview(candidate)
          && !persistedStepDone(ledger, candidate, currentHash),
      );
      const doneText = doneSteps.map((candidate) => candidate.id).join(", ");
      const nextText = nextSteps
        .map((candidate) => `${candidate.id} ${cutTo80(singleLine(candidate.intent))}`)
        .join("; ");
      lines.push(nextText ? `Done: ${doneText}. Next: ${nextText}` : `Done: ${doneText}.`);
    }
  } else {
    lines.push(
      "Plan (tracked by the app): All observable steps are done; choose review when every criterion has a passing run.",
    );
    if (doneSteps.length > 0) {
      lines.push(`Done: ${doneSteps.map((candidate) => candidate.id).join(", ")}.`);
    }
  }

  if (reviewSteps.length > 0) {
    const judgedText = reviewSteps
      .map((candidate) => `${candidate.id} ${cutTo80(singleLine(candidate.intent))}`)
      .join("; ");
    lines.push(`Judged at review: ${judgedText}`);
  }

  const rawExtras: unknown = ledger?.extras;
  const extras = Array.isArray(rawExtras)
    ? rawExtras
      .filter((extra): extra is string => typeof extra === "string")
      .map((extra) => singleLine(extra))
      .filter((extra) => extra.length > 0)
    : [];
  if (extras.length > 0) {
    lines.push(`Extras, after the required criteria pass: ${extras.join("; ")}`);
  }

  return boundedText(lines, maxChars);
}

// ---- Plan v2: steps close criteria, the app tracks red to green --------------
//
// Added alongside the legacy path above: the current front-stage caller still
// uses the legacy prompt/schema/validator until Task 10 rewrites it. Step
// ids, `closes` membership and `redAtStart` are app-owned; the model only
// drafts intent, files and the ids each step closes.

export interface PlanDraftV2 {
  steps: Array<{ intent: string; files: string[]; closes: string[] }>;
}

/** The strict reply shape for Plan v2 at the given tier. No extras. */
export function planSchema(tier: "M" | "L"): object {
  return {
    type: "object",
    additionalProperties: false,
    required: ["steps"],
    properties: {
      steps: {
        type: "array",
        minItems: 1,
        maxItems: TIER_BUDGET[tier].planSteps,
        items: {
          type: "object",
          additionalProperties: false,
          required: ["intent", "files", "closes"],
          properties: {
            intent: { type: "string", minLength: 1, maxLength: 160 },
            files: {
              type: "array",
              minItems: 0,
              maxItems: 3,
              items: { type: "string", minLength: 1, maxLength: 80 },
            },
            closes: {
              type: "array",
              minItems: 0,
              maxItems: 6,
              items: { type: "string", minLength: 1, maxLength: 8 },
            },
          },
        },
      },
    },
  };
}


/** Parse a structured Plan v2 reply; any shape violation yields `undefined`. */
export function parsePlanV2(raw: string, schema: object): PlanDraftV2 | undefined {
  let parsed: unknown;
  try {
    parsed = JSON.parse(raw);
  } catch {
    return undefined;
  }
  const result = parseStrictSchemaValue(parsed, schema);
  return result === undefined ? undefined : result as PlanDraftV2;
}

// At most 5,000 characters for the Plan v2 user text.
const MAX_PLAN_V2_USER_CHARS = 5_000;
const TRUNCATION_PROBLEM =
  "Your reply was cut off at the token limit. Use fewer steps and one short sentence per text field.";
const INSTALL_INTENT = /\b(install|npm i|pip|rustup|curl|wget|download|set up the toolchain)\b/i;

function criterionStatusLabel(criterion: Criterion, greenAtStart: readonly string[]): "red" | "green" | "judged" {
  if (greenAtStart.includes(criterion.id)) return "green";
  if (criterion.method.kind === "judged_at_review") return "judged";
  return "red";
}

/** Build the Plan v2 turn. The user text stays within 5,000 characters. */
export function buildPlanPromptV2(input: {
  request: string;
  kind: TaskKind;
  criteria: Criterion[];
  greenAtStart: string[];
  digest: string;
  statuses?: string;
  reason?: string;
  repair?: string[];
}): { system: string; user: string } {
  const system = [
    "You plan small coding steps for a task. Reply with the structured plan only.",
    "Order the work so each step turns listed red items green; put the riskiest unknown first.",
    "Step 1 must turn at least one red item green.",
    "Never install or set up tools: no install, download or toolchain setup steps.",
    "Each step lists the criterion ids it closes in `closes`, using only the listed ids.",
    "Only executable methods (example, named_test, command, browser_probe) can appear in `closes`; judged items cannot be closed by a step.",
    "Each step is small enough to finish and check inside one 15-minute segment.",
  ].join("\n");

  const greenAtStart = Array.isArray(input.greenAtStart) ? input.greenAtStart : [];
  const criteria = Array.isArray(input.criteria) ? input.criteria : [];
  const criterionHeads = criteria.map(
    (criterion) => `- ${criterion.id} · ${criterion.method.kind} · ${criterionStatusLabel(criterion, greenAtStart)} ·`,
  );
  const criterionTexts = criteria.map((criterion) => singleLine(criterion.text));
  const statusesText = input.statuses !== undefined ? singleLine(input.statuses) : undefined;
  const reasonText = input.reason !== undefined ? singleLine(input.reason) : undefined;
  const repair = Array.isArray(input.repair) ? input.repair.map((problem) => singleLine(problem)).filter(Boolean) : [];

  const repairBlock = (): string =>
    repair.length > 0
      ? ["", "Fix these problems:", ...repair.map((problem, index) => `${index + 1}. ${problem}`)].join("\n")
      : "";
  const suffixBlock = (): string => {
    const blocks: string[] = [];
    if (statusesText !== undefined) blocks.push(`Current step statuses: ${statusesText}`);
    if (reasonText !== undefined) blocks.push(`Replan reason: ${reasonText}`);
    const repairText = repairBlock();
    if (repairText) blocks.push(repairText.slice(1));
    return blocks.length > 0 ? `\n\n${blocks.join("\n\n")}` : "";
  };
  // Reserve room for statuses/reason/repair first: every shrink below is
  // measured against the full text including this suffix.
  const suffix = suffixBlock();

  let requestText = singleLine(input.request);
  let digestText = typeof input.digest === "string" ? input.digest : "";
  let descCap = Number.POSITIVE_INFINITY;

  const renderBase = (): string => {
    const lines: string[] = [
      `Request: ${requestText}`,
      `Kind: ${input.kind}`,
      "",
      "Criteria:",
    ];
    if (criteria.length === 0) {
      lines.push("- none");
    } else {
      // Every criterion row stays: id, method and status are never dropped,
      // only descriptions shrink (validation still requires all red ids).
      for (let index = 0; index < criteria.length; index += 1) {
        const text = criterionTexts[index]!;
        const shown = Number.isFinite(descCap)
          ? text.slice(0, descCap) + (text.length > descCap && descCap > 0 ? "…" : "")
          : text;
        lines.push(`${criterionHeads[index]!} ${shown}`);
      }
    }
    lines.push("", "Digest:", digestText.trim() ? digestText : "- none");
    return lines.join("\n");
  };
  const render = (): string => renderBase() + suffix;

  let user = render();
  while (user.length > MAX_PLAN_V2_USER_CHARS && digestText.length > 0) {
    const excess = user.length - MAX_PLAN_V2_USER_CHARS;
    digestText = digestText.slice(0, Math.max(0, digestText.length - excess - 1));
    user = render();
  }
  while (user.length > MAX_PLAN_V2_USER_CHARS && requestText.length > 0) {
    const excess = user.length - MAX_PLAN_V2_USER_CHARS;
    requestText = requestText.slice(0, Math.max(0, requestText.length - excess - 1));
    user = render();
  }
  while (user.length > MAX_PLAN_V2_USER_CHARS && descCap > 0) {
    descCap = Number.isFinite(descCap) ? Math.floor(descCap / 2) : 120;
    user = render();
  }
  if (user.length > MAX_PLAN_V2_USER_CHARS) {
    // The ids alone exceed the cap (not reachable for legal criterion
    // counts): keep the suffix, repair at its end, within the cap.
    user = suffix.length < MAX_PLAN_V2_USER_CHARS
      ? renderBase().slice(0, MAX_PLAN_V2_USER_CHARS - suffix.length) + suffix
      : suffix.slice(suffix.length - MAX_PLAN_V2_USER_CHARS);
  }

  return { system, user };
}

export type PlanValidationV2 =
  | { ok: true; steps: PlanStep[]; notes: string[] }
  | { ok: false; problems: string[] };

/**
 * Validate a Plan v2 draft against the executable criteria at the starting
 * hash. Unknown ids are problems; install steps and steps closing nothing
 * red and executable are removed with notes; survivors renumber S1… with
 * app-computed `redAtStart`. Never throws.
 */
export function validatePlanV2(
  draft: unknown,
  ctx: { criteria: Criterion[]; greenAtStart: string[]; truncated?: boolean },
): PlanValidationV2 {
  if (ctx?.truncated === true) {
    return { ok: false, problems: [TRUNCATION_PROBLEM] };
  }
  if (draft === undefined) {
    return { ok: false, problems: ["no plan draft was provided"] };
  }
  if (!isRecord(draft)) {
    return { ok: false, problems: ["plan draft is not an object"] };
  }
  const rawSteps = draft["steps"];
  if (!Array.isArray(rawSteps)) {
    return { ok: false, problems: ["plan steps are not an array"] };
  }
  if (rawSteps.length === 0) {
    return { ok: false, problems: ["no step turns a red item green"] };
  }

  const criteria = Array.isArray(ctx?.criteria) ? ctx.criteria : [];
  const greenAtStart = new Set(Array.isArray(ctx?.greenAtStart) ? ctx.greenAtStart : []);
  const byId = new Map<string, Criterion>();
  for (const criterion of criteria) {
    if (criterion && typeof criterion.id === "string") byId.set(criterion.id, criterion);
  }
  const isRedExecutable = (id: string): boolean => {
    const criterion = byId.get(id);
    return criterion !== undefined && EXECUTABLE_CLOSABLE.has(criterion.method.kind) && !greenAtStart.has(id);
  };

  const problems: string[] = [];
  const notes: string[] = [];
  const survivors: Array<{ intent: string; files: string[]; closes: string[] }> = [];

  rawSteps.forEach((rawStep, index) => {
    const label = `S${index + 1}`;
    if (!isRecord(rawStep)) {
      problems.push(`${label}: step is not an object`);
      return;
    }
    const intentRaw = rawStep["intent"];
    const intent = typeof intentRaw === "string" ? intentRaw.trim() : "";
    if (!intent) problems.push(`${label}: missing intent`);
    else if (intent.length > 160) problems.push(`${label}: intent is too long`);

    const filesRaw = rawStep["files"];
    let files: string[] = [];
    if (!Array.isArray(filesRaw)) {
      problems.push(`${label}: files is not an array`);
    } else if (filesRaw.some((file) => typeof file !== "string")) {
      problems.push(`${label}: files must contain only strings`);
    } else if (filesRaw.length > 3) {
      problems.push(`${label}: too many files`);
    } else if (filesRaw.some((file) => !file.trim() || file.trim().length > 80)) {
      problems.push(`${label}: files must be 1 to 80 characters`);
    } else {
      files = filesRaw.map((file) => file.trim());
    }

    const closesRaw = rawStep["closes"];
    let closes: string[] = [];
    if (!Array.isArray(closesRaw)) {
      problems.push(`${label}: closes is not an array`);
    } else if (closesRaw.some((id) => typeof id !== "string")) {
      problems.push(`${label}: closes must contain only strings`);
    } else if (closesRaw.length > 6) {
      problems.push(`${label}: too many closes`);
    } else {
      const seen = new Set<string>();
      for (const rawId of closesRaw) {
        const id = rawId.trim();
        if (!id || id.length > 8) {
          problems.push(`${label}: closes ids must be 1 to 8 characters`);
          continue;
        }
        if (!byId.has(id)) problems.push(`${label}: ${id} is not a criterion`);
        if (!seen.has(id)) {
          seen.add(id);
          closes.push(id);
        }
      }
    }

    if (intent && INSTALL_INTENT.test(intent)) {
      notes.push(`${label}: install or toolchain setup removed`);
      return;
    }
    if (!closes.some(isRedExecutable)) {
      notes.push(`${label}: everything it closes already passes or cannot be run`);
      return;
    }
    survivors.push({ intent, files, closes });
  });

  if (survivors.length === 0) {
    problems.push("no step turns a red item green");
  } else {
    const covered = new Set<string>();
    for (const survivor of survivors) {
      for (const id of survivor.closes) covered.add(id);
    }
    const unclosed = criteria
      .filter((criterion) => isRedExecutable(criterion.id))
      .map((criterion) => criterion.id)
      .filter((id) => !covered.has(id));
    if (unclosed.length > 0) {
      problems.push(`not closed by any step: ${unclosed.join(", ")}`);
    }
  }
  if (problems.length > 0) return { ok: false, problems };

  const steps: PlanStep[] = survivors.map((survivor, index) => ({
    id: `S${index + 1}`,
    intent: survivor.intent,
    files: survivor.files,
    closes: survivor.closes,
    redAtStart: survivor.closes.filter((id) => !greenAtStart.has(id)),
  }));
  return { ok: true, steps, notes };
}

/** One-line plan state for check results; `""` when the ledger has no steps. */
export function renderStepLine(ledger: WorkLedger, currentHash: string): string {
  const steps = persistedSteps(ledger);
  if (steps.length === 0) return "";
  const doneFlags = steps.map((candidate) => persistedStepDone(ledger, candidate, currentHash));
  if (doneFlags.every(Boolean)) return "Plan: all steps done.";

  const byId = new Map<string, Criterion>();
  for (const criterion of ledger.criteria ?? []) {
    if (criterion && typeof criterion.id === "string") byId.set(criterion.id, criterion);
  }
  const isPassed = (id: string): boolean => {
    const criterion = byId.get(id);
    return criterion !== undefined && criterionStatus(ledger, criterion, currentHash).status === "passed";
  };

  const currentIndex = doneFlags.findIndex((done) => !done);
  const current = steps[currentIndex]!;
  let lastDone: PersistedPlanStep | undefined;
  for (let index = steps.length - 1; index >= 0; index -= 1) {
    if (doneFlags[index]) {
      lastDone = steps[index];
      break;
    }
  }

  const head = lastDone
    ? `Plan: ${lastDone.id} done${lastDone.closes.some(isPassed) ? ` (${lastDone.closes.filter(isPassed).join(", ")} green)` : ""}.`
    : "Plan:";
  const closesText = current.closes.length > 0 ? ` · closes ${current.closes.join(", ")}` : "";
  return `${head} Next: ${current.id} · ${cutTo80(singleLine(current.intent))}${closesText}.`;
}

interface PlanV2UsageAcc {
  promptTokens?: number;
  completionTokens?: number;
  durationMs: number;
}

function planV2ErrorMessage(error: unknown): string {
  return error instanceof Error ? error.message : String(error);
}

/** Abort and stop-cause errors count only on the session's own cancellation. */
function planV2IsAbortError(error: unknown): boolean {
  if (error instanceof StopCauseError) return true;
  if (stopCauseFrom(error) !== undefined) return true;
  const seen = new Set<object>();
  let current: unknown = error;
  while (current !== null && typeof current === "object" && !seen.has(current)) {
    seen.add(current);
    const name = (current as { name?: unknown }).name;
    if (name === "AbortError" || name === "StopCauseError") return true;
    current = (current as { cause?: unknown }).cause;
  }
  return false;
}

function planV2TraceRow(outcome: {
  steps: PlanStep[];
  accepted: boolean;
  problems: string[];
  usage: PlanV2UsageAcc;
}): FrontTraceRow {
  const usage: NonNullable<FrontTraceRow["usage"]> = { durationMs: outcome.usage.durationMs };
  if (typeof outcome.usage.promptTokens === "number") usage.promptTokens = outcome.usage.promptTokens;
  if (typeof outcome.usage.completionTokens === "number") usage.completionTokens = outcome.usage.completionTokens;
  return {
    stage: "plan",
    refs: outcome.steps.map((step) => step.id),
    output: {
      steps: outcome.steps,
      accepted: outcome.accepted,
      problems: outcome.problems,
    },
    usage,
  };
}

/**
 * Run Plan v2: one structured turn plus one repair carrying the problems
 * (a truncated reply is a truncation problem, whatever its prefix parses
 * to). `steps: []` after two failures, or one thrown ask. Abort errors
 * rethrow only on session cancellation.
 */
export async function runPlanV2(args: {
  ask: FrontAsk;
  tier: "M" | "L";
  request: string;
  kind: TaskKind;
  criteria: Criterion[];
  greenAtStart: string[];
  digest: string;
  statuses?: string;
  reason?: string;
  isCancelled?: () => boolean;
  now?: () => number;
}): Promise<{ steps: PlanStep[]; traces: FrontTraceRow[] }> {
  const now = args.now ?? Date.now;
  const isCancelled = args.isCancelled ?? (() => false);
  const schema = planSchema(args.tier);

  const attempt = async (repair?: string[]): Promise<{
    validation: PlanValidationV2;
    usage: PlanV2UsageAcc;
    thrown: boolean;
  }> => {
    const prompt = buildPlanPromptV2({
      request: args.request,
      kind: args.kind,
      criteria: args.criteria,
      greenAtStart: args.greenAtStart,
      digest: args.digest,
      ...(args.statuses !== undefined ? { statuses: args.statuses } : {}),
      ...(args.reason !== undefined ? { reason: args.reason } : {}),
      ...(repair !== undefined ? { repair } : {}),
    });
    const usage: PlanV2UsageAcc = { durationMs: 0 };
    const startedAt = now();
    const recordDuration = (promptTokens?: number, completionTokens?: number): void => {
      usage.durationMs += Math.max(0, now() - startedAt);
      if (typeof promptTokens === "number") usage.promptTokens = (usage.promptTokens ?? 0) + promptTokens;
      if (typeof completionTokens === "number") usage.completionTokens = (usage.completionTokens ?? 0) + completionTokens;
    };
    try {
      const response = await args.ask({
        stage: "plan",
        system: prompt.system,
        user: prompt.user,
        schemaName: "stage_plan",
        schema,
        maxTokens: TIER_BUDGET[args.tier].planMaxTokens,
      });
      recordDuration(response.promptTokens, response.completionTokens);
      const validation = validatePlanV2(parsePlanV2(response.raw, schema), {
        criteria: args.criteria,
        greenAtStart: args.greenAtStart,
        truncated: response.truncated === true,
      });
      return { validation, usage, thrown: false };
    } catch (error) {
      recordDuration();
      if (planV2IsAbortError(error) && isCancelled()) throw error;
      return {
        validation: { ok: false, problems: [`plan failed: ${planV2ErrorMessage(error)}`] },
        usage,
        thrown: true,
      };
    }
  };

  const first = await attempt();
  if (first.validation.ok) {
    return {
      steps: first.validation.steps,
      traces: [planV2TraceRow({ steps: first.validation.steps, accepted: true, problems: [], usage: first.usage })],
    };
  }
  if (first.thrown) {
    return {
      steps: [],
      traces: [planV2TraceRow({ steps: [], accepted: false, problems: first.validation.problems, usage: first.usage })],
    };
  }

  const second = await attempt(first.validation.problems);
  const usage: PlanV2UsageAcc = {
    durationMs: first.usage.durationMs + second.usage.durationMs,
    ...(first.usage.promptTokens !== undefined || second.usage.promptTokens !== undefined
      ? { promptTokens: (first.usage.promptTokens ?? 0) + (second.usage.promptTokens ?? 0) }
      : {}),
    ...(first.usage.completionTokens !== undefined || second.usage.completionTokens !== undefined
      ? { completionTokens: (first.usage.completionTokens ?? 0) + (second.usage.completionTokens ?? 0) }
      : {}),
  };
  if (second.validation.ok) {
    return {
      steps: second.validation.steps,
      traces: [planV2TraceRow({ steps: second.validation.steps, accepted: true, problems: [], usage })],
    };
  }
  return {
    steps: [],
    traces: [planV2TraceRow({ steps: [], accepted: false, problems: second.validation.problems, usage })],
  };
}
