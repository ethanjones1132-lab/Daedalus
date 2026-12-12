import { isArtifactRequest, isPlanningRequest } from "../selector-gate";
import type { WorkLedger } from "../work-ledger";
import type { TaskKind } from "./types";

const DEFECT = /\b(fix|fixes|fixing|repair|bug|bugs|broken|failing|fails|crash|crashes|crashing|wrong|regression)\b/i;
const ALWAYS_DEFECT =
  /\b(?:fail(?:ed)?|doesn't\s+work|does\s+not\s+work|don't\s+work|not\s+working|isn't\s+working|won't\s+work|stopped\s+working|off(?:\s+|-)by(?:\s+|-)one)\b|\b(?:i|we)\s+(?:can't|cannot|can\s+not)\b/i;
const BROKEN_ERROR =
  /(?:\b(?:throws|threw|throwing|thrown|getting|gets|got|returns|returned|returning|raises|raised|raising|hits|hitting)\b[^.\n]{0,40}\berror\b|\b(?:i|we|it|you)\s+(?:get|see|hit)\b[^.\n]{0,40}\berror\b|\berrors?\s+out\b|\berror\s*:|\b(?:an?|the)\s+error\s+(?:occurs|appears|happens|is thrown)\b|\b(?:Type|Reference|Syntax)Error\b)/i;
const FIX_WORD = /\b(fix|fixes|fixing|repair)\b/i;
const POLITENESS =
  /^(?:please|can\s+you|could\s+you|i\s+want\s+you\s+to|let'?s|lets|we\s+need\s+to|i'd\s+like\s+you\s+to|i\s+would\s+like\s+you\s+to)\b[\s,]*/i;
// Only verbs that open a request for something new. Verbs that often open a defect report
// ("Show me why it crashes", "Build fails when...", "Let me know why...") are left out; "build"
// counts only when it takes an object ("Build a settings page").
const FEATURE_VERB =
  /^(?:(?:wire\s+up|add|create|implement|support|introduce|write)\b|build\s+(?:a|an|the|me|us|some|another|out|new)\b|(?:show|display|return|render|log|raise|throw|emit|send|reject|validate|handle|print)\s+(?:a|an|the|some|any|that|this|each|every)\b)/i;
const SCAFFOLD_BASENAMES = new Set([
  "readme",
  "license",
  "licence",
  "brief",
  "changelog",
  "contributing",
  "notice",
]);

export function isFeatureRequest(message: string): boolean {
  let text = message.replace(/[\u2018\u2019]/g, "'").trim();
  for (;;) {
    const stripped = text.replace(POLITENESS, "").trimStart();
    if (stripped === text) break;
    text = stripped;
  }
  return FEATURE_VERB.test(text);
}

export function meaningfulFileCount(paths: readonly string[]): number {
  let count = 0;
  for (const filePath of paths) {
    const segments = filePath.split(/[\\/]+/).filter((segment) => segment.length > 0);
    if (segments.some((segment) => segment.startsWith("."))) continue;
    const basename = segments[segments.length - 1] ?? "";
    const stem = basename.replace(/\.[^.]*$/, "").toLowerCase();
    if (SCAFFOLD_BASENAMES.has(stem)) continue;
    count += 1;
  }
  return count;
}

export function classifyTaskKind(input: {
  message: string;
  fileCount: number;
  readOnly: boolean;
  audit: boolean;
  question: boolean;
  seededFailingCheck: boolean;
}): TaskKind {
  const message = input.message.replace(/[\u2018\u2019]/g, "'");
  if (input.readOnly || input.audit) return input.question ? "answer" : "review";
  if (isArtifactRequest(message) && !isPlanningRequest(message) && input.fileCount === 0) return "build";
  if (isFeatureRequest(message) && !FIX_WORD.test(message)) return "change";
  if (input.seededFailingCheck || DEFECT.test(message) || ALWAYS_DEFECT.test(message) || BROKEN_ERROR.test(message)) return "fix";
  return "change";
}

export function upgradedTaskKind(ledger: WorkLedger): TaskKind | undefined {
  if (ledger.taskKind !== "change") return undefined;
  const first = ledger.records?.[0];
  if (!first || first.outcome !== "fail") return undefined;
  if (first.kind !== "command") return undefined;
  if (ledger.files.some((file) => file.written)) return undefined;
  if (isFeatureRequest(ledger.objective)) return undefined;
  return "fix";
}
