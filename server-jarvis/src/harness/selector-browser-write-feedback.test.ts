import { expect, test } from "bun:test";
import type { WorkspaceFiles } from "./selector-checks";
import type { BrowserRuntimeInput, BrowserRuntimeReceipts } from "./selector-verify";
import { runChatHarnessSelector } from "./chat-selector";

test("a browser write gets immediate interaction feedback, but only the final receipt can complete", async () => {
  const source = new Map<string, string>();
  const checks: string[] = [];
  const feedback: string[] = [];
  const verifierCalls: BrowserRuntimeInput[] = [];
  const files: WorkspaceFiles = {
    has: (file) => source.has(file),
    read: (file) => source.get(file),
    files: () => [...source.keys()],
  };
  const page = '<!doctype html><main><button id="start">Start</button><output>Idle</output></main>';

  const result = await runChatHarnessSelector({
    workspace: process.cwd(),
    message: "Create a browser game with working controls",
    baseUrl: "http://127.0.0.1:1/v1",
    model: "fixture",
    deadlineAt: Date.now() + 180_000,
    signal: new AbortController().signal,
    files,
    onCheck: (line) => { checks.push(line); },
    fetch: (async () => Response.json({ choices: [{ message: { content: '{"choice":"request_complete"}' } }] })) as typeof fetch,
    browserVerifier: async (request) => {
      verifierCalls.push(request);
      const final = verifierCalls.length > 1;
      return browserReceipts(request, final ? "fail" : "pass", final
        ? "No visible page state changed after real input."
        : "Visible state changed after a real button click.");
    },
    runMaker: async (maker) => {
      source.set("index.html", page);
      const proof = { path: "index.html", exists: true, bytes: Buffer.byteLength(page), sha256: "fixture-index" };
      maker.onFileEvidence?.("write", proof);
      maker.onFileEvidence?.("read", proof);
      expect(maker.browserWriteFeedback).toBeDefined();
      const receipt = await maker.browserWriteFeedback!("index.html", 11_250);
      feedback.push(receipt?.text ?? "");
      return { narrative: "Done D1: added the complete browser interaction.", written_paths: ["index.html"] };
    },
    sensors: async () => ({ counter_vector: {}, sensors: [] }),
  });

  expect(feedback).toHaveLength(1);
  expect(feedback[0]).toContain("Interaction: pass");
  expect(feedback[0]).toContain("Layout: pass");
  expect(feedback[0]).toMatch(/requested behavior.*finish.*how to play/i);
  expect(verifierCalls.length).toBeGreaterThan(1);
  expect(verifierCalls[0]?.budgetMs).toBe(11_250);
  expect(verifierCalls[0]?.files).toContainEqual({ path: "index.html", text: page });
  expect(checks.some((line) => line.includes("running after index.html settled"))).toBe(true);
  expect(checks.some((line) => line.includes("Browser interaction · fail · No visible page state changed"))).toBe(true);
  expect(result.subtype).toBe("partial");
  expect(result.text).toContain("No visible page state changed after real input");
});

function browserReceipts(input: BrowserRuntimeInput, interaction: "pass" | "fail", evidenceRef: string): BrowserRuntimeReceipts {
  return {
    entry: {
      verifierId: "browser_entry",
      requirementIds: ["R-entry"],
      inputFingerprint: "fixture",
      outcome: "pass",
      fresh: true,
      evidenceRef: "Loaded index.html in the isolated browser.",
    },
    interaction: {
      verifierId: "browser_interaction",
      requirementIds: ["R-interaction"],
      inputFingerprint: "fixture",
      outcome: interaction,
      fresh: interaction === "pass",
      evidenceRef,
    },
    layout: {
      verifierId: "browser_layout",
      requirementIds: ["R-layout"],
      inputFingerprint: "fixture",
      outcome: "pass",
      fresh: true,
      evidenceRef: "390px viewport (deviceScaleFactor 3): main right edge 390px; document scrollWidth 390px.",
    },
  };
}
