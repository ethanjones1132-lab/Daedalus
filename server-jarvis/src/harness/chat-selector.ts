import { existsSync, readdirSync, readFileSync, type Dirent } from "node:fs";
import { realpath, stat } from "node:fs/promises";
import path from "node:path";
import { fingerprintFile, type ContentFingerprint } from "../orchestration/content-fingerprint";
import type { HarnessControllerInput, HarnessMakerInput, HarnessSensorBatch } from "./controller";
import { runEngine } from "./engine";
import { isAuditTurn, isPlanningRequest, isReadOnlyTurn } from "./selector-gate";
import { buildCheckPlan, type WorkspaceFiles } from "./selector-checks";
import { runSelectorLoop, type SelectorLoopResult } from "./selector-loop";
import { requestHarnessChoice, SELECTOR_SYSTEM } from "./selector-model";
import { createTurnJournal, projectWorkHandoff, recordWorkHandoff, type TurnJournal } from "./selector-checkpoints";
import { deriveContract } from "./selector-contract";
import { resolveSelectorFlags, type SelectorTrialFlags } from "./selector-flags";
import { HarnessStore, serverStateDbPath } from "./store";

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
  onProgress?: (line: string) => Promise<void> | void;
  files?: WorkspaceFiles;
  fetch?: typeof fetch;
  now?: () => number;
  flags?: Partial<SelectorTrialFlags>;
  sessionId?: string;
  turnId?: string;
  finalizationReserveMs?: number;
  /** Set when the route decision already locked read-only permission. */
  readOnly?: boolean;
  handoff?: {
    workId: string;
    objective: string;
    model: string;
    startedAt: string;
  };
}

