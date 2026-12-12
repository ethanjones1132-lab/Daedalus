import { existsSync, lstatSync, realpathSync, readdirSync, readFileSync, type Dirent } from "node:fs";
import { realpath, stat } from "node:fs/promises";
import path from "node:path";
import { fingerprintFile, type ContentFingerprint } from "../orchestration/content-fingerprint";
import type { HelperLibrary } from "../code-mode/helper-types";
import type { HarnessControllerInput, HarnessMakerInput, HarnessSensorBatch } from "./controller";
import { runEngine } from "./engine";
import { isArtifactRequest, isAuditTurn, isPlanningRequest, isReadOnlyTurn } from "./selector-gate";
import { buildCheckPlan, type WorkspaceFiles } from "./selector-checks";
import { MAX_ATTACHMENTS, runSelectorLoop, type SelectorLoopResult } from "./selector-loop";
import { renderSensorEvidence } from "./selector-handoff";
import { requestHarnessChoice, SELECTOR_SYSTEM } from "./selector-model";
import { createTurnJournal, projectWorkHandoff, reportLedgerPersistenceFailure, saveLedger, type TurnJournal } from "./selector-checkpoints";
import { browserDependencyReceipt, deriveBrowserContract, deriveContract, evaluateContract, missingBrowserDependencies, receiptsFromSensors, type CheckReceipt, type ReceiptOutcome } from "./selector-contract";
import { fingerprintTextFiles, runBrowserInteractionVerifier, type BrowserRuntimeInput, type BrowserRuntimeReceipts } from "./selector-verify";
import { resolveSelectorFlags, type SelectorTrialFlags } from "./selector-flags";
import { HarnessStore, serverStateDbPath } from "./store";
import { runAcceptance } from "./stages/accept";
import { runBaselineCheck } from "./stages/baseline";
import { detectContractCommands, criteriaFromContract } from "./stages/commands";
import { runExperiment } from "./stages/experiment";
import { libraryCheckIds, runConsumerCheck, runReadmeCheck } from "./stages/library-checks";
import { createContestTool, createRunCheckTool, renderRecord } from "./stages/run-check-tool";
import { createEditLinesTool } from "./stages/edit-lines-tool";
import { addRecord, criterionStatus, recordDecision, remapSeenAfterEdit, toStageLedger } from "./stages/ledger";
import { runStageLoop } from "./stages/loop";
import { classifyTaskKind, isFeatureRequest, meaningfulFileCount } from "./stages/task-kind";
import { recordStageTrace, stageTraceStartedAt } from "./stages/traces";
import { workspaceContentHash } from "./stages/workspace-hash";
import { seenRangesCover } from "./stages/seen-ranges";
import { STAGE_BROWSER_MAX_MS } from "./selector-browser-runtime";
import { createGrantedApproval } from "./stages/grant";
import { runFront, type FrontAsk } from "./stages/front";
import { renderStepLine, runPlanV2, stepDone } from "./stages/plan";
import { requirementState } from "./stages/review-card";
import { classifyTier } from "./stages/tier";
import { requestStructured } from "./stages/structured";
import { buildReviewVerdictPrompt, collectReviewFiles, REVIEW_MAX_TOKENS, REVIEW_SCHEMA } from "./stages/review-verdicts";
import { defaultToolProbe, renderFacts } from "./stages/survey";
import { parseSegmentReview, requestSegmentReview } from "./segment-review";
import type { AcceptExample, ContractCommand, Criterion, RecordDraft, StageName } from "./stages/types";
import type { HarnessMakerActivityEvent, HarnessMakerConversation, HarnessMakerReadRange } from "./inkling-maker";
import type { HarnessRunResult } from "./controller";
import {
  applyMakerReport, createLedger, observeFile, recordBlocker, recordCheck as recordLedgerCheck,
  recordFailedAttempt, recordRead, recordRunCodeCall, recordWrite, recordWriteConflict, renderStateCard, setRequirements, type LedgerCheck, type StateCardBudget, type WorkLedger,
} from "./work-ledger";

export interface ChatSelectorInput {
  workspace: string;
  message: string;
  baseUrl: string;
  model: string;
  signal: AbortSignal;
  deadlineAt: number;
  /** Outer turn deadline, including time spent waiting on an approval. */
  liveDeadlineAt?: () => number;
  sensors: HarnessControllerInput["sensors"];
  runMaker: HarnessControllerInput["runMaker"];
  requestApproval?: HarnessMakerInput["requestApproval"];
  onActivity?: HarnessMakerInput["onActivity"];
  onModelOutput?: HarnessMakerInput["onModelOutput"];
  onSelectorUsage?: import("./selector-model").ChoiceRequest["onUsage"];
  onArtifact?: (relativePath: string) => Promise<void> | void;
  onCheck?: (line: string) => Promise<void> | void;
  /** One-time turn-budget repair request after the runtime proves browser interaction failed. */
  onBrowserRepairRequested?: (receipt: CheckReceipt) => Promise<void> | void;
  onProgress?: (line: string) => Promise<void> | void;
  files?: WorkspaceFiles;
  fetch?: typeof fetch;
  /** Test seam for the isolated verifier; production uses the shared browser runtime. */
  browserVerifier?: (input: BrowserRuntimeInput) => Promise<BrowserRuntimeReceipts>;
  now?: () => number;
  flags?: Partial<SelectorTrialFlags>;
  sessionId?: string;
  turnId?: string;
  ledger?: WorkLedger;
  allowAnswer?: boolean;
  cardBudget?: StateCardBudget;
  sessionDeadlineAt?: number;
  /** A user's brief continuation note, kept out of the original objective. */
  resumeNote?: string;
  finalizationReserveMs?: number;
  /** Set when the route decision already locked read-only permission. */
  readOnly?: boolean;
  handoff?: {
    workId: string;
    objective: string;
    model: string;
    startedAt: string;
    /** Optional isolated durable store for recovery/tests; defaults to the server journal. */
    dbPath?: string;
    /** The work session persists the ledger after adjudicating this segment. */
    deferLedgerSave?: boolean;
  };
  helpers?: HelperLibrary;
}

export function browserLayoutRequired(request: string): boolean {
  return deriveBrowserContract(request)?.requirements.some((requirement) => requirement.id === "R-layout") ?? false;
}

