import type { WorkLedger } from "../work-ledger";
import { criterionStatus, judgedPending, openCriteria, passingCount } from "./ledger";
import type { ExperimentRecord, StageDecision, StageMove } from "./types";

export interface MoveContext {
  ledger: WorkLedger;
  currentHash: string;
  gaps: readonly string[];
}

export type MoveVerdict =
  | { accept: true; move: StageMove }
  | { accept: false; refusal: string }
  | { accept: false; refusal: string; forced: "deliver_partial"; cause: string };

const ASK_REFUSAL = "Ask only for a permission, credential or fact only the owner can give; otherwise choose deliver_partial with a cause.";
const REPLAN_REFUSAL = "two replans without a newly passing criterion";
const PARTIAL_CAUSE_PASSES_REFUSAL = "That cause passes on the current files. If every criterion has a passing run, choose review; otherwise name the failing or open criterion, a failing record, or a gap.";
const REVIEW_OPEN_LIMIT = 6;

function oneLine(value: string): string {
  return value.replace(/[\r\n\t]+/g, " ").replace(/\s+/g, " ").trim();
}

function errorLocation(record: ExperimentRecord): string | null {
  const located = record.errors.find((error) => error.file !== null && error.line !== null);
  return located ? `${located.file}:${located.line}` : null;
}

function reviewRefusal(ctx: MoveContext): string {
  const items = openCriteria(ctx.ledger, ctx.currentHash).slice(0, REVIEW_OPEN_LIMIT).map((criterion) => {
    const text = oneLine(criterion.text);
    const { record } = criterionStatus(ctx.ledger, criterion, ctx.currentHash);
    if (!record) return `${criterion.id} (${text}; no run on the current files)`;
    const location = errorLocation(record);
    const run = `last run ${record.id} ${record.outcome}${location ? ` at ${location}` : ""}`;
    return `${criterion.id} (${text}; ${run})`;
  });
  let refusal = `Not ready for review. Open: ${items.join("; ")}`;
  if (ctx.ledger.tier !== undefined) {
    const pending = [
      ...judgedPending(ctx.ledger, ctx.currentHash),
      ...(ctx.ledger.criteria ?? []).filter((criterion) => criterionStatus(ctx.ledger, criterion, ctx.currentHash).status === "contested"),
    ].slice(0, REVIEW_OPEN_LIMIT).map((criterion) => `${criterion.id} (${oneLine(criterion.text)})`);
    if (pending.length > 0) refusal += `; will be judged at review: ${pending.join("; ")}`;
  }
  return refusal;
}

function validReferences(ctx: MoveContext): string[] {
  return [...new Set([
    ...(ctx.ledger.records ?? []).map((record) => record.id),
    ...(ctx.ledger.criteria ?? []).map((criterion) => criterion.id),
    ...ctx.gaps,
  ])];
}

function partialRefusal(ctx: MoveContext): string {
  const valid = validReferences(ctx);
  return `Deliver partial only with a cause naming a record id, criterion id or gap. Valid: ${valid.length > 0 ? valid.join(", ") : "none"}.`;
}

/** True when a cause ref names a criterion or record that passes on the current files. */
function causePassesOnCurrentFiles(ref: string, ctx: MoveContext): boolean {
  const criterion = (ctx.ledger.criteria ?? []).find((item) => item.id === ref);
  if (criterion && criterionStatus(ctx.ledger, criterion, ctx.currentHash).status === "passed") return true;
  const record = (ctx.ledger.records ?? []).find((item) => item.id === ref);
  if (record && record.outcome === "pass" && record.contentHash === ctx.currentHash) return true;
  return false;
}

/** True for a record id, a criterion id or a gap the deliver_partial and ask moves can name. */
export function resolveCauseRef(ref: string, ctx: MoveContext): boolean {
  if (!ref) return false;
  if ((ctx.ledger.records ?? []).some((record) => record.id === ref)) return true;
  if ((ctx.ledger.criteria ?? []).some((criterion) => criterion.id === ref)) return true;
  return ctx.gaps.includes(ref);
}

