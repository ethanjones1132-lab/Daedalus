import { MAX_ATTACHMENTS, MIN_ATTACHMENT_MS, type AttachmentEvidence, type SelectorLoopResult } from "../selector-loop";
import { renderStateCard, setPlan, type StateCardBudget, type WorkLedger } from "../work-ledger";
import { criterionStatus, openCriteria, passingCount, recordDecision } from "./ledger";
import { evaluateMove, normalizeCauseRef } from "./decide";
import { renderStageReport } from "./deliver";
import type { Criterion, StageDecision, StageName, TaskKind } from "./types";
import { qualityFor } from "./quality";
import { renderPlanCard, stepDone } from "./plan";
import { renderFacts } from "./survey";
import { renderStageReviewCard } from "./review-card";
import { reviewEvidenceNote, verifyVerdicts } from "./review-verdicts";

export interface StageLoopInput {
  request: string; signal: AbortSignal; deadlineAt: number; liveDeadlineAt?: () => number; now?: () => number;
  ledger: () => WorkLedger; onState(update: (ledger: WorkLedger) => WorkLedger): void;
  contentHash: () => Promise<string>; gaps: readonly string[];
  runAttachment(harnessId: "planner" | "worker", brief: string): Promise<AttachmentEvidence>;
  review(card: string, standards: string): Promise<{ action: "deliver" | "continue" | "stop_blocked"; next?: string; needsUser?: string } | undefined>;
  /** Tiered + flagged only: replace the segment review with app-verified structured citations. */
  reviewVerdicts?: boolean;
  /** Supplies the structured reply and whether it was clipped at the token limit. */
  askReviewVerdicts?: (input: { card: string; currentHash: string }) => Promise<{ raw: string; truncated: boolean } | undefined>;
  trace(stage: StageName, inputRefs: string[], output: unknown, usage?: { promptTokens?: number; completionTokens?: number; durationMs?: number }): void;
  planAtStart: boolean;
  qualityCore: boolean;
  /** Put at the head of the first worker brief only (the baseline check the app ran before the worker). */
  startNote?: string;
  /** Front-stage replan: draft replacement steps for `reason` and store them on the ledger. */
  replan?: (reason: string) => Promise<void>;
}

export const STAGE_WORKER_GUIDE = [
  "Run checks yourself with `run_check` whenever a step should be testable.",
  "Fix located errors at their file and line.",
  "Read only the lines you need with `read_file` offset and limit, then change them with `edit_lines`, using the `sha8` from the read footer.",
  "Create new files with `write_file`; never re-read a file you just wrote or edited, because the result shows the new lines and `sha8`.",
  "Finish with exactly one move.",
  "Use `review` only when every criterion has a passing run on the current files.",
  "When stuck, use `deliver_partial` with a cause (record id, criterion id or gap).",
  "Use `ask` only for a permission, credential or fact only the owner can give.",
  "Criteria: id · method · text. Methods: command (`run_check`), browser_probe, file_present, judged_at_review.",
  "Contract commands: use the supplied command IDs and argv exactly as listed in the state card; do not invent commands.",
].join("\n");

// Tiered ledgers only (R2): the contract at the current hash. A quote-origin
// criterion already passing at the start keeps that label only while it still
// passes; a current regression reads red again.
function liveCriterionLine(ledger: WorkLedger, criterion: Criterion, currentHash: string): string {
  const { status } = criterionStatus(ledger, criterion, currentHash);
  if (status === "not_judged") return `${criterion.id} · judged · the reviewer will ask: ${criterion.text}`;
  const method = criterion.method.kind === "judged_at_review" ? "judged"
    : criterion.method.kind === "command" ? `command:${criterion.method.commandId}`
      : criterion.method.kind;
  const quoteAtStart = criterion.origin !== undefined && "quote" in criterion.origin
    && (ledger.greenAtStart ?? []).includes(criterion.id);
  const statusLabel = status === "passed" && quoteAtStart
    ? "already passing at the start"
    : status === "passed" ? "green"
      : status === "failed" || status === "open" ? "red"
        : status === "contested" ? "contested"
          : "judged";
  return `${criterion.id} · ${method} · ${statusLabel} · ${criterion.text}`;
}