export async function runChatHarnessSelector(input: ChatSelectorInput): Promise<SelectorLoopResult> {
  const flags = resolveSelectorFlags(input.flags);
  const audit = isAuditTurn(input.message) && !isPlanningRequest(input.message);
  const readOnly = input.readOnly ?? isReadOnlyTurn(input.message);
  const files = input.files ?? diskFiles(input.workspace);
  const plan = buildCheckPlan(input.workspace, input.message, files, readOnly, audit, { quickFixes: flags.quickFixes });
  const newWorkspaceBuild = !readOnly && !audit && !isPlanningRequest(input.message) && isArtifactRequest(input.message) && meaningfulFileCount(files.files()) === 0;
  let startWithWorker = newWorkspaceBuild;
  const checkAudit = audit && plan.manifest.sensors.length > 0;
  const browserChecks = new Map<string, string>();
  let browserRepairRequested = false;
  let attachmentCount = 0;
  let selectorCalls = 0;
  let auditBatch: HarnessSensorBatch | undefined;
  const artifact = plan.artifactPath ? artifactEvidence(input.workspace, plan.artifactPath) : undefined;
  const reads: string[] = [];
  const proven = new Set<string>();
  const writtenSha = new Map<string, string>();
  let ledger = input.ledger ?? createLedger({
    workId: input.handoff?.workId ?? "segment",
    sessionId: input.sessionId ?? "selector",
    objective: input.handoff?.objective ?? input.message,
    workspace: input.workspace,
  });
  const stageEngine = flags.stageEngine && !readOnly && !audit;
  let latestWrittenPath = [...ledger.files].reverse().find((file) => file.written)?.path;
  const renderLedgerCard = (audience: "maker" | "selector", budget: StateCardBudget): string =>
    renderStateCard(ledger, {
      audience,
      budget,
      ...(input.resumeNote ? { resumeNote: input.resumeNote } : {}),
      ...(input.helpers ? { helpers: input.helpers.list() } : {}),
    });
  const deletedPaths = new Set<string>();
  for (const file of ledger.files) {
    const bytes = readLedgerFile(input.workspace, file.path);
    if (bytes === null) deletedPaths.add(file.path);
    else if (bytes !== undefined) ledger = observeFile(ledger, { path: file.path, bytes });
  }
  if (deletedPaths.size > 0) {
    ledger = { ...ledger, files: ledger.files.filter((file) => !deletedPaths.has(file.path)) };
  }
  const recordFileRead = (filePath: string, range: HarnessMakerReadRange): void => {
    const known = ledger.files.find((file) => file.path === filePath);
    if (known?.sha256 !== range.sha256) {
      const bytes = readLedgerFile(input.workspace, filePath);
      if (!bytes) return;
      ledger = observeFile(ledger, { path: filePath, bytes });
    }
    ledger = recordRead(ledger, { path: filePath, ...range });
  };
  const journal = flags.checkpoints ? openSelectorJournal(input) : undefined;
  const contract = flags.checkpoints || stageEngine ? deriveContract({
    request: input.message,
    audit,
    readOnly,
    ...(plan.artifactPath ? { artifactPath: plan.artifactPath } : {}),
    requiredVerifierIds: plan.requiredIds,
  }) : undefined;
  const browserFiles = contract?.requirements.some((item) => item.verifierIds.includes("browser_interaction"))
    ? () => input.files ? input.files.files().slice(0, 500).flatMap((file) => {
        const text = input.files?.read(file);
        return typeof text === "string" && text.length <= 200_000 ? [{ path: file, text }] : [];
      }) : diskBrowserFiles(input.workspace)
    : undefined;
  let latestBrowserVerification: {
    fingerprint: string;
    dependencies: CheckReceipt;
    runtime: BrowserRuntimeReceipts;
  } | undefined;
  let latestAttachment: HarnessRunResult | undefined;
  const updateLedgerRequirements = async (attachment: HarnessRunResult | undefined): Promise<void> => {
    if (!contract) return;
    const currentFiles = browserFiles?.();
    const currentFingerprint = currentFiles ? fingerprintTextFiles(currentFiles) : undefined;
    const browserReceipts = latestBrowserVerification
      ? [latestBrowserVerification.dependencies, latestBrowserVerification.runtime.entry, latestBrowserVerification.runtime.interaction, latestBrowserVerification.runtime.layout]
      : [];
    const receipts = [
      ...receiptsFromSensors(contract, attachment?.sensors),
      ...browserReceipts,
    ];
    const decision = evaluateContract(contract, {
      writes: ledger.files.filter((file) => file.written).map((file) => file.path),
      reads,
      // A maker report is retained as data, never used to verify a requirement.
      findings: "",
      provenBasenames: [...proven],
      ...(currentFingerprint ? { fingerprint: currentFingerprint } : {}),
    }, receipts);
    ledger = setRequirements(ledger, contract.requirements.map((requirement) => ({
      id: requirement.id,
      text: requirement.text?.trim() ? requirement.text : requirement.id,
      state: decision.states[requirement.id] ?? "open",
      evidence: receipts.find((receipt) => receipt.requirementIds.includes(requirement.id))?.evidenceRef ?? null,
    })));
  };
  const recordCheck = async (summary: string, fingerprint: string | null = null, source = "check", excerpt?: string): Promise<void> => {
    const browserCheck = summary.match(/^(Browser (?:entry|dependencies|interaction|layout)) · (?:pass|fail|missing|stale) · /);
    if (browserCheck) browserChecks.set(browserCheck[1]!, summary);
    const check = parseLedgerCheck(summary, fingerprint);
    if (check) ledger = recordLedgerCheck(ledger, excerpt ? { ...check, excerpt: excerpt.slice(0, flags.quickFixes ? 1_500 : 500) } : check);
    journal?.record({ kind: "check", eventKey: `${source}:${attachmentCount}:${summary}`, payload: { summary } });
    await input.onCheck?.(summary);
  };
  const verifyBrowserAndCapture = async (request: BrowserRuntimeInput): Promise<BrowserRuntimeReceipts> => {
    const dependencies = browserDependencyReceipt(request.files, request.fingerprint);
    const verify = input.browserVerifier ?? runBrowserInteractionVerifier;
    const runtime = await verify(request);
    latestBrowserVerification = { fingerprint: request.fingerprint, dependencies, runtime };
    return runtime;
  };
  // One check runner for both the attachment boundary and a maker's mid-work
  // run_sensors call, so both use the same sensors and ledger usage path.
  const runChecks: HarnessControllerInput["sensors"] = async (request) => {
    if (checkAudit && auditBatch) return auditBatch;
    if (plan.manifest.sensors.length) await recordCheck("Running " + plan.manifest.sensors.map(sensor => sensor.id).join(", "));
    const batch = await input.sensors(request);
    if (checkAudit) auditBatch = batch;
    for (const sensor of batch.sensors) {
      const diagnostic = sensor.status === "nonzero" || sensor.status === "failed"
        ? renderSensorEvidence({ counter_vector: {}, sensors: [sensor] }, true,
          flags.quickFixes ? { located: { root: input.workspace } } : undefined)
        : undefined;
      await recordCheck(sensor.sensor_id + " · " + sensor.status, null, "check", diagnostic);
    }
    return batch;
  };
  const reserve = input.finalizationReserveMs;
  try {
    if (ledger.requirements.length === 0) await updateLedgerRequirements(undefined);
    if (stageEngine) {
      const contentHash = () => workspaceContentHash(input.workspace);
      const trace = (stage: StageName, inputRefs: string[], output: unknown, usage?: { promptTokens?: number; completionTokens?: number; durationMs?: number }) => {
        const endedAt = Date.now();
        recordStageTrace({ sessionId: input.sessionId ?? "selector", workId: ledger.workId, workspace: input.workspace,
          stage, startedAt: stageTraceStartedAt(endedAt, usage), endedAt, inputRefs, output, model: input.model,
          promptTokens: usage?.promptTokens ?? null, completionTokens: usage?.completionTokens ?? null },
        input.handoff?.dbPath ?? serverStateDbPath());
      };
      // On the flagged path an explicitly saved (even empty) contract is a
      // resume: do not re-derive it, run the baseline or call the front stages.
      // Flag-off keeps the existing length-based behaviour byte-for-byte.
      const resumed = flags.frontStages
        ? ledger.criteria !== undefined || ledger.facts !== undefined
        : Boolean(ledger.criteria?.length || ledger.facts);
      const commands = await detectContractCommands(input.workspace);
      const criteria = criteriaFromContract(contract, commands);
      const keepSavedEmptyContract = flags.frontStages && ledger.criteria !== undefined && ledger.criteria.length === 0;
      if (!keepSavedEmptyContract && !(ledger.criteria?.length)) {
        ledger = toStageLedger(ledger, { commands, criteria });
      }
      const stageGrant = () => ledger.grant ?? null;
      const packageJson = () => {
        try { return JSON.parse(readFileSync(path.join(input.workspace, "package.json"), "utf8")) as { scripts?: Record<string, string> }; }
        catch { return null; }
      };
      const fileCount = meaningfulFileCount(files.files());
      const question = /\?\s*$/.test(input.message.trim());
      let baselineForSurvey:
        | { ran: false; reason: string }
        | { ran: true; check: string; outcome: string; durationMs: number; recorded: boolean }
        | undefined;
      let baselineNote: string | undefined;
      if (!ledger.taskKind
        && (ledger.records ?? []).length === 0
        && !(flags.frontStages && resumed)
        && fileCount > 0
        && classifyTaskKind({
          message: input.message,
          fileCount,
          readOnly,
          audit,
          question,
          seededFailingCheck: false,
        }) === "change"
        && !isFeatureRequest(input.message)) {
        const baseline = await runBaselineCheck({
          commands,
          grant: stageGrant(),
          packageJson: packageJson(),
          root: input.workspace,
          run: (command) => runExperiment({ root: input.workspace, command, signal: input.signal, contentHash }),
          remainingMs: input.deadlineAt - (input.now ?? Date.now)(),
        });
        if (!baseline.ran) {
          baselineForSurvey = { ran: false, reason: baseline.reason };
        } else {
          const recorded = baseline.draft.outcome === "fail" && baseline.draft.kind === "command";
          baselineForSurvey = {
            ran: true,
            check: baseline.draft.checkId,
            outcome: baseline.draft.outcome,
            durationMs: baseline.draft.durationMs,
            recorded,
          };
          if (recorded) {
            const added = addRecord(ledger, baseline.draft);
            ledger = added.ledger;
            trace("experiment", [added.record.id], added.record);
            baselineNote = `Baseline check (the app ran it before you started):\n${renderRecord(added.record)}`;
          }
        }
      }
      if (!ledger.taskKind) {
        ledger = { ...ledger, taskKind: classifyTaskKind({
          message: input.message,
          fileCount,
          readOnly,
          audit,
          question,
          seededFailingCheck: (ledger.records ?? []).some((r) => r.outcome === "fail"),
        }) };
      }
      const stageAsk = async (request: import("./stages/grant").ApprovalRequest) =>
        input.requestApproval ? input.requestApproval(request) : false;
      const grantedApproval = createGrantedApproval({ workspace: input.workspace, grant: stageGrant,
        ask: async (request) => ({ approved: await stageAsk(request), reason: "user" }) });
      const browserAllowed = browserFiles !== undefined;
      const frontAsk: FrontAsk = async (turn) => {
        let promptTokens: number | undefined;
        let completionTokens: number | undefined;
        const structured = await requestStructured({
          url: choiceUrl(input.baseUrl), model: input.model,
          system: turn.system, user: turn.user,
          schemaName: turn.schemaName, schema: turn.schema, maxTokens: turn.maxTokens,
          stage: turn.stage, signal: input.signal,
          ...(input.fetch ? { fetch: input.fetch } : {}),
          ...(input.sessionId ? { session_id: input.sessionId } : {}),
          ...(input.turnId ? { run_id: `${input.turnId}:stage-${turn.stage}` } : {}),
          onUsage: async (usage) => {
            if (typeof usage.prompt === "number") promptTokens = usage.prompt;
            if (typeof usage.completion === "number") completionTokens = usage.completion;
            await input.onSelectorUsage?.(usage);
          },
          deadlineAt: input.liveDeadlineAt?.() ?? input.deadlineAt,
        });
        return {
          raw: structured.content,
          truncated: structured.truncated,
          ...(promptTokens !== undefined ? { promptTokens } : {}),
          ...(completionTokens !== undefined ? { completionTokens } : {}),
        };
      };
      // The structured review reads source files through readReviewFile so R3
      // and realpath containment run before any bytes enter the prompt. Both
      // the number of files and the collected bytes are capped; the prompt
      // builder applies a second, smaller cap to the rendered text.
      const askReviewVerdicts = async ({ card }: { card: string; currentHash: string }): Promise<{ raw: string; truncated: boolean } | undefined> => {
        const paths = [...new Set([
          ...(latestWrittenPath ? [latestWrittenPath] : []),
          ...(ledger.files ?? []).filter((file) => file.written).map((file) => file.path),
          ...(ledger.files ?? []).map((file) => file.path),
        ])];
        const files = collectReviewFiles(input.workspace, paths);
        const prompt = buildReviewVerdictPrompt({ card, files });
        let promptTokens: number | undefined;
        let completionTokens: number | undefined;
        const structured = await requestStructured({
          url: choiceUrl(input.baseUrl), model: input.model,
          system: prompt.system, user: prompt.user,
          schemaName: "stage_review_verdicts", schema: REVIEW_SCHEMA, maxTokens: REVIEW_MAX_TOKENS,
          stage: "review", signal: input.signal,
          ...(input.fetch ? { fetch: input.fetch } : {}),
          ...(input.sessionId ? { session_id: input.sessionId } : {}),
          ...(input.turnId ? { run_id: `${input.turnId}:stage-review-verdicts` } : {}),
          onUsage: async (usage) => {
            if (typeof usage.prompt === "number") promptTokens = usage.prompt;
            if (typeof usage.completion === "number") completionTokens = usage.completion;
            await input.onSelectorUsage?.(usage);
          },
          deadlineAt: input.liveDeadlineAt?.() ?? input.deadlineAt,
        });
        trace("review", [], { sourceFiles: files.map((file) => file.path),
          ...(promptTokens !== undefined ? { promptTokens } : {}),
          ...(completionTokens !== undefined ? { completionTokens } : {}) });
        return { raw: structured.content, truncated: structured.truncated };
      };
      let latestHash = ledger.facts?.contentHash ?? "";
      const stageContentHash = async (): Promise<string> => {
        latestHash = await contentHash();
        return latestHash;
      };
      if (flags.frontStages && !resumed) {
        // Tier classification belongs to the new front path only: a resumed
        // ledger (or flag off) must not re-run Tier.
        const baselineFailedLocated = (ledger.records ?? []).some((record) =>
          record.outcome === "fail" && record.errors.some((error) => error.file && error.line));
        const tier = classifyTier({
          kind: ledger.taskKind ?? "change",
          fileCount,
          request: input.message,
          baselineFailedLocated,
        }).tier;
        // `runFront` has already enforced the effective grant: these lists
        // contain only authorized checks. Records must be attributed to the
        // criteria they belong to, so the contract and tier are on the ledger
        // before any start check runs. Only checks that actually started can
        // contribute to greenAtStart, and green is judged at the final hash.
        const runStartChecks = async (
          checkCriteria: Criterion[],
          checkCommands: ContractCommand[],
          checkExamples: AcceptExample[],
        ): Promise<string[]> => {
          if (checkCommands.length === 0 && checkExamples.length === 0) return [];
          ledger = {
            ...ledger, tier,
            criteria: checkCriteria, commands: checkCommands, examples: checkExamples,
          };
          const started = new Set<string>();
          const link = (draft: RecordDraft): void => {
            const added = addRecord(ledger, draft);
            ledger = added.ledger;
            trace("experiment", [added.record.id], added.record);
            for (const id of added.record.criterionIds) started.add(id);
          };
          for (const command of checkCommands) {
            const draft = await runExperiment({
              root: input.workspace, command, signal: input.signal, contentHash: stageContentHash,
            });
            // A check may edit the workspace; the live hash moves to post-run.
            await stageContentHash();
            link(draft);
          }
          if (checkExamples.length > 0) {
            const drafts = await runAcceptance({
              root: input.workspace, examples: checkExamples, signal: input.signal, contentHash: stageContentHash,
            });
            await stageContentHash();
            for (const draft of drafts) link(draft);
          }
          const finalHash = await stageContentHash();
          return [...started].filter((id) => {
            const criterion = checkCriteria.find((item) => item.id === id);
            return criterion !== undefined
              && criterionStatus(ledger, criterion, finalHash).status === "passed";
          });
        };
        const front = await runFront({
          request: input.message,
          kind: ledger.taskKind ?? "change",
          root: input.workspace,
          files: files.files(),
          floor: criteria,
          detected: commands,
          packageJson: packageJson(),
          browserAllowed,
          qualityCore: flags.qualityCore,
          contentHash: await stageContentHash(),
          probe: defaultToolProbe(input.signal),
          ask: frontAsk,
          isCancelled: () => input.signal.aborted,
          ...(baselineForSurvey ? { baseline: baselineForSurvey } : {}),
          grant: stageGrant(),
          askGrantAddendum: (labels) => stageAsk({
            call_id: `session-grant-addendum:${ledger.workId}`,
            name: "session_grant_addendum",
            arguments: {
              workspace: input.workspace,
              commands: labels,
              edits_inside_workspace: false,
            },
            policy_source: "session_grant",
          }),
          tier,
          examplesEnabled: flags.frontStages && flags.frontExamples,
          runStartChecks,
          plan: (args) => runPlanV2({
            ...args,
            ask: frontAsk,
            isCancelled: () => input.signal.aborted,
            ...(input.now ? { now: input.now } : {}),
          }),
          ...(input.now ? { now: input.now } : {}),
        });
        ledger = {
          ...ledger,
          tier: front.tier,
          criteria: front.criteria,
          commands: front.commands,
          facts: front.facts,
          examples: front.examples,
          ...(front.entry ? { entry: front.entry } : {}),
          plannedFiles: front.plannedFiles,
          ...(front.sizeHint !== undefined ? { sizeHint: front.sizeHint } : {}),
          steps: front.steps,
          extras: front.extras,
          grant: front.grant,
          gaps: [...(ledger.gaps ?? []), ...front.gaps],
          greenAtStart: front.greenAtStart,
        };
        for (const row of front.traces) trace(row.stage, row.refs, row.output, row.usage);
      }
      if (!flags.frontStages) {
        trace("frame", [], { request: input.message, taskKind: ledger.taskKind });
        trace("survey", [], { commands, criteria, ...(baselineForSurvey ? { baseline: baselineForSurvey } : {}) });
      }
      let libraryCache: { hash: string; ids: Awaited<ReturnType<typeof libraryCheckIds>> } | undefined;
      const idsForCurrentContent = async () => {
        const hash = await contentHash();
        if (!libraryCache || libraryCache.hash !== hash) libraryCache = { hash, ids: await libraryCheckIds(input.workspace) };
        return libraryCache.ids;
      };
      const initialLibraryIds = await idsForCurrentContent();
      const onContest = (criterionId: string, reason: string): string | null => {
        const criterion = (ledger.criteria ?? []).find((item) => item.id === criterionId);
        if (!criterion) return `No criterion ${criterionId}.`;
        if (criterion.method.kind !== "example") return `Criterion ${criterionId} is not an example.`;
        if ((ledger.criteria ?? []).some((item) => item.contested !== undefined)) {
          return "Only one example can be contested this session.";
        }
        ledger = {
          ...ledger,
          criteria: (ledger.criteria ?? []).map((item) =>
            item.id === criterionId ? { ...item, contested: reason } : item),
        };
        return null;
      };
      const contest = flags.frontStages && flags.frontExamples
        ? createContestTool({ onContest }) : null;
      const runCheck = createRunCheckTool({
        root: input.workspace, commands: () => ledger.commands ?? commands, packageJson, grant: stageGrant, ask: stageAsk,
        run: async (command, signal) => {
          const draft = await runExperiment({ root: input.workspace, command, signal, contentHash: stageContentHash });
          // Only the new path renders a plan line after a check; flag off keeps
          // the original single-hash cost.
          if (flags.frontStages) await stageContentHash();
          return draft;
        },
        runBrowser: async (signal): Promise<RecordDraft> => {
          // Attribute the probe to the workspace it started from. The browser
          // fingerprint is a different hash and cannot satisfy a criterion.
          const probedHash = await stageContentHash();
          const browserFilesNow = browserFiles?.() ?? [];
          const fingerprint = fingerprintTextFiles(browserFilesNow);
          const runtime = await (input.browserVerifier ?? runBrowserInteractionVerifier)({
            files: browserFilesNow, fingerprint, signal, budgetMs: STAGE_BROWSER_MAX_MS,
            stage: { maxMs: STAGE_BROWSER_MAX_MS, screenshotDir: path.join(path.dirname(input.handoff?.dbPath ?? serverStateDbPath()), "probe-shots", safePathSegment(ledger.workId)) },
          });
          const passed = runtime.entry.outcome === "pass" && runtime.interaction.outcome === "pass" && runtime.layout.outcome === "pass";
          return { kind: "browser", checkId: "browser", label: "browser probe", contentHash: probedHash,
            outcome: passed ? "pass" : runtime.entry.outcome === "fail" || runtime.interaction.outcome === "fail" ? "fail" : "missing",
            exitCode: passed ? 0 : 1, durationMs: runtime.timings?.total ?? 0, errors: [], errorsOmitted: 0,
            tail: [runtime.entry.evidenceRef, runtime.interaction.evidenceRef, runtime.layout.evidenceRef].join("\n"),
            ...(runtime.screenshots ? { screenshots: runtime.screenshots } : {}) };
        },
        libraryIds: () => libraryCache?.ids ?? initialLibraryIds,
        runLibrary: async (id, signal) => id === "consumer"
          ? runConsumerCheck({ root: input.workspace, signal }) : runReadmeCheck({ root: input.workspace, signal }),
        onRecord: (draft) => {
          const added = addRecord(ledger, draft);
          ledger = added.ledger;
          trace("experiment", [added.record.id], added.record);
          return added.record;
        }, signal: input.signal,
        // Flag off stays byte-identical: no accept line, no plan line, no contest hook.
        // A persisted tier ledger with frontExamples off keeps its stored examples
        // readable but the live tool sees none: accept is neither advertised nor
        // runnable, and `accept` cannot fall through to an ad-hoc command.
        ...(flags.frontStages ? {
          examples: () => flags.frontExamples ? (ledger.examples ?? []) : [],
          runAccept: async (signal: AbortSignal) => {
            const drafts = await runAcceptance({
              root: input.workspace,
              examples: flags.frontExamples ? (ledger.examples ?? []) : [],
              signal, contentHash: stageContentHash,
            });
            await stageContentHash();
            return drafts;
          },
          ...(flags.frontExamples ? { onContest } : {}),
          afterRecords: () => renderStepLine(ledger, latestHash),
        } : {}),
      });
      const editLines = createEditLinesTool({
        root: input.workspace, seen: (filePath, from, to, sha256) => {
          const file = ledger.files.find((item) => item.path === filePath && item.sha256 === sha256);
          if (!file) return false;
          return seenRangesCover(file.seen, from, to, sha256);
        }, ask: grantedApproval,
        onEdited: (event) => {
          ledger = remapSeenAfterEdit(ledger, event);
          const bytes = readLedgerFile(input.workspace, event.path);
          if (bytes) ledger = recordWrite(ledger, { path: event.path, bytes });
          trace("experiment", [event.path], { edit: event });
        }, signal: input.signal,
      });
      let stageAttachment = 0;
      const applyState = (update: (current: WorkLedger) => WorkLedger): void => { ledger = update(ledger); };
      const selected = await runStageLoop({
        request: input.message, signal: input.signal, deadlineAt: input.deadlineAt,
        ...(input.liveDeadlineAt ? { liveDeadlineAt: input.liveDeadlineAt } : {}), ...(input.now ? { now: input.now } : {}),
        ledger: () => ledger, onState: applyState, contentHash: stageContentHash,
        gaps: flags.frontStages ? [...plan.gaps, ...(ledger.gaps ?? [])] : plan.gaps,
        planAtStart: false, qualityCore: flags.qualityCore, trace,
        ...(flags.frontStages && flags.reviewVerdicts && ledger.tier !== undefined ? {
          reviewVerdicts: true, askReviewVerdicts,
        } : {}),
        ...(flags.frontStages ? {
          replan: async (reason: string): Promise<void> => {
            const hash = await stageContentHash();
            const current = ledger;
            const stepsNow = current.steps ?? [];
            const statuses = stepsNow.length > 0
              ? stepsNow.map((step) => {
                // Only steps persisted before Plan v2 carry an observation.
                const observation = (step as unknown as { observation?: unknown }).observation;
                return `${step.id} ${typeof observation === "string" && observation.trim() === "review" ? "review" : stepDone(current, step, hash) ? "done" : "open"}`;
              }).join(", ")
              : "none";
            const labels: Record<string, string> = {};
            for (const command of current.commands ?? []) labels[command.id] = command.label;
            const digest = current.facts ? renderFacts(current.facts, hash, 1200, labels) : "";
            // A replan plans from the live state, not the historical startup
            // snapshot; the stored greenAtStart remains untouched on the ledger.
            const greenNow = (current.criteria ?? [])
              .filter((criterion) => criterionStatus(current, criterion, hash).status === "passed")
              .map((criterion) => criterion.id);
            const replanned = await runPlanV2({
              tier: current.tier === "L" ? "L" : "M",
              request: input.message,
              kind: current.taskKind ?? "change",
              criteria: current.criteria ?? criteria,
              greenAtStart: greenNow,
              digest,
              statuses,
              reason,
              ask: frontAsk,
              isCancelled: () => input.signal.aborted,
              ...(input.now ? { now: input.now } : {}),
            });
            // Only an accepted replan replaces the plan; a failed, stalled or
            // empty one (two invalid attempts, a stall, or an error) keeps the
            // previous steps.
            if (replanned.steps.length > 0) {
              applyState((state) => ({ ...state, steps: replanned.steps }));
            }
            for (const row of replanned.traces) trace(row.stage, row.refs, row.output, row.usage);
          },
        } : {}),
        ...(baselineNote ? { startNote: baselineNote } : {}),
        runAttachment: async (harnessId, brief) => {
          const attachment = ++stageAttachment;
          const evidence = await runEngine({
            manifest: plan.manifest, store: new HarnessStore({ dbPath: ":memory:" }),
            admission: { acquire: async () => ({ release() {} }) }, sensors: runChecks,
            stateCard: () => renderLedgerCard("maker", input.cardBudget ?? { segmentsLeft: 1, segmentMsLeft: input.deadlineAt - (input.now ?? Date.now)(), sessionMsLeft: input.deadlineAt - (input.now ?? Date.now)(), attachmentsLeft: MAX_ATTACHMENTS }),
            runMaker: (makerInput) => {
              let checkRecorded = false;
              return input.runMaker({ ...makerInput, codeMode: flags.codeMode,
              // write_file needs an approver like edit_lines has: the session grant covers
              // in-workspace writes and anything else goes to the owner.
              requestApproval: grantedApproval,
              continueConversation: flags.continueConversation, chat_authority: true, stageFinish: true,
              stageTools: true,
              extraTools: [runCheck, editLines, ...(contest ? [contest] : [])],
              alreadySeen: (filePath, from, to, sha256) => {
                const file = ledger.files.find((item) => item.path === filePath && item.sha256 === sha256);
                return Boolean(file && seenRangesCover(file.seen, from, to, sha256));
              },
              onAction: (action) => {
                if (action.kind === "tool_call" && checkRecorded) {
                  ledger = recordDecision(ledger, { move: "next_step", reason: "Continue after verification record", causeRef: "",
                    question: "", ownerOnly: "none", summary: "Implicit accepted next step after run_check", howToUse: "",
                    accepted: true, refusal: null, recordCount: ledger.records?.length ?? 0,
                    passingCount: ledger.records?.filter((record) => record.outcome === "pass").length ?? 0 });
                  trace("decide", [], { move: "next_step", implicit: true, after: "run_check" });
                  checkRecorded = false;
                }
                makerInput.onAction?.(action);
              },
              onActivity: async (event) => {
                await input.onActivity?.(event);
                recordMakerActivity(journal, event, attachment);
                if (event.type === "tool_result" && event.tool === "run_check") checkRecorded = true;
                if (event.type === "tool_result" && event.ok && event.tool === "read_file" && event.range && event.target) {
                  recordFileRead(event.target, event.range);
                } else if (event.type === "tool_result" && event.ok && event.tool === "read_bundle" && event.ranges) {
                  for (const { path: filePath, ...range } of event.ranges) recordFileRead(filePath, range);
                }
                await makerInput.onActivity?.(event);
              },
              onFileEvidence: (kind, file) => {
                makerInput.onFileEvidence?.(kind, file);
                const relative = workspaceRelativePath(input.workspace, file.path);
                const bytes = relative ? readLedgerFile(input.workspace, relative) : undefined;
                if (relative && bytes && kind === "write") {
                  ledger = recordWrite(ledger, { path: relative, bytes });
                  latestWrittenPath = relative;
                  const count = bytes.toString("utf8").split(/\r?\n/).length;
                  ledger = recordRead(ledger, { path: relative, from: 1, to: count, sha256: file.sha256! });
                }
              },
            });
            },
            runChecker: async () => { throw new Error("stage engine does not use the selector checker"); },
            briefValues: { task: brief }, initial: { id: harnessId }, singleAttachment: true,
            deadline_ms: Math.max(1, input.deadlineAt - (input.now ?? Date.now)()), signal: input.signal,
            budget: { max_rounds: 5, max_ms: Math.max(1, input.deadlineAt - (input.now ?? Date.now)()), max_cloud_usd: 0 },
          });
          return { harnessId, run_id: evidence.run_id, stop_reason: evidence.stop_reason, rounds: evidence.rounds,
            narrative: evidence.narrative, decision: evidence.decision, written_paths: evidence.written_paths ?? [] };
        },
        review: async (card, standards) => {
          const raw = await requestSegmentReview({
            url: choiceUrl(input.baseUrl), model: input.model, card,
            ...(standards ? { standards } : {}),
            gate: ledger.tier !== undefined
              ? "Executable criteria pass on the current files. Questions listed under 'Questions for you' have not been checked by any run."
              : "Every stage criterion has a passing runtime record on the current workspace content.",
            signal: input.signal, ...(input.fetch ? { fetch: input.fetch } : {}),
            ...(input.sessionId ? { session_id: input.sessionId } : {}),
            ...(input.turnId ? { run_id: `${input.turnId}:stage-review` } : {}),
            ...(input.onSelectorUsage ? { onUsage: input.onSelectorUsage } : {}), deadlineAt: input.deadlineAt,
          });
          const decision = parseSegmentReview(raw);
          if (decision?.decision === "done") return { action: "deliver" };
          if (decision?.decision === "continue") return { action: "continue", next: decision.next };
          if (decision?.decision === "blocked") return { action: "stop_blocked", needsUser: decision.needs_user };
          return undefined;
        },
      });
      const hash = await contentHash();
      const succeeded = selected.subtype === "success";
      if (contract) {
        ledger = setRequirements(ledger, contract.requirements.map((requirement) => {
          const criterion = (ledger.criteria ?? []).find((item) => item.id === requirement.id);
          const status = criterion ? criterionStatus(ledger, criterion, hash) : undefined;
          // A criterion Survey could not run here stays open even when the
          // session succeeded; it was never observed.
          const cannotRunHere = criterion?.text.includes(" [cannot be run here:") ?? false;
          // R2: only a tiered ledger takes the new rule. Without a tier the
          // old expression stays exactly as it was, including the success
          // shortcut. On the tiered path a passing runtime record or a
          // verified yes verdict reaches verified; unjudged, contested and
          // cannot-run-here items stay open.
          const state = ledger.tier !== undefined
            ? requirementState(status?.status, cannotRunHere, { tier: ledger.tier, succeeded })
            : cannotRunHere
              ? "open"
              : status?.status === "passed" || (succeeded && status?.status === "judged_at_review")
                ? "verified"
                : status?.status === "failed" ? "blocked" : "open";
          return {
            id: requirement.id,
            text: requirement.text?.trim() ? requirement.text : requirement.id,
            state,
            evidence: status?.record ? `${status.record.id} ${status.record.outcome}` : null,
          };
        }));
      }
      return { ...selected, ledger: withMakerUsage(ledger, journal) };
    }
    const selected = await runSelectorLoop({
    request: input.message,
    readOnly,
    audit,
    planning: isPlanningRequest(input.message) || (readOnly && !audit),
    gaps: plan.gaps,
    requiredIds: plan.requiredIds,
    ...(artifact ? { artifact } : {}),
    ...(contract ? { contract } : {}),
    ...(browserFiles ? { browserFiles } : {}),
    ...(browserFiles ? { browserVerifier: verifyBrowserAndCapture } : {}),
    provenBasenames: () => [...proven],
    ...(reserve !== undefined ? { finalizationReserveMs: reserve } : {}),
    ...(flags.fusedFirstAction ? { fusedFirstAction: true, readFile: (filePath) => readWorkspaceFile(input.workspace, filePath) } : {}),
    quickFixes: flags.quickFixes,
    ...(flags.midWorkChecks ? { midWorkChecks: true } : {}),
    allowAnswer: input.allowAnswer === true,
    ...(input.cardBudget ? { cardBudget: input.cardBudget } : {}),
    ...(input.sessionDeadlineAt !== undefined ? { sessionDeadlineAt: input.sessionDeadlineAt } : {}),
    stateCard: (audience, budget) => renderLedgerCard(audience, budget),
    onState: (update) => { ledger = update(ledger); },
    deadlineAt: input.deadlineAt,
    ...(input.liveDeadlineAt ? { liveDeadlineAt: input.liveDeadlineAt } : {}),
    ...(input.now ? { now: input.now } : {}),
    signal: input.signal,
    onCheck: (summary, fingerprint) => recordCheck(summary, fingerprint, "browser"),
    ...(input.onProgress ? { onProgress: input.onProgress } : {}),
    choose: async (snapshot, allowed, timing) => {
      if (startWithWorker && allowed.includes("worker")) {
        startWithWorker = false;
        await input.onProgress?.("New workspace build · starting worker");
        return JSON.stringify({ choice: "worker" });
      }
      return requestHarnessChoice({
      url: choiceUrl(input.baseUrl),
      model: input.model,
      system: SELECTOR_SYSTEM,
      ...(input.sessionId ? { session_id: input.sessionId } : {}),
      ...(input.turnId ? { run_id: input.turnId } : {}),
      onUsage: async (usage) => {
        const requestKey = "selector:" + ++selectorCalls;
        journal?.record({ kind: "maker_activity", eventKey: requestKey, payload: {
          activityType: "usage", requestKey, inputCount: usage.prompt, completionCount: usage.completion,
        } });
        await input.onSelectorUsage?.(usage);
      },
      snapshot,
      allowed,
      signal: input.signal,
      deadlineAt: timing.deadlineAt,
      ...(input.now ? { now: input.now } : {}),
      ...(flags.fusedFirstAction ? { fusedFirstAction: true } : {}),
      ...(input.fetch ? { fetch: input.fetch } : {}),
      });
    },
    runAttachment: async (harnessId, brief) => {
      const deadlineAt = input.liveDeadlineAt?.() ?? input.deadlineAt;
      const remaining = Math.max(1, deadlineAt - (input.now ?? Date.now)());
      const attachment = ++attachmentCount;
      const makerConversation: HarnessMakerConversation = {};
      const makerCardBudget = (): StateCardBudget => {
        const liveDeadline = input.liveDeadlineAt?.();
        const currentDeadline = typeof liveDeadline === "number" && Number.isFinite(liveDeadline) ? liveDeadline : input.deadlineAt;
        const millisecondsLeft = Math.max(0, currentDeadline - (input.now ?? Date.now)());
        return {
          segmentsLeft: input.cardBudget?.segmentsLeft ?? 1,
          segmentMsLeft: millisecondsLeft,
          sessionMsLeft: input.sessionDeadlineAt !== undefined
            ? Math.max(0, input.sessionDeadlineAt - (input.now ?? Date.now)())
            : input.cardBudget?.sessionMsLeft ?? millisecondsLeft,
          attachmentsLeft: MAX_ATTACHMENTS - attachment + 1,
        };
      };
      const result = await runEngine({
        manifest: plan.manifest,
        store: new HarnessStore({ dbPath: ":memory:" }),
        admission: { acquire: async () => ({ release() {} }) },
        sensors: runChecks,
        stateCard: () => renderLedgerCard("maker", makerCardBudget()),
        runMaker: (makerInput) => input.runMaker({
          ...makerInput,
          codeMode: flags.codeMode,
          continueConversation: flags.continueConversation,
          conversation: makerConversation,
          chat_authority: true,
          ...(flags.midWorkChecks ? { midWorkChecks: true, runSensors: runChecks } : {}),
          ...(flags.quickFixes ? { quickFixes: true } : {}),
          lastConfirmedEffect: () => {
            const latest = (latestWrittenPath
              ? ledger.files.find((file) => file.path === latestWrittenPath && file.written)
              : undefined) ?? [...ledger.files].reverse().find((file) => file.written);
            return latest ? `${latest.path} + ${latest.sha256.slice(0, 8)}` : undefined;
          },
          alreadySeen: (path, from, to, sha256) => {
            const file = ledger.files.find((item) => item.path === path && item.sha256 === sha256);
            return Boolean(file && seenRangesCover(file.seen, from, to, sha256));
          },
          openRequirements: () => ledger.requirements
            .filter((requirement) => requirement.state === "open" || requirement.state === "unverified")
            .map((requirement) => requirement.text.trim() || requirement.id),
          ...(input.onModelOutput ? { onModelOutput: input.onModelOutput } : {}),
          ...(flags.stableCache ? { stableCache: true } : { stableCache: false }),
          ...(flags.readBundle ? { readBundle: true } : {}),
          ...(reserve !== undefined ? { workDeadlineAt: () => (input.liveDeadlineAt?.() ?? deadlineAt) - reserve } : {}),
          ...(browserFiles ? {
            browserWriteFeedback: async (entryPath: string, budgetMs: number) => {
              const currentFiles = browserFiles();
              const fingerprint = fingerprintTextFiles(currentFiles);
              const dependencies = browserDependencyReceipt(currentFiles, fingerprint);
              await recordCheck("Browser interaction · running after " + entryPath + " settled in an isolated local Chromium session.");
              await recordCheck(`Browser dependencies · ${dependencies.outcome} · ${dependencies.evidenceRef}`, fingerprint);
              const runtime = await verifyBrowserAndCapture({ files: currentFiles, fingerprint, signal: input.signal, budgetMs });
              await recordCheck(`Browser entry · ${runtime.entry.outcome} · ${runtime.entry.evidenceRef}`, fingerprint);
              await recordCheck(`Browser interaction · ${runtime.interaction.outcome} · ${runtime.interaction.evidenceRef}`, fingerprint);
              await recordCheck(`Browser layout · ${runtime.layout.outcome} · ${runtime.layout.evidenceRef}`, fingerprint);
              if (!browserRepairRequested && input.onBrowserRepairRequested &&
                runtime.interaction.verifierId === "browser_interaction" && runtime.interaction.outcome === "fail" &&
                runtime.interaction.requirementIds.includes("R-interaction")) {
                browserRepairRequested = true;
                try { await input.onBrowserRepairRequested(runtime.interaction); }
                catch { /* Budget escalation is best-effort; final verification still gates completion. */ }
              }
              const feedback = renderBrowserWriteFeedback(entryPath, dependencies, runtime);
              if (runtime.interaction.outcome === "fail") {
                const location = runtime.errorSource;
                if (location) {
                  const file = currentFiles.find(item => item.path === location.path);
                  const lines = file?.text.split(/\r?\n/);
                  if (lines && location.line <= lines.length) {
                    const first = Math.max(1, location.line - 1);
                    const context = lines.slice(first - 1, location.line + 1).map((line, i) => {
                      const offset = first + i === location.line ? Math.max(0, location.column - 120) : 0;
                      return (first + i) + " | " + line.slice(offset, offset + 260);
                    });
                    return { repairNeeded: true, text: feedback + "\nCurrent source near the browser error: " + JSON.stringify(context) +
                      `\nIf this file needs a tool read before editing, read_file at offset ${Math.max(1, location.line - 4)} with limit 9. Use one edit_file call for this specific failure, then recheck before any unrelated change.` };
                  }
                }
                const entry = currentFiles.find(file => file.path === entryPath);
                if (entry) {
                  const names = [...entry.text.matchAll(/\bfunction\s+([A-Za-z_$][\w$]*)\s*\(/g)].map(match => match[1]);
                  const ids = [...entry.text.matchAll(/\bid\s*=\s*["']([^"']+)["']/gi)].map(match => match[1]);
                  return { repairNeeded: true, text: [feedback, "Saved file ends with " + JSON.stringify(entry.text.trimEnd().slice(-220)),
                    "Existing function names: " + [...new Set(names)].join(", ").slice(0, 650),
                    "Existing element IDs: " + [...new Set(ids)].join(", ").slice(0, 350),
                  ].join("\n") };
                }
              }
              return { text: feedback, repairNeeded: runtime.interaction.outcome === "fail" };
            },
          } : {}),
          onActivity: async (event) => {
            await input.onActivity?.(event);
            recordMakerActivity(journal, event, attachment);
            if (event.type === "tool_started" && event.tool === "run_code") ledger = recordRunCodeCall(ledger);
            if (event.type === "tool_result" && event.ok && event.tool === "read_file" && event.range && event.target) {
              recordFileRead(event.target, event.range);
            } else if (event.type === "tool_result" && event.ok && event.tool === "read_bundle" && event.ranges) {
              for (const { path, ...range } of event.ranges) {
                recordFileRead(path, range);
              }
            } else if (event.type === "tool_result" && event.tool === "run_code" && event.ranges) {
              for (const { path, ...range } of event.ranges) {
                recordFileRead(path, range);
              }
            } else if (event.type === "tool_result" && !event.ok &&
              (event.tool === "multi_edit" || event.tool === "edit_file") &&
              /unique exact match|could not match the current file|no exact match/i.test(event.summary)) {
              ledger = recordFailedAttempt(ledger, {
                tool: event.tool,
                path: event.target ?? null,
                reason: "no exact match",
              });
            } else if (event.type === "failed_attempt") {
              ledger = recordFailedAttempt(ledger, {
                tool: event.tool,
                path: event.path ?? null,
                reason: event.reason,
                ...(event.tokens !== undefined ? { tokens: event.tokens } : {}),
              });
            }
          },
          onWriteIntent: (intent) => {
            journal?.record({
              kind: "intent",
              eventKey: `intent:${intent.path}:${intent.afterSha256 ?? "none"}`,
              payload: {
                path: intent.path,
                beforeSha256: intent.beforeSha256,
                afterSha256: intent.afterSha256,
                toolName: intent.toolName,
              },
            });
          },
          ...(input.handoff ? {
            resumeWork: {
              workId: input.handoff.workId,
              ...(input.handoff.dbPath ? { dbPath: input.handoff.dbPath } : {}),
            },
            onResumeWriteConflict: (filePath: string) => {
              ledger = recordWriteConflict(ledger, filePath);
            },
          } : {}),
          onWriteSettled: (effect) => {
            journal?.record({
              kind: "effect",
              eventKey: `effect:${effect.path}:${effect.after.sha256 ?? "none"}:${effect.toolName}`,
              payload: {
                path: effect.path,
                beforeSha256: effect.before.sha256,
                afterSha256: effect.after.sha256,
                toolName: effect.toolName,
              },
            });
            if (effect.changed) {
              const relative = workspaceRelativePath(input.workspace, effect.path);
              const bytes = relative ? readLedgerFile(input.workspace, relative) : undefined;
              if (relative && bytes) {
                ledger = recordWrite(ledger, { path: relative, bytes });
                latestWrittenPath = relative;
              }
            }
          },
          onFileEvidence: (kind, file) => {
            artifact?.record(kind, file);
            if (kind === "read") {
              const relative = workspaceRelativePath(input.workspace, file.path);
              const bytes = relative ? readLedgerFile(input.workspace, relative) : undefined;
              if (relative && bytes) ledger = observeFile(ledger, { path: relative, bytes });
            }
            const base = file.path.replace(/\\/g, "/").split("/").pop();
            if (base && kind === "read") reads.push(base);
            if (base && file.sha256 && kind === "write") writtenSha.set(base.toLowerCase(), file.sha256);
            if (base && file.sha256 && kind === "read" && writtenSha.get(base.toLowerCase()) === file.sha256) proven.add(base);
          },
          ...(input.requestApproval ? { requestApproval: input.requestApproval } : {}),
        }).then((makerResult) => {
          // Model reports update deliverables and report context only. Contract requirement state is set from runtime receipts below.
          ledger = applyMakerReport(ledger, makerResult?.narrative, { quickFixes: flags.quickFixes });
          return makerResult;
        }),
        runChecker: async () => { throw new Error("selector does not run a checker"); },
        briefValues: { task: newWorkspaceBuild && attachment === 1
          ? [brief, "This is an empty workspace. Write the usable entry point first. Put implementation and presentation into that first runnable slice; add supporting files only when the deliverable needs them.",
            contract?.requirements.some(item => item.id === "R-entry")
              ? "The workspace is empty. First use write_file to create a compact, self-contained index.html. Put the requested core behavior and its controls in the first playable version: build a short body, the interaction code and its initialization, then close the script and document in the same call. Budget around 1,500–2,500 tokens. Use a small, cohesive base style. After the first live browser check, compare the result with the original request. If every requested behavior is present and the real interaction passes, finish now with a concise report and how to play. Continue only for a specific requested behavior that is still missing or a concrete check failure; do not add optional polish. Keep optional modes, audio, animation systems and decorative panels out unless the request requires them. Use classic local scripts or inline code for offline opening." : ""].filter(Boolean).join("\n")
          : brief },
        initial: { id: harnessId },
        singleAttachment: true,
        ...(audit ? { audit: true } : {}),
        deadline_ms: remaining,
        ...(input.now ? { now: input.now } : {}),
        ...(input.liveDeadlineAt ? { liveDeadlineAt: input.liveDeadlineAt } : {}),
        signal: input.signal,
        budget: { max_rounds: 5, max_ms: remaining, max_cloud_usd: 0 },
      });
      latestAttachment = result;
      ledger = applyMakerReport(ledger, result.narrative, { quickFixes: flags.quickFixes });
      if (result.write_block) {
        ledger = recordBlocker(ledger, {
          kind: "approval_denied",
          detail: [result.write_block.reason, result.write_block.path].filter(Boolean).join(" "),
        });
      }
      await updateLedgerRequirements(result);
      if (result.write_block) {
        journal?.record({
          kind: "denial",
          eventKey: `denial:${result.write_block.path}:${result.write_block.code}`,
          payload: { path: result.write_block.path, code: result.write_block.code },
        });
      }
      if (result.narrative?.trim()) {
        journal?.record({
          kind: "finding",
          eventKey: `finding:${harnessId}:${result.rounds}`,
          payload: { text: result.narrative },
        });
      }
      return { ...result, harnessId, reads: [...new Set(reads)] };
    },
    });
    await updateLedgerRequirements(latestAttachment);
    let text = withLandedChanges(selected.text, journal);
    if (browserChecks.size) {
      text = text.replace("Checks: none ran.", "No command checks ran.");
      text += "\n\n" + [...browserChecks.values()].map(line => "- " + line).join("\n");
    }
    const currentBrowserFiles = browserFiles?.();
    const currentBrowserFingerprint = currentBrowserFiles ? fingerprintTextFiles(currentBrowserFiles) : undefined;
    const browserProof = latestBrowserVerification;
    // Layout is required only when a browser contract explicitly asks for it.
    const layoutRequired = browserLayoutRequired(input.message);
    const browserProofCurrent = browserProof !== undefined && browserProof.fingerprint === currentBrowserFingerprint &&
      browserProof.dependencies.verifierId === "browser_dependencies" &&
      browserProof.dependencies.requirementIds.includes("R-deps") &&
      browserProof.dependencies.inputFingerprint === browserProof.fingerprint &&
      browserProof.dependencies.outcome === "pass" && browserProof.dependencies.fresh &&
      browserProof.runtime.entry.verifierId === "browser_entry" &&
      browserProof.runtime.entry.requirementIds.includes("R-entry") &&
      browserProof.runtime.entry.inputFingerprint === browserProof.fingerprint &&
      browserProof.runtime.entry.outcome === "pass" && browserProof.runtime.entry.fresh &&
      browserProof.runtime.interaction.verifierId === "browser_interaction" &&
      browserProof.runtime.interaction.requirementIds.includes("R-interaction") &&
      browserProof.runtime.interaction.inputFingerprint === browserProof.fingerprint &&
      browserProof.runtime.interaction.outcome === "pass" && browserProof.runtime.interaction.fresh &&
      (!layoutRequired || (
        browserProof.runtime.layout?.verifierId === "browser_layout" &&
        browserProof.runtime.layout.requirementIds.includes("R-layout") &&
        browserProof.runtime.layout.inputFingerprint === browserProof.fingerprint &&
        browserProof.runtime.layout.outcome === "pass" && browserProof.runtime.layout.fresh));
    const entries = (currentBrowserFiles ?? []).filter(file => /(?:^|\/)index\.html$/i.test(file.path));
    const verifiedEntry = browserProofCurrent && entries.length === 1 ? entries[0]!.path : undefined;
    if (verifiedEntry) {
      await input.onArtifact?.(verifiedEntry);
      text += "\nOpen in browser: " + verifiedEntry;
    }
    const persisted = input.handoff && selected.kind === "done"
      ? await finalizeSelectorLedger(input, journal, selected, text, ledger)
      : { text, ledger };
    return { ...selected, text: persisted.text, ledger: persisted.ledger };
  } finally {
    journal?.close();
  }
}

function diskBrowserFiles(root: string): Array<{ path: string; text: string }> {
  const canonical = realpathSync(root);
  let bytesLeft = 4 * 1024 * 1024;
  const result: Array<{ path: string; text: string }> = [];
  for (const file of walk(canonical, canonical, []).slice(0, 500)) {
    if (!/\.(?:html|css|[cm]?js|tsx?)$/i.test(file)) continue;
    const target = path.join(canonical, file);
    try {
      const info = lstatSync(target);
      if (!info.isFile() || info.size > 200_000 || info.size > bytesLeft || realpathSync(target) !== target) continue;
      bytesLeft -= info.size;
      result.push({ path: file, text: readFileSync(target, "utf8") });
    } catch { /* The next check sees files that changed during the snapshot. */ }
  }
  return result;
}

function openSelectorJournal(input: ChatSelectorInput): TurnJournal {
  const sessionId = input.sessionId ?? "selector";
  const turnId = input.turnId ?? sessionId;
  if (!input.handoff) return createTurnJournal({ sessionId, turnId });
  try {
    return createTurnJournal({ sessionId, turnId, dbPath: input.handoff.dbPath ?? serverStateDbPath() });
  } catch {
    return createTurnJournal({ sessionId, turnId });
  }
}

async function finalizeSelectorLedger(
  input: ChatSelectorInput,
  journal: TurnJournal | undefined,
  selected: SelectorLoopResult,
  text: string,
  ledger: WorkLedger,
): Promise<{ text: string; ledger: WorkLedger }> {
  const handoff = input.handoff;
  if (!handoff) return { text, ledger };
  const withUsage = withMakerUsage(ledger, journal);
  const unresolved = withUsage.requirements.find((requirement) => requirement.state !== "verified");
  let nextAction = withUsage.nextAction;
  if (selected.subtype === "success") nextAction = "Review the completed result.";
  else if (!nextAction?.trim()) nextAction = unresolved ? `Resolve ${unresolved.id}: ${unresolved.text}` : null;
  const persistedLedger: WorkLedger = {
    ...withUsage,
    terminalSubtype: selected.subtype,
    nextAction,
  };
  if (!handoff.deferLedgerSave) {
    try {
      saveLedger(persistedLedger, handoff.dbPath);
    } catch (error) {
      await reportLedgerPersistenceFailure("save", persistedLedger.workId, error, input.onProgress);
    }
  }
  if (selected.subtype === "success") return { text, ledger: persistedLedger };
  const rendered = projectWorkHandoff(persistedLedger).rendered;
  return { text: text.includes(rendered) ? text : `${text}\n${rendered}`, ledger: persistedLedger };
}

/** Add this turn's maker requests and tokens, as the journal counted them, to the ledger. */
function withMakerUsage(ledger: WorkLedger, journal: TurnJournal | undefined): WorkLedger {
  const activity = journal?.checkpoint().makerActivity;
  if (!activity) return ledger;
  return {
    ...ledger,
    usage: {
      ...ledger.usage,
      requests: ledger.usage.requests + activity.requests,
      toolCalls: ledger.usage.toolCalls + activity.toolCalls,
      promptTokens: activity.promptTokens === null
        ? ledger.usage.promptTokens
        : (ledger.usage.promptTokens ?? 0) + activity.promptTokens,
      completionTokens: activity.completionTokens === null
        ? ledger.usage.completionTokens
        : (ledger.usage.completionTokens ?? 0) + activity.completionTokens,
    },
  };
}

/** A work id as one folder name: Windows refuses `<>:"/\|?*` and control characters in a path segment. */
export function safePathSegment(value: string): string {
  return value.replace(/[<>:"/\\|?*\x00-\x1f]/g, "_");
}

function recordMakerActivity(journal: TurnJournal | undefined, event: HarnessMakerActivityEvent, attachment: number): void {
  if (!journal) return;
  const keyBase = `${attachment}:${event.round}:${event.request}:${event.type}`;
  const payload: Record<string, unknown> = { activityType: event.type, round: event.round, request: event.request };
  if (event.type === "progress") payload.phase = event.phase;
  else if (event.type === "tool_started") {
    payload.callId = event.call_id;
    payload.tool = event.tool;
    if (event.target) payload.target = event.target;
  } else if (event.type === "tool_result") {
    payload.callId = event.call_id;
    payload.tool = event.tool;
    payload.ok = event.ok;
    if (event.changed !== undefined) payload.changed = event.changed;
    if (event.target) payload.target = event.target;
    if (event.range) payload.range = event.range;
    payload.summary = event.summary;
  } else if (event.type === "failed_attempt") {
    payload.tool = event.tool;
    payload.reason = event.reason;
    if (event.tokens !== undefined) payload.tokens = event.tokens;
    if (event.path) payload.path = event.path;
  } else if (event.type === "usage") {
    payload.requestKey = `${attachment}:${event.round}:${event.request}`;
    payload.modelId = event.model_id;
    if (event.prefill_tokens !== null) payload.inputCount = event.prefill_tokens + (event.cached_tokens ?? 0);
    if (event.generated_tokens !== null) payload.completionCount = event.generated_tokens;
  } else if (event.type === "message") {
    payload.role = event.role;
    payload.final = event.final;
    // Preserve only the maker's user-facing final report; raw reasoning is never in this event type.
    payload.summary = event.content;
  }
  const suffix = event.type === "tool_started" || event.type === "tool_result"
    ? event.call_id
    : event.type === "progress" ? event.phase : "";
  journal.record({ kind: "maker_activity", eventKey: `activity:${keyBase}:${suffix}`, payload });
}

function parseLedgerCheck(summary: string, fingerprint: string | null): Omit<LedgerCheck, "boundary"> | undefined {
  const match = summary.match(/^(.+?)\s·\s(pass|fail|missing|stale|denied|zero_tests|zero|nonzero|failed|not_applicable|unapproved|skipped)(?:\s·\s(.*))?$/i);
  if (!match) return undefined;
  const label = match[1]!.trim();
  const status = match[2]!.toLowerCase();
  const outcome: ReceiptOutcome = status === "zero" ? "pass"
    : status === "nonzero" || status === "failed" ? "fail"
      : status === "not_applicable" || status === "skipped" ? "missing"
        : status === "unapproved" ? "denied"
          : status as ReceiptOutcome;
  const browser = /^Browser (entry|dependencies|interaction|layout)$/i.test(label);
  const id = browser ? label.toLowerCase().replace(" ", "_") : label;
  return { id, outcome, excerpt: (match[3] ?? summary).slice(0, 500), fingerprint: browser ? fingerprint : null };
}

function workspaceRelativePath(workspace: string, filePath: string): string | undefined {
  const root = path.resolve(workspace);
  const target = path.resolve(root, filePath);
  const relative = path.relative(root, target);
  if (!relative || relative.startsWith("..") || path.isAbsolute(relative)) return undefined;
  return relative.replace(/\\/g, "/");
}

function readLedgerFile(workspace: string, filePath: string): Buffer | null | undefined {
  const relative = workspaceRelativePath(workspace, filePath);
  if (!relative) return undefined;
  try {
    const root = realpathSync(workspace);
    const target = realpathSync(path.resolve(root, relative));
    const resolved = path.relative(root, target);
    if (!resolved || resolved.startsWith("..") || path.isAbsolute(resolved)) return undefined;
    return readFileSync(target);
  } catch (error) {
    if ((error as NodeJS.ErrnoException)?.code === "ENOENT") return null;
    return undefined;
  }
}

function renderBrowserWriteFeedback(
  entryPath: string,
  dependencies: CheckReceipt,
  runtime: BrowserRuntimeReceipts,
): string {
  const checks = [
    ["Dependencies", dependencies],
    ["Entry", runtime.entry],
    ["Interaction", runtime.interaction],
    ["Layout", runtime.layout],
  ] as const;
  const summary = checks.map(([label, receipt]) => `${label}: ${receipt.outcome} (${receipt.evidenceRef || "no evidence"})`).join("; ");
  const passed = checks.every(([, receipt]) => receipt.outcome === "pass" && receipt.fresh);
  const guidance = passed
    ? "Compare the current app with the original request. If each requested behavior is present, finish now with a concise report and how to play; do not read or polish further. Continue only to implement a specific named requested behavior that is missing. A final browser check on the current files still gates completion."
    : "Repair the concrete issue in this evidence with a focused edit. Read only a relevant range if needed; do not reread the full HTML by default. Final browser verification still decides completion.";
  return Array.from(`Browser check after ${entryPath}: ${summary}. ${guidance}`).slice(0, 1_400).join("");
}

function withLandedChanges(text: string, journal: TurnJournal | undefined): string {
  const effects = journal?.checkpoint().effects ?? [];
  if (effects.length === 0 || /\bChanged:/.test(text)) return text;
  return `${text}\nChanged: ${[...new Set(effects.map((effect) => effect.path))].join(", ")}.`;
}

function readWorkspaceFile(workspace: string, filePath: string): Promise<string> {
  const root = path.resolve(workspace);
  const target = path.resolve(root, filePath);
  const relative = path.relative(root, target);
  if (!relative || relative.startsWith("..") || path.isAbsolute(relative)) {
    return Promise.reject(new Error("read is outside the workspace"));
  }
  return Promise.resolve(readFileSync(target, "utf8").slice(0, 6_000));
}

function artifactEvidence(workspace: string, relativePath: string) {
  const writes = new Map<string, ContentFingerprint>();
  const readBack = new Map<string, string>();
  const key = (file: string) => process.platform === "win32" ? file.toLowerCase() : file;

  return {
    path: relativePath,
    record(kind: "read" | "write", file: ContentFingerprint) {
      const id = key(file.path);
      if (kind === "write") {
        writes.set(id, file);
        readBack.delete(id);
      } else if (file.sha256 && writes.get(id)?.sha256 === file.sha256) {
        readBack.set(id, file.sha256);
      }
    },
    async verified(): Promise<boolean> {
      try {
        const requested = path.resolve(await realpath(workspace), relativePath);
        const currentPath = await realpath(requested);
        const id = key(requested);
        if (key(currentPath) !== id || writes.size !== 1) return false;
        const expected = readBack.get(id);
        if (!expected || (await stat(currentPath)).size !== writes.get(id)?.bytes) return false;
        return (await fingerprintFile(currentPath)).sha256 === expected;
      } catch {
        return false;
      }
    },
  };
}

export function choiceUrl(baseUrl: string): string {
  const url = new URL(baseUrl);
  url.pathname = `${url.pathname.replace(/\/+$/, "")}/chat/completions`;
  return url.toString();
}

function diskFiles(root: string): WorkspaceFiles {
  let listing: string[] | undefined;
  return {
    has: (relativePath) => existsSync(path.join(root, relativePath)),
    read: (relativePath) => {
      try { return readFileSync(path.join(root, relativePath), "utf8"); }
      catch { return undefined; }
    },
    files: () => listing ??= walk(root, root, []),
  };
}

function walk(root: string, dir: string, out: string[]): string[] {
  if (out.length > 2000) return out;
  let entries: Dirent[];
  try { entries = readdirSync(dir, { withFileTypes: true }); }
  catch { return out; }
  for (const entry of entries) {
    if (entry.name === "node_modules" || entry.name === ".git" || entry.name === "target" || entry.name === "dist") continue;
    const full = path.join(dir, entry.name);
    if (entry.isDirectory()) walk(root, full, out);
    else out.push(path.relative(root, full).replace(/\\/g, "/"));
    if (out.length > 2000) break;
  }
  return out;
}
