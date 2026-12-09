import type { HarnessRunResult } from "./controller";
import { stopCauseFrom, type StopCause } from "../orchestration/turn-budget";
import { catalogue } from "./module";
import {
  applyReport, batchCertifies, decideAuditCompletion, decideCompletion, isArtifactRequest, isPlanningOnlyRequest, parseChoice, parseFusedChoice, requestedScope, selectableHarnesses,
  type Deliverable,
} from "./selector-gate";
import { renderSensorEvidence } from "./selector-handoff";
import { browserDependencyReceipt, evaluateContract, receiptsFromSensors, type CheckReceipt, type TaskContract } from "./selector-contract";
import {
  applyMakerReport, createLedger, recordCheck, renderStateCard, setGaps, setPlan, setRefusal, setSuggestion,
  type StateCardBudget, type WorkLedger,
} from "./work-ledger";
import {
  fingerprintTextFiles,
  runBrowserInteractionVerifier,
  type BrowserRuntimeInput,
  type BrowserRuntimeReceipts,
} from "./selector-verify";

export const MAX_ATTACHMENTS = 4;
export const MIN_ATTACHMENT_MS = 60_000;
export const USER_BLOCKING_STOPS: ReadonlySet<string> = new Set(["write_denied", "cancelled"]);

const ROLE_GUIDES: Record<string, string> = {
  planner: "Read relevant instructions and code, then return an ordered plan with concrete paths and acceptance checks.",
  worker: "Inspect only the normal entry point and project manifest; read one close example only when needed, then write. Do not conduct a broad inventory. First create the smallest runnable or directly usable end-to-end slice that visibly satisfies the request. Add remaining requested behavior and focused checks after that slice exists. If the request is too large, keep the slice working and report what remains. Batch known hunks in one multi_edit per file.",
  retry: "Use the actual failure excerpt. Fix the cause narrowly and preserve the intended assertion and test coverage.",
  verify: "Read back the changed paths and check them against every requested requirement. Report missing behavior or weakened tests.",
};
const REPORT_GUIDE = "Report each delivered item as 'Done D1: <concrete evidence>' and unfinished items as 'Open D2: <remaining work>'. Reuse IDs when updating prior items.";
const MID_WORK_CHECK_GUIDE = "Run run_sensors after each change that should be testable, and fix located errors at their file and line before continuing.";

export interface AttachmentEvidence extends HarnessRunResult {
  harnessId: string;
}

export interface SelectorLoopInput {
  request: string;
  readOnly: boolean;
  planning: boolean;
  audit?: boolean;
  gaps: string[];
  requiredIds: readonly string[];
  artifact?: { path: string; verified(): Promise<boolean> };
  deadlineAt: number;
  /** Moves forward while an approval is paused. Falls back to `deadlineAt`. */
  liveDeadlineAt?: () => number;
  now?: () => number;
  /** Render the current ledger for selector and maker audiences. */
  stateCard?: (audience: "maker" | "selector", budget: StateCardBudget) => string;
  /** Apply selector state changes to the ledger shared with the maker. */
  onState?(update: (ledger: WorkLedger) => WorkLedger): void;
  signal: AbortSignal;
  choose(snapshot: string, allowed: readonly string[], timing: { deadlineAt: number; now: number }): Promise<string>;
  runAttachment(harnessId: string, brief: string): Promise<AttachmentEvidence>;
  onCheck?(line: string, fingerprint?: string): Promise<void> | void;
  onProgress?(line: string): Promise<void> | void;
  contract?: TaskContract;
  browserFiles?: () => ReadonlyArray<{ path: string; text: string }>;
  /** Test seam shared with the immediate write feedback; production uses the same runtime verifier. */
  browserVerifier?: (input: BrowserRuntimeInput) => Promise<BrowserRuntimeReceipts>;
  provenBasenames?: () => string[];
  /** Remaining time kept for checks. A new harness is not started inside this window. */
  finalizationReserveMs?: number;
  /** When set, the role reply may include one read path. Invalid replies use the normal correction. */
  fusedFirstAction?: boolean;
  /** The work session only authorizes a direct answer on its first fresh segment. */
  allowAnswer?: boolean;
  /** Session-wide budget provided by the work-session owner. */
  cardBudget?: StateCardBudget;
  sessionDeadlineAt?: number;
  /** Opt-in parsing fixes for maker deliverable reports. */
  quickFixes?: boolean;
  /** Opt-in mid-work checks: workers check their own changes before finishing. */
  midWorkChecks?: boolean;
  readFile?(filePath: string): Promise<string>;
}