type StructuredReviewResult =
  | { action: "deliver"; note: string }
  | { action: "continue"; note: string }
  | { action: "partial"; note: string; cause: string; forcePartial: boolean };

function renderConstraints(ledger: WorkLedger): string {
  const lines: string[] = [];
  for (const criterion of ledger.criteria ?? []) {
    const method = criterion.method;
    if (method.kind === "unchanged") lines.push(`- do not change ${method.path}`);
  }
  if (ledger.sizeHint === "minimal") {
    lines.push("- keep the change minimal: only what the request needs, no extra guards, comments or refactors");
  }
  return lines.length > 0 ? ["Limits set by the request:", ...lines].join("\n") : "";
}

export async function runStageLoop(input: StageLoopInput): Promise<SelectorLoopResult> {
  const now = input.now ?? Date.now;
  let attachments = 0;
  let replans = input.ledger().replans ?? 0;
  let reviewSendBacks = input.ledger().reviewSendBacks ?? 0;
  let lastDecision: StageDecision | null = null;
  let lastRefusal = "";
  let changedFiles: string[] = [];
  let reviewFlags: string[] = [];
  let currentHash = "";
  let previousWorkerKind: TaskKind | undefined;
  let startNoteSent = false;
  const deadline = () => {
    const live = input.liveDeadlineAt?.();
    return typeof live === "number" && Number.isFinite(live) ? live : input.deadlineAt;
  };
  const trace = (stage: StageName, refs: string[], output: unknown, usage?: { promptTokens?: number; completionTokens?: number; durationMs?: number }) =>
    input.trace(stage, refs, output, usage);
  const announcedStepIds = new Set<string>();
  const announceDoneSteps = (snapshot: WorkLedger, hash: string): void => {
    const steps = snapshot.steps ?? [];
    if (steps.length === 0) return;
    const tiered = snapshot.tier !== undefined;
    for (const step of steps) {
      if (!stepDone(snapshot, step, hash)) continue;
      if (tiered) {
        // V2 steps trace once per step id, with the criteria they turn green.
        if (announcedStepIds.has(step.id)) continue;
        announcedStepIds.add(step.id);
        const closes = [...(step.closes ?? [])];
        const redAtStart = [...(step.redAtStart ?? [])];
        trace("plan", [step.id], { stepId: step.id, closes, redAtStart, held: redAtStart.length > 0 });
        continue;
      }
      // Legacy steps keep the prediction/observation trace exactly as it was.
      const legacy = step as unknown as { prediction?: unknown; observation?: unknown };
      const prediction = typeof legacy.prediction === "string" ? legacy.prediction : "";
      const observation = typeof legacy.observation === "string" ? legacy.observation : "";
      const key = `${step.id}|${observation}|${prediction}`;
      if (announcedStepIds.has(key)) continue;
      announcedStepIds.add(key);
      trace("plan", [step.id], { stepId: step.id, prediction, observation, observed: "pass" });
    }
  };
  const finish = async (outcome: "done" | "partial", cause: string | null, final: boolean, code?: string): Promise<SelectorLoopResult> => {
    if (!currentHash) currentHash = await input.contentHash();
    const ledger = input.ledger();
    const text = renderStageReport({ ledger, currentHash, outcome, cause, decision: lastDecision, changedFiles, reviewFlags });
    return { kind: "done", subtype: outcome === "done" ? "success" : "partial", text, final, ...(code ? { code, reason: code } : {}) };
  };
  const stateCard = (audience: "maker" | "review") => {
    const remaining = Math.max(0, deadline() - now());
    const budget: StateCardBudget = { segmentsLeft: 1, segmentMsLeft: remaining, sessionMsLeft: remaining, attachmentsLeft: MAX_ATTACHMENTS - attachments };
    return renderStateCard(input.ledger(), { audience, budget });
  };
  /**
   * Structured review, only on tiered ledgers with the flag and ask supplied.
   * `gateHash` is the hash the card and the gate were judged on. A fresh hash
   * before the ask must still match it, and a second hash after the ask and a
   * third after verification must match the reviewed hash: content moving at
   * any point discards the evidence and never yields a success. Unverifiable
   * citations are stored only for that one unchanged hash.
   */
  const structuredReview = async (card: string, gateHash: string): Promise<StructuredReviewResult | null> => {
    if (!input.reviewVerdicts || !input.askReviewVerdicts || input.ledger().tier === undefined) return null;
    const reviewedHash = await input.contentHash();
    if (reviewedHash !== gateHash) {
      currentHash = reviewedHash;
      return { action: "partial", note: "", cause: "workspace changed before the review", forcePartial: true };
    }
    const asked = await input.askReviewVerdicts({ card, currentHash: reviewedHash });
    const afterHash = await input.contentHash();
    if (afterHash !== reviewedHash) {
      currentHash = afterHash;
      return { action: "partial", note: "", cause: "workspace changed during the review", forcePartial: true };
    }
    if (!asked || typeof asked.raw !== "string" || asked.raw.trim() === "") {
      return { action: "partial", note: "", cause: "review returned no reply", forcePartial: true };
    }
    if (asked.truncated) {
      return { action: "partial", note: "", cause: "review reply was clipped", forcePartial: true };
    }
    const checked = verifyVerdicts({
      raw: asked.raw, ledger: input.ledger(), root: input.ledger().workspace, currentHash: reviewedHash,
    });
    const persistHash = await input.contentHash();
    if (persistHash !== reviewedHash) {
      currentHash = persistHash;
      return { action: "partial", note: "", cause: "workspace changed during the review", forcePartial: true };
    }
    input.onState((ledger) => ({ ...ledger, verdicts: [...(ledger.verdicts ?? []), ...checked.verdicts] }));
    const criteriaById = new Map((input.ledger().criteria ?? []).map((criterion) => [criterion.id, criterion]));
    const anyNo = checked.verdicts.some((verdict) => verdict.verified && verdict.verdict === "no");
    const judgedNo = checked.verdicts.some((verdict) =>
      verdict.verified && verdict.verdict === "no" && criteriaById.get(verdict.criterionId)?.contested === undefined);
    const defect = checked.defects.some((item) => item.verified);
    if (!anyNo && !defect) return { action: "deliver", note: "" };
    const note = reviewEvidenceNote(checked);
    if (reviewSendBacks < 1) return { action: "continue", note };
    // A second review never sends back. An upheld example contest stays
    // disputed, so only a verified no on a judged requirement or a verified
    // defect turns the honest second delivery into a partial one.
    return { action: "partial", note, cause: "review confirmed a verified problem", forcePartial: judgedNo || defect };
  };

  const attach = async (harnessId: "planner" | "worker", firstLine = ""): Promise<{ evidence: AttachmentEvidence; quality: string[] } | null> => {
    if (input.signal.aborted || now() >= deadline()) return null;
    if (attachments >= MAX_ATTACHMENTS || deadline() - now() < MIN_ATTACHMENT_MS) return null;
    const ledger = input.ledger();
    const kind = ledger.taskKind ?? "change";
    if (harnessId === "worker") {
      if (previousWorkerKind !== undefined && previousWorkerKind !== kind) {
        trace("decide", [], { taskKind: { from: previousWorkerKind, to: kind } });
      }
      previousWorkerKind = kind;
    }
    const quality = input.qualityCore
      ? qualityFor(harnessId === "worker" ? "worker" : "planner", kind)
      : { text: "", pages: [] as string[] };
    // Worker briefs on tiered ledgers sample one hash and then read one
    // ledger snapshot for every section below; every other brief keeps
    // today's rendering byte for byte.
    const live = harnessId === "worker" && ledger.tier !== undefined;
    let briefLedger = ledger;
    let liveHash = currentHash;
    if (live) {
      liveHash = await input.contentHash();
      currentHash = liveHash;
      briefLedger = input.ledger();
    }
    const criteria = (briefLedger.criteria ?? []).map((criterion) => {
      if (live) return liveCriterionLine(briefLedger, criterion, liveHash);
      const method = criterion.method.kind === "command" ? `command:${criterion.method.commandId}` : criterion.method.kind;
      return `${criterion.id} · ${method} · ${criterion.text}`;
    });
    const commands = (briefLedger.commands ?? []).map((command) => `${command.id}: ${JSON.stringify(command.argv)}`);
    const contract = [
      criteria.length > 0
        ? `${live ? "Criteria (id · method · status · text):" : "Criteria (id · method · text):"}\n${criteria.join("\n")}`
        : "Criteria: none",
      commands.length > 0 ? `Contract commands:\n${commands.join("\n")}` : "Contract commands: none",
    ].join("\n");
    const constraints = live ? renderConstraints(briefLedger) : "";
    const extrasLine = live && briefLedger.taskKind === "build" && (briefLedger.extras?.length ?? 0) > 0
      && openCriteria(briefLedger, liveHash).length === 0
      ? `All required items pass. Optional extras, only if each keeps every item green: ${briefLedger.extras!.join("; ")}`
      : "";
    let factsText = "";
    let planCard = "";
    if (live) {
      // Same sampled hash and snapshot as the contract above: no re-read, no
      // second hash just for facts/plan.
      if (briefLedger.steps?.length) announceDoneSteps(briefLedger, liveHash);
      if (briefLedger.facts) {
        const rendered = renderFacts(briefLedger.facts, liveHash, 400);
        factsText = briefLedger.facts.contentHash !== liveHash
          ? rendered.split("\n").filter((line) => !line.startsWith("Files:")).join("\n")
          : rendered;
      }
      if (briefLedger.steps?.length) planCard = renderPlanCard(briefLedger, liveHash);
    } else if (harnessId === "worker" && (ledger.facts || ledger.steps?.length)) {
      const attachHash = await input.contentHash();
      currentHash = attachHash;
      const fresh = input.ledger();
      if (fresh.steps?.length) announceDoneSteps(fresh, attachHash);
      if (fresh.facts) {
        const rendered = renderFacts(fresh.facts, attachHash, 400);
        factsText = fresh.facts.contentHash !== attachHash
          ? rendered.split("\n").filter((line) => !line.startsWith("Files:")).join("\n")
          : rendered;
      }
      if (fresh.steps?.length) planCard = renderPlanCard(fresh, attachHash);
    }
    const brief = [firstLine, quality.text, STAGE_WORKER_GUIDE, constraints,
      contract, factsText, planCard, extrasLine, stateCard("maker"), `Request: ${input.request}`].filter(Boolean).join("\n\n");
    const evidence = await input.runAttachment(harnessId, brief);
    attachments += 1;
    if (evidence.written_paths) changedFiles = [...new Set([...changedFiles, ...evidence.written_paths])];
    if (harnessId === "planner" && evidence.narrative?.trim()) input.onState((current) => setPlan(current, evidence.narrative!.trim()));
    trace("build", evidence.written_paths ?? [], { ...evidence, quality: quality.pages });
    if (harnessId === "worker" && input.ledger().steps?.length) {
      const postHash = await input.contentHash();
      currentHash = postHash;
      announceDoneSteps(input.ledger(), postHash);
    }
    return { evidence, quality: quality.pages };
  };

  try {
    if (input.planAtStart) {
      const plan = await attach("planner");
      if (!plan) return await finish("partial", "The turn deadline was reached.", false, "segment_budget");
      trace("plan", [], { narrative: plan.evidence.narrative ?? "", quality: plan.quality });
    }
    while (attachments < MAX_ATTACHMENTS) {
      if (input.signal.aborted) return await finish("partial", "The turn was cancelled.", false, "cancelled");
      if (now() >= deadline() || deadline() - now() < MIN_ATTACHMENT_MS) return await finish("partial", "The turn deadline was reached.", false, "segment_budget");
      const startNote = startNoteSent ? "" : input.startNote ?? "";
      startNoteSent = true;
      const attached = await attach("worker", [startNote, lastRefusal ? `Your last move was refused: ${lastRefusal}` : ""].filter(Boolean).join("\n\n"));
      if (!attached) return await finish("partial", "The turn deadline was reached.", false, "segment_budget");
      const evidence = attached.evidence;
      const proposed = evidence.decision ?? {
        move: "next_step", reason: "Continue work", causeRef: "", question: "", ownerOnly: "none", summary: "", howToUse: "",
      } satisfies StageDecision;
      const before = input.ledger();
      currentHash = await input.contentHash();
      const context = { ledger: before, currentHash, gaps: input.gaps };
      const decision = { ...proposed, causeRef: normalizeCauseRef(proposed.causeRef, context) };
      lastDecision = decision;
      const verdict = evaluateMove(decision, context);
      const accepted = verdict.accept;
      const refusal = accepted ? null : verdict.refusal;
      const entry = { ...decision, accepted, refusal, recordCount: before.records?.length ?? 0,
        passingCount: passingCount(before, currentHash) };
      input.onState((ledger) => recordDecision(ledger, entry));
      trace("decide", [decision.causeRef].filter(Boolean), { decision, verdict });
      if (!accepted) {
        lastRefusal = refusal ?? "Move refused";
        if ("forced" in verdict && verdict.forced === "deliver_partial") {
          trace("deliver", [], { outcome: "partial", cause: verdict.cause });
          return await finish("partial", verdict.cause, true);
        }
        continue;
      }
      lastRefusal = "";
      switch (verdict.move) {
        case "next_step": case "fix": continue;
        case "replan": {
          replans += 1;
          input.onState((ledger) => ({ ...ledger, replans }));
          if (input.replan) {
            await input.replan(decision.reason);
            continue;
          }
          const plan = await attach("planner");
          if (!plan) return await finish("partial", "The turn deadline was reached.", false, "segment_budget");
          trace("plan", [], { narrative: plan.evidence.narrative ?? "", quality: plan.quality });
          continue;
        }
        case "deliver_partial": {
          trace("deliver", [], { outcome: "partial", cause: decision.causeRef });
          return await finish("partial", decision.causeRef, true);
        }
        case "ask":
          return await finish("partial", decision.question, true, "user_blocked");
        case "review": {
          // Use the same post-worker snapshot that passed evaluateMove: the
          // Selector gate was judged on this ledger and hash, so the card must
          // not show a fresher, differently red state. Flag-off and
          // criterion-less ledgers keep today's state card byte for byte.
          const tieredWithCriteria = before.tier !== undefined && (before.criteria?.length ?? 0) > 0;
          const card = tieredWithCriteria
            ? renderStageReviewCard({ ledger: before, currentHash, request: input.request })
            : stateCard("review");
          const reviewQuality = input.qualityCore
            ? qualityFor("review", input.ledger().taskKind ?? "change")
            : { text: "", pages: [] as string[] };
          const structured = await structuredReview(card, currentHash);
          if (structured) {
            trace("review", [], { structured: true, action: structured.action,
              ...(structured.note ? { note: structured.note } : {}), quality: reviewQuality.pages });
            if (structured.note) reviewFlags = [...reviewFlags, structured.note];
            if (structured.action === "continue") {
              reviewSendBacks += 1;
              input.onState((ledger) => ({ ...ledger, reviewSendBacks }));
              lastRefusal = structured.note;
              continue;
            }
            if (structured.action === "partial" && structured.forcePartial) {
              trace("deliver", [], { outcome: "partial", cause: structured.cause });
              return await finish("partial", structured.cause, true);
            }
            trace("deliver", [], { outcome: "done" });
            return { ...await finish("done", null, true), completionGate: { ok: true } };
          }
          const result = await input.review(card, reviewQuality.text);
          trace("review", [], { ...(result ?? { action: "continue" }), quality: reviewQuality.pages });
          if (!result || result.action === "continue") {
            const note = result?.next?.trim() || "Review requested changes";
            reviewFlags = [...reviewFlags, note];
            reviewSendBacks += 1;
            input.onState((ledger) => ({ ...ledger, reviewSendBacks }));
            if (reviewSendBacks >= 2) {
              trace("deliver", [], { outcome: "partial", cause: "review sent the work back twice" });
              return await finish("partial", "review sent the work back twice", true);
            }
            lastRefusal = note;
            continue;
          }
          if (result.action === "stop_blocked") {
            trace("deliver", [], { outcome: "partial", cause: result.needsUser ?? "Blocked" });
            return await finish("partial", result.needsUser ?? "Blocked", true);
          }
          trace("deliver", [], { outcome: "done" });
          return { ...await finish("done", null, true), completionGate: { ok: true } };
        }
      }
    }
    return await finish("partial", "The attachment cap was reached.", false, "attachment_cap");
  } catch (error) {
    return await finish("partial", error instanceof Error ? error.message : String(error), false, "stage_failed");
  }
}
