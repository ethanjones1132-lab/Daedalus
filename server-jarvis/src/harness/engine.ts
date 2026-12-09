import { DEFAULT_ORCHESTRATOR_AGENTS, type OrchestratorAgent } from "../orchestration/agent-pool";
import { batchCertifies } from "./selector-gate";
import { renderSensorEvidence } from "./selector-handoff";
import { agentFamily, modelFamily, resolveHarnessAgent } from "./agents";
import type {
  HarnessControllerInput,
  HarnessMakerFailure,
  HarnessMakerUsage,
  HarnessRunResult,
  HarnessSensorBatch,
  HarnessStopReason,
  WriteBlock,
} from "./controller";
import type { StageDecision } from "./stages/types";
import {
  assessEscalationPlan, noteConsultation, reportSelfReportedStuck, resetEscalation, runConsultation,
} from "./escalation";
import { manifestHash, validateManifest, type HarnessManifest } from "./manifest";
import { getHarness, type EngineEvent, type EngineState, type HarnessRoundPolicy, type RunBudget } from "./module";
import type { HarnessRoundInput, HarnessSensorResultInput } from "./store";

export const DEFAULT_RUN_BUDGET: Readonly<RunBudget> = Object.freeze({
  max_rounds: 15, max_ms: 1_800_000, max_cloud_usd: 0.50,
});
const DEFAULT_ABANDON_WAIT_MS = 2000;
/** Largest timeout representable by setTimeout. Greater finite requests are clamped. */
export const MAX_DEADLINE_MS = 2 ** 31 - 1;

export interface EngineControl {
  state(): EngineState;
  attach(id: string, params: unknown, reason: string): void;
  switch(id: string, params: unknown, reason: string): void;
  /** Charge trusted cloud work before dispatch when its cost is absent from the maker result. */
  chargeCloud(usd: number): void;
}

export interface EngineInput extends HarnessControllerInput {
  initial: { id: string; params?: unknown };
  /** Render the current work state immediately before each maker round. */
  stateCard?: () => string;
  onControl?: (control: EngineControl) => void;
  onRound?: (policy: HarnessRoundPolicy, state: EngineState) => void;
  /**
   * Opt into the stuck-signal escalation ladder after each round's sensors.
   * Off by default so the shipped worker loop and every existing run keep
   * today's stop reasons and round counts.
   */
  escalation?: boolean;
  /** Preserve the shipped, non-switchable controller's limits and event contract. */
  legacyWorker?: boolean;
  /**
   * Chat selector mode. One attachment, no applied switch, no escalation, and
   * no checker call. Planner skips the command batch. Retry and verify return
   * after one round. Worker may use its own round cap and can stop green
   * without a Harness-page control callback.
   */
  singleAttachment?: boolean;
  /** A chat audit observes a sanctioned check before asking the read-only maker for findings. */
  audit?: boolean;
  /**
   * Live turn deadline. Approval pauses move this forward the same way the
   * outer turn budget does. A snapshot `deadline_ms` stays the fallback.
   */
  liveDeadlineAt?: () => number;
}

function attachment(id: string, params: unknown) {
  const { module, hash } = getHarness(id);
  const metadata: EngineState["attached"] = { id, version: module.version, hash, params: structuredClone(params ?? null) };
  return { module, metadata };
}

function runBudget(input: EngineInput): RunBudget {
  const configured = input.budget;
  const budget = {
    max_rounds: configured?.max_rounds ?? DEFAULT_RUN_BUDGET.max_rounds,
    max_ms: configured?.max_ms ?? DEFAULT_RUN_BUDGET.max_ms,
    max_cloud_usd: configured?.max_cloud_usd ?? DEFAULT_RUN_BUDGET.max_cloud_usd,
  };
  if (!Number.isSafeInteger(budget.max_rounds) || budget.max_rounds < 1) {
    throw new Error("Run max_rounds must be a positive safe integer");
  }
  if (!Number.isFinite(budget.max_ms) || budget.max_ms <= 0) throw new Error("Run max_ms must be a positive finite duration");
  if (!Number.isFinite(budget.max_cloud_usd) || budget.max_cloud_usd < 0) {
    throw new Error("Run max_cloud_usd must be a non-negative finite amount");
  }
  return budget;
}

/** Settle aborted steps for at most the configured wait before recording the result. */
async function waitForAbandoned(pending: Set<Promise<unknown>>, ceilingMs: number): Promise<boolean> {
  if (pending.size === 0) return false;
  const settled = Promise.allSettled([...pending]).then(() => true as const);
  let timer: ReturnType<typeof setTimeout> | undefined;
  const expired = new Promise<false>((resolve) => { timer = setTimeout(() => resolve(false), ceilingMs); });
  try { return (await Promise.race([settled, expired])) === false; }
  finally { if (timer !== undefined) clearTimeout(timer); }
}