/**
 * The bare reference inside a cause the model wrote out in full, such as
 * `X2 · cargo_test · error · …` or `run_check X1 · browser · pass`: the first
 * token that is a record id, criterion id or gap. Returns the input unchanged
 * when it already resolves or holds no valid reference.
 */
export function normalizeCauseRef(ref: string, ctx: MoveContext): string {
  const trimmed = ref.trim();
  if (!trimmed || resolveCauseRef(trimmed, ctx)) return trimmed;
  for (const token of trimmed.split(/[\s·:;,()[\]"'`]+/)) {
    if (token && resolveCauseRef(token, ctx)) return token;
  }
  return trimmed;
}

function repeatBreaker(decision: StageDecision, ctx: MoveContext): string | null {
  const entries = ctx.ledger.decisions ?? [];
  const newest = entries[entries.length - 1];
  if (!newest) return null;
  if (newest.move !== decision.move || newest.accepted) return null;
  if (newest.recordCount !== (ctx.ledger.records ?? []).length) return null;
  return newest.refusal ?? "";
}

function replanLimitReached(ctx: MoveContext): boolean {
  const accepted = (ctx.ledger.decisions ?? []).filter((entry) => entry.move === "replan" && entry.accepted);
  if (accepted.length < 2) return false;
  const previous = accepted[accepted.length - 2]!;
  const latest = accepted[accepted.length - 1]!;
  return previous.passingCount === latest.passingCount
    && latest.passingCount === passingCount(ctx.ledger, ctx.currentHash);
}

export function evaluateMove(decision: StageDecision, ctx: MoveContext): MoveVerdict {
  const repeated = repeatBreaker(decision, ctx);
  if (repeated !== null) {
    return { accept: false, refusal: repeated, forced: "deliver_partial", cause: repeated };
  }

  switch (decision.move) {
    case "review":
      if (openCriteria(ctx.ledger, ctx.currentHash).length === 0) return { accept: true, move: "review" };
      return { accept: false, refusal: reviewRefusal(ctx) };
    case "ask":
      if (decision.ownerOnly !== "none" && decision.question.trim() !== "" && resolveCauseRef(decision.causeRef, ctx)) {
        return { accept: true, move: "ask" };
      }
      return { accept: false, refusal: ASK_REFUSAL };
    case "deliver_partial":
      if (resolveCauseRef(decision.causeRef, ctx)) {
        if (causePassesOnCurrentFiles(decision.causeRef, ctx)) {
          return { accept: false, refusal: PARTIAL_CAUSE_PASSES_REFUSAL };
        }
        return { accept: true, move: "deliver_partial" };
      }
      return { accept: false, refusal: partialRefusal(ctx) };
    case "replan":
      if (replanLimitReached(ctx)) {
        return { accept: false, refusal: REPLAN_REFUSAL, forced: "deliver_partial", cause: REPLAN_REFUSAL };
      }
      return { accept: true, move: "replan" };
    default:
      // next_step and fix are always accepted; fix stays ungated until Analyze lands.
      return { accept: true, move: decision.move };
  }
}

/** Criteria that became passed between two ledger states at their own content hashes. */
export function stageProgress(
  before: { ledger: WorkLedger; hash: string },
  after: { ledger: WorkLedger; hash: string },
): { newlyPassing: string[] } {
  const previousCriteria = new Map((before.ledger.criteria ?? []).map((criterion) => [criterion.id, criterion]));
  const newlyPassing: string[] = [];
  for (const criterion of after.ledger.criteria ?? []) {
    if (criterionStatus(after.ledger, criterion, after.hash).status !== "passed") continue;
    const previous = previousCriteria.get(criterion.id);
    if (previous && criterionStatus(before.ledger, previous, before.hash).status === "passed") continue;
    newlyPassing.push(criterion.id);
  }
  return { newlyPassing };
}

/** Newly passing criteria from a segment's own start hash to its end hash. */
export function segmentNewlyPassing(
  before: WorkLedger,
  after: WorkLedger,
  hashes: { start: string; end: string },
): string[] {
  return stageProgress(
    { ledger: before, hash: hashes.start },
    { ledger: after, hash: hashes.end },
  ).newlyPassing;
}