export interface SelectorLoopResult {
  kind: "direct" | "done";
  subtype: "success" | "partial";
  text: string;
  code?: string;
  reason?: string;
  ledger?: WorkLedger;
  /** The last runtime-owned completion decision made for this workspace state. */
  completionGate?: { ok: true } | { ok: false; refusal: string };
  final?: boolean;
}

export async function runSelectorLoop(input: SelectorLoopInput): Promise<SelectorLoopResult> {
  const now = input.now ?? Date.now;
  let deliverables: Deliverable[] = [];
  let paths: string[] = [];
  let generation = 0;
  let certifiedGeneration = -1;
  let fullPass = false;
  let failedSensor: string | undefined;
  let sensors: AttachmentEvidence["sensors"];
  let attachments = 0;
  let attachedSinceRefusal = true;
  let choiceCorrected = false;
  let attachmentFinished = false;
  let lastReport = "";
  let reads: string[] = [];
  let primedRead = "";
  let missingWorkRecoveryUsed = false;
  let recoveryDirective: string | undefined;
  let unobservableNotes: string[] = [];
  let lastCompletionGate: SelectorLoopResult["completionGate"];
  const requested = input.audit ? requestedScope(input.request) : [];
  let fallbackLedger = createLedger({ workId: "loop", sessionId: "loop", objective: input.request, workspace: "" });
  const updateState = (update: (ledger: WorkLedger) => WorkLedger) => {
    if (!input.stateCard) fallbackLedger = update(fallbackLedger);
    input.onState?.(update);
  };

  const finish = (subtype: "success" | "partial", text: string, code?: string): SelectorLoopResult => ({
    kind: "done",
    subtype,
    text,
    ...(code ? { code, reason: code } : {}),
    ...(lastCompletionGate ? { completionGate: lastCompletionGate } : {}),
  });

  const deadline = (): number => {
    const live = input.liveDeadlineAt?.();
    return typeof live === "number" && Number.isFinite(live) ? live : input.deadlineAt;
  };

  try {
    updateState((ledger) => setGaps(ledger, input.gaps));
    for (;;) {
      if (input.signal.aborted) return finish("partial", finalText(input, deliverables, paths, sensors, "The turn was cancelled.", "cancelled", lastReport), "cancelled");
      if (now() >= deadline()) return finish("partial", finalText(input, deliverables, paths, sensors, "The turn deadline was reached.", "segment_budget", lastReport), "segment_budget");
      if (input.finalizationReserveMs !== undefined && deadline() - now() <= input.finalizationReserveMs) {
        const decision = attachments > 0
          ? await completion()
          : { ok: false as const, refusal: "The finalization window left no time for another harness." };
        if (decision.ok) return delivered();
        return finish("partial", finalText(input, deliverables, paths, sensors, decision.refusal, "finalization", lastReport), "finalization");
      }

      const actionable = Boolean(failedSensor);
      const entries = selectableHarnesses({ modules: catalogue(), readOnly: input.readOnly, actionableFailure: actionable });
      const allowed = [
        ...entries.map((entry) => entry.id),
        ...(attachments === 0 && input.allowAnswer === true ? ["answer"] : ["request_complete"]),
      ];
      const automaticRecovery = recoveryDirective;
      const millisecondsLeft = Math.max(0, deadline() - now());
      const cardBudget: StateCardBudget = {
        segmentsLeft: input.cardBudget?.segmentsLeft ?? 1,
        segmentMsLeft: millisecondsLeft,
        sessionMsLeft: input.sessionDeadlineAt !== undefined
          ? Math.max(0, input.sessionDeadlineAt - now())
          : input.cardBudget?.sessionMsLeft ?? millisecondsLeft,
        attachmentsLeft: MAX_ATTACHMENTS - attachments,
      };
      let stateCard: string;
      if (input.stateCard) {
        stateCard = input.stateCard("selector", cardBudget);
      } else {
        let snapshotLedger = fallbackLedger;
        if (deliverables.length > 0) {
          snapshotLedger = applyMakerReport(snapshotLedger, deliverables.map((item) =>
            `${item.status === "done" ? "Done" : "Open"}${/^D\d+$/.test(item.id) ? ` ${item.id}` : ""}: ${item.text}`,
          ).join("\n"), { quickFixes: input.quickFixes });
        }
        stateCard = renderStateCard(snapshotLedger, { audience: "selector", budget: cardBudget });
      }
      const snapshot = [
        `Request: ${input.request}`,
        stateCard,
        `Eligible choices: ${allowed.join(", ")}.`,
        choiceCorrected ? `The previous reply was not one of: ${allowed.join(", ")}.` : "",
      ].filter(Boolean).join("\n\n");
      const raw = automaticRecovery ? "" : await input.choose(snapshot, allowed, { deadlineAt: deadline(), now: now() });
      if (input.signal.aborted || now() >= deadline()) continue;
      const fused = !automaticRecovery && input.fusedFirstAction ? parseFusedChoice(raw, allowed) : undefined;
      let choice = automaticRecovery && allowed.includes("worker")
        ? "worker"
        : input.fusedFirstAction ? fused?.choice : parseChoice(raw, allowed);
      if (!choice) {
        if (!choiceCorrected) {
          choiceCorrected = true;
          continue;
        }
        choice = fallbackChoice(allowed, {
          audit: input.audit === true,
          readOnly: input.readOnly,
          planning: input.planning,
          actionableFailure: actionable,
        });
        if (!choice) return finish("partial", finalText(input, deliverables, paths, sensors, "The harness choice was not valid.", "invalid_choice", lastReport), "invalid_choice");
      }
      primedRead = "";
      recoveryDirective = undefined;
      if (fused?.readPath) {
        if (!input.readFile) {
          if (!choiceCorrected) {
            choiceCorrected = true;
            continue;
          }
          const fallback = fallbackChoice(allowed, {
            audit: input.audit === true,
            readOnly: input.readOnly,
            planning: input.planning,
            actionableFailure: actionable,
          });
          if (!fallback) return finish("partial", finalText(input, deliverables, paths, sensors, "The harness choice was not valid.", "invalid_choice", lastReport), "invalid_choice");
          choice = fallback;
        }
        if (input.readFile) {
          try {
            primedRead = await input.readFile(fused.readPath);
          } catch {
            if (!choiceCorrected) {
              choiceCorrected = true;
              continue;
            }
            const fallback = fallbackChoice(allowed, {
              audit: input.audit === true,
              readOnly: input.readOnly,
              planning: input.planning,
              actionableFailure: actionable,
            });
            if (!fallback) return finish("partial", finalText(input, deliverables, paths, sensors, "The harness choice was not valid.", "invalid_choice", lastReport), "invalid_choice");
            choice = fallback;
          }
        }
      }
      choiceCorrected = false;
      if (choice === "answer") return { kind: "direct", subtype: "success", text: "" };
      if (choice === "request_complete") {
        const decision = await completion();
        if (input.signal.aborted || now() >= deadline()) continue;
        if (decision.ok) return delivered();
        updateState((ledger) => setRefusal(ledger, decision.refusal));
        if (!attachedSinceRefusal) {
          return finish("partial", finalText(input, deliverables, paths, sensors, decision.refusal, "completion_refused", lastReport), "completion_refused");
        }
        attachedSinceRefusal = false;
        if (input.quickFixes && !input.audit && !input.readOnly && !input.planning) {
          recoveryDirective = `Completion was refused: ${decision.refusal}\n\nFix exactly what the refusal names, then report.`;
        }
        await input.onProgress?.(decision.refusal);
        continue;
      }
      if (attachments >= MAX_ATTACHMENTS) {
        return finish("partial", finalText(input, deliverables, paths, sensors, "The attachment cap was reached.", "attachment_cap", lastReport), "attachment_cap");
      }
      if (deadline() - now() < MIN_ATTACHMENT_MS) {
        return finish("partial", finalText(input, deliverables, paths, sensors, "Less than a minute remains, so another harness was not started.", "segment_budget", lastReport), "segment_budget");
      }
      const guide = input.audit
        ? "Return grounded findings now. For each defect, give its location and failure in one sentence, then give the later change in one sentence. Quote the exact replacement expression for a localized fix. Use supplied check evidence. Do not edit."
        : input.midWorkChecks && choice === "worker"
          ? `${ROLE_GUIDES.worker}\n${MID_WORK_CHECK_GUIDE}`
          : ROLE_GUIDES[choice] ?? "";
      const recoveryGuide = automaticRecovery ?? "";
      const recoveryLeads = input.quickFixes === true && recoveryGuide.length > 0;
      const artifactGuide = input.artifact
        ? `Read back ${input.artifact.path} after writing it, and compare the content with the source data and the request.`
        : "";
      const brief = [
        ...(recoveryLeads ? [recoveryGuide] : []),
        guide,
        ...(recoveryLeads ? [] : [recoveryGuide]),
        artifactGuide,
        primedRead ? `Already read:\n${primedRead}` : "",
        !input.audit && REPORT_GUIDE,
        `Request: ${input.request}`,
      ].filter(Boolean).join("\n\n");
      await input.onProgress?.(`Harness: ${choice}`);
      const evidence = await input.runAttachment(choice, brief);
      attachments += 1;
      attachedSinceRefusal = true;
      updateState((ledger) => setSuggestion(setRefusal(ledger, null), evidence.suggestion ?? null));
      if (evidence.written_paths && evidence.written_paths.length > 0) {
        paths = [...new Set([...paths, ...evidence.written_paths])];
        generation += 1;
        fullPass = false;
        certifiedGeneration = -1;
        if (!evidence.sensors) sensors = undefined;
      }
      attachmentFinished = !evidence.abandoned && Boolean(evidence.narrative?.trim()) &&
        (evidence.stop_reason === "passed" || evidence.stop_reason === "harness_stop" ||
          evidence.stop_reason === "max_rounds" || evidence.stop_reason === "no_progress") &&
        (choice !== "planner" || input.planning);
      if (choice === "planner" && !input.planning) {
        const plan = evidence.narrative?.trim();
        if (plan) updateState((ledger) => setPlan(ledger, plan.slice(0, 1_500)));
      } else {
        deliverables = applyReport(deliverables, evidence.narrative, { quickFixes: input.quickFixes });
      }
      if (evidence.sensors) sensors = evidence.sensors;
      if (!input.stateCard && evidence.sensors) {
        for (const sensor of evidence.sensors.sensors) {
          if (sensor.status !== "nonzero" && sensor.status !== "failed") continue;
          fallbackLedger = recordCheck(fallbackLedger, {
            id: sensor.sensor_id, outcome: "fail", fingerprint: null,
            excerpt: renderSensorEvidence({ counter_vector: {}, sensors: [sensor] }, true),
          });
        }
      }
      if (!evidence.focused && !evidence.skipped_sensors) {
        const certified = batchCertifies(evidence.sensors, input.requiredIds);
        fullPass = input.requiredIds.length > 0 && certified.fullPass;
        failedSensor = certified.failedSensor;
        if (fullPass) certifiedGeneration = generation;
      } else if (evidence.focused) {
        fullPass = false;
        failedSensor = "focused check";
      }
      if (evidence.narrative?.trim()) lastReport = evidence.narrative.trim().slice(0, input.audit ? 8_000 : 1_500);
      if (evidence.reads) reads = [...new Set([...reads, ...evidence.reads])];
      const sensorSummary = renderSensorEvidence(evidence.sensors);
      await input.onProgress?.([`Finished ${choice}.`, sensorSummary].filter(Boolean).join(" "));
      if (evidence.write_block) {
        return finish("partial", finalText(input, deliverables, paths, sensors, evidence.write_block.reason, evidence.stop_reason, lastReport, evidence.write_block.path), "write_denied");
      }
      if (input.signal.aborted) return finish("partial", finalText(input, deliverables, paths, sensors, "The turn was cancelled.", "cancelled", lastReport), "cancelled");
      if (now() >= deadline()) return finish("partial", finalText(input, deliverables, paths, sensors, "The turn deadline was reached.", "segment_budget", lastReport), "segment_budget");
      if (evidence.abandoned) return finish("partial", finalText(input, deliverables, paths, sensors, "An attachment did not stop cleanly.", evidence.stop_reason, lastReport), "attachment_abandoned");
      const decision = await completion();
      if (input.signal.aborted || now() >= deadline()) continue;
      if (decision.ok) return delivered();
      updateState((ledger) => setRefusal(ledger, decision.refusal));
      if (evidence.maker_failure?.errorCode === "generation_cut_off") {
        const code = evidence.maker_failure.errorCode;
        const detail = evidence.maker_failure.failureDetail ?? decision.refusal;
        return finish("partial", finalText(input, deliverables, paths, sensors, detail, code, lastReport), code);
      }
      if (automaticRecovery && paths.length === 0) {
        const open = deliverables.filter((item) => item.status === "open").map((item) => item.text);
        const blocker = open.length > 0 ? open.join("; ") : lastReport || decision.refusal;
        return finish("partial", finalText(input, deliverables, paths, sensors, blocker, "missing_deliverable", lastReport), "missing_deliverable");
      }
      if (!missingWorkRecoveryUsed && !input.audit && !input.readOnly && !input.planning && paths.length === 0 && attachments < MAX_ATTACHMENTS) {
        missingWorkRecoveryUsed = true;
        recoveryDirective = [
          "Recovery for the missing deliverable: the previous attachment did not record a workspace write.",
          lastReport ? `Previous attachment report (context only):\n${lastReport}` : "No prior report was returned.",
          "Do not return another survey, plan, or probe. Use at most one targeted read if needed, then write the smallest runnable or directly usable end-to-end slice now. If a concrete blocker prevents a write, report that blocker plainly.",
        ].join("\n\n");
      }
    }
  } catch (error) {
    const cause: StopCause | undefined = stopCauseFrom(error);
    if (cause === "user_cancelled" || input.signal.aborted) return finish("partial", finalText(input, deliverables, paths, sensors, "The turn was cancelled.", "cancelled", lastReport), "cancelled");
    if (cause === "segment_budget" || now() >= deadline()) return finish("partial", finalText(input, deliverables, paths, sensors, "The turn deadline was reached.", "segment_budget", lastReport), "segment_budget");
    if (cause === "stalled_model") return finish("partial", finalText(input, deliverables, paths, sensors, "The local model stopped producing semantic output.", "stalled_model", lastReport), "stalled_model");
    const message = error instanceof Error ? error.message : String(error);
    return finish("partial", finalText(input, deliverables, paths, sensors, message, "selector_failed", lastReport), "selector_failed");
  }

  async function completion() {
    const browserFiles = input.browserFiles?.();
    const browserReceipts: CheckReceipt[] = [];
    if (input.contract?.requirements.some((item) => item.verifierIds.includes("browser_interaction")) && browserFiles) {
      const fingerprint = fingerprintTextFiles(browserFiles);
      const dependencies = browserDependencyReceipt(browserFiles, fingerprint);
      browserReceipts.push(dependencies);
      await emitCheck(`Browser dependencies · ${dependencies.outcome} · ${dependencies.evidenceRef}`, fingerprint);
      await emitCheck("Browser interaction · running in an isolated local Chromium session.");
      const verify = input.browserVerifier ?? runBrowserInteractionVerifier;
      const runtime = await verify({
        files: browserFiles,
        fingerprint,
        signal: input.signal,
        budgetMs: Math.min(12_000, Math.max(0, deadline() - now())),
      });
      // A verifier without a layout receipt leaves R-layout unproven (fail closed) instead of crashing the turn.
      browserReceipts.push(runtime.entry, runtime.interaction, ...(runtime.layout ? [runtime.layout] : []));
      await emitCheck(`Browser entry · ${runtime.entry.outcome} · ${runtime.entry.evidenceRef}`, fingerprint);
      await emitCheck(`Browser interaction · ${runtime.interaction.outcome} · ${runtime.interaction.evidenceRef}`, fingerprint);
      if (runtime.layout) await emitCheck(`Browser layout · ${runtime.layout.outcome} · ${runtime.layout.evidenceRef}`, fingerprint);
    }
    const contractDecision = input.contract
      ? evaluateContract(input.contract, {
          writes: paths,
          reads,
          findings: lastReport,
          provenBasenames: [
            ...(input.provenBasenames?.() ?? []),
            ...(input.artifact && paths.length === 1 && await input.artifact.verified() ? [baseName(input.artifact.path)] : []),
          ],
          ...(input.browserFiles ? { fingerprint: fingerprintTextFiles(input.browserFiles()) } : {}),
        }, [...receiptsFromSensors(input.contract, sensors), ...browserReceipts], { quickFixes: input.quickFixes === true })
      : undefined;
    unobservableNotes = input.quickFixes === true && contractDecision?.terminal === "success"
      ? contractDecision.visible.filter((line) => line.endsWith(": no check can observe this; not verified"))
      : [];
    if (contractDecision && contractDecision.terminal !== "success") {
      const visible = contractDecision.visible.length > 0 ? ` Visible: ${contractDecision.visible.join("; ")}.` : "";
      let causes = contractDecision.gaps;
      if (input.quickFixes && causes.length === 0 && input.contract) {
        // A contract with no requirements has no id/state to name; the check
        // plan's gaps are the only real blockers and belong in the sentence.
        causes = input.contract.requirements.length === 0
          ? [`No check can verify this work: ${input.gaps.join("; ")}.`]
          : [
              ...input.contract.requirements
                .filter((requirement) => contractDecision.states[requirement.id] !== "verified")
                .map((requirement) => `${requirement.id} is ${contractDecision.states[requirement.id]}`),
              ...input.gaps,
            ];
      }
      const reason = (causes.length > 0 ? causes.join("; ") : "A requirement is still unverified").replace(/\.+$/, "");
      return rememberCompletionGate({ ok: false as const, refusal: `${reason}.${visible} Request complete was refused.` });
    }
    if (input.audit) {
      return rememberCompletionGate(decideAuditCompletion({
        report: lastReport, reads, requested, wrote: paths.length > 0,
        requiredChecks: input.requiredIds.length > 0,
        fullPass: fullPass && certifiedGeneration === generation, failedSensor,
        checksRan: input.requiredIds.every((id) => sensors?.sensors.some((sensor) =>
          sensor.sensor_id === id && typeof sensor.exit_code === "number" &&
          (sensor.status === "zero" || sensor.status === "nonzero"))),
      }));
    }
    if (!attachmentFinished) return rememberCompletionGate({ ok: false as const, refusal: "The attachment did not finish with a deliverable report." });
    const artifact = input.artifact;
    const artifactStatus = artifact && {
      path: artifact.path,
      verified: paths.length === 1 && await artifact.verified(),
    };
    return rememberCompletionGate(decideCompletion({
      deliverables, readOnly: input.readOnly, planning: input.planning, wrote: paths.length > 0,
      gaps: input.gaps, requiredChecks: input.requiredIds.length > 0,
      fullPass: fullPass && certifiedGeneration === generation, failedSensor,
      ...(artifactStatus ? { artifact: artifactStatus } : {}),
      ...(contractDecision ? { contract: contractDecision } : {}),
    }));
  }

  function rememberCompletionGate(gate: NonNullable<SelectorLoopResult["completionGate"]>) {
    lastCompletionGate = gate;
    return gate;
  }

  function delivered(): SelectorLoopResult {
    // Legacy artifact/planning classification must not exempt a targeted plan.
    const requestsDeliverable = isArtifactRequest(input.request) || /\bplan\b/i.test(input.request);
    if (!input.readOnly && !input.audit && paths.length === 0 && requestsDeliverable && !isPlanningOnlyRequest(input.request)) {
      const refusal = "No workspace write was recorded for a requested deliverable.";
      return finish("partial", finalText(input, deliverables, paths, sensors, refusal, "missing_deliverable", lastReport), "missing_deliverable");
    }
    const notes = input.quickFixes === true && unobservableNotes.length > 0 ? `\n${unobservableNotes.join("\n")}` : "";
    const report = finalText(input, deliverables, paths, sensors, undefined, undefined, lastReport) + notes;
    return finish("success", input.artifact
      ? `${report.replace("Checks: none ran.", "Command checks: none required.")}\nVerified read-back: ${input.artifact.path}.`
      : report);
  }

  async function emitCheck(line: string, fingerprint?: string): Promise<void> {
    try { await input.onCheck?.(line.slice(0, 800), fingerprint); }
    catch { /* Check display is observational and cannot change the contract result. */ }
  }

}

