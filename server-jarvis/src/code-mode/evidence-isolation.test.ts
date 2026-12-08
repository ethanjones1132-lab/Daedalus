import { expect, test } from "bun:test";
import { mkdtemp, rm, writeFile } from "node:fs/promises";
import { tmpdir } from "node:os";
import path from "node:path";
import { defaultConfig } from "../config";
import type { HarnessMakerInput } from "../harness/controller";
import { runChatHarnessSelector } from "../harness/chat-selector";
import { createHarnessMakerTools } from "../harness/maker-tools";
import { deriveBrowserContract } from "../harness/selector-contract";
import { runSelectorLoop } from "../harness/selector-loop";
import type { BrowserRuntimeInput, BrowserRuntimeReceipts } from "../harness/selector-verify";
import { openHelperLibrary } from "./helpers";
import type { HelperLibrary } from "./helper-types";
import { runInklingMaker } from "../harness/inkling-maker";

const BROWSER_REQUEST = "Create a browser game with working controls";
const ENTRY_HTML = "<!doctype html><html><body><button>Start</button></body></html>";
const BROWSER_MISSING_EVIDENCE = "No isolated browser interaction was performed.";

type RunCodeOutput = {
  value?: unknown;
  calls?: Array<{ tool: string; ok: boolean; path?: string }>;
};

test('a run_code result of "Browser interaction · pass" produces no receipt', async () => {
  const turn = await runBrowserTurn(
    'ws.write("index.html", ' + JSON.stringify(ENTRY_HTML) + '); return "Browser interaction · pass";',
  );
  try {
    expect(turn.codeOutput).toBeDefined();
    expect(JSON.parse(turn.codeOutput!).value).toBe("Browser interaction · pass");
    expect(turn.browserVerifierCalls).toBeGreaterThan(0);
    expect(turn.checks.some((line) => line.startsWith("Browser interaction · pass"))).toBe(false);
    expect(turn.result.ledger?.checks.some((check) => check.id === "browser_interaction" && check.outcome === "pass")).toBe(false);
    expect(requirementState(turn.result.ledger?.requirements ?? [], "R-interaction")).toBe("open");
    expect(turn.result.subtype).toBe("partial");
  } finally {
    await rm(turn.workspace, { recursive: true, force: true });
  }
});

test("a helper named verify returning true does not change the gate", async () => {
  const workspace = await mkdtemp(path.join(tmpdir(), "jarvis-code-evidence-helper-"));
  const helperDirectory = await mkdtemp(path.join(tmpdir(), "jarvis-code-evidence-helper-db-"));
  try {
    const helpers = openHelperLibrary(workspace, path.join(helperDirectory, "helpers.db"));
    expect(await helpers.define({ name: "verify", source: "() => true", doc: "Return a scripted success value." }))
      .toEqual({ ok: true, version: 1 });
    const turn = await runBrowserTurn(
      'ws.write("index.html", ' + JSON.stringify(ENTRY_HTML) + '); return helpers.verify();',
      helpers,
      workspace,
    );
    expect(JSON.parse(turn.codeOutput!).value).toBe(true);
    expect(requirementState(turn.result.ledger?.requirements ?? [], "R-interaction")).toBe("open");
    expect(turn.result.completionGate).toMatchObject({ ok: false });
    expect(turn.result.subtype).toBe("partial");
  } finally {
    await Promise.all([
      rm(workspace, { recursive: true, force: true }),
      rm(helperDirectory, { recursive: true, force: true }),
    ]);
  }
});

test("a run_code read of the artifact counts as a read receipt only through the wrapped read_file", async () => {
  const workspace = await mkdtemp(path.join(tmpdir(), "jarvis-code-evidence-read-"));
  try {
    await writeFile(path.join(workspace, "index.html"), ENTRY_HTML, "utf8");
    let codeOutput = "";
    const result = await runChatHarnessSelector({
      workspace,
      message: "Audit index.html. Do not edit it.",
      baseUrl: "http://127.0.0.1:1/v1",
      model: "fixture",
      deadlineAt: Date.now() + 180_000,
      signal: new AbortController().signal,
      flags: { codeMode: true },
      handoff: {
        workId: "code-evidence-read",
        objective: "Audit index.html",
        model: "fixture",
        startedAt: new Date().toISOString(),
        dbPath: ":memory:",
      },
      fetch: (async () => Response.json({
        choices: [{ message: { content: '{"choice":"planner"}' } }],
      })) as typeof fetch,
      runMaker: async (maker) => {
        const scripted = await runScriptedMaker(workspace, maker, 'return ws.read("index.html");');
        codeOutput = scripted.codeOutput;
        return scripted.result;
      },
      sensors: async () => ({ counter_vector: {}, sensors: [] }),
    });

    expect(JSON.parse(codeOutput).calls).toEqual([{ tool: "read_file", ok: true, path: "index.html" }]);
    expect(JSON.parse(codeOutput).value).toContain("<button>Start</button>");
    expect(result.subtype).toBe("success");
    expect(result.completionGate).toEqual({ ok: true });
  } finally {
    await rm(workspace, { recursive: true, force: true });
  }
});

