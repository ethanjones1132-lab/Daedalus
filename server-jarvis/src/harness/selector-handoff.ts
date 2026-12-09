import type { HarnessSensorBatch } from "./controller";
import { locateErrors, renderLocated } from "./locate-errors";
import { sensorPassed } from "./selector-gate";

export function renderSensorEvidence(
  batch: HarnessSensorBatch | undefined,
  diagnostic = false,
  options?: { located?: { root: string } },
): string {
  const located = options?.located;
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
    const excerpt = located
      ? (() => {
          const found = locateErrors(output, located.root);
          return found.errors.length ? renderLocated(found.errors, found.omitted) : failureExcerpt(output);
        })()
      : failureExcerpt(output);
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
