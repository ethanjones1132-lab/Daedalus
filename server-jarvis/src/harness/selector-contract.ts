import { getHarnessCommand } from "./commands";

export type HandlingMode = "implementation" | "artifact" | "read_only";
export type RequirementState = "open" | "unverified" | "blocked" | "verified";
export type ReceiptOutcome = "pass" | "fail" | "missing" | "stale" | "denied" | "zero_tests";

export interface Requirement {
  id: string;
  /** Wording shown for this requirement in the Work Ledger. */
  text?: string;
  /** Where the requirement came from: the original request, or an accepted spec. */
  source: string;
  mode: HandlingMode;
  /** Verifier ids from the closed runtime registry. A made-up id cannot close the item. */
  verifierIds: string[];
  /** Basename token an artifact requirement must prove, such as README. */
  artifactToken?: string;
}

export interface TaskContract {
  revision: number;
  request: string;
  requirements: Requirement[];
}

export interface CheckReceipt {
  verifierId: string;
  /** Requirements this result is explicitly allowed to close. A suite pass closes nothing else. */
  requirementIds: readonly string[];
  inputFingerprint: string;
  outcome: ReceiptOutcome;
  fresh: boolean;
  evidenceRef: string;
}

export interface ContractCheckpoint {
  writes: readonly string[];
  reads: readonly string[];
  findings: string;
  /** Basenames whose read-back hash still matches the write that settled. */
  provenBasenames?: readonly string[];
  /** Set together with a receipt fingerprint. A mismatch makes a pass stale. */
  fingerprint?: string;
}

export interface ContractDecision {
  states: Record<string, RequirementState>;
  terminal: "success" | "partial";
  gaps: string[];
  visible: string[];
}

export function deriveContract(input: {
  request: string;
  audit: boolean;
  readOnly: boolean;
  artifactPath?: string;
  requiredVerifierIds: readonly string[];
}): TaskContract {
  const request = input.request;
  const requirements: Requirement[] = [];
  if (input.audit || (input.readOnly && !input.artifactPath)) {
    requirements.push({
      id: "R-audit",
      text: "Inspect the requested scope and report findings",
      source: "request",
      mode: "read_only",
      verifierIds: ["read_coverage"],
    });
    return { revision: 1, request, requirements };
  }
  const browser = !input.audit && !input.readOnly && !input.artifactPath
    ? deriveBrowserContract(request)
    : undefined;
  if (browser) return browser;
  if (input.artifactPath && input.requiredVerifierIds.length === 0) {
    requirements.push({
      id: "R-artifact",
      text: `Deliver and verify ${input.artifactPath}`,
      source: "request",
      mode: "artifact",
      verifierIds: [`artifact:${baseName(input.artifactPath)}`],
      artifactToken: baseName(input.artifactPath),
    });
    return { revision: 1, request, requirements };
  }
  for (const verifierId of input.requiredVerifierIds) {
    requirements.push({
      id: `R-${verifierId}`,
      source: "request",
      mode: "implementation",
      verifierIds: [verifierId],
    });
  }
  if (/\breadme\b/i.test(request) && !requirements.some((item) => item.artifactToken?.toLowerCase() === "readme")) {
    requirements.push({
      id: "R-readme",
      text: "Deliver and verify the README",
      source: "request",
      mode: "artifact",
      verifierIds: ["artifact:README"],
      artifactToken: "README",
    });
  }
  if (/\bcli\b/i.test(request) && !requirements.some((item) => item.id === "R-cli")) {
    requirements.push({
      id: "R-cli",
      text: "Verify the requested CLI behavior",
      source: "request",
      mode: "implementation",
      verifierIds: ["cli_behavior"],
    });
  }
  return { revision: 1, request, requirements };
}

/**
 * A later role may add a requirement. It cannot rename one or swap its verifier.
 * The original request text stays on the contract.
 */
export function proposeRequirements(contract: TaskContract, proposed: readonly Requirement[]): TaskContract {
  const known = new Set(contract.requirements.map((item) => item.id));
  const added = proposed.filter((item) => item.id && !known.has(item.id) && item.verifierIds.length > 0);
  if (added.length === 0) return contract;
  return {
    ...contract,
    revision: contract.revision + 1,
    requirements: [...contract.requirements, ...added.map((item) => ({ ...item, source: item.source || "accepted" }))],
  };
}

