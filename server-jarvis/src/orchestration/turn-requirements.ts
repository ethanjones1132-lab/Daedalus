// ═══════════════════════════════════════════════════════════════
// ── Deterministic Turn Requirements Classifier ──
// ═══════════════════════════════════════════════════════════════
// A PURE classifier that maps the RAW current user message to the capability
// class the turn requires. This is the authoritative, model-independent signal
// that the route-normalization layer uses to enforce route invariants — the
// coordinator MODEL output is advisory, this is not.
//
// CRITICAL: callers MUST classify the raw current user message, NOT the
// augmented `contextMessage` that prepends conversation history / memory.
// Otherwise a previous file-read request in history contaminates the intent of
// a follow-up ("hey, thanks!") and the turn is wrongly granted tool access.
//
// Capability classes (monotonic in authority):
//   conversational  — greetings, acknowledgements. No tools.
//   answer_only     — knowledge / reasoning. No external inspection REQUIRED
//                     (executor may still be used read-only if the model asks).
//   workspace_read  — read / inspect / list / search / summarize / analyze named
//                     files or directories. Executor REQUIRED, read-only tools.
//   full_execution  — explicitly requested edits, builds, commands, deployment,
//                     or other mutations. Executor REQUIRED, full tools.

import { isContinuationTurn, isTrivialConversationalTurn, isWorkOrderFollowup, WORK_START_COMMAND } from "./turn-triage";

export type TurnRequirement =
  | "conversational"
  | "answer_only"
  | "workspace_read"
  | "full_execution";

export interface TurnRequirementResult {
  requirement: TurnRequirement;
  /** Human-readable signals that drove the classification (for logging). */
  signals: string[];
}

const COMPLEX_ANSWER_MARKER =
  /\b(compare|contrast|evaluate|analy[sz]e|design|architect|plan|research|audit|review|diagnose|derive|prove|calculate|trade-?offs?|strategy|comprehensive|detailed|deep(?:ly)?|multi-?step|step-by-step)\b/i;

/**
 * Decide whether the deterministic classifier has enough information to skip
 * the model-backed Coordinator entirely. The shortcut is intentionally narrow:
 * conversational turns and short, direct knowledge questions only. Workspace
 * authority, continuation inheritance, pasted tool payloads, and complex
 * reasoning stay on the Coordinator path.
 */
export function shouldShortCircuitCoordinator(
  message: string,
  result: TurnRequirementResult,
  isContinuation: boolean,
): boolean {
  if (isContinuation) return false;
  if (result.requirement === "conversational") return true;
  if (result.requirement !== "answer_only") return false;
  const text = (message || "").trim();
  if (!text || text.length > 280) return false;
  if (result.signals.includes("tool_call_exemplar")) return false;
  return !COMPLEX_ANSWER_MARKER.test(text);
}

/**
 * True when the coordinator model call is never required for this requirement.
 * normalizeRoute rebuilds pipeline/topology/profile from the requirement
 * regardless; only task_type/worker_instructions would survive from the model.
 * When true, callers must use buildDeterministicRoute and must not call
 * coordinator.route() (M3 advisory skip).
 */
export function coordinatorIsAdvisoryOnly(requirement: TurnRequirement): boolean {
  return requirement === "workspace_read";
}

/**
 * Trivial short-circuited turns carry no new task requirement. Preserve the
 * last substantive requirement so a following continuation can inherit the
 * original execution budget and capability class.
 */
export function shouldRememberRequirement(wasShortCircuited: boolean): boolean {
  return !wasShortCircuited;
}

const REQUIREMENT_RANK: Record<TurnRequirement, number> = {
  conversational: 0,
  answer_only: 1,
  workspace_read: 2,
  full_execution: 3,
};

export function inheritRequirementForContinuation(
  current: TurnRequirementResult,
  previous: TurnRequirement | undefined,
  isContinuation: boolean,
): TurnRequirementResult {
  if (!isContinuation || !previous) return current;
  if (REQUIREMENT_RANK[previous] <= REQUIREMENT_RANK[current.requirement]) return current;
  return {
    requirement: previous,
    signals: [...current.signals, `continuation_inherit:${previous}`],
  };
}

/**
 * Resolve the authoritative requirement for one session turn. Budget creation
 * and route selection must use this exact result so a continuation can never
 * inherit a heavier pipeline after a lighter turn deadline has been frozen.
 *
 * `previousActive` (2026-07-18): true when the session has an ACTIVE (not
 * completed/failed/cancelled) task run behind `previous`. During an active
 * full-execution task, authority inheritance flips polarity: any short
 * non-question work order ("re-execute", "Please apply the edits") inherits
 * the task's authority instead of being re-classified from scratch — the
 * live failure mode where each pattern-list miss silently produced a
 * tool-less pipeline mid-implementation. Once the task concludes, the
 * narrow continuation patterns are again the only inheritance path, so a
 * casual remark after finished work cannot summon a full pipeline.
 */
