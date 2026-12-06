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
  verifiedPaths: string[];
  nextAction: string;
  used: boolean;
}): { retry: boolean; message: string } {
  const files = input.verifiedPaths.length > 0 ? input.verifiedPaths.join(", ") : "none";
  const message = [
    "The last generation was cut off before its tool call finished, so that call was not applied.",
    `Completed files: ${files}.`,
    `Next: ${input.nextAction}`,
  ].join(" ");
  return { retry: !input.used && !toolArgumentsComplete(input.argumentsText), message };
}

export interface SeenRead {
  path: string;
  start: number;
  end: number;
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