export function evaluateContract(
  contract: TaskContract,
  checkpoint: ContractCheckpoint,
  receipts: readonly CheckReceipt[] = [],
  options?: { quickFixes?: boolean },
): ContractDecision {
  const states: Record<string, RequirementState> = {};
  const gaps: string[] = [];
  const visible: string[] = [];
  const observable: Requirement[] = [];
  const proven = new Set((checkpoint.provenBasenames ?? []).map((name) => name.toLowerCase()));
  const writes = checkpoint.writes.map((file) => file.toLowerCase());

  for (const requirement of contract.requirements) {
    // No registered sensor or receipt source can produce one of these ids, so
    // waiting for a check can never settle the requirement.
    if (options?.quickFixes === true && requirement.verifierIds.every((id) => !isSupportedVerifierId(id))) {
      states[requirement.id] = "unverified";
      visible.push(`${requirement.id}: no check can observe this; not verified`);
      continue;
    }
    observable.push(requirement);
    const matching = receipts.filter((receipt) =>
      receipt.requirementIds.includes(requirement.id) && requirement.verifierIds.includes(receipt.verifierId));
    for (const receipt of matching) {
      if (receipt.outcome !== "pass") visible.push(`${requirement.id} ${receipt.verifierId}: ${receipt.outcome}`);
      else if (!receiptCurrent(receipt, checkpoint)) visible.push(`${requirement.id} ${receipt.verifierId}: stale`);
    }
    const current = matching.filter((receipt) => isSupportedVerifierId(receipt.verifierId) && receiptCurrent(receipt, checkpoint));
    states[requirement.id] = stateFor(requirement, current, checkpoint, proven, writes);
    if (states[requirement.id] !== "verified") {
      gaps.push(`${requirement.id} is ${states[requirement.id]}`);
    }
  }

  const terminal = observable.length > 0 && observable.every((item) => states[item.id] === "verified")
    ? "success"
    : "partial";
  return { states, terminal, gaps, visible };
}

export function receiptsFromSensors(
  contract: TaskContract,
  sensors: { sensors: ReadonlyArray<{ sensor_id: string; status: string }> } | undefined,
): CheckReceipt[] {
  if (!sensors) return [];
  const receipts: CheckReceipt[] = [];
  for (const sensor of sensors.sensors) {
    const requirementIds = contract.requirements
      .filter((requirement) => requirement.verifierIds.includes(sensor.sensor_id))
      .map((requirement) => requirement.id);
    if (requirementIds.length === 0) continue;
    receipts.push({
      verifierId: sensor.sensor_id,
      requirementIds,
      inputFingerprint: "",
      outcome: sensorOutcome(sensor.status),
      fresh: true,
      evidenceRef: sensor.sensor_id,
    });
  }
  return receipts;
}

function sensorOutcome(status: string): ReceiptOutcome {
  if (status === "zero") return "pass";
  if (status === "zero_tests") return "zero_tests";
  if (status === "denied" || status === "unapproved") return "denied";
  if (status === "not_applicable" || status === "skipped") return "missing";
  return "fail";
}

function receiptCurrent(receipt: CheckReceipt, checkpoint: ContractCheckpoint): boolean {
  if (receipt.outcome === "stale") return false;
  if (receipt.outcome === "pass" && !receipt.fresh) return false;
  if (receipt.inputFingerprint && checkpoint.fingerprint && receipt.inputFingerprint !== checkpoint.fingerprint) return false;
  return true;
}

function stateFor(
  requirement: Requirement,
  receipts: readonly CheckReceipt[],
  checkpoint: ContractCheckpoint,
  proven: Set<string>,
  writes: readonly string[],
): RequirementState {
  if (requirement.verifierIds.every((id) => !isSupportedVerifierId(id))) return "unverified";
  if (receipts.some((receipt) => receipt.outcome === "denied")) return "blocked";
  if (requirement.mode === "read_only") {
    if (checkpoint.findings.trim() && checkpoint.reads.length > 0) return "verified";
    if (checkpoint.findings.trim() || checkpoint.reads.length > 0) return "unverified";
    return "open";
  }
  if (requirement.mode === "artifact") {
    const token = (requirement.artifactToken ?? "").toLowerCase();
    if (token) {
      if ([...proven].some((name) => name.includes(token))) return "verified";
      if (writes.some((file) => file.includes(token))) return "unverified";
      return "open";
    }
    if (receipts.some((receipt) => receipt.outcome === "pass")) return "verified";
    if (receipts.length > 0) return "unverified";
    return "open";
  }
  if (receipts.some((receipt) => receipt.outcome === "pass")) return "verified";
  if (receipts.length > 0) return "unverified";
  return "open";
}

function isSupportedVerifierId(id: string): boolean {
  return id.startsWith("artifact:") || id === "read_coverage" ||
    id === "browser_entry" || id === "browser_dependencies" || id === "browser_interaction" || id === "browser_layout" ||
    getHarnessCommand(id) !== undefined;
}