export function resolveTurnRequirement(
  message: string,
  previous: TurnRequirement | undefined,
  previousActive = false,
): { continuation: boolean; result: TurnRequirementResult } {
  const continuation = isContinuationTurn(message) ||
    (previousActive && previous === "full_execution" && isWorkOrderFollowup(message));
  return {
    continuation,
    result: inheritRequirementForContinuation(
      classifyTurnRequirements(message),
      previous,
      continuation,
    ),
  };
}

// ── Path detection ────────────────────────────────────────────────────────────
// Each pattern recognizes one shape of filesystem reference. A match in ANY of
// these means the message names a concrete path.
const PATH_PATTERNS: Array<{ name: string; re: RegExp }> = [
  // Quoted path containing a slash or backslash: "C:\foo\bar", "./src/x"
  { name: "quoted_path", re: /["'][^"']*[\\/][^"']*["']/ },
  // Windows drive-absolute: C:\... or C:/...
  { name: "windows_drive", re: /\b[a-zA-Z]:[\\/]/ },
  // UNC share: \\server\share
  { name: "unc_path", re: /\\\\[^\\\s]+\\/ },
  // POSIX absolute with at least one more segment: /usr/local, /home/x/y
  { name: "posix_abs", re: /(^|\s)\/[\w.\-]+\/[\w.\-]/ },
  // Explicit relative: ./x or ../x (slash or backslash)
  { name: "relative_dot", re: /(^|\s)\.\.?[\\/][\w.\-]/ },
  // Multi-segment relative path: src/foo, app/components/Bar.tsx
  { name: "relative_seg", re: /\b[\w.\-]+[\\/][\w.\-]+[\\/]?/ },
  // Bare filename with a known code/config extension: app.json, index.ts
  {
    name: "file_ext",
    re: /\b[\w\-]+\.(ts|tsx|js|jsx|mjs|cjs|json|md|py|rs|toml|ya?ml|txt|csv|sh|ps1|bat|html|css|scss|go|java|c|cpp|cc|h|hpp|rb|php|sql|xml|lock|cfg|ini|env|conf|config|log)\b/i,
  },
];

function detectPath(text: string): string | null {
  for (const { name, re } of PATH_PATTERNS) {
    if (re.test(text)) return name;
  }
  return null;
}

const TOOL_CALL_EXEMPLAR =
  /<tool_call>[\s\S]*?<\/tool_call>|\{(?=[^{}\n]{0,200}"(?:name|tool)"\s*:)[\s\S]*?\}\s*\}?/gi;

function maskToolCallExemplars(text: string): { text: string; found: boolean } {
  let found = false;
  const maskedText = text.replace(TOOL_CALL_EXEMPLAR, (match) => {
    found = true;
    return " ".repeat(match.length);
  });
  return { text: maskedText, found };
}

export function hasWorkspaceSignal(message: string): boolean {
  const masked = maskToolCallExemplars((message || "").trim());
  const intentText = masked.text;
  return Boolean(
    detectPath(intentText) ||
    STRONG_WORKSPACE.test(intentText) ||
    WEAK_WORKSPACE.test(intentText)
  );
}

// ── Verb / noun signals ─────────────────────────────────────────────────────
// Mutation verbs: any of these (as a whole word) signals the user wants the
// system to CHANGE something — files, builds, commits, deployments.
// Gerund (-ing) forms are matched deliberately (2026-07-17 incident: "Begin
// implementing phase 1" matched nothing and routed to a tool-less
// synthesizer). Past/-s forms are deliberately EXCLUDED — they read as status
// questions or nouns ("what are the latest changes?", "is the server
// running?"), so "running" and "changes" must never grant write authority.
// `undo` (2026-07-29): added alongside the question-mark clause-boundary fix
// below — "what did you change? please undo it" surfaced that "undo" was
// simply absent from this list entirely, unrelated to boundary detection.
// Reverting a change is itself a mutation, so it belongs here on the same
// terms as the rest of the list (present/gerund only; see the past/-s-form
// note above this const).
const MUTATION_VERB =
  /\b(writ(?:e|ing)|edit(?:ing)?|creat(?:e|ing)|add(?:ing)?|delet(?:e|ing)|remov(?:e|ing)|fix(?:ing)?|refactor(?:ing)?|implement(?:ing)?|execut(?:e|ing)|build(?:ing)?|deploy(?:ing)?|install(?:ing)?|commit(?:ting)?|patch(?:ing)?|chang(?:e|ing)|modif(?:y|ies|ying)|renam(?:e|ing)|mov(?:e|ing)|generat(?:e|ing)|replac(?:e|ing)|rewrit(?:e|ing)|scaffold(?:ing)?|migrat(?:e|ing)|format(?:ting)?|append(?:ing)?|insert(?:ing)?|overwrit(?:e|ing)|updat(?:e|ing)|push(?:ing)?|appl(?:y|ies|ying)|land|ship(?:ping)?|wir(?:e|ing)|integrat(?:e|ing)|undo(?:ing)?|run)\b/gi;

const NEGATED_MUTATION_NOUN =
  /\b(?:no\s+(?:(?:file|code)\s+)?|without\s+(?:any\s+)?)(?:modifications?|edits?|changes?)\b|\bwithout\s+(?:writing|editing|creating|adding|deleting|removing|fixing|refactoring|implementing|building|deploying|installing|committing|patching|modifying|renaming|moving|generating|replacing|rewriting|scaffolding|migrating|formatting|appending|inserting|overwriting|updating|pushing|running)\b|\bdo\s+not\s+(?:make|apply)\s+(?:any\s+)?(?:modifications?|edits?|changes?)\b/i;

const NEGATION_MARKER = /\b(do\s+not|don(?:'|\u2019)t|never|without)\b/gi;
const CONTRAST_MARKER = /\b(but|however|instead|except|yet)\b/gi;

function lastMatchEnd(text: string, re: RegExp): number {
  let end = -1;
  for (const match of text.matchAll(re)) {
    end = Math.max(end, (match.index ?? 0) + match[0].length);
  }
  return end;
}

/** Whether a mutation verb at `index` is governed by a nearby negation. */
function isNegatedMutation(text: string, index: number): boolean {
  const windowStart = Math.max(0, index - 120);
  const prefix = text.slice(windowStart, index);
  const punctuationBoundary = Math.max(
    prefix.lastIndexOf("."),
    prefix.lastIndexOf("!"),
    prefix.lastIndexOf("?"),
    prefix.lastIndexOf(";"),
    prefix.lastIndexOf("\n"),
  );
  const contrastBoundary = lastMatchEnd(prefix, CONTRAST_MARKER);
  const clause = prefix.slice(Math.max(punctuationBoundary + 1, contrastBoundary));
  const markers = [...clause.matchAll(NEGATION_MARKER)];
  const marker = markers.at(-1);
  if (!marker) return false;

  const markerEnd = (marker.index ?? 0) + marker[0].length;
  const governedText = clause.slice(markerEnd);
  // `without modifying files, create ...` ends at the comma; coordinated
  // `do not edit, delete, or rename ...` remains governed by the negation.
  if (marker[1].toLowerCase() === "without" && governedText.includes(",")) return false;

  const interveningWords = governedText.match(/[\p{L}\p{N}_]+/gu) ?? [];
  return interveningWords.length <= 8;
}

// ── Work commencement over mutation NOUNS ───────────────────────────────────
// 2026-07-18 23:23 incident: "begin complete and total implementation of
// phase 1" and "Now complete phase 2 please" carried no MUTATION_VERB match —
// "implementation" is a noun that verb list can never cover, and "complete"
// was in no list. Both classified answer_only and short-circuited to a
// tool-less synthesizer; the first fabricated a "## Changes Made" report with
// invented diffs. A commencement verb targeting a work-item noun IS an order
// to do the work, which mid-session means mutating files.
// 2026-07-29: `execution` was missing, and the {0,4} gap could not span
// "the execution of all partial and incomplete". "Complete the execution of
// all partial and incomplete phases" — the most explicit order in session
// 650a4f48 — classified answer_only and got a tool-less synthesizer.
const WORK_COMMENCEMENT_RE =
  /\b(begin|start|commence|complete|finish|resume|continue|execute|perform|tackle|carry\s+out|kick\s+off|wrap\s+up|knock\s+out|proceed\s+with|move\s+on\s+to)(?!\s+(?:you|we|they|i)\b)\s+(?:[\w'’-]+\s+){0,5}?((?:phase|task|step|item|part|stage|milestone|plan|implementation|execution|migration|integration|deployment|rollout|remainder|rest|work|fixe?|change|edit|feature|functionality)s?)\b/gi;

// Status questions ("did you complete the phase?") and failure descriptions
// ("fails to start the sync task") contain the same verb→noun shape but are
// not orders; both guards inspect the text immediately before the verb.
const PAST_AUX_BEFORE_COMMENCEMENT = /\b(?:did|have|has|had|was|were)\s+(?:you|we|they|i|it|jarvis)\s*$/i;
const NON_IMPERATIVE_AUX_BEFORE =
  /(?:won'?t|can'?t|cannot|couldn'?t|doesn'?t|didn'?t|isn'?t|aren'?t|wasn'?t|weren'?t|fail(?:s|ed|ing)?\s+to|unable\s+to|trying\s+to|tried\s+to)\s*$/i;

interface WorkCommencementMatch {
  index: number;
  /** The matched work-object noun (lowercased), e.g. "implementation". */
  object: string;
}

function findWorkCommencement(text: string): WorkCommencementMatch | null {
  for (const match of text.matchAll(WORK_COMMENCEMENT_RE)) {
    const index = match.index ?? 0;
    const prefix = text.slice(Math.max(0, index - 48), index);
    if (PAST_AUX_BEFORE_COMMENCEMENT.test(prefix)) continue;
    if (NON_IMPERATIVE_AUX_BEFORE.test(prefix)) continue;
    if (isNegatedMutation(text, index)) continue;
    return { index, object: (match[2] ?? "").toLowerCase() };
  }
  return null;
}

const ABSTRACT_DELIVERABLE =
  /\b(plan|report|summary|analysis|roadmap|proposal|assessment|overview|recommendation|strategy|outline|write[- ]?up|explanation)\b/i;
// Work-item nouns (phase/task/step/...) are concrete: "implement phase 1"
// means "do the work of phase 1", which in an implementation session means
// mutating files. (2026-07-17 incident: "Begin implementing phase 1" carried
// no write intent, so no gate demanded actual mutations.)
// Mutation-artifact nouns (changes/edits/patch/diff/...) are concrete write
// targets: "apply the Phase 1 smoothing changes to X.h" routed READ-ONLY on
// 2026-07-18 because nothing in this list matched the object.
// `fix` must accept its plural: on 2026-07-26 "Retry, implement the fixes
// this time. It is required" carried NO write intent because `\bfix\b` does
// not match "fixes". That single false disarmed mid-loop supervision, the
// write nudge, delegate eligibility and the effect gate, and the zero-write
// turn shipped as `success` (self-tuning.db run_247d1cf1).
const CONCRETE_WRITE_TARGET =
  /\b(file|repo(?:sitory)?|path|workspace|code|source|doc(?:ument)?|config(?:uration)?|test|script|directory|folder|module|package|app(?:lication)?|project|table|database|schema|target|phase|task|step|item|milestone|feature|functionality|fix(?:es)?|bug|crash|issue|chang(?:e|es)|edit(?:s)?|modification(?:s)?|patch(?:es)?|diff(?:s)?|update(?:s)?|improvement(?:s)?)\b/i;

function asksOnlyForAbstractDeliverables(
  text: string,
  mutationMatches: RegExpMatchArray[],
): boolean {
  const actionable = mutationMatches.filter((match) => !isNegatedMutation(text, match.index ?? 0));
  return actionable.length > 0 && actionable.every((match) => {
    // Only composing prose qualifies: "delete the old plan" or "fix the
    // report" still change something that exists.
    if (!/^writ/i.test(match[0])) return false;
    const objectStart = (match.index ?? 0) + match[0].length;
    const objectWindow = text
      .slice(objectStart, objectStart + 90)
      .split(/[!?;\n]|\.(?=\s+[A-Z]|\s*$)/, 1)[0];
    const hasConcreteTarget = Boolean(detectPath(objectWindow)) || CONCRETE_WRITE_TARGET.test(objectWindow);
    return ABSTRACT_DELIVERABLE.test(objectWindow) && !hasConcreteTarget;
  });
}

// Generic action verb + mutation-ARTIFACT noun ("make the fixes", "do the
// edits", "handle the remaining changes"). These verbs are far too ambiguous
// to sit in MUTATION_VERB — "make sure", "do you think", "make a plan" would
// all gain write authority. Here the authority comes from the OBJECT: a fix /
// edit / change / patch is a mutation artifact, so ordering someone to "do"
// one is ordering a mutation. Abstract deliverables are excluded by
// construction because `plan`/`report`/etc. are not in the object list.
const MUTATION_ARTIFACT_ORDER =
  // Up to TWO article words sit between the verb and the modifier so
  // natural phrasings like "make all the remaining fixes" or "do all the
  // fixes" both match (a single optional slot only catches "make the
  // remaining fixes" / "do the fixes"). The incident-20260726 regression
  // pin in turn-requirements.test.ts locks this.
  /\b(?:make|do|handle|perform|finish|complete|land|ship|apply)\s+(?:(?:the|those|these|your|any|all)\s+){0,2}(?:remaining|pending|outstanding|necessary|required|proposed|suggested|above|discussed)?\s*(?:fix(?:es)?|edit(?:s)?|chang(?:e|es)|modification(?:s)?|patch(?:es)?)\b/gi;

/**
 * Decide whether a raw user message actually asks Jarvis to mutate something.
 * This is deliberately narrower than `classifyTurnRequirements`: producing an
 * abstract deliverable such as a plan or report is not a write, even though
 * those verbs may still route through a full-capability pipeline.
 */
export function hasWriteIntent(message: string): boolean {
  const masked = maskToolCallExemplars((message || "").trim());
  const intentText = masked.text;
  const mutationMatches = [...intentText.matchAll(MUTATION_VERB)];
  const hasNegatedMutation = mutationMatches.some((match) =>
    isNegatedMutation(intentText, match.index ?? 0)
  ) || NEGATED_MUTATION_NOUN.test(intentText);

  for (const match of mutationMatches) {
    const index = match.index ?? 0;
    if (isNegatedMutation(intentText, index)) continue;

    const objectStart = index + match[0].length;
    const objectWindow = intentText
      .slice(objectStart, objectStart + 90)
      .split(/[!?;\n]|\.(?=\s+[A-Z]|\s*$)/, 1)[0];
    const hasConcreteTarget = Boolean(detectPath(objectWindow)) || CONCRETE_WRITE_TARGET.test(objectWindow);
    if (!hasConcreteTarget) continue;

    // A plan/report/etc. is normally an answer artifact, not a file mutation.
    // A compound such as "plan file" remains concrete and is intentionally
    // accepted by the target check above.
    if (ABSTRACT_DELIVERABLE.test(objectWindow)) {
      const compoundTarget = /\b(?:plan|report|summary|analysis|roadmap|proposal|assessment|overview|recommendation|strategy|outline|write[- ]?up)\s+(?:file|document|doc|path)\b/i.test(objectWindow);
      if (!compoundTarget && hasNegatedMutation) continue;
    }

    return true;
  }

  // An order to carry out a mutation artifact ("make the fixes", "do the
  // edits") is a write order even though its verb is generic. Negation still
  // governs: "do not make the fixes" stays read-only.
  for (const match of intentText.matchAll(MUTATION_ARTIFACT_ORDER)) {
    if (isNegatedMutation(intentText, match.index ?? 0)) continue;
    if (NEGATED_MUTATION_NOUN.test(intentText)) break;
    return true;
  }

  // Commencing concrete work ("begin … implementation of phase 1", "Now
  // complete phase 2") is write intent even without a bare mutation verb, so
  // the effect gate demands actual mutations on those turns. Commencing an
  // abstract deliverable ("complete the plan") stays an answer artifact.
  const commencement = findWorkCommencement(intentText);
  if (commencement && !ABSTRACT_DELIVERABLE.test(commencement.object)) {
    return true;
  }

  return false;
}

// Read / inspection verbs: signal the user wants to LOOK AT something.
const READ_VERB =
  /\b(read(?:s|ing)?|read_file|inspect|list|search|summari[sz]e|summary|overview|analy[sz]e|show|open|view|examine|explore|cat|look|find|grep|describe|audit|review|check|scan|understand|verif(?:y|ies|ying)|validat(?:e|ing)|confirm(?:ing)?|tell\s+me\s+about|walk\s+me\s+through)\b/i;

// The evidence-failure response advertises this phrase as the retry escape
// hatch. Keep it explicitly read-only, even when the surrounding sentence says
// "perform" or "execute read_file".
const DEEP_READ_INTENT = /\b(?:force\s+)?deep\s+reads?\b|\bread_file\b/i;

// STRONG workspace references — these imply the user's project so directly that
// even without an explicit read verb the turn needs workspace inspection
// ("a summary of this repo"). A literal path is handled separately.
const STRONG_WORKSPACE =
  /\b(repo|repository|codebase|code\s?base)\b|\b(this|these|those|that|the|my|our|your)\s+(folder|director(?:y|ies)|project|workspace)\b/i;

// WEAK workspace references — only count as workspace inspection WHEN paired
// with a read verb. NOTE: bare "file" is intentionally excluded ("what is a
// JSON file" must stay answer_only); only a determiner + noun counts.
const WEAK_WORKSPACE =
  /\b(this|these|those|that|the|my|our|your)\s+(file|files|module|package|app|application|script|source|contents?)\b/i;

// Verifying a named work item is a claim about the CODE, so it needs reads.
// 2026-07-28: "Verify phase 4 was acutally put into code" classified
// answer_only, routed synthesizer-only, and burned its whole 45s turn budget
// producing no output at all. The abstract-concept case ("verify my
// understanding of TCP") is excluded by requiring a work-item noun.
const VERIFY_WORK_ITEM =
  /\b(?:verif(?:y|ies|ying)|validat(?:e|ing)|confirm(?:ing)?|check|audit|review)\b[^.?!]{0,60}?\b(?:phase|task|step|item|milestone|implementation|feature)s?\b/i;

// A question ABOUT work already done is never an order to do more work.
// 2026-07-29 (session dd3df41c): "what was your reasoning for implementing
// 1.6 first before 1.1" matched MUTATION_VERB on "implementing", classified
// full_execution, and the route normalizer expanded the coordinator's
// single-stage route into planner+executor+reviewer+synthesizer — 120s of
// wall clock, zero tool calls, outcome degraded. The trailing "?" is what
// normally saves these; punctuation must not be load-bearing.
//
// Deliberately narrow: an interrogative opener is NOT enough on its own
// ("what needs fixing? then fix it" is a real order). The message must also
// refer back to an actor/subject with an auxiliary verb — "did you", "was
// your", "have you" — which is the shape of asking about the past.
const RETROSPECTIVE_QUESTION =
  /^(?:so|and|but|ok|okay|hey|hmm|wait|also|quick\s+q(?:uestion)?)?[,.!\s]*\b(?:what|why|how|when|which|who|whose)\b[^.?!,]{0,140}?\b(?:did|do|does|are|were|was|is|have|has|had|would|should|could)\s+(?:you|your|we|our|it|that|this|the)\b/i;

// A retrospective question can be joined to a genuine execution order by ANY
// clause boundary, not only a comma — "why is the build failing, please fix
// it", "why is the build failing. please fix it", "...; please fix it",
// "...\nplease fix it" are all the same shape. Excluding the comma from
// RETROSPECTIVE_QUESTION's lazy span (above) only stops matches that would
// otherwise SPAN the comma — but the aux+subject shape ("is the ...") is
// satisfied with a zero-length span immediately after the wh-word, so the
// match completes entirely inside the pre-boundary clause and never needs to
// cross the boundary at all. The span exclusion alone is a no-op for this
// shape, and a bug fixed here on 2026-07-29 (code review of commit 4b9c7f2)
// checked only `,` and missed `.`/`;`/`!`/newline entirely — a real
// regression vs. pre-Task-A1 behavior for those separators.
//
// A period is treated as a boundary only when it reads as sentence-final
// (followed by whitespace or end-of-string) — `\.(?!\d)(?=\s|$)` deliberately
// skips decimal points ("1.6") and file extensions ("PluginProcessor.cpp",
// where the period is followed directly by a letter, not whitespace).
//
// `?` belongs in this set too (2026-07-29, second review pass on 0ed2953):
// "why is the build failing? please fix it" has the same zero-length
// aux+subject match ("is the") completing entirely before the `?`, so
// RETROSPECTIVE_QUESTION's own `?` exclusion never helps — only this
// boundary scan can catch the trailing order, and it silently couldn't
// because `?` was missing from the character class.
//
// The char-class alternative uses `+` (own adversarial pass, same day): a
// STACK of these same accepted characters ("failing?! please fix it",
// "failing!! please fix it") left the leftover punctuation mark sitting at
// the head of `tail`, which defeated the imperative-verb "must be at the
// tail's own clause start" check further down (the stray char isn't part of
// IMPERATIVE_FILLER_PREFIX, so `beforeVerb` never trimmed to empty). This is
// still the identical, already-accepted separator set — just repeated — so
// it stays in scope here; genuinely NEW separators (colon, em dash, bare
// "and", parentheses, unicode ellipsis "…") were adversarially probed too
// and are NOT covered — see the review note this was fixed alongside.
const CLAUSE_BOUNDARY = /[,;!?\n]+|\.(?!\d)(?=\s|$)/;

// A tail that continues the SAME question — another wh-clause, optionally
// joined by a conjunction ("...and what did you change") — is coordination,
// not a new order, and must never be treated as a trailing mutation order.
const COORDINATED_QUESTION_TAIL =
  /^\s*(?:and|but|so|also|then)?\s*\b(?:what|why|how|when|which|who|whose)\b/i;

// "please"/"then"/"now"/etc. are politeness/sequencing fillers that may sit
// between the clause boundary and a genuine imperative verb ("...; please fix
// it") without disqualifying it as an order. Broadened (2026-07-29, third
// review pass on 830995e): ordinary polite-request modals ("can you fix it",
// "could you fix it") and coordinating conjunctions ("and fix it", "but
// rewrite the tests", "so rewrite the tests") are at least as common as the
// "please"-led phrasing already covered, and were an equally real regression
// vs. pre-Task-A1 baseline. The modal group optionally swallows a following
// "please" too ("can you please fix it"). Each group is independently
// optional so the whole prefix still matches zero-length when the verb sits
// bare at the tail's head ("...; fix it").
const IMPERATIVE_FILLER_PREFIX =
  /^\s*(?:(?:and|but|so)\s+)?(?:(?:can|could|would|will)\s+you\s+)?(?:please|then|now|just|go\s+ahead\s+and|ok(?:ay)?)?\s*/i;

// A mutation verb immediately followed by ", or"/", and" is a coordinated
// list item ("what did you change, add, or remove"), not a standalone
// imperative — the same list shape that fed the mutation verb into
// hasMutation upstream but is asking about several past actions, not
// ordering one.
const LIST_CONJUNCTION_AFTER = /^\s*,\s*(?:or|and)\b/i;

function hasTrailingMutationOrderAfterClauseBoundary(text: string): boolean {
  const boundaryMatch = CLAUSE_BOUNDARY.exec(text);
  if (!boundaryMatch) return false;
  const boundaryIndex = boundaryMatch.index;
  const tail = text.slice(boundaryIndex + boundaryMatch[0].length);

  // "...and what did you change" / "...why did you also fix it" continue the
  // same question rather than issuing a new order.
  if (COORDINATED_QUESTION_TAIL.test(tail)) return false;

  for (const match of tail.matchAll(MUTATION_VERB)) {
    const matchStart = match.index ?? 0;
    const matchEnd = matchStart + match[0].length;
    const globalIndex = boundaryIndex + boundaryMatch[0].length + matchStart;
    if (isNegatedMutation(text, globalIndex)) continue;

    // The verb must read as the tail's OWN imperative — at (or near, past
    // only politeness/sequencing fillers) the very start of the tail clause —
    // not a bare item buried in a coordinated list ("...change, add, or
    // remove"), where the "add"/"remove" verbs have other list content
    // (a preceding item, or a trailing ", or") around them.
    const beforeVerb = tail.slice(0, matchStart).replace(IMPERATIVE_FILLER_PREFIX, "").trim();
    if (beforeVerb.length > 0) continue;

    // English imperatives are never bare -ing forms: "Fix it" is a command,
    // "Fixing it" is a gerund phrase heading a noun clause ("Fixing it is
    // hard"). When the verb sits at the very head of the tail clause
    // (beforeVerb is empty, i.e. nothing but optional politeness filler
    // precedes it) AND the matched verb text is itself a bare -ing form, this
    // is "V-ing X is/seems/was Y" — a gerund-as-SUBJECT shape, not an order.
    // 2026-07-29 (whole-branch review): "why did you pick that library,
    // adding dependencies always has tradeoffs" matched "adding" here and
    // misclassified as full_execution — the exact bug class Task A1 targeted,
    // reproduced through this trailing-order escape hatch instead of the
    // original MUTATION_VERB hit.
    // This is deliberately checked only when beforeVerb is empty: a real
    // gerund-COMPLEMENT order such as "please keep implementing this" already
    // fails the beforeVerb check above ("keep" is not part of
    // IMPERATIVE_FILLER_PREFIX, so beforeVerb is "keep", not empty) and never
    // reaches this branch — so this exclusion cannot regress that shape.
    if (/ing$/i.test(match[0])) continue;

    const afterVerb = tail.slice(matchEnd, matchEnd + 20);
    if (LIST_CONJUNCTION_AFTER.test(afterVerb)) continue;

    return true;
  }
  return false;
}

/**
 * Classify the raw current user message into the capability class the turn
 * requires. Precedence (first match wins):
 *   1. conversational  — trivial greeting/ack (delegates to turn-triage).
 *   2. full_execution  — an unnegated mutation verb is present.
 *   3. workspace_read  — a concrete path is named, OR a read verb + a workspace
 *                        noun co-occur.
 *   4. answer_only     — everything else.
 *
 * Misclassification bias is intentional: ambiguous-with-path turns land in
 * workspace_read (read-only tools), which is the SAFE side. Only an explicit,
 * unnegated mutation verb unlocks full_execution.
 */
export function classifyTurnRequirements(message: string): TurnRequirementResult {
  const text = (message || "").trim();
  const signals: string[] = [];

  if (isTrivialConversationalTurn(text)) {
    return { requirement: "conversational", signals: ["trivial_conversational"] };
  }

  // Pasted tool-call JSON is quoted DATA to analyze, not an instruction to run
  // the tool and not proof that the surrounding turn targets its embedded path.
  // Authority is derived only from the user's language outside the exemplar.
  const masked = maskToolCallExemplars(text);
  const intentText = masked.text;
  if (masked.found) signals.push("tool_call_exemplar");

  const pathSignal = detectPath(intentText);
  if (pathSignal) signals.push(`path:${pathSignal}`);
  const mutationMatches = [...intentText.matchAll(MUTATION_VERB)];
  const negatedMutationMatches = mutationMatches.filter((match) =>
    isNegatedMutation(intentText, match.index ?? 0)
  );
  const hasMutation = mutationMatches.some((match) =>
    !isNegatedMutation(intentText, match.index ?? 0)
  );
  const hasNegatedMutation = negatedMutationMatches.length > 0 || NEGATED_MUTATION_NOUN.test(intentText);
  const hasReadVerb = READ_VERB.test(intentText);
  const hasDeepReadIntent = DEEP_READ_INTENT.test(intentText);
  const hasStrongWorkspace = STRONG_WORKSPACE.test(intentText);
  const hasWeakWorkspace = WEAK_WORKSPACE.test(intentText);
  const hasWorkStartCommand = WORK_START_COMMAND.test(intentText);
  if (hasNegatedMutation) signals.push("negated_mutation");
  if (hasMutation) signals.push("mutation_verb");
  if (hasReadVerb) signals.push("read_verb");
  if (hasDeepReadIntent) signals.push("deep_read_intent");
  if (hasStrongWorkspace) signals.push("strong_workspace");
  if (hasWeakWorkspace) signals.push("weak_workspace");
  if (hasWorkStartCommand) signals.push("work_start_command");

  // The deep-read escape hatch is checked FIRST: it is advertised as
  // explicitly read-only even when the sentence says "perform" or "executing
  // read_file" — and with gerund mutation verbs now matched, "executing"
  // would otherwise steal the hatch into full_execution.
  if (hasDeepReadIntent) {
    return { requirement: "workspace_read", signals };
  }

  // Retrospective questions are answered, not executed. Checked before the
  // mutation branch because their verb ("implementing", "change") is exactly
  // what would otherwise grant execution authority.
  const isRetrospectiveQuestion = RETROSPECTIVE_QUESTION.test(intentText);
  const trailingMutationOrder = isRetrospectiveQuestion &&
    hasTrailingMutationOrderAfterClauseBoundary(intentText);
  if (isRetrospectiveQuestion && trailingMutationOrder) {
    signals.push("trailing_mutation_order_after_boundary");
  } else if (isRetrospectiveQuestion) {
    signals.push("retrospective_question");
    return {
      requirement: pathSignal || hasStrongWorkspace ? "workspace_read" : "answer_only",
      signals,
    };
  }

  // Unnegated mutation intent wins outright — even with a path present,
  // "fix C:\x.ts" is a change request, not a read. Negated mutation language
  // remains observable in signals but cannot grant write/command authority.
  if (hasMutation && !asksOnlyForAbstractDeliverables(intentText, mutationMatches)) {
    return { requirement: "full_execution", signals };
  }

  // Commencement verb + work noun ("begin … implementation of phase 1",
  // "Now complete phase 2") is an order to do the work even though no
  // mutation VERB is present. Checked after the mutation verbs so their
  // negation semantics stay authoritative, before the anchored work-start
  // shortcut because this variant also matches mid-sentence.
  const commencement = findWorkCommencement(intentText);
  if (commencement) {
    signals.push("work_commencement");
    return { requirement: "full_execution", signals };
  }

  if (hasWorkStartCommand) {
    return { requirement: "full_execution", signals };
  }

  // Workspace inspection when: a concrete path is named, OR a strong workspace
  // reference is present (repo/codebase/"this folder" — implies inspection on
  // its own), OR a read verb targets a weak workspace noun ("read the file").
  if (VERIFY_WORK_ITEM.test(intentText)) signals.push("verify_work_item");
  if (
    pathSignal ||
    hasStrongWorkspace ||
    (hasReadVerb && hasWeakWorkspace) ||
    VERIFY_WORK_ITEM.test(intentText)
  ) {
    return { requirement: "workspace_read", signals };
  }

  return { requirement: "answer_only", signals: signals.length ? signals : ["default_answer_only"] };
}

// ── Task kind derivation ──

/** Research intent: the turn is about finding things out from the network. */
const RESEARCH_MARKERS =
  /\b(research|fact[- ]check|look\s+up|search\s+(?:the\s+)?(?:web|online|internet)|google|find\s+(?:out\s+)?(?:online|sources?)|cite\s+sources?|latest\s+news|according\s+to\s+the\s+web)\b/i;

/** Command intent: the turn is about RUNNING something, not reading files. */
const COMMAND_MARKERS =
  /\b(run|execute|invoke|launch|build|compile|install|npm\s+\w+|bun\s+\w+|cargo\s+\w+|pytest|make\b|shell\s+command|command\s+line)\b/i;

/**
 * Decide WHICH evidence floor a turn should be held to.
 *
 * Deliberately conservative: `workspace` is the default and the only kind that
 * demands file reads, so a misread here can loosen a floor but never invents
 * evidence — every floor still requires successful result records.
 */
export function deriveEvidenceTaskKind(message: string): "workspace" | "research" | "command" | "mixed" {
  const research = RESEARCH_MARKERS.test(message);
  const command = COMMAND_MARKERS.test(message);
  const workspace = hasWorkspaceSignal(message);

  if (research && (workspace || command)) return "mixed";
  if (command && workspace) return "mixed";
  if (research) return "research";
  if (command) return "command";
  return "workspace";
}