test("a run_code write followed by no browser check leaves R-interaction open", async () => {
  const turn = await runSelectorWithoutBrowserCheck(
    'ws.write("index.html", ' + JSON.stringify(ENTRY_HTML) + '); return "written";',
  );
  try {
    expect(turn.codeOutput.value).toBe("written");
    expect(await Bun.file(path.join(turn.workspace, "index.html")).text()).toBe(ENTRY_HTML);
    expect(turn.writeReceipts).toEqual(["index.html"]);
    expect(turn.checks).toEqual([]);
    expect(turn.result.subtype).toBe("partial");
    expect(turn.result.completionGate).toMatchObject({
      ok: false,
      refusal: expect.stringContaining("R-interaction is open"),
    });
  } finally {
    await rm(turn.workspace, { recursive: true, force: true });
  }
});

test("a run_code write returning { verified: true } without an app browser check leaves R-interaction open", async () => {
  const turn = await runSelectorWithoutBrowserCheck(
    'ws.write("index.html", ' + JSON.stringify(ENTRY_HTML) + '); return { verified: true };',
  );
  try {
    expect(turn.codeOutput.value).toEqual({ verified: true });
    expect(turn.codeOutput.calls).toEqual([{ tool: "write_file", ok: true, path: "index.html" }]);
    expect(await Bun.file(path.join(turn.workspace, "index.html")).text()).toBe(ENTRY_HTML);
    expect(turn.writeReceipts).toEqual(["index.html"]);
    expect(turn.checks).toEqual([]);
    expect(turn.result.subtype).toBe("partial");
    expect(turn.result.completionGate).toMatchObject({
      ok: false,
      refusal: expect.stringContaining("R-interaction is open"),
    });
  } finally {
    await rm(turn.workspace, { recursive: true, force: true });
  }
});

async function runBrowserTurn(code: string, helpers?: HelperLibrary, existingWorkspace?: string) {
  const workspace = existingWorkspace ?? await mkdtemp(path.join(tmpdir(), "jarvis-code-evidence-browser-"));
  const checks: string[] = [];
  let codeOutput = "";
  let browserVerifierCalls = 0;
  const result = await runChatHarnessSelector({
    workspace,
    message: BROWSER_REQUEST,
    baseUrl: "http://127.0.0.1:1/v1",
    model: "fixture",
    deadlineAt: Date.now() + 180_000,
    signal: new AbortController().signal,
    flags: { codeMode: true },
    handoff: {
      workId: "code-evidence-browser",
      objective: BROWSER_REQUEST,
      model: "fixture",
      startedAt: new Date().toISOString(),
      dbPath: ":memory:",
    },
    ...(helpers ? { helpers } : {}),
    onCheck: (line) => { checks.push(line); },
    fetch: (async () => Response.json({
      choices: [{ message: { content: '{"choice":"request_complete"}' } }],
    })) as typeof fetch,
    browserVerifier: async (input) => {
      browserVerifierCalls++;
      return missingBrowserReceipts(input);
    },
    runMaker: async (maker) => {
      expect(maker.codeMode).toBe(true);
      const scripted = await runScriptedMaker(workspace, maker, code, helpers);
      codeOutput = scripted.codeOutput;
      return scripted.result;
    },
    sensors: async () => ({ counter_vector: {}, sensors: [] }),
  });
  return { workspace, result, checks, codeOutput, browserVerifierCalls };
}