const BROWSER_ARTIFACT = /\b(?:build|remake|make|create)\b[\s\S]{0,160}\b(?:game|browser)\b/i;
const BROWSER_REPAIR = /\b(?:repair|fix|update|polish|improve)\b[\s\S]{0,160}\b(?:browser[- ](?:game|app(?:lication)?|puzzle)|web[- ]game|index\.html)\b/i;
const HTML_ENTRY = /(?:^|\/)index\.html$/i;

/** An explicit desktop-only request (and no mobile/touch/responsive wording) opts out of the narrow-layout check. */
const DESKTOP_ONLY = /\b(?:desktop[- ]only|desktop (?:app|application|dashboard|site|page|tool)|(?:no|not for|without) (?:mobile|phones?))\b/i;
const MOBILE_WORDING = /\b(?:mobile|phones?|touch|responsive|tablet)\b/i;

/**
 * A browser deliverable needs a loaded entry, local dependencies, real interaction, and a narrow-layout pass.
 * The narrow-layout requirement is dropped only when the user explicitly asked for desktop-only.
 */
export function deriveBrowserContract(request: string): TaskContract | undefined {
  const isNewBuild = BROWSER_ARTIFACT.test(request);
  const isRepair = BROWSER_REPAIR.test(request);
  if (!isNewBuild && !isRepair) return undefined;
  const desktopOnly = DESKTOP_ONLY.test(request) && !MOBILE_WORDING.test(request.replace(new RegExp(DESKTOP_ONLY.source, "gi"), ""));
  const requiresLayout = !desktopOnly && (isNewBuild || MOBILE_WORDING.test(request));
  return {
    revision: 1,
    request,
    requirements: [
      { id: "R-entry", text: "Load index.html in the browser", source: "request", mode: "artifact", verifierIds: ["browser_entry"] },
      { id: "R-deps", text: "Resolve local browser dependencies", source: "request", mode: "artifact", verifierIds: ["browser_dependencies"] },
      { id: "R-interaction", text: "Respond to browser input with a visible change", source: "request", mode: "artifact", verifierIds: ["browser_interaction"] },
      ...(requiresLayout ? [
        { id: "R-layout", text: "Fit a 390-pixel-wide screen without sideways scrolling", source: "request" as const, mode: "artifact" as const, verifierIds: ["browser_layout"] },
      ] : []),
    ],
  };
}

export function missingBrowserDependencies(files: ReadonlyArray<{ path: string; text: string }>): string[] {
  const present = new Set(files.map(file => file.path.replace(/\\/g, "/")));
  const missing = new Set<string>();
  for (const file of files.filter(file => file.path.endsWith(".html"))) {
    const base = new URL(file.path.replace(/\\/g, "/"), "https://workspace.invalid/");
    for (const tag of file.text.matchAll(/<(script|link)\b([^>]+)>/gi)) {
      const attrs = tag[2] ?? "";
      const script = tag[1]?.toLowerCase() === "script";
      if (!script && !/\brel\s*=\s*["']stylesheet["']/i.test(attrs)) continue;
      const ref = attrs.match(script ? /\bsrc\s*=\s*["']([^"']+)["']/i : /\bhref\s*=\s*["']([^"']+)["']/i)?.[1];
      if (!ref) continue;
      try {
        const url = new URL(ref, base);
        if (url.origin !== base.origin) continue;
        const target = decodeURIComponent(url.pathname.slice(1));
        if (!present.has(target)) missing.add(target);
      } catch { missing.add(ref.slice(0, 200)); }
    }
  }
  return [...missing];
}

export function browserDependencyReceipt(files: ReadonlyArray<{ path: string; text: string }>, fingerprint: string): CheckReceipt {
  const missing = missingBrowserDependencies(files);
  const html = files.some((file) => file.path.endsWith(".html"));
  return {
    verifierId: "browser_dependencies",
    requirementIds: ["R-deps"],
    inputFingerprint: fingerprint,
    outcome: html && missing.length === 0 ? "pass" : "missing",
    fresh: true,
    evidenceRef: missing.join(", ") || "resolved",
  };
}

/** Source inspection cannot certify that a generated browser interaction works. */
export function browserInteractionReceipt(files: ReadonlyArray<{ path: string; text: string }>, fingerprint: string): CheckReceipt {
  const entries = files.filter((file) => HTML_ENTRY.test(file.path.replace(/\\/g, "/")));
  return {
    verifierId: "browser_interaction",
    requirementIds: ["R-interaction"],
    inputFingerprint: fingerprint,
    outcome: "missing",
    fresh: false,
    evidenceRef: entries.length > 0
      ? "Source inspected; isolated browser interaction was not run, so the control behavior is unverified."
      : "No index.html entry; isolated browser interaction was not run.",
  };
}

function baseName(file: string): string {
  return file.replace(/\\/g, "/").split("/").pop() || file;
}