function waitWithAbort<T>(work: Promise<T>, signal: AbortSignal): Promise<T> {
  if (signal.aborted) return Promise.reject(new Error("harness aborted"));
  return new Promise<T>((resolve, reject) => {
    const onAbort = () => reject(new Error("harness aborted"));
    signal.addEventListener("abort", onAbort, { once: true });
    work.then((value) => { signal.removeEventListener("abort", onAbort); resolve(value); }, (error) => {
      signal.removeEventListener("abort", onAbort); reject(error);
    });
  });
}

function isPassingSensorResult(result: HarnessSensorBatch["sensors"][number]): boolean {
  return result.status === "zero" && Number.isInteger(result.counter) && result.counter === 0 && result.exit_code === 0;
}

/**
 * One stored round's `round_metrics` payload: the round number plus exactly
 * the usage its maker turn reported. A value the turn never knew stays out of
 * the payload — a reader can tell "the turn reported zero tool calls" apart
 * from "the turn reported no count" — and mirroring `cost_usd` here never
 * charges it: spend accounting stays in the loop's single `addCost` call.
 */
function roundMetricsPayload(
  round: number,
  maker: Awaited<ReturnType<EngineInput["runMaker"]>>,
): { round: number; cost_usd?: number } & HarnessMakerUsage {
  const payload: { round: number; cost_usd?: number } & HarnessMakerUsage = { round };
  const toolCalls = maker?.tool_calls;
  const costUsd = maker?.cost_usd;
  if (typeof toolCalls === "number" && Number.isFinite(toolCalls)) payload.tool_calls = toolCalls;
  if (typeof costUsd === "number" && Number.isFinite(costUsd)) payload.cost_usd = costUsd;
  return payload;
}

function vectorImproved(previous: HarnessRoundInput["counter_vector"], current: HarnessRoundInput["counter_vector"]): boolean {
  const comparable = Object.keys(current).filter((key) => typeof previous[key] === "number" && typeof current[key] === "number");
  return comparable.length > 0 && comparable.every((key) => (current[key] as number) <= (previous[key] as number)) &&
    comparable.some((key) => (current[key] as number) < (previous[key] as number));
}

export interface HarnessPreCreateInput {
  manifest: HarnessManifest;
  agents?: readonly OrchestratorAgent[];
  localMakerModel?: (input: { manifest: HarnessManifest; signal: AbortSignal }) => string | undefined;
  signal?: AbortSignal;
}

/**
 * The refusals that must land before a run record exists: manifest validity and
 * the checker's independence from the maker. Shared with the start route so a
 * refused start can answer 400 with this reason instead of a 202 whose run_id
 * never becomes readable. Returns the refusal message, or undefined to start.
 */
export function harnessPreCreateRefusal(input: HarnessPreCreateInput): string | undefined {
  const checked = validateManifest(input.manifest);
  if (!checked.ok) return `Invalid harness manifest: ${checked.errors.join("; ")}`;
  const { manifest } = input;
  if (!manifest.checker.enabled) return undefined;
  const makerAgentId = manifest.maker_agent_id;
  const checkerAgentId = manifest.checker.agent_id;
  if (checkerAgentId === makerAgentId) return "checker agent must differ from maker agent";
  const agents = input.agents ?? DEFAULT_ORCHESTRATOR_AGENTS;
  const checker = resolveHarnessAgent(agents, checkerAgentId, "reviewer");
  const localModel = input.localMakerModel?.({ manifest, signal: input.signal ?? new AbortController().signal });
  const maker = localModel === undefined ? resolveHarnessAgent(agents, makerAgentId, "executor") : undefined;
  const makerFamily = localModel !== undefined ? modelFamily(localModel) : maker ? agentFamily(maker) : "";
  const checkerFamily = checker ? agentFamily(checker) : "";
  if (makerFamily && checkerFamily && makerFamily === checkerFamily) {
    return `Invalid harness manifest: checker agent "${checkerAgentId}" and maker agent "${makerAgentId}" ` +
      `resolve to the same model family "${makerFamily}"`;
  }
  return undefined;
}

