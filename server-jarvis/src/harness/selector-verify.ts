import { createHash } from "crypto";
import type { CheckReceipt, ReceiptOutcome } from "./selector-contract";
import {
  browserLayoutReceipt,
  runBrowserInteractionVerifier,
  type BrowserLayoutMeasurement,
  type BrowserProjectFile,
  type BrowserRuntimeInput,
  type BrowserRuntimeReceipts,
} from "./selector-browser-runtime";

export { browserLayoutReceipt, runBrowserInteractionVerifier, type BrowserLayoutMeasurement, type BrowserProjectFile, type BrowserRuntimeInput, type BrowserRuntimeReceipts };

const IGNORED_INPUT = /(?:^|\/)(?:__pycache__|\.pytest_cache|node_modules|dist|build)(?:\/|$)|(?:\.pyc|\.pyo)$/i;

export interface VerifierFile {
  path: string;
  sha256: string;
}

export interface CheckpointVerifier {
  id: string;
  requirementIds: readonly string[];
  /** Expected runtime. A check that does not fit the remaining budget is reported missing. */
  costMs: number;
  run: (signal: AbortSignal) => Promise<{ code: number | null; discovered: number; drifted?: boolean }>;
}

export function fingerprintVerifierInput(files: readonly VerifierFile[]): string {
  const lines = files
    .filter((file) => !IGNORED_INPUT.test(file.path.replace(/\\/g, "/")))
    .map((file) => `${file.path.replace(/\\/g, "/").toLowerCase()}\0${file.sha256}`)
    .sort();
  return createHash("sha256").update(lines.join("\n")).digest("hex");
}

export function fingerprintTextFiles(files: readonly BrowserProjectFile[]): string {
  return fingerprintVerifierInput(files.map((file) => ({
    path: file.path,
    sha256: createHash("sha256").update(file.text).digest("hex"),
  })));
}

/**
 * Run the checks that fit the hard deadline. A current pass is reused.
 * A clean exit that discovered no tests, a drifted input, or a stale fingerprint cannot certify.
 */
export async function runCheckpointChecks(input: {
  files: readonly VerifierFile[];
  verifiers: readonly CheckpointVerifier[];
  prior?: readonly CheckReceipt[];
  budgetMs: number;
  signal?: AbortSignal;
  now?: () => number;
}): Promise<CheckReceipt[]> {
  const now = input.now ?? Date.now;
  const started = now();
  const fingerprint = fingerprintVerifierInput(input.files);
  const signal = input.signal ?? new AbortController().signal;
  const receipts: CheckReceipt[] = [];
  const ordered = [...input.verifiers].sort((a, b) => a.costMs - b.costMs);

  for (const verifier of ordered) {
    const prior = input.prior?.find((receipt) => receipt.verifierId === verifier.id && receipt.requirementIds.some((id) => verifier.requirementIds.includes(id)));
    if (prior && prior.fresh && prior.outcome === "pass" && prior.inputFingerprint === fingerprint) {
      receipts.push(prior);
      continue;
    }
    const remaining = input.budgetMs - (now() - started);
    if (signal.aborted || verifier.costMs > remaining) {
      receipts.push(receiptFor(verifier, fingerprint, "missing", prior));
      continue;
    }
    const result = await verifier.run(signal);
    if (signal.aborted) {
      receipts.push(receiptFor(verifier, fingerprint, "missing", prior));
      continue;
    }
    const outcome: ReceiptOutcome = result.drifted
      ? "stale"
      : result.discovered === 0
        ? "zero_tests"
        : result.code === 0
          ? "pass"
          : "fail";
    receipts.push({
      verifierId: verifier.id,
      requirementIds: [...verifier.requirementIds],
      inputFingerprint: fingerprint,
      outcome,
      fresh: outcome === "pass",
      evidenceRef: verifier.id,
    });
  }
  return receipts;
}

function receiptFor(
  verifier: CheckpointVerifier,
  fingerprint: string,
  outcome: ReceiptOutcome,
  prior: CheckReceipt | undefined,
): CheckReceipt {
  if (prior && prior.outcome === "fail") {
    return { ...prior, fresh: false, outcome: "fail" };
  }
  return {
    verifierId: verifier.id,
    requirementIds: [...verifier.requirementIds],
    inputFingerprint: fingerprint,
    outcome,
    fresh: false,
    evidenceRef: verifier.id,
  };
}
