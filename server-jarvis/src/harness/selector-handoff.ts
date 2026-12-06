import type { HarnessSensorBatch } from "./controller";
import { sensorPassed, type Deliverable } from "./selector-gate";

const SELECTOR_CHARS = 6_000;
const MAKER_CHARS = 10_000;

export interface HandoffInput {
  request: string;
  deliverables: Deliverable[];
  plan?: string;
  paths: string[];
  sensors?: HarnessSensorBatch;
  harnessId?: string;
  suggestion?: { id: string; why: string };
  gaps: string[];
  attachmentsLeft: number;
  refusal?: string;
  openRequirements?: string[];
}

export function renderSelectorSnapshot(input: HandoffInput): string {
  return cap(render(input, false), SELECTOR_CHARS);
}

export function renderMakerHandoff(input: HandoffInput, roleGuide: string): string {
  return cap([roleGuide, render(input, true)].filter(Boolean).join("\n\n"), MAKER_CHARS);
}

function render(input: HandoffInput, diagnostic: boolean): string {
  const report = input.deliverables.map((item) => {
    const status = item.status === "done" ? "Done" : "Open";
    return `${status}${/^D\d+$/.test(item.id) ? ` ${item.id}` : ""}: ${item.text}`;
  });
  const lines = [
    input.harnessId ? `Last harness: ${input.harnessId}.` : "",
    input.paths.length > 0 ? `Changed: ${summarizePaths(input.paths)}.` : "",
    ...report,
    renderSensorEvidence(input.sensors, diagnostic),
    input.plan ? `Plan: ${input.plan}` : "",
    input.suggestion ? `Suggested ${input.suggestion.id}: ${input.suggestion.why}.` : "",
    input.gaps.length > 0 ? `Coverage gap: ${input.gaps.join("; ")}.` : "",
    input.openRequirements && input.openRequirements.length > 0 ? `Open requirements: ${input.openRequirements.join("; ")}.` : "",
    input.refusal ?? "",
    `${input.attachmentsLeft} attachments remain.`,
  ];
  return lines.filter((line) => line.trim().length > 0).join("\n");
}

export function renderSensorEvidence(batch: HarnessSensorBatch | undefined, diagnostic = false): string {
  if (!batch || batch.sensors.length === 0) return "";
  return batch.sensors.map((sensor) => {
    const output = `${sensor.stdout ?? ""}\n${sensor.stderr ?? ""}`;
    const passed = sensorPassed(sensor);
    const status = passed ? "passed"
      : sensor.status === "unapproved" ? "not approved"
      : sensor.status === "not_applicable" ? "not applicable"
      : sensor.exit_code === undefined || sensor.exit_code === null ? "unavailable" : "failed";
    const ran = sensor.sensor_id === "python_unittest" ? output.match(/^Ran (\d+) (tests?)\b/m) : undefined;
    const counts = [
      ran && `${ran[1]} ${ran[2]}`,
      !passed && typeof sensor.counter === "number" && sensor.counter > 0 && `${sensor.counter} reported failures`,
      typeof sensor.exit_code === "number" && `exit ${sensor.exit_code}`,
    ].filter(Boolean);
    const head = `${sensor.sensor_id}: ${status}${counts.length ? ` (${counts.join(", ")})` : ""}`;
    if (!diagnostic || passed) return head;
    const excerpt = failureExcerpt(output);
    return excerpt ? `${head}. ${excerpt}` : head;
  }).join("\n");
}

function failureExcerpt(text: string): string {
  const lines = text.split(/\r?\n/).map((line) => line.trim()).filter(Boolean);
  const diagnostics = lines.filter((line) =>
    /^(?:FAIL|ERROR): |\b[A-Za-z]*(?:Error|Exception):|\berror\s+TS\d+:|\bpanicked at\b|\btimed out\b/i.test(line));
  const selected = diagnostics.length ? diagnostics : lines.filter((line) => /error|fail|assert|exception/i.test(line));
  return [...new Set(selected)].slice(0, 6).map((line) => line.slice(0, 175)).join(" ").slice(0, 900);
}

function summarizePaths(paths: string[]): string {
  const unique = [...new Set(paths)];
  if (unique.length <= 8) return unique.join(", ");
  return `${unique.slice(0, 8).join(", ")}, and ${unique.length - 8} more`;
}

function cap(text: string, max: number): string {
  if (text.length <= max) return text;
  return `${text.slice(0, max - 16)}\n[handoff truncated]`;
}
