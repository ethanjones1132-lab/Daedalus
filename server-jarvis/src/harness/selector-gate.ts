import type { HarnessSensorBatch } from "./controller";
import type { HarnessModule } from "./module";

const QUESTION_START = /^(?:(?:what|why|how|when|where|who|which|whose|whom|explain|describe|summarize|am|is|are|was|were|can|could|would|will|should|shall|may|might|must|does|did|has|had)\b|(?:do|have)\s+(?:i|you|we|they)\b)/i;
const POLITE_REQUEST = /^(?:can|could|would|will)\s+you\b|\bplease\b/i;
const IMPERATIVE_WORK_START = /^(?:(?:can|could|would|will)\s+you\s+)?(?:please\s+)?(?:audit|build|change|create|deliver|edit|fix|implement|make|plan|produce|refactor|remake|run|typecheck|update|write)\b/i;
const EXPLICIT_WORK = /\b(fix|implement|audit|refactor|edit|create|change|update|broken|failing|failed)\b|\brun\s+the\s+tests\b/i;
const FILE_REFERENCE = /\b[\w-]+\.[a-z][\w-]*\b|\b(?:file|workspace|project|repo)\b/i;
const CREATIVE_TEXT_REQUEST = /^(?:(?:can|could|would|will)\s+you\s+)?(?:please\s+)?(?:write|create|make|produce|compose|draft|generate)\s+(?:[\w-]+\s+)*(?:poems?|haiku|lyrics|songs?|jokes?|stor(?:y|ies)|riddles?)\b/i;
const ACTION_REQUEST = /\b(?:build|make|produce|write)\b/i;
const RUN_CHECK_REQUEST = /\brun\s+(?:the\s+)?(?:tests?|checks?|typecheck)\b|\btypecheck\b/i;
const WORK_TARGET = /\b(?:app|application|browser|cli|code|command|component|css|diff|engine|feature|function|game|javascript|module|page|program|puzzle|python|rust|script|site|tetris|typescript|website)\b/i;
const PLAN_CREATION = /^(?:(?:can|could|would|will)\s+you\s+)?(?:please\s+)?(?:make|create|write|draft|put\s+together)\s+(?:(?:a|an|the|my)\s+)?plan\b/i;
const PLAN_FILE_DESTINATION = /\b(?:in|into|to|as|at)\s+(?:(?:(?:a|an|the)\s+)?(?:workspace\s+)?file\b|["'`][^"'`\r\n]+\.[a-z][\w-]*["'`]|[\w./\\:-]+\.[a-z][\w-]*\b)/i;
const CODE_ARTIFACT_REQUEST = /\b(?:build|make|produce|write|implement|fix|edit|change|update|refactor)\b[\s\S]{0,160}(?:\b(?:code|script|javascript|typescript|python|rust|engine|function|module|component|cli|command|tests?|bug|issue)\b|[\w-]+\.[a-z][\w-]*)/i;
const CONTEXT_NOISE = new Set([
  "a", "an", "and", "app", "application", "are", "as", "at", "already", "be", "been", "but", "by",
  "browser", "build", "change", "code", "create", "do", "does", "edit", "file", "fix", "for", "from",
  "game", "has", "have", "how", "if", "in", "is", "it", "make", "may", "me", "my", "not", "of",
  "on", "or", "project", "repo", "run", "site", "so", "that", "the", "their", "then", "there", "this",
  "to", "under", "up", "update", "was", "were", "what", "when", "with", "write", "workspace", "you", "your",
]);

function isQuestionSentence(text: string): boolean {
  return (QUESTION_START.test(text) || text.endsWith("?")) && !POLITE_REQUEST.test(text);
}

function requestsCreativeText(text: string): boolean {
  // The topic of a creative request can mention software without asking us to make it.
  const [request = ""] = text.split(/\b(?:about|for|in|on|with|inspired by)\b/i, 1);
  return CREATIVE_TEXT_REQUEST.test(request);
}

function isDirectConversation(text: string): boolean {
  const [opening = "", ...following] = text.split(/(?<=[.!?])\s+|\r?\n/);
  const conversationalOpening = isQuestionSentence(opening) || (requestsCreativeText(opening) && !FILE_REFERENCE.test(text));
  if (!conversationalOpening) return false;

  return !following.some((sentence) => {
    const request = sentence.trim();
    return IMPERATIVE_WORK_START.test(request) && !isQuestionSentence(request)
      && (!requestsCreativeText(request) || FILE_REFERENCE.test(request));
  });
}

/** A conservative work cue. A path, or the word "test" alone, does not qualify. */
export function isSelectorWork(message: string): boolean {
  const text = message.trim();
  if (!text || isDirectConversation(text)) return false;
  return EXPLICIT_WORK.test(text)
    || ((ACTION_REQUEST.test(text) || PLAN_CREATION.test(text)) && (FILE_REFERENCE.test(text) || WORK_TARGET.test(text)))
    || RUN_CHECK_REQUEST.test(text);
}

const ARTIFACT_REQUEST = /\b(?:build|remake|make|create|produce)\b[\s\S]{0,160}\b(?:game|app|application|page|site|browser)\b|\bdeliver\b[\s\S]{0,80}\b(?:it|game|app|page)\b/i;
const CONTINUATION = /^(?:please\s+)?(?:continue|resume|keep going|carry on)\b/i;

export interface UnfinishedWork {
  workId: string;
  objective: string;
  workspace: string;
}

export interface RouteDecisionInput {
  message: string;
  eligible: boolean;
  explicitMode: "direct" | "orchestrated";
  workspace: string;
  unfinished?: UnfinishedWork | null;
  readOnlyPermission?: boolean;
}

export interface RouteDecision {
  route: "selector" | "direct";
  reason: "work_request" | "resume_unfinished" | "question" | "explicit_mode" | "read_only" | "new_objective";
  objective: string | null;
  readOnly: boolean;
  workId: string | null;
}

export function isArtifactRequest(message: string): boolean {
  const text = message.trim();
  if (!text || isDirectConversation(text)) return false;
  return isPlanFileRequest(text)
    || ((ARTIFACT_REQUEST.test(text) || CODE_ARTIFACT_REQUEST.test(text)) && !isPlanningRequest(text));
}

function scopedUnfinished(input: RouteDecisionInput): UnfinishedWork | undefined {
  const work = input.unfinished;
  if (!work?.objective.trim() || !work.workId.trim()) return undefined;
  const same = process.platform === "win32"
    ? work.workspace.toLowerCase() === input.workspace.toLowerCase()
    : work.workspace === input.workspace;
  return same ? work : undefined;
}

function relatedContinuation(message: string, objective: string): boolean {
  const words = (value: string) => value.toLowerCase().match(/[a-z0-9]+/g) ?? [];
  const objectiveWords = new Set(words(objective).filter((word) => word.length >= 3 && !CONTEXT_NOISE.has(word)));
  return words(message).some((word) => word.length >= 3 && !CONTEXT_NOISE.has(word) && objectiveWords.has(word));
}

/**
 * Chat route for one message. Questions stay direct. A continuation resumes
 * only the unfinished objective bound to this workspace. Any other work
 * request starts its own objective.
 */
export function decideWorkspaceRoute(input: RouteDecisionInput): RouteDecision {
  const direct = (reason: "question" | "explicit_mode"): RouteDecision => ({
    route: "direct", reason, objective: null, readOnly: false, workId: null,
  });
  if (input.explicitMode === "direct") return direct("explicit_mode");
  if (!input.eligible) return direct("question");
  const message = input.message.trim();
  if (!message || isDirectConversation(message)) return direct("question");
  const unfinished = scopedUnfinished(input);
  if (CONTINUATION.test(message)) {
    if (!unfinished) return direct("question");
    return {
      route: "selector",
      reason: "resume_unfinished",
      objective: unfinished.objective,
      readOnly: input.readOnlyPermission === true,
      workId: unfinished.workId,
    };
  }
  const work = isSelectorWork(message) || isArtifactRequest(message);
  if (!work) return direct("question");
  const readOnly = input.readOnlyPermission === true || isReadOnlyTurn(message);
  const objective = message;
  if (readOnly) return { route: "selector", reason: "read_only", objective, readOnly: true, workId: null };
  if (unfinished && relatedContinuation(message, unfinished.objective)) {
    return {
      route: "selector",
      reason: "resume_unfinished",
      objective: unfinished.objective,
      readOnly: false,
      workId: unfinished.workId,
    };
  }
  return {
    route: "selector",
    reason: unfinished ? "new_objective" : "work_request",
    objective,
    readOnly: false,
    workId: null,
  };
}

/** Drop "do not edit" so the prohibition is not read as a request to edit. */
function withoutNoEditClause(message: string): string {
  return message.replace(/\b(?:do not|don't|without|no)\s+(?:edit|change|write|modify|update)\w*/gi, "");
}

function asksForWrite(message: string): boolean {
  return /\b(fix|implement|edit|change|update|create|write)\b/i.test(withoutNoEditClause(message));
}

/** Review and audit stay read-only unless the message also asks for an edit. */
export function isReadOnlyTurn(message: string): boolean {
  return /\b(read[- ]only|review|audit)\b/i.test(message) && !asksForWrite(message);
}

/** A read-only audit or review. A planning request stays a plan. */
export function isAuditTurn(message: string): boolean {
  return /\b(audit|review)\b/i.test(message) && isReadOnlyTurn(message);
}

/** File names the message asks the turn to inspect. */
export function requestedScope(message: string): string[] {
  const found = new Set<string>();
  for (const match of message.matchAll(/(?:[A-Za-z]:[\\/][^\s"'`]+|[\w./\\-]+\.[a-z][\w-]*)/gi)) {
    const base = match[0]!.replace(/\\/g, "/").replace(/[),.;:!?]+$/, "").split("/").pop()?.toLowerCase();
    if (base?.includes(".")) found.add(base);
  }
  return [...found];
}

