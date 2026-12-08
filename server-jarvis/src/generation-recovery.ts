export function toolArgumentsComplete(text: string): boolean {
  const trimmed = text.trim();
  if (!trimmed.endsWith("}")) return false;
  try {
    const value = JSON.parse(trimmed) as unknown;
    return value !== null && typeof value === "object" && !Array.isArray(value);
  } catch {
    return false;
  }
}

/** A length-limited generation does not apply a partial tool call. One smaller edit is allowed, then the turn settles. */
export function lengthLimitRecovery(input: {
  argumentsText: string;
  lastConfirmedEffect?: { path: string; sha256: string };
  used: boolean;
}): { retry: boolean; message: string } {
  const effect = input.lastConfirmedEffect;
  const confirmed = effect ? `${effect.path} + ${effect.sha256.slice(0, 8)}` : "none";
  const message = [
    `Your last reply was cut off before a valid action. Last confirmed effect: ${confirmed}.`,
    "No tool was run and no file changed.",
    "Make one smaller, independently valid edit now.",
  ].join(" ");
  return { retry: !input.used && !toolArgumentsComplete(input.argumentsText), message };
}

export interface SeenRead {
  path: string;
  start: number;
  end: number;
}

const REPEATABLE_INSPECTION_TOOLS = new Set(["grep", "glob", "list_directory", "read_bundle"]);

function canonicalInspectionArguments(value: unknown): string {
  if (Array.isArray(value)) return `[${value.map(canonicalInspectionArguments).join(",")}]`;
  if (value !== null && typeof value === "object") {
    const object = value as Record<string, unknown>;
    return `{${Object.keys(object).sort().map((key) => `${JSON.stringify(key)}:${canonicalInspectionArguments(object[key])}`).join(",")}}`;
  }
  return JSON.stringify(value) ?? "undefined";
}

/** Whether this read-only call exactly repeats an earlier call in the same turn. */
export function repeatedInspectionCall(input: {
  name: string;
  args: unknown;
  seen: Set<string>;
}): boolean {
  if (!REPEATABLE_INSPECTION_TOOLS.has(input.name)) return false;
  const signature = `${input.name}\0${canonicalInspectionArguments(input.args)}`;
  const repeated = input.seen.has(signature);
  input.seen.add(signature);
  return repeated;
}

/** The first repeated read that adds no new lines points at the unfinished work. Later repeats stay ordinary results. */
export function repeatedReadRedirect(input: {
  path: string;
  start: number;
  end: number;
  seen: SeenRead[];
  missing: string[];
  used: boolean;
}): { redirect: boolean; note: string } {
  const contained = input.seen.some((prior) =>
    prior.path === input.path && input.start >= prior.start && input.end <= prior.end,
  );
  if (!contained || input.used) return { redirect: false, note: "" };
  const outstanding = input.missing.length > 0 ? input.missing.join(", ") : "the unfinished file";
  return {
    redirect: true,
    note: `Lines ${input.start}-${input.end} of ${input.path} were already supplied. Next: ${outstanding}.`,
  };
}

/** Redirect once after consecutive model requests that add no inspection evidence. */
export function repeatedInspectionRedirect(input: {
  previousRequestRedundant: boolean;
  currentRequestRedundant: boolean;
  missing: string[];
  used: boolean;
}): { redirect: boolean; note: string } {
  const missing = input.missing.find((item) => item.trim());
  if (!input.previousRequestRedundant || !input.currentRequestRedundant || input.used || !missing) {
    return { redirect: false, note: "" };
  }
  return {
    redirect: true,
    note: `You have already seen this. Still missing: ${missing.trim()}. Make the change now, or finish with the exact blocker.`,
  };
}
