import { readFileSync, realpathSync, statSync } from "node:fs";
import path from "node:path";
import { contentSha256 } from "../../orchestration/content-fingerprint";
import { boundaryLabel, type SeenRange, type WorkLedger } from "../work-ledger";
import type {
  ContractCommand,
  Criterion,
  DecisionEntry,
  ExperimentRecord,
  JudgedVerdict,
  RecordDraft,
  StageName,
} from "./types";

const RECORD_CAP = 60;
const DECISION_CAP = 40;

function cloneRecord(record: ExperimentRecord): ExperimentRecord {
  return {
    ...record,
    errors: record.errors.map((error) => ({ ...error })),
    criterionIds: [...record.criterionIds],
    ...(record.screenshots ? { screenshots: [...record.screenshots] } : {}),
  };
}

export function filePresentUnder(workspace: string, filePath: string): boolean {
  try {
    const root = realpathSync(workspace);
    const target = realpathSync(path.resolve(root, filePath));
    const relative = path.relative(root, target);
    if (!relative || relative === ".." || relative.startsWith(`..${path.sep}`) || path.isAbsolute(relative)) return false;
    return statSync(target).isFile();
  } catch {
    return false;
  }
}

export function toStageLedger(
  ledger: WorkLedger,
  input: { criteria: Criterion[]; commands: ContractCommand[] },
): WorkLedger {
  return {
    ...ledger,
    version: 3,
    engine: "stage",
    criteria: input.criteria.map((criterion) => ({ ...criterion, method: { ...criterion.method } })),
    commands: input.commands.map((command) => ({ ...command, argv: [...command.argv] })),
    records: [],
    decisions: [],
    replans: 0,
    reviewSendBacks: 0,
  };
}

export function addRecord(
  ledger: WorkLedger,
  draft: RecordDraft,
): { ledger: WorkLedger; record: ExperimentRecord } {
  const previous = ledger.records ?? [];
  let nextNumber = 1;
  for (const record of previous) {
    const match = /^X(\d+)$/.exec(record.id);
    if (match) nextNumber = Math.max(nextNumber, Number(match[1]) + 1);
  }
  const tier = ledger.tier !== undefined;
  const criterionIds = (ledger.criteria ?? [])
    .filter((criterion) => {
      if (!tier) {
        return (criterion.method.kind === "command" && criterion.method.commandId === draft.checkId)
          || (draft.kind === "browser" && criterion.method.kind === "browser_probe");
      }
      if (draft.kind === "example") {
        return criterion.method.kind === "example" && criterion.method.exampleId === draft.checkId;
      }
      if (draft.kind === "browser") {
        return criterion.method.kind === "browser_probe" && criterion.source !== "frame";
      }
      return (criterion.method.kind === "command" && criterion.method.commandId === draft.checkId && criterion.source !== "frame")
        || (criterion.method.kind === "named_test" && criterion.method.commandId === draft.checkId);
    })
    .map((criterion) => criterion.id);
  const record: ExperimentRecord = {
    ...draft,
    id: `X${nextNumber}`,
    boundary: boundaryLabel(ledger),
    criterionIds,
  };
  const nextLedger: WorkLedger = {
    ...ledger,
    records: [...previous.map(cloneRecord), cloneRecord(record)].slice(-RECORD_CAP),
  };
  return { ledger: nextLedger, record };
}

export type CriterionStatus = "passed" | "failed" | "open" | "judged_at_review" | "not_judged" | "contested";

function newestVerifiedVerdict(ledger: WorkLedger, criterionId: string, currentHash: string): JudgedVerdict | undefined {
  return [...(ledger.verdicts ?? [])].reverse()
    .find((candidate) => candidate.criterionId === criterionId && candidate.contentHash === currentHash && candidate.verified);
}

function workspaceFileSha256(workspace: string, filePath: string): string | null {
  try {
    const root = realpathSync(workspace);
    const target = realpathSync(path.resolve(root, filePath));
    const relative = path.relative(root, target);
    if (!relative || relative === ".." || relative.startsWith(`..${path.sep}`) || path.isAbsolute(relative)) return null;
    if (!statSync(target).isFile()) return null;
    return contentSha256(readFileSync(target));
  } catch {
    return null;
  }
}