function isPlanFileRequest(text: string): boolean {
  const planStart = PLAN_CREATION.exec(text)?.[0];
  return planStart !== undefined && PLAN_FILE_DESTINATION.test(text.slice(planStart.length));
}

const PLAN_CREATION_VERBS = "mak(?:e|es|ing)|made|creat(?:e|es|ed|ing)|writ(?:e|es|ing|ten)|wrote";
const IMPLEMENTATION_ACTION_VERBS = [
  "add(?:s|ed|ing)?", "refactor(?:s|ed|ing)?", "rename(?:s|d|ing)?", "install(?:s|ed|ing)?",
  "migrate(?:s|d|ing)?", "delete(?:s|d|ing)?", "redo(?:es|ing|ne|did)?", "remove(?:s|d|ing)?",
  "replace(?:s|d|ing)?", "modify(?:s|ied|ing)?", "configure(?:s|d|ing)?", "enable(?:s|d|ing)?",
  "disable(?:s|d|ing)?", "upgrade(?:s|d|ing)?", "downgrade(?:s|d|ing)?", "convert(?:s|ed|ing)?",
  "port(?:s|ed|ing)?", "deploy(?:s|ed|ing)?", "publish(?:es|ed|ing)?", "commit(?:s|ted|ting)?",
  "test(?:s|ed|ing)?", "run(?:s|ning)?", "launch(?:es|ed|ing)?", "start(?:s|ed|ing)?",
  "execute(?:s|d|ing)?", "generate(?:s|d|ing)?", "design(?:s|ed|ing)?", "develop(?:s|ed|ing)?",
  "integrate(?:s|d|ing)?", "introduce(?:s|d|ing)?", "extend(?:s|ed|ing)?", "refine(?:s|d|ing)?",
  "adjust(?:s|ed|ing)?", "restore(?:s|d|ing)?", "repair(?:s|ed|ing)?", "polish(?:es|ed|ing)?",
  "improve(?:s|d|ing)?", "change(?:s|d|ing)?", "update(?:s|d|ing)?", "build(?:s|ing)?|built",
  "(?:implement|edit|deliver)(?:s|ed|ing)?", "fix(?:es|ed|ing)?", "(?:chang|updat|produc)(?:e|es|ed|ing)",
  "open(?:s|ed|ing)?", "close(?:s|d|ing)?", "read(?:s|ing|read)?", "save(?:s|d|ing)?",
  "copy(?:s|ied|ing)?", "move(?:s|d|ing)?", "search(?:es|ed|ing)?", "find(?:s|ing|found)?",
  "audit(?:s|ed|ing)?", "check(?:s|ed|ing)?", "verify(?:ies|ied|ing)?", "validate(?:s|d|ing)?",
  "compile(?:s|d|ing)?", "package(?:s|d|ing)?", "uninstall(?:s|ed|ing)?", "typecheck(?:s|ed|ing)?",
].join("|");
// Match whole verb forms, including irregular forms and prefixes such as re- and pre-.
const IMPLEMENTATION_VERB = `(?:re-?|pre-?)*(?:${PLAN_CREATION_VERBS}|${IMPLEMENTATION_ACTION_VERBS})`;
const PLANNING_COMMUNICATION_VERB = "plan(?:s|ned|ning)?|outline(?:s|d|ing)?|explain(?:s|ed|ing)?|describe(?:s|d|ing)?|list(?:s|ed|ing)?|summari[sz]e(?:s|d|ing)?|review(?:s|ed|ing)?|propose(?:s|d|ing)?|compare(?:s|d|ing)?|estimate(?:s|d|ing)?|think(?:s|ing)?|thought|consider(?:s|ed|ing)?|show(?:s|ed|ing|n)?|tell(?:s|ing)?|told|document(?:s|ed|ing)?";
const PLANNING_COMMUNICATION_VERBS = new RegExp(`\\b(?:${PLANNING_COMMUNICATION_VERB})\\b`, "gi");
const VERB_FORM_CANDIDATE = /\b[a-z]{3,}(?:ing|ed|ize|ise|ate|ify)\b/gi;
const VERB_CANDIDATES = new RegExp(`\\b(?:${IMPLEMENTATION_VERB}|${PLANNING_COMMUNICATION_VERB})\\b`, "gi");
const PLAN_SUBJECT_PHRASE = new RegExp(`\\bplan\\s+(?:(?:for\\s+)?how\\s+to|to|for)\\s+(?:${IMPLEMENTATION_VERB}|${PLANNING_COMMUNICATION_VERB})\\b`, "gi");
const PLAN_CREATION_PHRASE = new RegExp(`\\b(?:${PLAN_CREATION_VERBS}|draft(?:s|ed|ing)?|put(?:s|ting)?\\s+together)\\s+(?:(?:a|an|the|my)\\s+)?plan\\b`, "gi");

