import type { TaskKind } from "./types";

export type QualitySite = "worker" | "planner" | "review";

const SCOPE_LINE =
  "When the request sets its own limit (smallest edit, do not change X, only Y), that limit wins over every page.";

export const STAGE_PAGES: Record<"plan" | "build" | "decide" | "review" | "deliver", string> = {
  plan:
    "Plan (good output): small steps, riskiest unknown first. Each step names one check that can run inside this segment and what you expect it to show. Put extras after the required work, never before it.",
  build:
    "Build (good output): change only what the current step needs. Read the region before you edit it. Nothing faked: no stubs, placeholder data or hard-coded output standing in for behaviour. Prove each step with its check before moving on.",
  decide:
    "Decide (good output): one move. Name its cause by the id from the record (X3, R-entry), not the whole line. Never repeat a refused move without new evidence. When the blocker is outside the workspace (missing tool, credential), stop with deliver_partial. When every criterion has a passing run, choose review.",
  review:
    "Review (good output): judge the work against the request and the records, not against perfection. At most three findings, each specific: file, line, what to change. Say done when the work meets the request.",
  deliver:
    "Deliver (good output): claim only what a record proves. Say what is left and why. How to use is one runnable line.",
};

export const TASK_PAGES: Record<TaskKind, string> = {
  build:
    "This is a new build. Make it reliable on the real path (first run, empty and bad input); finished end to end, every control wired; fails clearly. Crafted like an expert — deliberate sizing, spacing, hierarchy and type, a coherent theme, purposeful motion. Add the detail a user expects but did not spell out. Ambitious design, each piece built in its lightest form (platform before library, system fonts before web fonts, CSS before JS). Cut any extra that breaks. " +
    SCOPE_LINE,
  fix:
    "This is a fix. Find the cause from the failure output before you edit. Make the smallest correct change there. Prove it with the check that failed. Never change a test or assertion to make it pass unless the test itself is the bug. No unrelated cleanup, renames or extra guards. " +
    SCOPE_LINE,
  change:
    "This is a change to existing work. Fit its style and structure. Touch only what the change needs. Prove the new behaviour with a check; add one if none exists. Keep everything that worked working, proven by the existing checks. " +
    SCOPE_LINE,
  review:
    "This is a review. Read only; change nothing. Findings with file and line, most severe first. Say what you did not check. " +
    SCOPE_LINE,
  answer:
    "This is a question. Answer from what you read and cite it (file:line). Say what is inferred rather than seen. " +
    SCOPE_LINE,
};

export const SITE_STAGES: Record<QualitySite, Array<keyof typeof STAGE_PAGES>> = {
  worker: ["build", "decide", "deliver"],
  planner: ["plan"],
  review: ["review"],
};

export function qualityFor(site: QualitySite, kind: TaskKind): { text: string; pages: string[] } {
  const stages = SITE_STAGES[site];

  return {
    text: [...stages.map((stage) => STAGE_PAGES[stage]), TASK_PAGES[kind]].join("\n\n"),
    pages: [...stages.map((stage) => `stage:${stage}`), `task:${kind}`],
  };
}

