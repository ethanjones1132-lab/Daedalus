import { expect, test } from "bun:test";
import type { TaskContract } from "./selector-contract";
import { runSelectorLoop, type AttachmentEvidence } from "./selector-loop";

const passedSensor = (id: string) => ({
  sensor_id: id, status: "zero" as const, counter: 0, exit_code: 0, stdout: "OK",
});

const handlerContract = (): TaskContract => ({
  revision: 1,
  request: "Fix the handler",
  requirements: [{
    id: "R-handler", source: "request", mode: "implementation", verifierIds: ["python_unittest"],
  }],
});

test("quickFixes: a refused completion dispatches a worker briefed with the refusal", async () => {
  const briefs: string[] = [];
  const roles: string[] = [];
  let choices = 0;
  const result = await runSelectorLoop({
    request: "Fix the handler", readOnly: false, planning: false, gaps: [],
    requiredIds: ["python_unittest"], contract: handlerContract(), quickFixes: true,
    deadlineAt: Date.now() + 600_000, signal: new AbortController().signal,
    choose: async () => {
      choices += 1;
      return JSON.stringify({ choice: choices === 1 ? "worker" : "request_complete" });
    },
    runAttachment: async (harnessId, brief): Promise<AttachmentEvidence> => {
      roles.push(harnessId);
      briefs.push(brief);
      if (roles.length === 1) {
        return {
          harnessId, run_id: "r1", stop_reason: "harness_stop", rounds: 1,
          narrative: "Done D1: inspected the handler and staged the fix.",
          written_paths: ["handler.ts"],
        };
      }
      return {
        harnessId, run_id: "r2", stop_reason: "harness_stop", rounds: 1,
        narrative: "Done D2: fixed the handler and ran the check.",
        written_paths: ["handler.ts"],
        sensors: { counter_vector: { python_unittest: 0 }, sensors: [passedSensor("python_unittest")] },
      };
    },
  });

  expect(roles).toEqual(["worker", "worker"]);
  expect(choices).toBe(2);
  expect(briefs[1]?.startsWith("Completion was refused:")).toBe(true);
  expect(briefs[1]).toContain("R-handler is open");
  expect(briefs[1]).toContain("Fix exactly what the refusal names, then report.");
  expect(result.subtype).toBe("success");
});

test("without quickFixes the chooser keeps asking and a second refusal ends the turn", async () => {
  const briefs: string[] = [];
  let choices = 0;
  let attachments = 0;
  const result = await runSelectorLoop({
    request: "Fix the handler", readOnly: false, planning: false, gaps: [],
    requiredIds: ["python_unittest"], contract: handlerContract(),
    deadlineAt: Date.now() + 600_000, signal: new AbortController().signal,
    choose: async () => {
      choices += 1;
      return JSON.stringify({ choice: choices === 1 ? "worker" : "request_complete" });
    },
    runAttachment: async (harnessId, brief): Promise<AttachmentEvidence> => {
      briefs.push(brief);
      attachments += 1;
      return {
        harnessId, run_id: "r", stop_reason: "harness_stop", rounds: 1,
        narrative: "Done D1: inspected the handler.", written_paths: ["handler.ts"],
      };
    },
  });

  expect(choices).toBe(3);
  expect(attachments).toBe(1);
  expect(briefs).toHaveLength(1);
  expect(result.code).toBe("completion_refused");
});

test("quickFixes: with no requirements the refusal names the check-plan gaps", async () => {
  const progress: string[] = [];
  let choices = 0;
  let attachments = 0;
  const result = await runSelectorLoop({
    request: "Fix the handler", readOnly: false, planning: false,
    gaps: ["this workspace has no supported check"],
    requiredIds: [],
    contract: { revision: 1, request: "Fix the handler", requirements: [] },
    quickFixes: true,
    deadlineAt: Date.now() + 600_000, signal: new AbortController().signal,
    choose: async () => {
      choices += 1;
      return JSON.stringify({ choice: "request_complete" });
    },
    runAttachment: async (harnessId): Promise<AttachmentEvidence> => {
      attachments += 1;
      return {
        harnessId, run_id: `r${attachments}`, stop_reason: "harness_stop", rounds: 1,
        narrative: "The workspace still has no supported check.",
      };
    },
    onProgress: (line) => { progress.push(line); },
  });

  expect(progress[0]).toContain("No check can verify this work: this workspace has no supported check");
  expect(progress[0]).not.toContain("A requirement is still unverified");
  expect(attachments).toBe(1);
  expect(result.code).toBe("missing_deliverable");
});