const CLAUSE_SPLIT = /[.;:!?\n]+|,\s*|\s+(?:and|then|also|but)\s+/i;
const CLAUSE_LEAD_IN = /^(?:(?:and|then|also|but|so|now|first|just|please|can you|could you|would you|will you|let's|let us|i (?:want|need) you to|i'd like you to)\s+)+/i;
const CLAUSE_FUNCTION_WORD = new Set([
  "a", "an", "the", "my", "our", "your", "his", "her", "its", "their", "this", "that", "these", "those",
  "it", "i", "we", "you", "they", "he", "she", "there", "here", "for", "with", "to", "of", "on", "in", "at", "by",
  "from", "into", "about", "as", "if", "how", "what", "why", "when", "where", "which", "who", "including", "plus",
  "or", "nor", "not", "no", "any", "all", "each", "every", "some", "both", "either", "maybe", "because",
  "should", "would", "could", "can", "will", "must", "might", "may", "is", "are", "was", "be",
]);
// An unknown word followed by one of these is shaped like an imperative ("tweak the header", "wire up the route").
const OBJECT_MARKER = new Set([
  "the", "a", "an", "my", "our", "your", "his", "her", "its", "their", "this", "that", "these", "those",
  "it", "them", "him", "me", "us", "up", "down", "out", "off", "over", "back", "away", "together", "through",
  "all", "every", "each", "some", "any", "everything", "something", "anything",
]);
const PLAN_CREATION_LEAD = new RegExp(`^(?:${PLAN_CREATION_VERBS}|draft(?:s|ed|ing)?|put(?:s|ting)?\\s+together)\\s+(?:(?:a|an|the|my)\\s+)?plan\\b`, "i");
const PLANNING_WORD = new RegExp(`^(?:${PLANNING_COMMUNICATION_VERB})$`, "i");

