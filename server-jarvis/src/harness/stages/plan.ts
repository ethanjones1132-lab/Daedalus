/** S3 Plan: a validated model draft of small steps with predictions, plus tracking.
 *
 * Each step names an intent, the files it touches, what should happen, and how
 * the app can observe whether it did. Step 1 must be runnable on its own.
 * Craft belongs in the steps; feature extras are scheduled after the required
 * criteria pass. Steps are tracked against experiment records at the current
 * content hash, so a change to the files makes earlier evidence stale.
 */

import { isAbsolute } from "node:path";
import type { WorkLedger } from "../work-ledger";
import { filePresentUnder } from "./ledger";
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

  const steps: PlanStep[] = rawSteps.map((rawStep, index) => {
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
    };
  });
  const extras = Array.isArray(extrasRaw)
    ? extrasRaw.filter((extra): extra is string => typeof extra === "string")
      .map((extra) => extra.trim())
      .filter((extra) => extra.length > 0)
    : [];

  return { ok: true, steps, extras };
}

/** Whether a step's observation has passed at the current content hash. */
export function stepDone(ledger: WorkLedger, step: PlanStep, currentHash: string): boolean {
  const observationRaw: unknown = step?.observation;
  const observation = typeof observationRaw === "string" ? observationRaw.trim() : "";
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

function persistedSteps(ledger: WorkLedger): PlanStep[] {
  const rawSteps: unknown = ledger?.steps;
  if (!Array.isArray(rawSteps)) return [];
  const steps: PlanStep[] = [];
  for (const entry of rawSteps) {
    if (!isRecord(entry)) continue;
    const idRaw = entry["id"];
    const intentRaw = entry["intent"];
    const predictionRaw = entry["prediction"];
    const observationRaw = entry["observation"];
    const filesRaw = entry["files"];
    steps.push({
      id: typeof idRaw === "string" ? idRaw : "",
      intent: typeof intentRaw === "string" ? intentRaw : "",
      files: Array.isArray(filesRaw)
        ? filesRaw.filter((file): file is string => typeof file === "string")
        : [],
      prediction: typeof predictionRaw === "string" ? predictionRaw : "",
      observation: typeof observationRaw === "string" ? observationRaw : "",
    });
  }
  return steps;
}

/** The first step that is not `review` and not done, or `null` when none is left. */
export function currentStep(
  ledger: WorkLedger,
  currentHash: string,
): { step: PlanStep; index: number } | null {
  const steps = persistedSteps(ledger);
  for (let index = 0; index < steps.length; index += 1) {
    const candidate = steps[index]!;
    if (candidate.observation.trim() === "review") continue;
    if (stepDone(ledger, candidate, currentHash)) continue;
    return { step: candidate, index };
  }
  return null;
}

function cutTo80(value: string): string {
  return value.length <= 80 ? value : value.slice(0, 80);
}

/** Render the tracked plan for a worker brief; `""` when the ledger has no steps. */
export function renderPlanCard(ledger: WorkLedger, currentHash: string, maxChars = 900): string {
  const steps = persistedSteps(ledger);
  if (steps.length === 0) return "";
  const limit = typeof maxChars === "number" && Number.isFinite(maxChars) ? Math.max(0, maxChars) : 900;

  const doneSteps = steps.filter(
    (candidate) => candidate.observation.trim() !== "review" && stepDone(ledger, candidate, currentHash),
  );
  const reviewSteps = steps.filter((candidate) => candidate.observation.trim() === "review");
  const current = currentStep(ledger, currentHash);

  const lines: string[] = [];
  if (current) {
    const { step: currentStepValue, index } = current;
    lines.push(`Plan (tracked by the app): step ${index + 1} of ${steps.length} is current.`);
    const filesText = currentStepValue.files.length > 0 ? currentStepValue.files.join(", ") : "none";
    lines.push(`${currentStepValue.id} · ${singleLine(currentStepValue.intent)} · files: ${filesText}`);
    lines.push(`  Expect: ${singleLine(currentStepValue.prediction)}`);
    lines.push(`  Observe: ${currentStepValue.observation}`);
    if (doneSteps.length > 0) {
      const nextSteps = steps.filter(
        (candidate, candidateIndex) =>
          candidateIndex >= index
          && candidate.observation.trim() !== "review"
          && !stepDone(ledger, candidate, currentHash),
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

  const rendered = lines.join("\n");
  return rendered.length > limit ? rendered.slice(0, limit) : rendered;
}