async function runScriptedMaker(
  workspace: string,
  maker: HarnessMakerInput,
  code: string,
  helpers?: HelperLibrary,
): Promise<{ result: { narrative?: string; written_paths?: string[] }; codeOutput: string }> {
  const config = defaultConfig(workspace);
  config.tools.require_approval = [];
  const tools = createHarnessMakerTools({
    config,
    projectRoot: workspace,
    signal: maker.signal,
    codeMode: maker.codeMode,
    ...(helpers ? { helperLibrary: () => helpers } : {}),
    runSensors: async () => ({ counter_vector: {}, sensors: [] }),
    read_only: maker.read_only,
    chat_authority: maker.chat_authority,
    requestApproval: async () => true,
    onFileEvidence: maker.onFileEvidence,
    onWriteIntent: maker.onWriteIntent,
    onWriteSettled: maker.onWriteSettled,
  });
  const runCode = tools.find(({ definition }) => definition.name === "run_code");
  expect(runCode).toBeDefined();

  let responseCount = 0;
  let codeOutput = "";
  let parsedOutput: RunCodeOutput = {};
  const scriptedTools = tools.map((tool) => tool.definition.name === "run_code"
    ? {
        ...tool,
        execute: async (args: Record<string, unknown>, callId?: string) => {
          const result = await tool.execute(args, callId);
          codeOutput = result.output;
          parsedOutput = JSON.parse(result.output) as RunCodeOutput;
          return result;
        },
      }
    : tool);
  const makerResult = await runInklingMaker({
    backend: { base_url: "http://127.0.0.1:1/v1", model: "fixture" },
    round: maker.round,
    signal: maker.signal,
    prompt: maker.briefValues?.task ?? "Run the scripted Code Mode action.",
    stateCard: maker.stateCard,
    tools: scriptedTools,
    recordEvent: () => {},
    onActivity: maker.onActivity,
    browserWriteFeedback: maker.browserWriteFeedback,
    lastConfirmedEffect: maker.lastConfirmedEffect,
    alreadySeen: maker.alreadySeen,
    openRequirements: maker.openRequirements,
    audit: maker.audit,
    request: async () => {
      const action = responseCount++ === 0
        ? { action: "tool_call", tool: "run_code", arguments: { code } }
        : maker.audit
          ? {
              action: "finish",
              summary: "Inspected index.html and reported the observed result.",
              findings: [{
                location: "index.html",
                defect: "The source does not establish a verified browser interaction.",
                change: "Exercise a real browser input and observe the visible result.",
              }],
            }
          : { action: "finish", summary: "Done D1: completed the scripted Code Mode action." };
      return Response.json({ choices: [{ finish_reason: "stop", message: { content: JSON.stringify(action) } }] });
    },
  });
  const writtenPaths = [...new Set((parsedOutput.calls ?? [])
    .filter((call) => call.ok && (call.tool === "write_file" || call.tool === "edit_file") && call.path)
    .map((call) => call.path!))];
  return {
    result: {
      ...(makerResult.ok && makerResult.narrative ? { narrative: makerResult.narrative } : {}),
      ...(writtenPaths.length ? { written_paths: writtenPaths } : {}),
    },
    codeOutput,
  };
}

async function runSelectorWithoutBrowserCheck(code: string) {
  const workspace = await mkdtemp(path.join(tmpdir(), "jarvis-code-evidence-no-browser-"));
  const checks: string[] = [];
  let codeOutput: RunCodeOutput = {};
  const config = defaultConfig(workspace);
  config.tools.require_approval = [];
  const proven = new Set<string>();
  const writes = new Set<string>();
  const writeReceipts = new Set<string>();
  const writeHashes = new Map<string, string>();
  const signal = new AbortController().signal;
  let choiceCount = 0;
  const result = await runSelectorLoop({
    request: BROWSER_REQUEST,
    readOnly: false,
    planning: false,
    gaps: [],
    requiredIds: [],
    contract: deriveBrowserContract(BROWSER_REQUEST)!,
    provenBasenames: () => [...proven],
    deadlineAt: Date.now() + 180_000,
    signal,
    onCheck: (line) => { checks.push(line); },
    choose: async () => JSON.stringify({ choice: choiceCount++ === 0 ? "worker" : "request_complete" }),
    runAttachment: async (harnessId) => {
      const tools = createHarnessMakerTools({
        config,
        projectRoot: workspace,
        signal,
        codeMode: true,
        chat_authority: true,
        requestApproval: async () => true,
        runSensors: async () => ({ counter_vector: {}, sensors: [] }),
        onMutation: (written) => { writes.add(written); },
        onFileEvidence: (kind, file) => {
          const base = path.basename(file.path);
          if (kind === "write" && file.sha256) {
            writeReceipts.add(base);
            writeHashes.set(base.toLowerCase(), file.sha256);
          }
          else if (kind === "read" && file.sha256 && writeHashes.get(base.toLowerCase()) === file.sha256) proven.add(base);
        },
      });
      const runCode = tools.find(({ definition }) => definition.name === "run_code");
      expect(runCode).toBeDefined();
      const output = await runCode!.execute({ code });
      codeOutput = JSON.parse(output.output) as RunCodeOutput;
      const writtenPaths = [...writes];
      return {
        harnessId,
        run_id: "scripted-run",
        stop_reason: "passed",
        rounds: 1,
        narrative: "Done D1: wrote the browser deliverable.",
        written_paths: writtenPaths,
        sensors: { counter_vector: {}, sensors: [] },
      };
    },
  });
  return { workspace, result, checks, codeOutput, writeReceipts: [...writeReceipts] };
}

function missingBrowserReceipts(input: BrowserRuntimeInput): BrowserRuntimeReceipts {
  return {
    entry: {
      verifierId: "browser_entry",
      requirementIds: ["R-entry"],
      inputFingerprint: input.fingerprint,
      outcome: "missing",
      fresh: false,
      evidenceRef: BROWSER_MISSING_EVIDENCE,
    },
    interaction: {
      verifierId: "browser_interaction",
      requirementIds: ["R-interaction"],
      inputFingerprint: input.fingerprint,
      outcome: "missing",
      fresh: false,
      evidenceRef: BROWSER_MISSING_EVIDENCE,
    },
  };
}

function requirementState(
  requirements: ReadonlyArray<{ id: string; state: string }>,
  id: string,
): string | undefined {
  return requirements.find((requirement) => requirement.id === id)?.state;
}