/**
 * Deny by default: every clause outside the plan must be a planning/communication action,
 * the plan itself, or a noun fragment. A clause led by any other word that takes an object
 * ("tweak the header", "set up the CI") is an action no verb list has to name.
 */
function everyClauseIsPlanning(text: string): boolean {
  return text.split(CLAUSE_SPLIT).every((raw) => {
    const clause = raw.trim().replace(CLAUSE_LEAD_IN, "").trim();
    if (!clause || PLAN_CREATION_LEAD.test(clause)) return true;
    const words = clause.toLowerCase().match(/[a-z][a-z'-]*/g) ?? [];
    const [first, second] = words;
    if (!first || PLANNING_WORD.test(first) || CLAUSE_FUNCTION_WORD.has(first)) return true;
    return second === undefined || !OBJECT_MARKER.has(second);
  });
}

/** A prose-only plan may close without writes. Classifier hints are not authority. */
export function isPlanningOnlyRequest(message: string): boolean {
  const text = message.trim();
  if (!/\bplan\b/i.test(text) || isDirectConversation(text)) return false;

  // Check targets on the original request, before considering plan verb exceptions.
  if (/\b(?:workspace|project|repo|repository|file)\b/i.test(text) || PLAN_FILE_DESTINATION.test(text)) return false;
  const references = text.matchAll(/(?:[A-Za-z]:[\\/][^\s"'`]+|\.{1,2}[\\/][^\s"'`]+|[\\/][\w.-]+|[\w.-]+(?:[\\/][\w.-]+)+[\\/]?|[\w-]+\.[a-z][\w-]*)/gi);
  for (const reference of references) {
    // "a plan for src/game.js" names the plan's subject, not its destination.
    if (!/\bplan\s+for\s+["'`]?$/i.test(text.slice(0, reference.index))) return false;
  }

  if (!everyClauseIsPlanning(text)) return false;

  const planPhrases = [...text.matchAll(PLAN_SUBJECT_PHRASE), ...text.matchAll(PLAN_CREATION_PHRASE)];

  // A no-write plan is safe only when every action outside the plan itself is
  // planning or communication. Unknown verb forms fail closed to normal work.
  const allowedOutsidePlan = [...text.matchAll(PLANNING_COMMUNICATION_VERBS)];
  const verbs = [...text.matchAll(VERB_CANDIDATES), ...text.matchAll(VERB_FORM_CANDIDATE)];
  return verbs.every((verb) => {
    const insidePlan = planPhrases.some((phrase) => verb.index >= phrase.index &&
      verb.index + verb[0].length <= phrase.index + phrase[0].length);
    const allowed = allowedOutsidePlan.some((candidate) => candidate.index === verb.index && candidate[0].toLowerCase() === verb[0].toLowerCase());
    return insidePlan || allowed;
  });
}

/** A planning request can finish on the plan. An implementation request cannot. */
export function isPlanningRequest(message: string): boolean {
  const text = message.trim();
  if (!/\bplan\b/i.test(text) || isPlanFileRequest(text)) return false;
  return isPlanningOnlyRequest(text);
}

export function wantsChecks(message: string): boolean {
  return /\brun\s+(the\s+)?(tests?|typecheck|checks?)\b|\btypecheck\b|\bunittest\b|\bfailing\b|\bfailed\b/i.test(message);
}

export interface Deliverable {
  id: string;
  text: string;
  status: "open" | "done";
}

/** Strip bullets and a parenthetical after the id; remove only emphasis opened before the keyword. */
function normalizeReportLine(line: string): string {
  return line.replace(
    /^[ \t]*(?:(?:[-•]|\d+\.)[ \t]+|\*[ \t]+)?([*_]*)(Done|Open)\b\1?(?:[ \t]+(D\d+)(?:[ \t]*\([^)]*\))?\1?)?([ \t]*:)?[ \t]*\1?/i,
    (_whole, _emphasis: string, status: string, id: string | undefined, colon: string | undefined) =>
      `${status}${id ? ` ${id}` : ""}${colon?.trim() ?? ""} `,
  );
}

/** Fold one maker report into the deliverable list. Reports are data, not authority. */
export function applyReport(current: Deliverable[], narrative: string | undefined, options?: { quickFixes?: boolean }): Deliverable[] {
  const quickFixes = options?.quickFixes === true;
  const text = narrative?.trim() ?? "";
  if (!text) return current;
  const source = quickFixes ? text.split("\n").map(normalizeReportLine).join("\n") : text;
  const result = new Map(current.map((item) => [item.id, item]));
  const absorb = (status: string, id: string | undefined, body: string) => {
    const item = body.trim().slice(0, 400);
    if (!item) return;
    if (quickFixes && status.toLowerCase() === "open" && /^(?:none|nothing|n\/a|no\s+(?:remaining|open))\b/i.test(item)) {
      if (id) {
        const key = id.toUpperCase();
        const existing = result.get(key);
        if (existing) result.set(key, { ...existing, status: "done" });
      }
      return;
    }
    const key = id?.toUpperCase() ?? (quickFixes ? item.slice(0, 80).toLowerCase() : item.toLowerCase());
    result.set(key, { id: key, text: item, status: status.toLowerCase() === "done" ? "done" : "open" });
  };
  for (const match of source.matchAll(/^[ \t]*(?:[-*][ \t]+)?(Done|Open)(?:[ \t]+(D\d+))?:[ \t]*(.+)$/gim)) {
    absorb(match[1]!, match[2], match[3]!);
  }
  if (result.size === current.length) {
    for (const match of source.matchAll(/(?:^|\s)(Done|Open)(?:[ \t]+(D\d+))?:[ \t]*([\s\S]*?)(?=(?:\s(?:Done|Open)(?:[ \t]+D\d+)?:)|$)/gi)) {
      absorb(match[1]!, match[2], match[3]!);
    }
  }
  return [...result.values()];
}

export interface CompletionInput {
  deliverables: Deliverable[];
  readOnly: boolean;
  planning: boolean;
  wrote: boolean;
  gaps: string[];
  /** A full unfocused batch passed every required sensor on the current change. */
  fullPass: boolean;
  failedSensor?: string;
  requiredChecks?: boolean;
  artifact?: { path: string; verified: boolean };
  /** Requirement decision. A partial contract refuses even when a suite passed. */
  contract?: { terminal: "success" | "partial"; gaps: string[] };
}

export interface AuditCompletionInput {
  report: string;
  reads: readonly string[];
  requested: readonly string[];
  wrote: boolean;
  requiredChecks: boolean;
  fullPass: boolean;
  checksRan?: boolean;
  failedSensor?: string;
}

/** An audit closes on a delivered report. Recommendations are findings, not open work. */
export function decideAuditCompletion(input: AuditCompletionInput): { ok: true } | { ok: false; refusal: string } {
  if (input.wrote) return { ok: false, refusal: "A read-only audit wrote a file. Request complete was refused." };
  if (input.requiredChecks && !input.fullPass && !input.checksRan) {
    const name = input.failedSensor ?? "a required check";
    return { ok: false, refusal: `${name} did not produce a usable runtime result. Request complete was refused.` };
  }
  const read = new Set(input.reads.map((file) => file.replace(/\\/g, "/").split("/").pop()!.toLowerCase()));
  const unread = input.requested.filter((file) => !read.has(file.toLowerCase()));
  if (unread.length > 0) return { ok: false, refusal: `Still unread: ${unread.join(", ")}. Request complete was refused.` };
  if (input.requested.length === 0 && input.reads.length === 0) {
    return { ok: false, refusal: "The audit did not read the requested scope. Request complete was refused." };
  }
  if (!input.report.trim()) return { ok: false, refusal: "The audit did not report findings. Request complete was refused." };
  return { ok: true };
}

export function decideCompletion(input: CompletionInput): { ok: true } | { ok: false; refusal: string } {
  if (input.contract?.terminal === "partial") {
    const gap = input.contract.gaps.join("; ") || "A requirement is still unverified";
    return { ok: false, refusal: `${gap}. Request complete was refused.` };
  }
  const open = input.deliverables.filter((item) => item.status === "open").map((item) => item.text);
  if (open.length > 0) {
    return { ok: false, refusal: `Still open: ${open.join("; ")}. Request complete was refused.` };
  }
  if (input.wrote && input.readOnly) {
    return { ok: false, refusal: "A read-only turn wrote a file. Request complete was refused." };
  }
  // A complete task contract may use a runtime verifier such as browser
  // interaction when no command sensor applies. Its fresh receipts replace
  // the command full-pass requirement only when the contract itself is green.
  if (!input.requiredChecks && !input.failedSensor && input.contract?.terminal === "success" &&
      (!input.artifact || input.artifact.verified)) {
    return { ok: true };
  }
  // A fresh read-back of the sole requested artifact is runtime evidence.
  // A maker's natural-language report need not repeat it in Done/Open syntax.
  if (input.deliverables.length === 0 && !input.fullPass && !input.artifact?.verified) {
    return { ok: false, refusal: "The report did not name a deliverable. Request complete was refused." };
  }
  if (input.wrote && input.gaps.length > 0) {
    return { ok: false, refusal: `No check covers ${input.gaps.join("; ")}. Request complete was refused.` };
  }
  if (!input.requiredChecks && !input.failedSensor) {
    if ((input.planning || input.readOnly) && !input.wrote) return { ok: true };
    if (input.artifact) return input.artifact.verified ? { ok: true } : {
      ok: false, refusal: `Read back the current content of ${input.artifact.path} and verify it against the request.`,
    };
  }
  if (!input.fullPass) {
    const name = input.failedSensor ?? "a required check";
    return { ok: false, refusal: `${name} has no current full pass. Request complete was refused.` };
  }
  return { ok: true };
}

export function sensorPassed(sensor: HarnessSensorBatch["sensors"][number]): boolean {
  if (sensor.status !== "zero" || sensor.counter !== 0 || sensor.exit_code !== 0) return false;
  const text = `${sensor.stdout ?? ""}\n${sensor.stderr ?? ""}`;
  if (/^Ran 0 tests\b/m.test(text)) return false;
  if (/^\s*0 pass\b/m.test(text) && /^\s*0 fail\b/m.test(text)) return false;
  if (/test result:\s*ok\.\s*0 passed/i.test(text)) return false;
  const ran = text.match(/^Ran (\d+) tests?\b/m);
  const skipped = text.match(/\bskipped=(\d+)/);
  if (ran && skipped && Number(skipped[1]) >= Number(ran[1])) return false;
  return true;
}

/** True when this batch is a full pass of every required sensor. */
export function batchCertifies(batch: HarnessSensorBatch | undefined, requiredIds: readonly string[]): {
  fullPass: boolean;
  failedSensor?: string;
} {
  if (!batch || requiredIds.length === 0) return { fullPass: false };
  const byId = new Map(batch.sensors.map((sensor) => [sensor.sensor_id, sensor]));
  for (const id of requiredIds) {
    const sensor = byId.get(id);
    if (!sensor || !sensorPassed(sensor)) return { fullPass: false, failedSensor: sensor?.sensor_id ?? id };
  }
  const covered = new Set(batch.sensors.map((sensor) => sensor.sensor_id));
  if (requiredIds.some((id) => !covered.has(id))) return { fullPass: false, failedSensor: requiredIds.find((id) => !covered.has(id)) };
  return { fullPass: true };
}

export interface ChoiceEntry {
  id: string;
  authority: "read_only" | "read_write";
  when: string;
  rounds: number;
}

export function selectableHarnesses(input: {
  modules: Array<Pick<HarnessModule, "id" | "description" | "good_for" | "limits" | "tool_access">>;
  readOnly: boolean;
  actionableFailure: boolean;
}): ChoiceEntry[] {
  return input.modules.filter((module) => {
    if (module.id === "retry" && !input.actionableFailure) return false;
    const readOnly = module.tool_access === "read_only";
    if (input.readOnly && !readOnly) return false;
    return module.id === "planner" || module.id === "worker" || module.id === "retry" || module.id === "verify";
  }).map((module) => ({
    id: module.id,
    authority: module.tool_access === "read_only" ? "read_only" : "read_write",
    when: module.good_for[0] ?? module.description,
    rounds: module.limits.max_rounds,
  }));
}

/** Closed JSON object `{"choice":"..."}` whose value is one of the allowed ids. */
export function parseChoice(raw: string, allowed: readonly string[]): string | undefined {
  const match = raw.match(/\{[\s\S]*\}/);
  if (!match) return undefined;
  try {
    const value: unknown = JSON.parse(match[0]);
    if (value === null || typeof value !== "object" || Array.isArray(value)) return undefined;
    const record = value as Record<string, unknown>;
    const keys = Object.keys(record);
    if (keys.length !== 1 || keys[0] !== "choice" || typeof record.choice !== "string") return undefined;
    return allowed.includes(record.choice) ? record.choice : undefined;
  } catch {
    return undefined;
  }
}

/**
 * A combined first action is a role plus one read. Any other key, including a
 * write proposal, is invalid and the caller falls back to the normal choice.
 */
export function parseFusedChoice(raw: string, allowed: readonly string[]): { choice: string; readPath?: string } | undefined {
  const match = raw.match(/\{[\s\S]*\}/);
  if (!match) return undefined;
  try {
    const value: unknown = JSON.parse(match[0]);
    if (value === null || typeof value !== "object" || Array.isArray(value)) return undefined;
    const record = value as Record<string, unknown>;
    const keys = Object.keys(record);
    if (!keys.includes("choice") || typeof record.choice !== "string" || !allowed.includes(record.choice)) return undefined;
    if (keys.some((key) => key !== "choice" && key !== "read")) return undefined;
    if (record.read === undefined) return keys.length === 1 ? { choice: record.choice } : undefined;
    if (record.read === null || typeof record.read !== "object" || Array.isArray(record.read)) return undefined;
    const read = record.read as Record<string, unknown>;
    const readKeys = Object.keys(read);
    if (typeof read.path !== "string" || !read.path.trim()) return undefined;
    if (readKeys.some((key) => key !== "path" && key !== "offset" && key !== "limit")) return undefined;
    return { choice: record.choice, readPath: read.path };
  } catch {
    return undefined;
  }
}