export async function runEngine(input: EngineInput): Promise<HarnessRunResult> {
  const { manifest, store, legacyWorker } = input;
  const abort = new AbortController();
  const refusal = harnessPreCreateRefusal({
    manifest,
    ...(input.agents ? { agents: input.agents } : {}),
    ...(input.localMakerModel ? { localMakerModel: input.localMakerModel } : {}),
    signal: abort.signal,
  });
  if (refusal) throw new Error(refusal);
  const now = input.now ?? Date.now;
  const startedAt = now();
  const budget = runBudget(input);
  if (input.deadline_ms !== undefined && (!Number.isFinite(input.deadline_ms) || input.deadline_ms <= 0)) {
    throw new Error("deadline_ms must be a positive finite duration");
  }
  const callerDeadline = Math.min(input.deadline_ms ?? Infinity, MAX_DEADLINE_MS);
  const engineDeadline = Math.min(budget.max_ms, MAX_DEADLINE_MS);
  const deadlineMs = legacyWorker ? Math.min(input.deadline_ms ?? budget.max_ms, engineDeadline) :
    Math.min(callerDeadline, engineDeadline);
  const deadlineAt = startedAt + deadlineMs;
  if (!Number.isFinite(deadlineAt) || deadlineAt <= startedAt) throw new Error("deadline_ms must be a positive finite duration");
  const currentDeadline = (): number => {
    const live = input.liveDeadlineAt?.();
    return typeof live === "number" && Number.isFinite(live) ? live : deadlineAt;
  };
  const deadlineReason = legacyWorker || (input.deadline_ms !== undefined && callerDeadline <= engineDeadline) ? "deadline" : "run_budget";
  const manifestCap = manifest.max_cost_usd ?? Infinity;
  // A supplied run budget lowers the manifest's own cap in the fixed-worker
  // path too, and never raises it. Without one, the legacy controller keeps its
  // shipped manifest-only cap; control-aware callers keep the default budget.
  const budgetCloudCap = input.budget === undefined && legacyWorker ? Infinity : budget.max_cloud_usd;
  const cloudCap = Math.min(manifestCap, budgetCloudCap);
  const cloudStopReason = legacyWorker || manifestCap <= budget.max_cloud_usd ? "budget_exceeded" : "run_budget";
  const abandonWaitMs = input.abandon_wait_ms ?? DEFAULT_ABANDON_WAIT_MS;
  if (!Number.isFinite(abandonWaitMs) || abandonWaitMs < 0) throw new Error("abandon_wait_ms must be a non-negative finite duration");
  let attached = attachment(input.initial.id, input.initial.params);
  let queued: { attachment: typeof attached; kind: "attach" | "switch"; reason: string } | undefined;
  const run = store.createRun({ id: input.run_id, project_root: manifest.project_root, manifest_id: manifest.id, manifest_hash: manifestHash(manifest) });
  // The fixed worker controller is the shipped loop. The ladder is opt-in and
  // never changes what that controller does with its own rounds.
  const escalations = input.escalation === true && !legacyWorker && input.singleAttachment !== true;
  if (escalations) resetEscalation(run.id);
  /** A ladder switch that must hold the next boundary ahead of a scripted one. */
  let forced: { attachment: ReturnType<typeof attachment>; reason: string } | undefined;
  let timer: ReturnType<typeof setTimeout> | undefined;
  let timedOut: HarnessStopReason | undefined;
  let reason: HarnessStopReason = "max_rounds";
  let detail: string | undefined;
  let failure: string | undefined;
  /** The failed maker turn's own cause, when it carried one. */
  let makerFailure: HarnessMakerFailure | undefined;
  let abandoned = false;
  let active = false;
  let rounds = 0;
  let attachedRounds = 0;
  let attachedAt = startedAt;
  let cloudSpent = 0;
  let attachedSpend = 0;
  /** The run refused cloud spend because its budget was already exhausted. */
  let cloudBudgetRefused = false;
  let lastSensors: HarnessSensorBatch | undefined;
  let suggestion: { id: string; why: string } | undefined;
  let lastRoundFocused = false;
  let skippedSensors = false;
  let writeBlock: WriteBlock | undefined;
  let stageDecision: StageDecision | undefined;
  const narratives: string[] = [];
  const writtenPaths: string[] = [];
  const history: EngineEvent[] = [];
  const budgetLeft = (): RunBudget => ({
    max_rounds: Math.max(0, budget.max_rounds - rounds),
    max_ms: Math.max(0, currentDeadline() - now()),
    max_cloud_usd: Math.max(0, cloudCap - cloudSpent),
  });
  const state = (): EngineState => structuredClone({
    run_id: run.id, round: rounds, attached: attached.metadata, last_sensors: lastSensors, history, budget_left: budgetLeft(),
  });
  const record = (kind: EngineEvent["kind"], why: string, extra?: object) => {
    if (legacyWorker) return;
    const event: EngineEvent = { at: now(), kind, harness_id: attached.metadata.id, reason: why,
      detail: { attached: structuredClone(attached.metadata), budget_left: budgetLeft(), round: rounds, ...extra } };
    store.appendEvent({ run_id: run.id, event_type: kind, payload: event });
    history.push(event);
  };
  const queue = (kind: "attach" | "switch", id: string, params: unknown, why: string) => {
    if (legacyWorker) throw new Error("The fixed worker cannot switch harnesses");
    if (!active || elapsedStop()) throw new Error("Harness run is not active");
    if (typeof why !== "string" || !why.trim()) throw new Error("Harness selection requires a reason");
    queued = { attachment: attachment(id, params), kind, reason: why };
  };
  const addCost = (usd: number) => {
    cloudSpent = store.addRunCost({ run_id: run.id, cost_usd: usd });
    attachedSpend += usd;
  };
  /**
   * Spend what a boundary reported for work it already ran, unless the run has
   * no cloud budget left. A zero cap binds before the first cloud call: the
   * ledger is not raised and the run's stop record is labelled
   * `cloud_budget: "exhausted"`. A charge that merely crosses a positive cap
   * is still written, and the spend stop then settles the run on its existing
   * budget reason, exactly as before.
   */
  const chargeReported = (usd: number | undefined): void => {
    if (typeof usd !== "number" || !Number.isFinite(usd) || usd <= 0) return;
    if (cloudSpent >= cloudCap) { cloudBudgetRefused = true; return; }
    addCost(usd);
  };
  const control: EngineControl = {
    state,
    attach: (...args) => queue("attach", ...args),
    switch: (...args) => queue("switch", ...args),
    chargeCloud(usd) {
      if (!active || elapsedStop()) throw new Error("Harness run is not active");
      if (!Number.isFinite(usd) || usd < 0) throw new Error("Cloud charge must be a non-negative finite amount");
      if (cloudSpent + usd > cloudCap) throw new Error("Charge exceeds the run cloud budget");
      if (attachedSpend + usd > (attached.module.limits.max_cloud_usd ?? Infinity)) {
        throw new Error("Charge exceeds the attachment cloud budget");
      }
      if (usd > 0) addCost(usd);
    },
  };
  const attachmentDeadline = () => attachedAt + (attached.module.limits.max_ms ?? Infinity);
  const armDeadline = () => {
    if (timer !== undefined) clearTimeout(timer);
    const at = Math.min(currentDeadline(), attachmentDeadline());
    timer = setTimeout(() => {
      const stillAt = Math.min(currentDeadline(), attachmentDeadline());
      if (now() < stillAt) {
        armDeadline();
        return;
      }
      timedOut = currentDeadline() <= attachmentDeadline() ? deadlineReason : "harness_stop";
      abort.abort();
    }, Math.min(MAX_DEADLINE_MS, Math.max(0, at - now())));
  };
  const elapsedStop = (): HarnessStopReason | undefined => {
    if (input.signal?.aborted) return "cancelled";
    if (timedOut) return timedOut;
    if (now() >= currentDeadline()) return deadlineReason;
    if (now() >= attachmentDeadline()) return "harness_stop";
  };
  const spendStop = (): HarnessStopReason | undefined => {
    const attachmentCap = attached.module.limits.max_cloud_usd;
    // A cap of zero is a run that may spend nothing, so there is nothing for
    // it to have exhausted before its first call. Only a positive cap stops.
    if (cloudCap > 0 && cloudSpent >= cloudCap) return cloudStopReason;
    if (attachmentCap !== undefined && attachmentCap > 0 && attachedSpend >= attachmentCap) return "harness_stop";
  };
  const roundStop = () => elapsedStop() ?? (legacyWorker ? undefined : spendStop());
  const stepFailure = (error: unknown): HarnessStopReason => {
    const stopped = elapsedStop();
    if (stopped) return stopped;
    failure = error instanceof Error ? error.message : String(error);
    return "run_failed";
  };
  const pending = new Set<Promise<unknown>>();
  const wait = <T>(work: Promise<T>): Promise<T> => {
    pending.add(work);
    const forget = () => { pending.delete(work); };
    work.then(forget, forget);
    return waitWithAbort(work, abort.signal);
  };
  const onAbort = () => abort.abort();
  input.signal?.addEventListener("abort", onAbort, { once: true });
  if (input.signal?.aborted) abort.abort();
  armDeadline();

  let lease: { release(): void } | undefined;
  let detach: (() => void) | undefined;
  const applySelection = (change: { attachment: typeof attached; kind: "attach" | "switch" | "forced_switch"; reason: string }) => {
    const previousDetach = detach;
    detach = undefined;
    previousDetach?.();
    const from = attached.metadata;
    attached = change.attachment;
    attachedRounds = 0;
    attachedAt = now();
    attachedSpend = 0;
    armDeadline();
    record(change.kind, change.reason, { from });
    attached.module.onAttach?.(state());
    detach = () => attached.module.onDetach?.(state());
  };
  try {
    active = true;
    record("attach", "initial harness");
    attached.module.onAttach?.(state());
    detach = () => attached.module.onDetach?.(state());
    input.onControl?.(control);
    const beforeAdmission = elapsedStop();
    if (beforeAdmission) reason = beforeAdmission;
    else {
      try {
        const admission = input.admission.acquire({ workClass: "background", signal: abort.signal,
          deadlineAt: Math.min(currentDeadline(), attachmentDeadline()) }).then((acquired) => {
          if (abort.signal.aborted) acquired.release();
          else lease = acquired;
        });
        await wait(admission);
      }
      catch { reason = elapsedStop() ?? "approval_denied"; }
    }
    const baselines = Object.fromEntries(manifest.sensors.filter((sensor) => sensor.baseline !== undefined)
      .map((sensor) => [sensor.id, sensor.baseline!]));
    let previous: HarnessRoundInput["counter_vector"] | undefined = Object.keys(baselines).length ? baselines : undefined;
    const declaredSensors = new Map(manifest.sensors.map((sensor) => [sensor.id, sensor] as const));

    while (lease) {
      // The existing controller applies the manifest dollar cap only when a further round could run.
      if (legacyWorker && attachedRounds >= manifest.loop.max_rounds) break;
      const stop = elapsedStop() ?? spendStop();
      if (stop) { reason = stop; break; }
      if (rounds >= budget.max_rounds) { reason = "run_budget"; break; }
      // A forced ladder switch holds this boundary. A switch the maker queued
      // in the same round stays queued and applies at the following boundary,
      // so it cannot displace the harness the ladder just forced into place.
      if (forced) {
        const change = forced;
        forced = undefined;
        applySelection({ attachment: change.attachment, kind: "forced_switch", reason: change.reason });
      } else if (queued) {
        const change = queued;
        queued = undefined;
        applySelection({ attachment: change.attachment, kind: change.kind, reason: change.reason });
      }
      if (attachedRounds >= Math.min(manifest.loop.max_rounds, attached.module.limits.max_rounds)) break;
      rounds++;
      attachedRounds++;
      const policy = attached.module.beforeRound(state());
      // Workspace authority comes from the attached module's declaration, not
      // from any round instruction or model reply. A read-only attachment can
      // never widen its own surface for a round.
      const readOnly = attached.module.tool_access === "read_only";
      const focus = policy.sensor_ids === undefined ? undefined : new Set(policy.sensor_ids);
      if (focus && [...focus].some((id) => !declaredSensors.has(id))) throw new Error("Harness selected an undeclared sensor");
      input.onRound?.(structuredClone(policy), state());
      const beforeMaker = roundStop();
      if (beforeMaker) { reason = beforeMaker; break; }
      let auditBatch: HarnessSensorBatch | undefined;
      let briefValues = input.briefValues;
      if (input.singleAttachment && input.audit && readOnly && manifest.sensors.length > 0) {
        try { auditBatch = await wait(input.sensors({ manifest, signal: abort.signal })); }
        catch (error) { reason = stepFailure(error); break; }
        lastSensors = auditBatch;
        const afterAudit = roundStop();
        if (afterAudit) { reason = afterAudit; break; }
        briefValues = { ...briefValues, task: [briefValues?.task,
          `Runtime check evidence for this audit:\n${renderSensorEvidence(auditBatch, true)}`].filter(Boolean).join("\n\n") };
      }
      const stateCard = input.stateCard?.();
      let maker: Awaited<ReturnType<typeof input.runMaker>>;
      try {
        maker = await wait(input.runMaker({
          manifest, round: rounds, signal: abort.signal, budget_left: budgetLeft(),
          ...(stateCard !== undefined ? { stateCard } : {}),
          ...(briefValues !== undefined ? { briefValues } : {}),
          ...(policy.instructions && !input.audit ? { instructions: policy.instructions } : {}),
          ...(readOnly ? { read_only: true } : {}),
          ...(readOnly && input.audit ? { audit: true } : {}),
          ...(input.stageFinish ? { stageFinish: true } : {}),
          ...(input.onAction ? { onAction: input.onAction } : {}),
          workDeadlineAt: currentDeadline,
        }));
      } catch (error) {
        // A timeout or cancellation is the boundary's own verdict and keeps its
        // stop reason. Only an actual maker failure records the thrown cause,
        // so the stopped event says why the turn failed, not just that it did.
        reason = elapsedStop() ?? "maker_failed";
        if (reason === "maker_failed") {
          makerFailure = { failureDetail: error instanceof Error ? error.message : String(error) };
        }
        break;
      }
      const roundCost = maker?.cost_usd;
      if (typeof roundCost === "number" && Number.isFinite(roundCost) && roundCost > 0) chargeReported(roundCost);
      if (maker?.write_block) writeBlock = maker.write_block;
      if (maker?.decision) stageDecision = maker.decision;
      if (typeof maker?.narrative === "string" && maker.narrative.trim()) narratives.push(maker.narrative.trim());
      if (Array.isArray(maker?.written_paths)) {
        for (const written of maker.written_paths) {
          if (typeof written === "string" && written.trim()) writtenPaths.push(written.trim());
        }
      }
      const afterMaker = elapsedStop();
      if (afterMaker) { reason = afterMaker; break; }
      if (writeBlock) {
        reason = "write_denied";
        makerFailure = { errorCode: writeBlock.code, failureDetail: writeBlock.reason };
        break;
      }
      if (maker?.failed && maker.errorCode !== "request_limit") {
        reason = "maker_failed";
        // The delegate's real cause, never a replacement for `maker_failed`:
        // `delegate_timeout` stays visible as its own code.
        makerFailure = {
          ...(maker.errorCode !== undefined ? { errorCode: maker.errorCode } : {}),
          ...(maker.terminalStatus !== undefined ? { terminalStatus: maker.terminalStatus } : {}),
          ...(maker.failureDetail !== undefined ? { failureDetail: maker.failureDetail } : {}),
        };
        break;
      }
      // A maker that says it cannot continue is the run's own stuck report; the
      // ladder treats it as evidence rather than silently ignoring the turn.
      if (escalations && maker?.continue === false) reportSelfReportedStuck(run.id);

      lastRoundFocused = focus !== undefined && focus.size > 0;
      let batch: HarnessSensorBatch;
      if (auditBatch) {
        batch = auditBatch;
        skippedSensors = false;
      } else if (input.singleAttachment === true && (attached.module.id === "planner" || manifest.sensors.length === 0)) {
        skippedSensors = true;
        batch = { counter_vector: {}, sensors: [] };
      } else {
        skippedSensors = false;
        try { batch = await wait(input.sensors({ manifest, signal: abort.signal })); }
        catch (error) { reason = stepFailure(error); break; }
      }
      // A sensor pass that reports its own spend is charged like any other
      // model call, so the cap is checked against it before the next call.
      const sensorCost = batch.cost_usd;
      if (typeof sensorCost === "number" && Number.isFinite(sensorCost) && sensorCost > 0) chargeReported(sensorCost);
      const afterSensorsElapsed = elapsedStop();
      if (afterSensorsElapsed) { reason = afterSensorsElapsed; break; }
      lastSensors = batch;
      const round = store.appendRound({ run_id: run.id, round_number: rounds, counter_vector: batch.counter_vector });
      // The round's own usage record, written beside the round row so a run's
      // cost per solved task is computable from stored events alone. It only
      // mirrors what the maker turn reported: the spend charged above is
      // untouched, and so is this round's counter_vector.
      store.appendEvent({ run_id: run.id, event_type: "round_metrics", payload: roundMetricsPayload(rounds, maker) });
      for (const result of batch.sensors) {
        const status: HarnessSensorResultInput["status"] = isPassingSensorResult(result) ? "passed" :
          result.status === "not_applicable" ? "not_applicable" : "failed";
        store.appendSensorResult({ run_id: run.id, round_id: round.id, sensor_id: result.sensor_id, status,
          counter: result.counter, exit_code: result.exit_code ?? null, stdout: result.stdout ?? "", stderr: result.stderr ?? "" });
      }
      // Complete the round's durable evidence before stopping for spend. This
      // includes spend reported by either the maker or the sensor pass.
      const exhausted = legacyWorker ? undefined : spendStop();
      if (exhausted) { reason = exhausted; break; }
      if (!manifest.checker.enabled && !manifest.sensors.some((sensor) => sensor.required)) {
        reason = "harness_stop";
        detail = "There are no checks to verify; read the report for the maker's work.";
        break;
      }
      if (batch.sensors.some((result) => result.status === "unapproved")) { reason = "approval_denied"; break; }
      const focused = focus ? {
        sensors: batch.sensors.filter((result) => focus.has(result.sensor_id)),
        counter_vector: Object.fromEntries(Object.entries(batch.counter_vector).filter(([id]) => focus.has(id))),
      } : batch;
      const decision = attached.module.afterSensors(state(), structuredClone(focused));
      if (decision.kind === "stop") { reason = "harness_stop"; detail = decision.reason; break; }
      if (decision.kind === "suggest_switch") {
        store.appendEvent({ run_id: run.id, event_type: "suggest_switch", payload: { ...decision, round: rounds } });
        suggestion = { id: decision.id, why: decision.why };
        // A handoff is only real when the engine applies it at the next round
        // boundary. The target is validated like any other attachment, and a
        // module suggesting itself cannot spin the run. A selector attachment
        // records the advice and returns so the model can choose.
        if (input.singleAttachment === true) {
          reason = "harness_stop";
          detail = decision.why;
          break;
        }
        if (!legacyWorker && !queued && decision.id !== attached.metadata.id && !elapsedStop()) {
          queue("switch", decision.id, undefined, decision.why);
        }
      }

      // The stuck ladder runs after the module has read the round's sensors. It
      // nudges with an advisory switch first, then forces the next rung when the
      // same signal survives a round. `consult` is a bounded model call and
      // falls through to `stop_report` when DD-152's tools are absent; the ladder
      // has no orchestration rung.
      if (escalations) {
        const plan = assessEscalationPlan(state());
        if (plan.signal && plan.next) {
          if (plan.next === "stop_report") {
            reason = "harness_stop";
            detail = plan.reason ?? `stuck signal "${plan.signal}" persisted through every escalation step`;
            break;
          }
          if (plan.next === "consult") {
            if (input.consultationAllowed?.() === false) {
              reason = "harness_stop";
              detail = "consultation was not run because cloud helpers are disabled for the local backend";
              break;
            }
            const beforeConsult = elapsedStop() ?? spendStop();
            if (beforeConsult) { reason = beforeConsult; break; }
            // A run that may spend nothing cannot buy a consultation. The
            // refusal settles on the existing exhausted-cloud-budget stop and
            // labels the run's record; no request is written because no call
            // was made and there is no report to record.
            const consultBudget = budgetLeft().max_cloud_usd;
            if (consultBudget === 0) {
              cloudBudgetRefused = true;
              reason = cloudStopReason;
              detail = `cloud budget exhausted: the run has $${consultBudget.toFixed(2)} of its max_cloud_usd left, ` +
                `so the consultation was not launched`;
              break;
            }
            try {
              const consultation = await wait(runConsultation(state(), plan.signal));
              chargeReported(consultation.cost_usd);
              record("request", plan.reason ?? `consult on stuck signal "${plan.signal}"`, {
                escalation: { signal: plan.signal, step: "consult", force: plan.force },
                report: consultation.report,
              });
              noteConsultation(run.id);
            } catch (error) { reason = stepFailure(error); break; }
            const afterConsult = elapsedStop() ?? spendStop();
            if (afterConsult) { reason = afterConsult; break; }
          } else if (plan.next !== attached.metadata.id) {
            if (plan.force && !forced) {
              forced = {
                attachment: attachment(plan.next, undefined),
                reason: plan.reason ?? `forced escalation to ${plan.next} after stuck signal "${plan.signal}"`,
              };
            } else if (!plan.force && !queued) {
              store.appendEvent({ run_id: run.id, event_type: "suggest_switch", payload: {
                kind: "suggest_switch", id: plan.next, why: plan.reason ?? `stuck signal "${plan.signal}"`,
                round: rounds, escalation: { signal: plan.signal, step: plan.next, force: false },
              } });
              queue("switch", plan.next, undefined, plan.reason ?? `stuck signal "${plan.signal}"`);
            }
          }
        }
      }

      // Approvals bind the full manifest hash. A focus can narrow policy evidence,
      // while the sensor execution boundary still receives the original manifest.
      // Optional checks are evidence too. Only manifest-declared unavailable checks can be N/A.
      const evidenceComplete = (!focus || focus.size === declaredSensors.size) &&
        batch.sensors.every((result) => isPassingSensorResult(result) ||
          (result.status === "not_applicable" && declaredSensors.get(result.sensor_id)?.kind === "unavailable")) &&
        manifest.sensors.every((sensor) => batch.sensors.some((result) => result.sensor_id === sensor.id));
      if (input.singleAttachment !== true && evidenceComplete && manifest.checker.enabled && !policy.skip_checker) {
        // The checker is a model call, so the spend stop is taken before it
        // starts as well as between rounds. A run already at its cap must not
        // buy one more verdict.
        const beforeChecker = elapsedStop() ?? spendStop();
        if (beforeChecker) { reason = beforeChecker; break; }
        try {
          // The trusted execution boundary owns model selection and the independent verdict.
          const verdict = await wait(input.runChecker({
            manifest, signal: abort.signal, budget_left: budgetLeft(),
            ...(input.briefValues !== undefined ? { briefValues: input.briefValues } : {}),
          }));
          // Who reviewed, not just whether it passed. A checker cascade can
          // advance past the manifest's agent, so the event pairs the requested
          // agent with the model that actually answered. An unreported identity
          // stays null instead of borrowing the requested name.
          store.appendEvent({ run_id: run.id, event_type: "checker_verdict", payload: {
            round: rounds,
            passed: verdict.passed,
            requested_agent_id: manifest.checker.agent_id,
            model: verdict.model?.model_id ? {
              model_id: verdict.model.model_id,
              ...(verdict.model.provider !== undefined ? { provider: verdict.model.provider } : {}),
              fallback_used: verdict.model.fallback_used === true,
            } : null,
            ...(verdict.model?.model_id ? {} : { model_identity: "unavailable" }),
          } });
          // Charge the checker's own reported spend at the call site, then take
          // the spend stop again: a verdict that crossed the cap settles on the
          // existing budget reason, never on `passed`/`checker_rejected`.
          const checkerCost = verdict.cost_usd;
          if (typeof checkerCost === "number" && Number.isFinite(checkerCost) && checkerCost > 0) chargeReported(checkerCost);
          reason = elapsedStop() ?? spendStop() ?? (verdict.passed ? "passed" : "checker_rejected");
        } catch (error) { reason = stepFailure(error); }
        break;
      }
      if (input.singleAttachment === true && !focus && !manifest.checker.enabled &&
        batchCertifies(batch, manifest.sensors.filter((sensor) => sensor.required).map((sensor) => sensor.id)).fullPass) {
        reason = "passed";
        break;
      }
      if (!queued && !forced && (legacyWorker || input.onControl !== undefined) && evidenceComplete &&
        !manifest.checker.enabled && manifest.sensors.some((sensor) =>
        sensor.required && batch.sensors.some((result) => sensor.id === result.sensor_id && isPassingSensorResult(result)))) {
        reason = "passed";
        break;
      }
      if (rounds >= budget.max_rounds) { reason = "run_budget"; break; }
      if (!queued && !forced && (legacyWorker || !evidenceComplete) && manifest.loop.abort_on_no_progress && previous &&
        !vectorImproved(previous, batch.counter_vector)) {
        reason = "no_progress";
        break;
      }
      if (input.singleAttachment === true && attached.module.id !== "worker") {
        if (reason === "max_rounds") {
          reason = "harness_stop";
          detail = "attachment boundary";
        }
        break;
      }
      previous = batch.counter_vector;
    }
  } catch (error) {
    reason = "run_failed";
    failure = error instanceof Error ? error.message : String(error);
  } finally {
    active = false;
    if (timer !== undefined) clearTimeout(timer);
    input.signal?.removeEventListener("abort", onAbort);
    abandoned = await waitForAbandoned(pending, abandonWaitMs);
    lease?.release();
    try { detach?.(); }
    catch (error) {
      reason = "run_failed";
      failure ??= error instanceof Error ? error.message : String(error);
    }
    record("stop", detail ?? reason, { stop_reason: reason, abandoned, ...(makerFailure ?? {}) });
    store.appendEvent({ run_id: run.id, event_type: "stopped", payload: {
      stop_reason: reason, rounds, ...(cloudSpent > 0 ? { cost_usd: cloudSpent } : {}),
      ...(cloudBudgetRefused ? { cloud_budget: "exhausted" } : {}),
      ...(abandoned ? { abandoned: true } : {}), ...(failure !== undefined ? { error: failure } : {}),
      ...(makerFailure ?? {}),
    } });
    if (escalations) resetEscalation(run.id);
  }
  const uniquePaths = [...new Set(writtenPaths)];
  return {
    run_id: run.id,
    stop_reason: reason,
    rounds,
    ...(abandoned ? { abandoned: true } : {}),
    ...(suggestion ? { suggestion } : {}),
    ...(lastSensors ? { sensors: lastSensors } : {}),
    ...(narratives.length > 0 ? { narrative: narratives.join("\n") } : {}),
    ...(uniquePaths.length > 0 ? { written_paths: uniquePaths } : {}),
    ...(lastRoundFocused ? { focused: true } : {}),
    ...(skippedSensors ? { skipped_sensors: true } : {}),
    ...(writeBlock ? { write_block: writeBlock } : {}),
    ...(makerFailure ? { maker_failure: makerFailure } : {}),
    ...(stageDecision ? { decision: stageDecision } : {}),
  };
}