export async function runChatHarnessSelector(input: ChatSelectorInput): Promise<SelectorLoopResult> {
  const flags = resolveSelectorFlags(input.flags);
  const audit = isAuditTurn(input.message) && !isPlanningRequest(input.message);
  const readOnly = input.readOnly ?? isReadOnlyTurn(input.message);
  const plan = buildCheckPlan(input.workspace, input.message, input.files ?? diskFiles(input.workspace), readOnly, audit);
  const checkAudit = audit && plan.manifest.sensors.length > 0;
  let auditBatch: HarnessSensorBatch | undefined;
  const artifact = plan.artifactPath ? artifactEvidence(input.workspace, plan.artifactPath) : undefined;
  const reads: string[] = [];
  const proven = new Set<string>();
  const writtenSha = new Map<string, string>();
  const journal = flags.checkpoints ? openSelectorJournal(input) : undefined;
  const contract = flags.checkpoints ? deriveContract({
    request: input.message,
    audit,
    readOnly,
    ...(plan.artifactPath ? { artifactPath: plan.artifactPath } : {}),
    requiredVerifierIds: plan.requiredIds,
  }) : undefined;
  const reserve = input.finalizationReserveMs;
  try {
    const selected = await runSelectorLoop({
    request: input.message,
    readOnly,
    audit,
    planning: isPlanningRequest(input.message) || (readOnly && !audit),
    gaps: plan.gaps,
    requiredIds: plan.requiredIds,
    ...(artifact ? { artifact } : {}),
    ...(contract ? { contract } : {}),
    provenBasenames: () => [...proven],
    ...(reserve !== undefined ? { finalizationReserveMs: reserve } : {}),
    ...(flags.fusedFirstAction ? { fusedFirstAction: true, readFile: (filePath) => readWorkspaceFile(input.workspace, filePath) } : {}),
    deadlineAt: input.deadlineAt,
    ...(input.liveDeadlineAt ? { liveDeadlineAt: input.liveDeadlineAt } : {}),
    ...(input.now ? { now: input.now } : {}),
    signal: input.signal,
    ...(input.onProgress ? { onProgress: input.onProgress } : {}),
    choose: (snapshot, allowed) => requestHarnessChoice({
      url: choiceUrl(input.baseUrl),
      model: input.model,
      system: SELECTOR_SYSTEM,
      snapshot,
      allowed,
      signal: input.signal,
      ...(flags.fusedFirstAction ? { fusedFirstAction: true } : {}),
      ...(input.fetch ? { fetch: input.fetch } : {}),
    }),
    runAttachment: async (harnessId, brief) => {
      const deadlineAt = input.liveDeadlineAt?.() ?? input.deadlineAt;
      const remaining = Math.max(1, deadlineAt - (input.now ?? Date.now)());
      const result = await runEngine({
        manifest: plan.manifest,
        store: new HarnessStore({ dbPath: ":memory:" }),
        admission: { acquire: async () => ({ release() {} }) },
        sensors: checkAudit ? async (request) => auditBatch ??= await input.sensors(request) : input.sensors,
        runMaker: (makerInput) => input.runMaker({
          ...makerInput,
          chat_authority: true,
          ...(flags.stableCache ? { stableCache: true } : { stableCache: false }),
          ...(flags.readBundle ? { readBundle: true } : {}),
          ...(reserve !== undefined ? { workDeadlineAt: deadlineAt - reserve } : {}),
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
          },
          onFileEvidence: (kind, file) => {
            artifact?.record(kind, file);
            const base = file.path.replace(/\\/g, "/").split("/").pop();
            if (base && kind === "read") reads.push(base);
            if (base && file.sha256 && kind === "write") writtenSha.set(base.toLowerCase(), file.sha256);
            if (base && file.sha256 && kind === "read" && writtenSha.get(base.toLowerCase()) === file.sha256) proven.add(base);
          },
          ...(input.requestApproval ? { requestApproval: input.requestApproval } : {}),
        }),
        runChecker: async () => { throw new Error("selector does not run a checker"); },
        briefValues: { task: brief },
        initial: { id: harnessId },
        singleAttachment: true,
        ...(audit ? { audit: true } : {}),
        deadline_ms: remaining,
        ...(input.now ? { now: input.now } : {}),
        ...(input.liveDeadlineAt ? { liveDeadlineAt: input.liveDeadlineAt } : {}),
        signal: input.signal,
        budget: { max_rounds: 5, max_ms: remaining, max_cloud_usd: 0 },
      });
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
    const text = withLandedChanges(selected.text, journal);
    const persisted = input.handoff ? persistSelectorHandoff(input, journal, selected, text) : text;
    return { ...selected, text: persisted };
  } finally {
    journal?.close();
  }
}

function openSelectorJournal(input: ChatSelectorInput): TurnJournal {
  const sessionId = input.sessionId ?? "selector";
  const turnId = input.turnId ?? sessionId;
  if (!input.sessionId) return createTurnJournal({ sessionId, turnId });
  try {
    return createTurnJournal({ sessionId, turnId, dbPath: serverStateDbPath() });
  } catch {
    return createTurnJournal({ sessionId, turnId });
  }
}

function persistSelectorHandoff(
  input: ChatSelectorInput,
  journal: TurnJournal | undefined,
  selected: SelectorLoopResult,
  text: string,
): string {
  const handoff = input.handoff;
  if (!handoff) return text;
  const observed = (journal?.checkpoint().effects ?? [])
    .filter((effect) => effect.afterSha256)
    .map((effect) => ({ path: effect.path, sha256: effect.afterSha256! }));
  const record = {
    workId: handoff.workId,
    sessionId: input.sessionId ?? "selector",
    objective: handoff.objective,
    workspace: input.workspace,
    completed: [],
    observed,
    lastCheck: null,
    nextAction: selected.reason ?? "Continue the unfinished objective.",
    stopReason: selected.code ?? selected.subtype,
    startedAt: handoff.startedAt,
    endedAt: new Date().toISOString(),
    model: handoff.model,
    toolCount: observed.length,
    tokenUsage: "unavailable" as const,
    missing: [],
    unverified: [],
  };
  try {
    recordWorkHandoff(record);
  } catch {
    return text;
  }
  const rendered = projectWorkHandoff(record).rendered;
  return text.includes(rendered) ? text : `${text}\n${rendered}`;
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

function choiceUrl(baseUrl: string): string {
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