function baseName(file: string): string {
  return file.replace(/\\/g, "/").split("/").pop() || file;
}

function fallbackChoice(
  allowed: readonly string[],
  input: { audit: boolean; readOnly: boolean; planning: boolean; actionableFailure: boolean },
): string | undefined {
  const preferred = input.audit || input.readOnly || input.planning
    ? ["planner", "verify"]
    : input.actionableFailure
      ? ["retry", "worker", "planner", "verify"]
      : ["worker", "planner", "verify", "retry"];
  return preferred.find((id) => allowed.includes(id)) ?? (allowed.includes("answer") ? "answer" : undefined);
}

function finalText(
  input: SelectorLoopInput,
  deliverables: Deliverable[],
  paths: string[],
  sensors: AttachmentEvidence["sensors"],
  blocker?: string,
  stop?: string,
  report?: string,
  blockedPath?: string,
): string {
  const done = deliverables.filter((item) => item.status === "done").map((item) => item.text);
  const open = input.audit ? [] : deliverables.filter((item) => item.status === "open").map((item) => item.text);
  const checks = renderSensorEvidence(sensors);
  const reportText = report?.trim();
  const coveredByDeliverables = !input.audit && !blocker && done.length > 0 &&
    reportText?.split(/\r?\n/).filter((line) => line.trim()).every((line) =>
      /^[ \t]*(?:[-*][ \t]+)?Done(?:[ \t]+D\d+)?:/i.test(line));
  const findings = reportText && !coveredByDeliverables
    ? `Findings: ${reportText}`
    : blocker && !reportText ? "Findings: none reported." : "";
  const blocked = blocker
    ? `Blocked: ${blockedPath ? `${blockedPath} — ` : ""}${blocker}`
    : "";
  return [
    checks ? `Checks: ${checks.split("\n").join("; ")}.` : "",
    findings,
    done.length > 0 ? `Delivered: ${done.join("; ")}.` : "",
    paths.length > 0 ? `Changed: ${[...new Set(paths)].join(", ")}.` : "",
    !checks && (blocker || report) ? "Checks: none ran." : "",
    open.length > 0 ? `Open: ${open.join("; ")}.` : "",
    blocked,
    stop ? `Stop: ${stop}.` : "",
  ].filter((line) => line.length > 0).join("\n");
}