test("quickFixes: a read-only refusal keeps the chooser loop and its original brief", async () => {
  const briefs: string[] = [];
  let choices = 0;
  let attachments = 0;
  const result = await runSelectorLoop({
    request: "Audit the parser. Do not edit it.",
    readOnly: true, planning: false, gaps: [], requiredIds: [], quickFixes: true,
    deadlineAt: Date.now() + 600_000, signal: new AbortController().signal,
    choose: async () => {
      choices += 1;
      return JSON.stringify({ choice: choices === 1 ? "planner" : "request_complete" });
    },
    runAttachment: async (harnessId, brief): Promise<AttachmentEvidence> => {
      briefs.push(brief);
      attachments += 1;
      return {
        harnessId, run_id: `r${attachments}`, stop_reason: "harness_stop", rounds: 1,
        narrative: "Open D1: confirm the remaining parser cases.",
      };
    },
  });

  expect(choices).toBe(3);
  expect(attachments).toBe(1);
  expect(briefs).toHaveLength(1);
  expect(briefs[0]?.startsWith("Completion was refused:")).toBe(false);
  expect(result.code).toBe("completion_refused");
});

test("quickFixes: an audit refusal keeps the read-only chooser loop", async () => {
  const briefs: string[] = [];
  let choices = 0;
  let attachments = 0;
  const result = await runSelectorLoop({
    request: "Audit stock.ts. Do not edit it.",
    readOnly: true, audit: true, planning: false, gaps: [], requiredIds: [], quickFixes: true,
    deadlineAt: Date.now() + 600_000, signal: new AbortController().signal,
    choose: async () => {
      choices += 1;
      return JSON.stringify({ choice: choices === 1 ? "planner" : "request_complete" });
    },
    runAttachment: async (harnessId, brief): Promise<AttachmentEvidence> => {
      briefs.push(brief);
      attachments += 1;
      return {
        harnessId, run_id: `r${attachments}`, stop_reason: "harness_stop", rounds: 1,
        narrative: "Defect: stock.ts drops the last row.",
      };
    },
  });

  expect(choices).toBe(3);
  expect(attachments).toBe(1);
  expect(briefs).toHaveLength(1);
  expect(briefs[0]?.startsWith("Completion was refused:")).toBe(false);
  expect(result.code).toBe("completion_refused");
});

test("midWorkChecks appends the run_sensors directive only to worker briefs", async () => {
  const directive = "Run run_sensors after each change that should be testable, and fix located errors at their file and line before continuing.";
  const briefOf = async (midWorkChecks?: boolean) => {
    let brief = "";
    let choices = 0;
    await runSelectorLoop({
      request: "Fix the handler", readOnly: false, planning: false, gaps: [], requiredIds: [],
      ...(midWorkChecks ? { midWorkChecks: true } : {}),
      deadlineAt: Date.now() + 600_000, signal: new AbortController().signal,
      choose: async () => JSON.stringify({ choice: choices++ === 0 ? "worker" : "request_complete" }),
      runAttachment: async (harnessId, text): Promise<AttachmentEvidence> => {
        brief = text;
        return {
          harnessId, run_id: "r1", stop_reason: "harness_stop", rounds: 1,
          narrative: "Done D1: fixed the handler.", written_paths: ["handler.ts"],
        };
      },
    });
    return brief;
  };
  const off = await briefOf();
  const on = await briefOf(true);
  expect(off).not.toContain(directive);
  expect(on).toContain(directive);
  expect(on).toContain("Inspect only the normal entry point");
  expect(on).toContain(`\n${directive}`);
});