export function criterionStatus(
  ledger: WorkLedger,
  criterion: Criterion,
  currentHash: string,
): { status: CriterionStatus; record: ExperimentRecord | null } {
  const tier = ledger.tier !== undefined;
  if (tier && criterion.contested !== undefined) {
    const verdict = newestVerifiedVerdict(ledger, criterion.id, currentHash);
    if (verdict?.verdict === "no") return { status: "not_judged", record: null };
    if (verdict?.verdict !== "yes") return { status: "contested", record: null };
  }
  if (criterion.method.kind === "judged_at_review") {
    if (!tier) return { status: "judged_at_review", record: null };
    const verdict = newestVerifiedVerdict(ledger, criterion.id, currentHash);
    if (verdict?.verdict === "yes") return { status: "passed", record: null };
    if (verdict?.verdict === "no") return { status: "failed", record: null };
    return { status: "not_judged", record: null };
  }
  if (criterion.method.kind === "unchanged") {
    const sha256 = workspaceFileSha256(ledger.workspace, criterion.method.path);
    const passed = sha256 !== null && criterion.method.sha256 !== null && sha256 === criterion.method.sha256;
    return { status: passed ? "passed" : "failed", record: null };
  }
  if (criterion.method.kind === "file_present") {
    return {
      status: filePresentUnder(ledger.workspace, criterion.method.path) ? "passed" : "open",
      record: null,
    };
  }
  const record = [...(ledger.records ?? [])].reverse()
    .find((candidate) => candidate.contentHash === currentHash && candidate.criterionIds.includes(criterion.id));
  if (!record) return { status: "open", record: null };
  return { status: record.outcome === "pass" ? "passed" : "failed", record };
}

export function openCriteria(ledger: WorkLedger, currentHash: string): Criterion[] {
  return (ledger.criteria ?? []).filter((criterion) => {
    const { status } = criterionStatus(ledger, criterion, currentHash);
    return status !== "passed" && status !== "judged_at_review" && status !== "not_judged" && status !== "contested";
  });
}

export function judgedPending(ledger: WorkLedger, currentHash: string): Criterion[] {
  return (ledger.criteria ?? []).filter((criterion) => criterionStatus(ledger, criterion, currentHash).status === "not_judged");
}

export function passingCount(ledger: WorkLedger, currentHash: string): number {
  return (ledger.criteria ?? []).filter((criterion) => criterionStatus(ledger, criterion, currentHash).status === "passed").length;
}

export function recordDecision(ledger: WorkLedger, entry: Omit<DecisionEntry, "boundary">): WorkLedger {
  const previous = ledger.decisions ?? [];
  const decision: DecisionEntry = { ...entry, boundary: boundaryLabel(ledger) };
  return { ...ledger, decisions: [...previous.map((item) => ({ ...item })), decision].slice(-DECISION_CAP) };
}

export function setStage(ledger: WorkLedger, stage: StageName): WorkLedger {
  return { ...ledger, stage };
}

export function remapSeenAfterEdit(
  ledger: WorkLedger,
  input: {
    path: string;
    oldSha256: string;
    newSha256: string;
    edits: Array<{ from: number; to: number; newLineCount: number }>;
    shown: Array<{ from: number; to: number }>;
  },
): WorkLedger {
  const next = { ...ledger, files: ledger.files.map((file) => ({ ...file, seen: [...file.seen] })) };
  const file = next.files.find((candidate) => candidate.path === input.path);
  if (!file) return next;

  const firstEdit = Math.min(...input.edits.map((edit) => edit.from));
  const lastEdit = Math.max(...input.edits.map((edit) => edit.to));
  const deltaOf = (edit: { from: number; to: number; newLineCount: number }) =>
    edit.newLineCount - (edit.to - edit.from + 1);
  const totalDelta = input.edits.reduce((sum, edit) => sum + deltaOf(edit), 0);
  const boundary = boundaryLabel(ledger);
  const remapped: SeenRange[] = [];

  for (const range of file.seen) {
    if (range.sha256 !== input.oldSha256) continue;
    if (range.to < firstEdit) {
      remapped.push({ from: range.from, to: range.to, sha256: input.newSha256, boundary });
    } else if (range.from > lastEdit) {
      remapped.push({ from: range.from + totalDelta, to: range.to + totalDelta, sha256: input.newSha256, boundary });
    } else if (!input.edits.some((edit) => range.from <= edit.to && edit.from <= range.to)) {
      const delta = input.edits.filter((edit) => edit.to < range.from).reduce((sum, edit) => sum + deltaOf(edit), 0);
      remapped.push({ from: range.from + delta, to: range.to + delta, sha256: input.newSha256, boundary });
    }
  }

  const shown: SeenRange[] = input.shown.map((range) => ({
    from: range.from,
    to: range.to,
    sha256: input.newSha256,
    boundary,
  }));
  const byKey = new Map<string, SeenRange>();
  for (const range of [...file.seen.filter((item) => item.sha256 !== input.oldSha256), ...remapped, ...shown]) {
    byKey.set(`${range.sha256}\u0000${range.from}\u0000${range.to}`, range);
  }
  file.seen = [...byKey.values()];
  return next;
}
