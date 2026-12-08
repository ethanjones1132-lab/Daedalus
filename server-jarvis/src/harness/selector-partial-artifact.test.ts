import { expect, test } from "bun:test";
import { mkdtemp, rm } from "node:fs/promises";
import { tmpdir } from "node:os";
import path from "node:path";
import { defaultConfig } from "../config";
import { fingerprintBytes } from "../orchestration/content-fingerprint";
import type { WorkspaceFiles } from "./selector-checks";
import type { BrowserRuntimeInput, BrowserRuntimeReceipts } from "./selector-verify";
import { runChatHarnessSelector } from "./chat-selector";
import { createHarnessMakerTools } from "./maker-tools";

test("a completed browser build publishes its verified entry launcher", async () => {
  const workspace = await mkdtemp(path.join(tmpdir(), "jarvis-selector-launcher-success-"));
  const published: string[] = [];
  const html = '<!doctype html><main><button id="start">Start</button><output>Idle</output></main>';
  try {
    const result = await runChatHarnessSelector({
      workspace,
      message: "Create a browser game with working controls",
      baseUrl: "http://127.0.0.1:1/v1",
      model: "fixture",
      deadlineAt: Date.now() + 180_000,
      signal: new AbortController().signal,
      flags: { checkpoints: true },
      onArtifact: (relativePath) => { published.push(relativePath); },
      fetch: (async () => Response.json({ choices: [{ message: { content: '{"choice":"request_complete"}' } }] })) as typeof fetch,
      browserVerifier: async (request) => passingBrowserReceipts(request.fingerprint),
      runMaker: async (maker) => {
        const tools = createHarnessMakerTools({
          config: defaultConfig(workspace), projectRoot: workspace, signal: maker.signal,
          chat_authority: true, requestApproval: async () => true,
          onFileEvidence: maker.onFileEvidence,
          onWriteIntent: maker.onWriteIntent,
          onWriteSettled: maker.onWriteSettled,
          runSensors: async () => ({ sensors: [] }),
        });
        const write = tools.find(({ definition }) => definition.name === "write_file");
        expect(write).toBeDefined();
        const written = await write!.execute({ path: "index.html", content: html });
        expect(written.ok).toBe(true);
        const proof = fingerprintBytes(html, path.join(workspace, "index.html"));
        maker.onFileEvidence?.("read", proof);
        const feedback = await maker.browserWriteFeedback?.("index.html", 20_000);
        expect(feedback?.text).toContain("Interaction: pass");
        return { narrative: "Done D1: created the playable browser game.", written_paths: ["index.html"] };
      },
      sensors: async () => ({ sensors: [] }),
    });

    expect(result.subtype).toBe("success");
    expect(result.text).toContain("Open in browser: index.html");
    expect(published).toEqual(["index.html"]);
  } finally {
    await rm(workspace, { recursive: true, force: true });
  }
});

test("a current browser-tested entry keeps its launcher when the turn stops partial", async () => {
  const { result, published } = await runPartialBrowserTurn(false);

  expect(result.subtype).toBe("partial");
  expect(result.text).toContain("Open in browser: index.html");
  expect(published).toEqual(["index.html"]);
});

test("a browser-tested entry does not keep a launcher after its source changes", async () => {
  const { result, published } = await runPartialBrowserTurn(true);

  expect(result.subtype).toBe("partial");
  expect(result.text).not.toContain("Open in browser:");
  expect(published).toEqual([]);
});

async function runPartialBrowserTurn(mutateAfterPass: boolean) {
  const filesByPath = new Map<string, string>();
  const abort = new AbortController();
  const published: string[] = [];
  const checkedInputs: BrowserRuntimeInput[] = [];
  const files: WorkspaceFiles = {
    has: (file) => filesByPath.has(file),
    read: (file) => filesByPath.get(file),
    files: () => [...filesByPath.keys()],
  };
  const html = '<!doctype html><main><button id="start">Start</button><output>Idle</output></main>';
  const result = await runChatHarnessSelector({
    workspace: process.cwd(),
    message: "Create a browser game with working controls",
    baseUrl: "http://127.0.0.1:1/v1",
    model: "fixture",
    deadlineAt: Date.now() + 180_000,
    signal: abort.signal,
    files,
    onArtifact: (relativePath) => { published.push(relativePath); },
    onCheck: (line) => {
      if (line.startsWith("Browser interaction · pass")) {
        if (mutateAfterPass) filesByPath.set("index.html", `${html}<!-- changed after proof -->`);
        abort.abort();
      }
    },
    fetch: (async () => Response.json({ choices: [{ message: { content: '{"choice":"request_complete"}' } }] })) as typeof fetch,
    browserVerifier: async (input) => {
      checkedInputs.push(input);
      return passingBrowserReceipts(input.fingerprint);
    },
    runMaker: async (maker) => {
      filesByPath.set("index.html", html);
      const proof = { path: "index.html", exists: true, bytes: Buffer.byteLength(html), sha256: "fixture-index" };
      maker.onFileEvidence?.("write", proof);
      maker.onFileEvidence?.("read", proof);
      const feedback = await maker.browserWriteFeedback?.("index.html", 11_250);
      expect(feedback?.text).toContain("Interaction: pass");
      expect(feedback?.text).toContain("finish now");
      return { narrative: "The current entry passed browser checks.", written_paths: ["index.html"] };
    },
    sensors: async () => ({ counter_vector: {}, sensors: [] }),
  });

  expect(checkedInputs.length).toBeGreaterThan(0);
  expect(checkedInputs[0]?.files).toContainEqual({ path: "index.html", text: html });
  return { result, published };
}

function passingBrowserReceipts(fingerprint: string): BrowserRuntimeReceipts {
  return {
    entry: {
      verifierId: "browser_entry",
      requirementIds: ["R-entry"],
      inputFingerprint: fingerprint,
      outcome: "pass",
      fresh: true,
      evidenceRef: "Loaded index.html in the isolated browser.",
    },
    interaction: {
      verifierId: "browser_interaction",
      requirementIds: ["R-interaction"],
      inputFingerprint: fingerprint,
      outcome: "pass",
      fresh: true,
      evidenceRef: "Visible state changed after a real button click.",
    },
    layout: {
      verifierId: "browser_layout",
      requirementIds: ["R-layout"],
      inputFingerprint: fingerprint,
      outcome: "pass",
      fresh: true,
      evidenceRef: "390px viewport (deviceScaleFactor 3): main right edge 390px; document scrollWidth 390px.",
    },
  };
}
