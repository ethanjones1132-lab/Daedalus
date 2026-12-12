import type { ImpliedWhy, TaskKind, Tier } from "./types";

export const TIER_XS_ENABLED = true;

const EMPTY_WORKSPACE_LARGE = /\b(readme|separate (?:files|modules))\b/i;

export function countBehaviours(request: string): number {
  let count = 0;
  for (const sentence of request.split(/[.!?;]\s+/)) {
    for (const piece of sentence.split(/,\s*(?:and\s+|or\s+)?|\s+and\s+/)) {
      const trimmed = piece.trim();
      if (trimmed === "") continue;
      if (trimmed.split(/\s+/).filter((word) => word.length > 0).length >= 3) count += 1;
    }
  }
  return count;
}

export function classifyTier(input: {
  kind: TaskKind;
  fileCount: number;
  request: string;
  baselineFailedLocated: boolean;
  xsEnabled?: boolean;
}): { tier: Tier; reasons: string[] } {
  const xsEnabled = input.xsEnabled ?? TIER_XS_ENABLED;
  if (input.kind === "fix" && input.baselineFailedLocated && xsEnabled) {
    return { tier: "XS", reasons: ["fix with located failing baseline"] };
  }
  if (input.fileCount === 0) {
    const behaviours = countBehaviours(input.request);
    if (EMPTY_WORKSPACE_LARGE.test(input.request)) {
      return { tier: "L", reasons: ["empty workspace requesting README or separate files/modules"] };
    }
    if (behaviours > 8) {
      return { tier: "L", reasons: [`empty workspace with more than 8 behaviours (${behaviours})`] };
    }
    if (behaviours <= 2) {
      return { tier: "S", reasons: [`empty workspace with at most 2 behaviours (${behaviours})`] };
    }
    return { tier: "M", reasons: [`empty workspace with ${behaviours} behaviours`] };
  }
  if (input.kind === "fix") {
    return {
      tier: "S",
      reasons: [input.baselineFailedLocated && !xsEnabled
        ? "fix with located failing baseline but XS is disabled"
        : "fix without located failing baseline"],
    };
  }
  if (input.kind === "change") {
    const behaviours = countBehaviours(input.request);
    if (behaviours <= 4) {
      return { tier: "S", reasons: [`change with at most 4 behaviours (${behaviours})`] };
    }
    return { tier: "M", reasons: [`change with more than 4 behaviours (${behaviours})`] };
  }
  return { tier: "M", reasons: ["default"] };
}

export const TIER_BUDGET: Record<Tier, {
  frameMaxTokens: number;
  planMaxTokens: number;
  examples: number;
  namedTests: number;
  judged: number;
  constraints: number;
  impliedBuild: number;
  extras: number;
  planSteps: number;
}> = {
  XS: { frameMaxTokens: 0, planMaxTokens: 0, examples: 0, namedTests: 0, judged: 0, constraints: 0, impliedBuild: 0, extras: 0, planSteps: 0 },
  S: { frameMaxTokens: 1600, planMaxTokens: 0, examples: 4, namedTests: 3, judged: 3, constraints: 3, impliedBuild: 2, extras: 0, planSteps: 0 },
  M: { frameMaxTokens: 2400, planMaxTokens: 1300, examples: 6, namedTests: 4, judged: 4, constraints: 3, impliedBuild: 4, extras: 3, planSteps: 6 },
  L: { frameMaxTokens: 3000, planMaxTokens: 1700, examples: 8, namedTests: 4, judged: 5, constraints: 3, impliedBuild: 6, extras: 4, planSteps: 8 },
};

export function impliedCap(kind: TaskKind, tier: Tier): number {
  if (kind === "build") return TIER_BUDGET[tier].impliedBuild;
  if (kind === "change") return Math.min(1, TIER_BUDGET[tier].impliedBuild);
  return 0;
}

export function impliedMenu(kind: TaskKind): ImpliedWhy[] {
  if (kind === "build") {
    return [
      "first_run",
      "empty_input",
      "bad_input",
      "error_message",
      "help",
      "persistence",
      "install_and_import",
      "phone_width",
      "restart",
    ];
  }
  if (kind === "change") return ["existing_behaviour", "empty_input", "bad_input"];
  if (kind === "fix") return ["existing_behaviour"];
  return [];
}
