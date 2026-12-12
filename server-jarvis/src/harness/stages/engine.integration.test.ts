import { expect, test } from "bun:test";
import { mkdir, mkdtemp, readFile, rm, writeFile } from "node:fs/promises";
import { tmpdir } from "node:os";
import path from "node:path";
import { defaultConfig } from "../../config";
import { fingerprintBytes } from "../../orchestration/content-fingerprint";
import { StopCauseError } from "../../orchestration/turn-budget";
import { runChatHarnessSelector } from "../chat-selector";
import { runInklingMaker } from "../inkling-maker";
import { createHarnessMakerTools } from "../maker-tools";
import { createEditLinesTool } from "./edit-lines-tool";
import { criterionStatus } from "./ledger";
import { workspaceContentHash } from "./workspace-hash";
import { listStageTraces } from "./traces";
import { STAGE_PAGES, TASK_PAGES } from "./quality";
import { createLedger, type WorkLedger } from "../work-ledger";

const STAGE_REPLY = (move: string, fields: Record<string, unknown> = {}) => ({
  action: "finish", move, reason: "test", cause_ref: "", question: "", owner_only: "none", summary: "test", how_to_use: "", ...fields,
});

const stageSelectorFetch = (async (_input: RequestInfo | URL, init?: RequestInit) => {
  const body = JSON.parse(String(init?.body ?? "{}")) as { messages?: Array<{ role: string; content: string }> };
  if (body.messages?.some((message) => message.role === "system" && message.content.includes("reviewing your own unfinished work"))) {
    return Response.json({ choices: [{ finish_reason: "stop", message: { content: JSON.stringify({ decision: "done", evidence: ["The unit tests pass."] }) } }] });
  }
  return Response.json({ choices: [{ message: { content: JSON.stringify({ choice: "worker" }) } }] });
}) as typeof fetch;

async function workspace(): Promise<string> {
  return mkdtemp(path.join(tmpdir(), "jarvis-stage-engine-"));
}

async function cleanupStageRun(run: { root: string; dbPath: string }): Promise<void> {
  await rm(run.root, { recursive: true, force: true, maxRetries: 5, retryDelay: 100 });
  await rm(run.dbPath, { force: true, maxRetries: 5, retryDelay: 100 }).catch(() => {});
  await rm(`${run.dbPath}-wal`, { force: true }).catch(() => {});
  await rm(`${run.dbPath}-shm`, { force: true }).catch(() => {});
}

async function capturedStageRun(input: {
  workId: string;
  message: string;
  files?: Record<string, string>;
  ledger?: (root: string) => WorkLedger;
}) {
  const root = await workspace();
  const dbPath = path.join(tmpdir(), `jarvis-stage-${input.workId}-${crypto.randomUUID()}.db`);
  try {
    const config = defaultConfig(root);
    config.tools.enabled = true;
    const briefs: string[] = [];
    for (const [relative, content] of Object.entries(input.files ?? {})) {
      const target = path.join(root, relative);
      await mkdir(path.dirname(target), { recursive: true });
      await writeFile(target, content);
    }
    const ledger = input.ledger?.(root) ?? createLedger({
      workId: input.workId, sessionId: "test", objective: input.message, workspace: root,
    });
    const result = await runChatHarnessSelector({
      workspace: root, message: input.message, baseUrl: "http://127.0.0.1:1/v1", model: "fixture",
      deadlineAt: Date.now() + 600_000, signal: new AbortController().signal,
      flags: { stageEngine: true, qualityCore: true }, ledger,
      handoff: { workId: input.workId, objective: input.message, model: "fixture", startedAt: new Date().toISOString(), dbPath },
      fetch: stageSelectorFetch,
      runMaker: async (maker) => {
        briefs.push(maker.briefValues?.task ?? "");
        const tools = createHarnessMakerTools({ config, projectRoot: root, signal: maker.signal, chat_authority: true,
          onFileEvidence: maker.onFileEvidence, requestApproval: maker.requestApproval, extraTools: maker.extraTools, stageTools: maker.stageTools,
          runSensors: async () => ({ counter_vector: {}, sensors: [] }) });
        return runInklingMaker({ prompt: maker.briefValues?.task ?? "work", backend: { base_url: "http://127.0.0.1:1/v1", model: "fixture" },
          round: maker.round, signal: maker.signal, tools, recordEvent: () => {}, onActivity: maker.onActivity,
          stageFinish: maker.stageFinish, onAction: maker.onAction, alreadySeen: maker.alreadySeen,
          request: async () => Response.json({ choices: [{ finish_reason: "stop", message: { content: JSON.stringify(STAGE_REPLY("next_step")) } }] }) });
      },
      sensors: async () => ({ counter_vector: {}, sensors: [] }),
    });
    return { root, dbPath, briefs, result };
  } catch (error) {
    await cleanupStageRun({ root, dbPath });
    throw error;
  }
}

test("stage engine repairs a held-out Python failure, records traces, and delivers after a passing check", async () => {
  if (!Bun.which("python")) return;
  const root = await workspace();
  const dbPath = path.join(tmpdir(), `jarvis-stage-traces-${crypto.randomUUID()}.db`);
  const config = defaultConfig(root);
  config.tools.enabled = true;
  const initial = "def total(items):\n    return sum(items)\n    sum = 0\n";
  await mkdir(path.join(root, "tally"));
  await mkdir(path.join(root, "tests"));
  await writeFile(path.join(root, "tally", "__init__.py"), initial);
  await writeFile(path.join(root, "tests", "test_core.py"), "import unittest\nfrom tally import total\nclass TestCore(unittest.TestCase):\n def test_value(self): self.assertEqual(total([1, 2]), 3)\n");
  let asks = 0;
  let requestIndex = 0;
  const replies = [
    { action: "tool_call", tool: "run_check", arguments: { check: "unittest" } },
    { action: "tool_call", tool: "read_file", arguments: { path: "tally/__init__.py", offset: 2, limit: 2 } },
    { action: "tool_call", tool: "edit_lines", arguments: { path: "tally/__init__.py", sha8: fingerprintBytes(initial, "tally/__init__.py").sha256.slice(0, 8), edits: [{ from: 3, to: 3, replacement: "    return items[0] + items[1]" }] } },
  ];
  const ledger = { ...createLedger({ workId: "held-out-a", sessionId: "test", objective: "Fix tally", workspace: root }),
    grant: { workspace: root, edits: true as const, commandIds: ["unittest"], grantedAt: new Date().toISOString() } };
  const result = await runChatHarnessSelector({
    workspace: root, message: "Fix tally and pass its unit tests", baseUrl: "http://127.0.0.1:1/v1", model: "fixture",
    deadlineAt: Date.now() + 600_000, signal: new AbortController().signal, flags: { stageEngine: true }, ledger,
    handoff: { workId: "held-out-a", objective: "Fix tally and pass its unit tests", model: "fixture", startedAt: new Date().toISOString(), dbPath },
    fetch: stageSelectorFetch,
    requestApproval: async () => { asks++; return true; },
    runMaker: async (maker) => {
      const tools = createHarnessMakerTools({ config, projectRoot: root, signal: maker.signal, chat_authority: true,
        onFileEvidence: maker.onFileEvidence, requestApproval: maker.requestApproval, extraTools: maker.extraTools, stageTools: maker.stageTools,
        runSensors: async () => ({ counter_vector: {}, sensors: [] }) });
      return runInklingMaker({ prompt: maker.briefValues?.task ?? "work", backend: { base_url: "http://127.0.0.1:1/v1", model: "fixture" },
        round: maker.round, signal: maker.signal, tools, recordEvent: () => {}, onActivity: maker.onActivity,
        stageFinish: maker.stageFinish, onAction: maker.onAction, alreadySeen: maker.alreadySeen,
        request: async () => {
          const idx = requestIndex++;
          let action = replies[idx];
          if (idx === 3) action = { action: "tool_call", tool: "run_check", arguments: { check: "unittest" } };
          if (idx >= 4) action = STAGE_REPLY("review", { cause_ref: "X2" });
          return Response.json({ choices: [{ finish_reason: "stop", message: { content: JSON.stringify(action) } }] });
        } });
    },
    sensors: async () => ({ counter_vector: {}, sensors: [] }),
  });
  try {
    expect(result.kind).toBe("done");
    expect(result.subtype).toBe("success");
    expect(result.text).toContain("- C-unittest passed");
    expect(listStageTraces("held-out-a", dbPath).map(({ stage }) => stage)).toEqual(expect.arrayContaining(["frame", "survey", "build", "experiment", "decide", "review", "deliver"]));
    expect(asks).toBe(0);
    expect(await readFile(path.join(root, "tally", "__init__.py"), "utf8")).toContain("return sum(items)");
  } finally {
    await rm(root, { recursive: true, force: true, maxRetries: 5, retryDelay: 100 });
    await rm(dbPath, { force: true, maxRetries: 5, retryDelay: 100 }).catch(() => {});
    await rm(`${dbPath}-wal`, { force: true }).catch(() => {});
    await rm(`${dbPath}-shm`, { force: true }).catch(() => {});
  }
});

test("a granted stage worker creates a new file in a new folder without asking", async () => {
  const root = await workspace();
  const dbPath = path.join(tmpdir(), `jarvis-stage-write-${crypto.randomUUID()}.db`);
  const config = defaultConfig(root);
  config.tools.enabled = true;
  let asks = 0;
  let requestIndex = 0;
  const ledger = { ...createLedger({ workId: "new-file:1", sessionId: "test", objective: "Create src/format.ts", workspace: root }),
    grant: { workspace: root, edits: true as const, commandIds: [], grantedAt: new Date().toISOString() } };
  try {
    const result = await runChatHarnessSelector({
      workspace: root, message: "Create src/format.ts exporting formatLabel", baseUrl: "http://127.0.0.1:1/v1", model: "fixture",
      deadlineAt: Date.now() + 600_000, signal: new AbortController().signal, flags: { stageEngine: true }, ledger,
      handoff: { workId: "new-file:1", objective: "Create src/format.ts", model: "fixture", startedAt: new Date().toISOString(), dbPath },
      fetch: stageSelectorFetch,
      requestApproval: async () => { asks++; return false; },
      runMaker: async (maker) => {
        const tools = createHarnessMakerTools({ config, projectRoot: root, signal: maker.signal, chat_authority: true,
          onFileEvidence: maker.onFileEvidence, requestApproval: maker.requestApproval, extraTools: maker.extraTools, stageTools: maker.stageTools,
          runSensors: async () => ({ counter_vector: {}, sensors: [] }) });
        return runInklingMaker({ prompt: maker.briefValues?.task ?? "work", backend: { base_url: "http://127.0.0.1:1/v1", model: "fixture" },
          round: maker.round, signal: maker.signal, tools, recordEvent: () => {}, onActivity: maker.onActivity,
          stageFinish: maker.stageFinish, onAction: maker.onAction, alreadySeen: maker.alreadySeen,
          request: async () => {
            const action = requestIndex++ === 0
              ? { action: "tool_call", tool: "write_file", arguments: { path: "src/format.ts", content: "export const formatLabel = (name: string) => name.trim();\n" } }
              : STAGE_REPLY("review");
            return Response.json({ choices: [{ finish_reason: "stop", message: { content: JSON.stringify(action) } }] });
          } });
      },
      sensors: async () => ({ counter_vector: {}, sensors: [] }),
    });
    expect(await readFile(path.join(root, "src", "format.ts"), "utf8")).toContain("formatLabel");
    expect(asks).toBe(0);
    expect(result.kind).toBe("done");
  } finally {
    await rm(root, { recursive: true, force: true, maxRetries: 5, retryDelay: 100 });
    await rm(dbPath, { force: true, maxRetries: 5, retryDelay: 100 }).catch(() => {});
    await rm(`${dbPath}-wal`, { force: true }).catch(() => {});
    await rm(`${dbPath}-shm`, { force: true }).catch(() => {});
  }
});

test("stage flag defaults off and selector flag-off still invokes choose", async () => {
  const root = await workspace();
  try {
    let chooseCalls = 0;
    const result = await runChatHarnessSelector({ workspace: root, message: "Make a plan", baseUrl: "http://127.0.0.1:1/v1", model: "fixture",
      deadlineAt: Date.now() + 10_000, signal: new AbortController().signal, flags: { checkpoints: false },
      fetch: (async () => { chooseCalls++; return Response.json({ choices: [{ message: { content: JSON.stringify({ choice: "request_complete" }) } }] }); }) as typeof fetch,
      runMaker: async () => { throw new Error("maker not expected"); }, sensors: async () => ({ counter_vector: {}, sensors: [] }) });
    expect(chooseCalls).toBeGreaterThan(0);
    expect(result.kind).toBe("done");
  } finally { await rm(root, { recursive: true, force: true }); }
});

test("a stale stage edit is rejected and preserves the external change", async () => {
  const root = await workspace();
  const file = path.join(root, "target.py");
  const controller = new AbortController();
  try {
    await writeFile(file, "before = True\n")
    const oldSha = fingerprintBytes("before = True\n", "target.py").sha256.slice(0, 8);
    await writeFile(file, "external = True\n");
    const edit = createEditLinesTool({ root, seen: () => true, ask: async () => true, onEdited: () => {}, signal: controller.signal });
    const result = await edit.execute({ path: "target.py", sha8: oldSha, edits: [{ from: 1, to: 1, replacement: "agent = True" }] });
    expect(result.ok).toBe(false);
    expect(result.output).toContain("changed since you read it");
    expect(await readFile(file, "utf8")).toBe("external = True\n");
  } finally { await rm(root, { recursive: true, force: true, maxRetries: 5, retryDelay: 100 }); }
});

test("a Trial 5-style fully passing ledger is reviewed and delivered on its first review", async () => {
  const root = await workspace();
  const config = defaultConfig(root);
  config.tools.enabled = true;
  const dbPath = path.join(tmpdir(), `jarvis-stage-trial5-${crypto.randomUUID()}.db`);
  try {
    await mkdir(path.join(root, "tests"));
    await writeFile(path.join(root, "tests", "test_core.py"), "import unittest\nclass TestCore(unittest.TestCase):\n def test_ok(self): self.assertTrue(True)\n");
    const hash = await workspaceContentHash(root);
    const criterion = { id: "C-unittest", text: "unit suite passes", method: { kind: "command" as const, commandId: "unittest" }, source: "command" as const };
    const command = { id: "unittest", argv: ["python", "-m", "unittest", "discover", "-s", "tests"], label: "python -m unittest discover -s tests", timeoutMs: 180_000, family: "python" as const };
    const ledger = { ...createLedger({ workId: "trial-5", sessionId: "test", objective: "complete the finished implementation", workspace: root }),
      lastReport: "Prior report: Open D6: none", engine: "stage" as const,
      criteria: [criterion], commands: [command], records: [{ id: "X1", kind: "command" as const, checkId: "unittest", label: command.label,
        contentHash: hash, outcome: "pass" as const, exitCode: 0, durationMs: 10, errors: [], errorsOmitted: 0, tail: "OK", boundary: "s1·a1·r1", criterionIds: [criterion.id] }] };
    let requests = 0;
    const result = await runChatHarnessSelector({ workspace: root, message: "Complete the finished implementation", baseUrl: "http://127.0.0.1:1/v1", model: "fixture",
      deadlineAt: Date.now() + 600_000, signal: new AbortController().signal, flags: { stageEngine: true }, ledger,
      handoff: { workId: "trial-5", objective: "Complete the finished implementation", model: "fixture", startedAt: new Date().toISOString(), dbPath },
      fetch: stageSelectorFetch,
      runMaker: async (maker) => {
        const tools = createHarnessMakerTools({ config, projectRoot: root, signal: maker.signal, chat_authority: true, stageTools: maker.stageTools,
          extraTools: maker.extraTools, runSensors: async () => ({ counter_vector: {}, sensors: [] }) });
        return runInklingMaker({ prompt: maker.briefValues?.task ?? "review", backend: { base_url: "http://127.0.0.1:1/v1", model: "fixture" }, round: maker.round,
          signal: maker.signal, tools, recordEvent: () => {}, stageFinish: maker.stageFinish, onAction: maker.onAction,
          request: async () => { requests++; return Response.json({ choices: [{ finish_reason: "stop", message: { content: JSON.stringify(STAGE_REPLY("review", { cause_ref: "X1" })) } }] }); } });
      }, sensors: async () => ({ counter_vector: {}, sensors: [] }),
    });
    expect(result.subtype).toBe("success");
    expect(requests).toBe(1);
    expect(result.text).toContain("- C-unittest passed");
    expect(listStageTraces("trial-5", dbPath).map(({ stage }) => stage)).toEqual(expect.arrayContaining(["review", "deliver"]));
  } finally {
    await rm(root, { recursive: true, force: true, maxRetries: 5, retryDelay: 100 });
    await rm(dbPath, { force: true, maxRetries: 5, retryDelay: 100 }).catch(() => {});
    await rm(`${dbPath}-wal`, { force: true }).catch(() => {});
    await rm(`${dbPath}-shm`, { force: true }).catch(() => {});
  }
});

test("a passing browser probe clears browser criteria against the workspace content hash", async () => {
  const root = await workspace();
  const config = defaultConfig(root);
  config.tools.enabled = true;
  const dbPath = path.join(tmpdir(), `jarvis-stage-browser-${crypto.randomUUID()}.db`);
  try {
    await writeFile(path.join(root, "index.html"), "<!doctype html><title>Probe</title><button id=\"go\">Go</button>\n");
    let requests = 0;
    let screenshotDir: string | undefined;
    const activity: string[] = [];
    const pass = (verifierId: string, requirementIds: string[]) => ({
      verifierId, requirementIds, inputFingerprint: "unused", outcome: "pass" as const, fresh: true, evidenceRef: "pass",
    });
    const result = await runChatHarnessSelector({
      workspace: root, message: "Create a browser game with working controls", baseUrl: "http://127.0.0.1:1/v1", model: "fixture",
      deadlineAt: Date.now() + 600_000, signal: new AbortController().signal, flags: { stageEngine: true, checkpoints: true },
      // The app's work ids carry a colon (`<session>:<startedAt>`), which Windows refuses in a folder name.
      handoff: { workId: "browser-probe:1796871885414", objective: "Create a browser game", model: "fixture", startedAt: new Date().toISOString(), dbPath },
      fetch: stageSelectorFetch,
      onActivity: (event) => { if (event.type === "tool_result") activity.push(event.tool); },
      browserVerifier: async (verifier) => {
        screenshotDir = verifier.stage?.screenshotDir;
        return {
        entry: pass("browser_entry", ["R-entry"]),
        interaction: pass("browser_interaction", ["R-interaction"]),
        layout: pass("browser_layout", ["R-layout"]),
        };
      },
      runMaker: async (maker) => {
        const tools = createHarnessMakerTools({ config, projectRoot: root, signal: maker.signal, chat_authority: true, stageTools: maker.stageTools,
          extraTools: maker.extraTools, onAction: maker.onAction, alreadySeen: maker.alreadySeen,
          runSensors: async () => ({ counter_vector: {}, sensors: [] }) });
        return runInklingMaker({ prompt: maker.briefValues?.task ?? "work", backend: { base_url: "http://127.0.0.1:1/v1", model: "fixture" },
          round: maker.round, signal: maker.signal, tools, recordEvent: () => {}, onActivity: maker.onActivity,
          stageFinish: maker.stageFinish, onAction: maker.onAction, alreadySeen: maker.alreadySeen,
          request: async () => {
            requests += 1;
            const action = requests === 1
              ? { action: "tool_call", tool: "run_check", arguments: { check: "browser" } }
              : STAGE_REPLY("review");
            return Response.json({ choices: [{ finish_reason: "stop", message: { content: JSON.stringify(action) } }],
              usage: { prompt_tokens: 120, completion_tokens: 7 }, timings: { prompt_n: 120 } });
          } });
      },
      sensors: async () => ({ counter_vector: {}, sensors: [] }),
    });
    expect(result.subtype).toBe("success");
    expect(screenshotDir).toBeDefined();
    expect(path.basename(screenshotDir!)).toBe("browser-probe_1796871885414");
    expect(activity).toContain("run_check");
    expect(result.ledger?.usage.promptTokens ?? 0).toBeGreaterThan(0);
    expect(result.text).toContain("- R-interaction passed");
    expect(result.text).not.toContain("R-interaction open");
    const states = Object.fromEntries((result.ledger?.requirements ?? []).map((item) => [item.id, item.state]));
    expect(states["R-entry"]).toBe("verified");
    expect(states["R-interaction"]).toBe("verified");
    expect(states["R-layout"]).toBe("verified");
    expect(states["R-deps"]).toBe("verified");
  } finally {
    await rm(root, { recursive: true, force: true, maxRetries: 5, retryDelay: 100 });
    await rm(dbPath, { force: true, maxRetries: 5, retryDelay: 100 }).catch(() => {});
    await rm(`${dbPath}-wal`, { force: true }).catch(() => {});
    await rm(`${dbPath}-shm`, { force: true }).catch(() => {});
  }
});

test("a stage run records the session's task kind and sends the fix page", async () => {
  const run = await capturedStageRun({
    workId: "classified-fix",
    message: "Repair the known scoring bug",
    files: { "scoring.py": "def score(items):\n    return 0\n" },
  });
  try {
    expect(run.briefs.length).toBeGreaterThan(0);
    expect(run.briefs[0]).toContain(TASK_PAGES.fix);
    expect(run.result.ledger?.taskKind).toBe("fix");
    const frame = listStageTraces("classified-fix", run.dbPath).find((row) => row.stage === "frame");
    expect(frame?.output).toMatchObject({ request: "Repair the known scoring bug", taskKind: "fix" });
  } finally {
    await cleanupStageRun(run);
  }
});

test("a workspace with only scaffold files classifies a new game as a build", async () => {
  const run = await capturedStageRun({
    workId: "scaffold-build",
    message: "Build a snake game",
    files: { "README.md": "# Snake\n", ".gitignore": "node_modules/\n" },
  });
  try {
    expect(run.briefs.length).toBeGreaterThan(0);
    expect(run.result.ledger?.taskKind).toBe("build");
    const frame = listStageTraces("scaffold-build", run.dbPath).find((row) => row.stage === "frame");
    expect(frame?.output).toMatchObject({ request: "Build a snake game", taskKind: "build" });
  } finally {
    await cleanupStageRun(run);
  }
});

test("a resumed ledger keeps its recorded task kind; a v2 ledger without one is classified", async () => {
  const resumed = await capturedStageRun({
    workId: "resumed-build",
    message: "Repair the known scoring bug",
    files: { "scoring.py": "def score(items):\n    return 0\n" },
    ledger: (root) => ({
      ...createLedger({ workId: "resumed-build", sessionId: "test", objective: "Repair the known scoring bug", workspace: root }),
      taskKind: "build" as const,
    }),
  });
  try {
    expect(resumed.briefs.length).toBeGreaterThan(0);
    expect(resumed.briefs[0]).toContain(TASK_PAGES.build);
    expect(resumed.result.ledger?.taskKind).toBe("build");
  } finally {
    await cleanupStageRun(resumed);
  }

  let v2Input: WorkLedger | undefined;
  const v2 = await capturedStageRun({
    workId: "v2-classified",
    message: "Repair the known scoring bug",
    files: { "scoring.py": "def score(items):\n    return 0\n" },
    ledger: (root) => {
      v2Input = createLedger({ workId: "v2-classified", sessionId: "test", objective: "Repair the known scoring bug", workspace: root });
      return v2Input;
    },
  });
  try {
    expect(v2Input?.version).toBe(2);
    expect(v2Input?.taskKind).toBeUndefined();
    expect(v2.briefs.length).toBeGreaterThan(0);
    expect(v2.briefs[0]).toContain(TASK_PAGES.fix);
    expect(v2.result.ledger?.taskKind).toBe("fix");
  } finally {
    await cleanupStageRun(v2);
  }
});

test("the selector engine sends no pages", async () => {
  const root = await workspace();
  try {
    await writeFile(path.join(root, "stock.py"), "def total(items):\n    return sum(items)\n");
    let choices = 0;
    const briefs: string[] = [];
    const captured: string[] = [];
    await runChatHarnessSelector({
      workspace: root, message: "Fix stock.py", baseUrl: "http://127.0.0.1:1/v1", model: "fixture",
      deadlineAt: Date.now() + 600_000, signal: new AbortController().signal,
      flags: { stageEngine: false, qualityCore: true, checkpoints: false },
      fetch: (async (_input: RequestInfo | URL, init?: RequestInit) => {
        const body = JSON.parse(String(init?.body ?? "{}")) as { messages?: Array<{ role: string; content: string }> };
        for (const message of body.messages ?? []) captured.push(typeof message.content === "string" ? message.content : JSON.stringify(message.content ?? ""));
        if (body.messages?.some((message) => message.role === "system" && message.content.includes("reviewing your own unfinished work"))) {
          return Response.json({ choices: [{ finish_reason: "stop", message: { content: JSON.stringify({ decision: "done", evidence: ["The unit tests pass."] }) } }] });
        }
        return Response.json({ choices: [{ message: { content: JSON.stringify({ choice: choices++ === 0 ? "worker" : "request_complete" }) } }] });
      }) as typeof fetch,
      runMaker: async (maker) => {
        briefs.push(JSON.stringify(maker.briefValues ?? {}));
        return { narrative: "Done D1: fixed stock.py", written_paths: ["stock.py"] };
      },
      sensors: async () => ({
        counter_vector: { python_unittest: 0 },
        sensors: [{ sensor_id: "python_unittest", status: "zero", counter: 0, exit_code: 0, stdout: "Ran 2 tests in 0.01s\n\nOK" }],
      }),
    });
    expect(captured.length).toBeGreaterThan(0);
    expect(briefs.length).toBeGreaterThan(0);
    expect(briefs[0]).toContain("Fix stock.py");
    expect(captured.some((prompt) => prompt.includes("Fix stock.py"))).toBe(true);
    for (const page of [...Object.values(STAGE_PAGES), ...Object.values(TASK_PAGES)]) {
      for (const prompt of [...captured, ...briefs]) expect(prompt).not.toContain(page);
    }
  } finally {
    await rm(root, { recursive: true, force: true, maxRetries: 5, retryDelay: 100 });
  }
});

const FAILING_PYTHON_FILES = {
  "report.py": "def total(items):\n    return sum(items) + 1\n",
  "tests/test_report.py": "import unittest\nfrom report import total\nclass TestReport(unittest.TestCase):\n def test_total(self): self.assertEqual(total([1, 2]), 3)\n",
};
const PASSING_PYTHON_FILES = {
  "report.py": "def total(items):\n    return sum(items)\n",
  "tests/test_report.py": "import unittest\nfrom report import total\nclass TestReport(unittest.TestCase):\n def test_total(self): self.assertEqual(total([1, 2]), 3)\n",
};

function grantedUnittestLedger(workId: string, message: string): (root: string) => WorkLedger {
  return (root) => ({
    ...createLedger({ workId, sessionId: "test", objective: message, workspace: root }),
    grant: { workspace: root, edits: true as const, commandIds: ["unittest"], grantedAt: new Date().toISOString() },
  });
}

test("baseline: a failing first check makes the session a fix and reaches the maker's first brief", async () => {
  if (!Bun.which("python")) return;
  const run = await capturedStageRun({
    workId: "baseline-fix",
    message: "Update the report layout",
    files: FAILING_PYTHON_FILES,
    ledger: grantedUnittestLedger("baseline-fix", "Update the report layout"),
  });
  try {
    expect(run.result.ledger?.taskKind).toBe("fix");
    expect(run.result.ledger?.records).toHaveLength(1);
    expect(run.result.ledger?.records?.[0]).toMatchObject({ id: "X1", checkId: "unittest", outcome: "fail" });
    expect(run.briefs[0]).toContain(TASK_PAGES.fix);
    expect(run.briefs[0]).toContain("X1");
    expect(run.briefs[0]).toContain("Baseline check (the app ran it before you started)");
    const survey = listStageTraces("baseline-fix", run.dbPath).find((row) => row.stage === "survey");
    expect(survey?.output).toMatchObject({
      baseline: { ran: true, check: "unittest", outcome: "fail", recorded: true },
    });
    const frame = listStageTraces("baseline-fix", run.dbPath).find((row) => row.stage === "frame");
    expect(frame?.output).toMatchObject({ request: "Update the report layout", taskKind: "fix" });
  } finally {
    await cleanupStageRun(run);
  }
});

test("baseline: a passing first check adds no record and the session stays a change", async () => {
  if (!Bun.which("python")) return;
  const run = await capturedStageRun({
    workId: "baseline-pass",
    message: "Update the report layout",
    files: PASSING_PYTHON_FILES,
    ledger: grantedUnittestLedger("baseline-pass", "Update the report layout"),
  });
  try {
    expect(run.result.ledger?.taskKind).toBe("change");
    expect(run.result.ledger?.records ?? []).toHaveLength(0);
    const survey = listStageTraces("baseline-pass", run.dbPath).find((row) => row.stage === "survey");
    expect(survey?.output).toMatchObject({
      baseline: { ran: true, check: "unittest", outcome: "pass", recorded: false },
    });
  } finally {
    await cleanupStageRun(run);
  }
});

test("baseline: a feature request gets no baseline even when the check would fail", async () => {
  if (!Bun.which("python")) return;
  const run = await capturedStageRun({
    workId: "baseline-feature",
    message: "Add a pause screen",
    files: FAILING_PYTHON_FILES,
    ledger: grantedUnittestLedger("baseline-feature", "Add a pause screen"),
  });
  try {
    expect(run.result.ledger?.taskKind).toBe("change");
    expect(run.result.ledger?.records ?? []).toHaveLength(0);
    const survey = listStageTraces("baseline-feature", run.dbPath).find((row) => row.stage === "survey");
    expect(survey?.output).not.toHaveProperty("baseline");
  } finally {
    await cleanupStageRun(run);
  }
});

const frameReplyOf = (draft: Record<string, unknown> = {}): string => JSON.stringify({
  entry: { runtime: "bun", path: "src/a.ts" },
  suite: "none",
  plannedFiles: [],
  cliExamples: [],
  callExamples: [],
  namedTests: [],
  judged: [],
  constraints: [],
  extras: [],
  ...draft,
});

const cliExample = (from: string) => ({
  from, args: ["--flag"], stdin: "", exit: "zero", stdoutHas: [], stderrHas: [],
});

/** Executable v2 Frame reply: one acceptance example closes F1. */
const exampleFrameReply = frameReplyOf({ cliExamples: [cliExample("parser flag")] });
/** An example that starts but cannot pass, so its criterion stays red for the plan. */
const failingExampleFrameReply = frameReplyOf({
  cliExamples: [{
    from: "parser flag", args: ["--flag"], stdin: "", exit: "zero",
    stdoutHas: ["never printed by this fixture"], stderrHas: [],
  }],
});

const START_CHECK_FILES = {
  "main.ts": "export const answer = 42;\n",
  "main.test.ts": "import { test, expect } from 'bun:test';\nimport { answer } from './main';\ntest('greets', () => { expect(answer).toBe(42); });\n",
};
const START_CHECK_MESSAGE = "Build a tool where answer is 42";
/** One CLI example (F1) and one app-built named test (F2). */
const startCheckFrameReply = frameReplyOf({
  entry: { runtime: "bun", path: "main.ts" },
  cliExamples: [{
    from: "answer is 42", args: [], stdin: "", exit: "zero", stdoutHas: [], stderrHas: [],
  }],
  namedTests: [{ from: "answer is 42", file: "main.test.ts", name: "greets" }],
});
const judgedFrameReply = frameReplyOf({
  judged: [{ from: "parser flag", question: "the flag output reads clearly" }],
});
/** Five behaviours in a non-empty workspace classify as tier M (a plan runs). */
const M_MESSAGE = "Add a parser flag, log each use, save a summary, print help text and validate input now";

const planReplyOf = (closes: string[] = ["F1"]): string => JSON.stringify({
  steps: [{
    intent: "create the parser module",
    files: ["src/parser.ts"],
    closes,
  }],
});

async function frontStageRun(input: {
  workId: string;
  message: string;
  files?: Record<string, string>;
  frontStages?: boolean;
  frontExamples?: boolean;
  omitFrontStagesFlag?: boolean;
  reuseRoot?: string;
  ledger?: (root: string) => WorkLedger;
  approved?: boolean;
  frameContent: (requestIndex: number) => string;
  planContent: (requestIndex: number) => string;
  makerMove?: string;
  makerMoves?: string[];
  makerCalls?: Array<{ tool: string; arguments: Record<string, unknown> }>;
  makerCauseRef?: string;
  delayFrontMs?: number;
  deadlineInMs?: number;
  liveDeadlineAt?: () => number;
  approvalDelayMs?: number;
  reviewPayloads?: string[];
  reviewVerdicts?: boolean;
  reviewContent?: (index: number) => string;
  reviewPrompts?: string[];
  mutateDuringReview?: () => void | Promise<void>;
}) {
  const root = input.reuseRoot ?? await workspace();
  const dbPath = path.join(tmpdir(), `jarvis-stage-front-${input.workId}-${crypto.randomUUID()}.db`);
  const config = defaultConfig(root);
  config.tools.enabled = true;
  const briefs: string[] = [];
  const schemaNames: string[] = [];
  const approvals: Array<{ name?: string; call_id?: string; arguments?: Record<string, unknown> }> = [];
  const toolDefs: Array<{ name: string; description: string }> = [];
  const toolResults: Array<{ tool: string; ok: boolean; summary: string }> = [];
  let frameRequests = 0;
  let planRequests = 0;
  let reviewRequests = 0;
  try {
    for (const [relative, content] of Object.entries(input.files ?? {})) {
      const target = path.join(root, relative);
      await mkdir(path.dirname(target), { recursive: true });
      await writeFile(target, content);
    }
    const ledger = input.ledger?.(root) ?? createLedger({
      workId: input.workId, sessionId: "test", objective: input.message, workspace: root,
    });
    const fetchImpl = (async (_input: RequestInfo | URL, init?: RequestInit) => {
      const body = JSON.parse(String(init?.body ?? "{}")) as {
        response_format?: { json_schema?: { name?: string } };
        messages?: Array<{ role: string; content: string }>;
      };
      const name = body.response_format?.json_schema?.name;
      if (name) schemaNames.push(name);
      if (name === "stage_frame" || name === "stage_plan") {
        if (input.delayFrontMs) await new Promise((resolve) => setTimeout(resolve, input.delayFrontMs));
        const content = name === "stage_frame"
          ? input.frameContent(frameRequests++)
          : input.planContent(planRequests++);
        return Response.json({
          choices: [{ finish_reason: "stop", message: { content } }],
          usage: { prompt_tokens: 10, completion_tokens: 5 },
        });
      }
      if (name === "stage_review_verdicts") {
        const user = body.messages?.find((message) => message.role === "user")?.content ?? "";
        input.reviewPrompts?.push(user);
        const content = input.reviewContent?.(reviewRequests++) ?? JSON.stringify({ verdicts: [], defects: [] });
        await input.mutateDuringReview?.();
        return Response.json({ choices: [{ finish_reason: "stop", message: { content } }] });
      }
      if (name === "segment_review" || body.messages?.some((m) => m.role === "system" && m.content.includes("reviewing your own unfinished work"))) {
        if (name === "segment_review") {
          const user = body.messages?.find((message) => message.role === "user");
          if (user) input.reviewPayloads?.push(user.content);
        }
        return Response.json({ choices: [{ finish_reason: "stop", message: { content: JSON.stringify({ decision: "done", evidence: ["The checks pass."] }) } }] });
      }
      return Response.json({ choices: [{ message: { content: JSON.stringify({ choice: "worker" }) } }] });
    }) as typeof fetch;
    const flags = input.omitFrontStagesFlag
      ? { stageEngine: true, qualityCore: false }
      : {
        stageEngine: true, qualityCore: false,
        frontStages: input.frontStages ?? false,
        frontExamples: input.frontExamples ?? true,
        reviewVerdicts: input.reviewVerdicts ?? false,
      };
    const result = await runChatHarnessSelector({
      workspace: root, message: input.message, baseUrl: "http://127.0.0.1:1/v1", model: "fixture",
      deadlineAt: Date.now() + (input.deadlineInMs ?? 600_000),
      ...(input.liveDeadlineAt ? { liveDeadlineAt: input.liveDeadlineAt } : {}),
      signal: new AbortController().signal,
      flags, ledger, sessionId: "test", turnId: `turn-${input.workId}`,
      handoff: { workId: input.workId, objective: input.message, model: "fixture", startedAt: new Date().toISOString(), dbPath },
      fetch: fetchImpl,
      requestApproval: async (req) => {
        approvals.push(req);
        if (req.name === "session_grant_addendum" && input.approvalDelayMs) {
          await new Promise((resolve) => setTimeout(resolve, input.approvalDelayMs));
        }
        return input.approved ?? true;
      },
      onActivity: (event) => {
        if (event.type === "tool_result") {
          toolResults.push({ tool: event.tool, ok: event.ok, summary: event.summary });
        }
      },
      runMaker: async (maker) => {
        briefs.push(maker.briefValues?.task ?? "");
        for (const tool of maker.extraTools ?? []) {
          toolDefs.push({ name: tool.definition.name, description: tool.definition.description });
        }
        const tools = createHarnessMakerTools({ config, projectRoot: root, signal: maker.signal, chat_authority: true,
          onFileEvidence: maker.onFileEvidence, requestApproval: maker.requestApproval, extraTools: maker.extraTools, stageTools: maker.stageTools,
          runSensors: async () => ({ counter_vector: {}, sensors: [] }) });
        const move = input.makerMoves?.[briefs.length - 1] ?? input.makerMove ?? "review";
        const causeRef = input.makerCauseRef ?? "";
        const scriptedCalls = input.makerCalls ?? [];
        let callIndex = 0;
        return runInklingMaker({ prompt: maker.briefValues?.task ?? "work", backend: { base_url: "http://127.0.0.1:1/v1", model: "fixture" },
          round: maker.round, signal: maker.signal, tools, recordEvent: () => {}, onActivity: maker.onActivity,
          stageFinish: maker.stageFinish, onAction: maker.onAction, alreadySeen: maker.alreadySeen,
          request: async () => {
            const call = scriptedCalls[callIndex++];
            const action = call
              ? { action: "tool_call", tool: call.tool, arguments: call.arguments }
              : STAGE_REPLY(move, causeRef ? { cause_ref: causeRef } : {});
            return Response.json({ choices: [{ finish_reason: "stop", message: { content: JSON.stringify(action) } }] });
          } });
      },
      sensors: async () => ({ counter_vector: {}, sensors: [] }),
    });
    return { root, dbPath, briefs, result, schemaNames, approvals, toolDefs, toolResults };
  } catch (error) {
    await cleanupStageRun({ root, dbPath });
    throw error;
  }
}

test("frontStages on: frame and plan run once before the first worker brief, which carries the v2 contract and plan", async () => {
  const run = await frontStageRun({
    workId: "front-on",
    message: M_MESSAGE,
    files: { "src/a.ts": "export const a = 1;\n" },
    frontStages: true,
    frameContent: () => exampleFrameReply,
    planContent: () => planReplyOf(),
    delayFrontMs: 15,
  });
  try {
    expect(run.schemaNames.filter((name) => name === "stage_frame")).toHaveLength(1);
    expect(run.schemaNames.filter((name) => name === "stage_plan")).toHaveLength(1);
    const traces = listStageTraces("front-on", run.dbPath);
    const stages = traces.map((row) => row.stage);
    expect(stages.slice(0, 3)).toEqual(["frame", "survey", "plan"]);
    expect(stages.indexOf("build")).toBeGreaterThan(2);
    const frameTrace = traces.find((row) => row.stage === "frame")!;
    expect(frameTrace.endedAt - frameTrace.startedAt).toBeGreaterThan(0);
    expect(frameTrace.promptTokens).toBe(10);
    expect(frameTrace.completionTokens).toBe(5);
    const planTrace = traces.find((row) => row.stage === "plan")!;
    expect(planTrace.promptTokens).toBe(10);
    expect(planTrace.completionTokens).toBe(5);
    expect(run.briefs.length).toBeGreaterThan(0);
    expect(run.briefs[0]).toContain("Workspace facts (surveyed at the start):");
    expect(run.briefs[0]).toContain("Toolchain:");
    expect(run.briefs[0]).toContain("Plan (tracked by the app): step 1 of 1.");
    expect(run.briefs[0]).toContain("S1 · create the parser module");
    expect(run.briefs[0]).toContain("· example ·");
    expect(run.briefs[0]).toContain("parser flag");
    const ledger = run.result.ledger!;
    expect(ledger.tier).toBe("M");
    expect(ledger.facts).toBeDefined();
    expect(ledger.facts!.toolchain).toHaveLength(4);
    expect(ledger.examples).toHaveLength(1);
    expect(ledger.steps).toHaveLength(1);
    expect(ledger.steps![0]).toMatchObject({
      id: "S1", intent: "create the parser module", files: ["src/parser.ts"],
      closes: ["F1"], redAtStart: ["F1"],
    });
    expect(ledger.extras ?? []).toEqual([]);
    expect(ledger.criteria?.map((criterion) => criterion.id)).toContain("F1");
    expect(ledger.criteria?.find((criterion) => criterion.id === "F1")?.method).toEqual({
      kind: "example", exampleId: "F1",
    });
  } finally {
    await cleanupStageRun(run);
  }
});

test("frontStages on, empty workspace: the first worker brief lists example criteria and run_check offers accept", async () => {
  const run = await frontStageRun({
    workId: "front-empty-workspace",
    message: "Add a parser flag",
    frontStages: true,
    frameContent: () => exampleFrameReply,
    planContent: () => planReplyOf(),
  });
  try {
    const ledger = run.result.ledger!;
    expect(ledger.tier).toBe("S");
    expect(ledger.criteria?.some((criterion) =>
      criterion.method.kind === "example" && criterion.text.includes("parser flag"))).toBe(true);
    expect(run.briefs.length).toBeGreaterThan(0);
    expect(run.briefs[0]).toContain("· example ·");
    expect(run.briefs[0]).toContain("parser flag");
    const runCheck = run.toolDefs.find((tool) => tool.name === "run_check");
    expect(runCheck).toBeDefined();
    expect(runCheck!.description).toContain("accept (1 acceptance examples)");
    const contest = run.toolDefs.find((tool) => tool.name === "contest_example");
    expect(contest).toBeDefined();
    expect(run.schemaNames.filter((name) => name === "stage_plan")).toHaveLength(0);
  } finally {
    await cleanupStageRun(run);
  }
});

test("approved addendum starts accept and the app-built named test, each linked exactly once", async () => {
  const run = await frontStageRun({
    workId: "front-start-approved",
    message: START_CHECK_MESSAGE,
    files: START_CHECK_FILES,
    frontStages: true,
    approved: true,
    frameContent: () => startCheckFrameReply,
    planContent: () => planReplyOf(),
    ledger: (root) => ({
      ...createLedger({ workId: "front-start-approved", sessionId: "test", objective: START_CHECK_MESSAGE, workspace: root }),
      grant: { workspace: root, edits: true as const, commandIds: ["test"], grantedAt: new Date().toISOString() },
    }),
  });
  try {
    const records = run.result.ledger?.records ?? [];
    const checks = records.map((record) => record.checkId);
    expect(checks.filter((id) => id === "test")).toHaveLength(1);
    expect(checks.filter((id) => id === "t_0")).toHaveLength(1);
    expect(records.filter((record) => record.kind === "example")).toHaveLength(1);
    expect(checks.filter((id) => id === "F1")).toHaveLength(1);
    // Each started criterion is linked to exactly one start-check record.
    for (const id of ["C-test", "F1", "F2"]) {
      expect(records.filter((record) => record.criterionIds.includes(id))).toHaveLength(1);
    }
    expect(run.result.ledger?.grant?.commandIds).toEqual(["test", "t_0", "accept"]);
    expect(run.result.ledger?.greenAtStart).toEqual(expect.arrayContaining(["C-test", "F1", "F2"]));
    expect(run.approvals.filter((approval) => approval.name === "session_grant_addendum")).toHaveLength(1);
  } finally {
    await cleanupStageRun(run);
  }
});

test("a denied addendum starts only the granted check; with no grant nothing starts", async () => {
  const denied = await frontStageRun({
    workId: "front-start-denied",
    message: START_CHECK_MESSAGE,
    files: START_CHECK_FILES,
    frontStages: true,
    approved: false,
    frameContent: () => startCheckFrameReply,
    planContent: () => planReplyOf(),
    ledger: (root) => ({
      ...createLedger({ workId: "front-start-denied", sessionId: "test", objective: START_CHECK_MESSAGE, workspace: root }),
      grant: { workspace: root, edits: true as const, commandIds: ["test"], grantedAt: new Date().toISOString() },
    }),
  });
  const ungranted = await frontStageRun({
    workId: "front-start-nogrant",
    message: START_CHECK_MESSAGE,
    files: START_CHECK_FILES,
    frontStages: true,
    frameContent: () => startCheckFrameReply,
    planContent: () => planReplyOf(),
  });
  try {
    const deniedChecks = (denied.result.ledger?.records ?? []).map((record) => record.checkId);
    expect(deniedChecks).toEqual(["test"]);
    expect(deniedChecks).not.toContain("t_0");
    expect(deniedChecks).not.toContain("F1");
    expect((denied.result.ledger?.criteria ?? []).find((criterion) => criterion.id === "F1")?.method)
      .toEqual({ kind: "judged_at_review" });
    expect(ungranted.result.ledger?.records ?? []).toHaveLength(0);
    expect(ungranted.approvals.filter((approval) => approval.name === "session_grant_addendum")).toHaveLength(0);
  } finally {
    await cleanupStageRun(denied);
    await cleanupStageRun(ungranted);
  }
});

test("frontExamples off on a persisted tier ledger hides stored examples from the live run_check", async () => {
  const first = await frontStageRun({
    workId: "front-ex-on",
    message: START_CHECK_MESSAGE,
    files: START_CHECK_FILES,
    frontStages: true,
    approved: true,
    frameContent: () => startCheckFrameReply,
    planContent: () => planReplyOf(),
    ledger: (root) => ({
      ...createLedger({ workId: "front-ex-on", sessionId: "test", objective: START_CHECK_MESSAGE, workspace: root }),
      grant: { workspace: root, edits: true as const, commandIds: ["test"], grantedAt: new Date().toISOString() },
    }),
  });
  let second: Awaited<ReturnType<typeof frontStageRun>> | undefined;
  try {
    expect(first.result.ledger?.examples ?? []).toHaveLength(1);
    second = await frontStageRun({
      workId: "front-ex-off-resume",
      message: START_CHECK_MESSAGE,
      reuseRoot: first.root,
      frontStages: true,
      frontExamples: false,
      frameContent: () => startCheckFrameReply,
      planContent: () => planReplyOf(),
      ledger: () => first.result.ledger!,
      makerCalls: [{ tool: "run_check", arguments: { check: "accept" } }],
    });
    const runCheck = second.toolDefs.find((tool) => tool.name === "run_check")!;
    expect(runCheck.description).not.toContain("accept (");
    const acceptResult = second.toolResults.find((entry) => entry.tool === "run_check"
      && entry.ok === false && entry.summary.includes("accept_unavailable"));
    expect(acceptResult).toBeDefined();
    expect((second.result.ledger?.records ?? []).filter((record) => record.kind === "example")).toHaveLength(1);
  } finally {
    await cleanupStageRun(first);
    if (second) await cleanupStageRun(second);
  }
});

test("frontStages off: no frame or plan request is made, the ledger has no facts, steps or extras, and the first brief equals the brief with the flag absent", async () => {
  const first = await frontStageRun({
    workId: "front-off",
    message: "Add a parser flag to src/a.ts",
    files: { "src/a.ts": "export const a = 1;\n", "a.test.ts": "export const t = 1;\n" },
    frontStages: false,
    frameContent: () => exampleFrameReply,
    planContent: () => planReplyOf(),
  });
  let second: Awaited<ReturnType<typeof frontStageRun>> | undefined;
  try {
    second = await frontStageRun({
      workId: "front-off",
      message: "Add a parser flag to src/a.ts",
      reuseRoot: first.root,
      omitFrontStagesFlag: true,
      frameContent: () => exampleFrameReply,
      planContent: () => planReplyOf(),
    });
    for (const run of [first, second]) {
      expect(run.schemaNames.filter((name) => name === "stage_frame" || name === "stage_plan")).toHaveLength(0);
      expect(run.result.ledger?.facts).toBeUndefined();
      expect(run.result.ledger?.steps).toBeUndefined();
      expect(run.result.ledger?.examples).toBeUndefined();
      expect(run.result.ledger?.tier).toBeUndefined();
      expect(run.briefs.length).toBeGreaterThan(0);
      expect(run.briefs[0]).not.toContain("Workspace facts");
      expect(run.briefs[0]).not.toContain("Plan (tracked by the app)");
    }
    expect(second.briefs[0]).toBe(first.briefs[0]);
  } finally {
    await cleanupStageRun(first);
    if (second) await cleanupStageRun(second);
  }
});

test("resuming a ledger that has criteria and facts makes no frame, plan, start check or addendum request", async () => {
  const run = await frontStageRun({
    workId: "front-resumed",
    message: "Add a parser flag to src/a.ts",
    files: { "src/a.ts": "export const a = 1;\n" },
    frontStages: true,
    frameContent: () => exampleFrameReply,
    planContent: () => planReplyOf(),
    ledger: (root) => ({
      ...createLedger({ workId: "front-resumed", sessionId: "test", objective: "Add a parser flag to src/a.ts", workspace: root }),
      version: 3, engine: "stage" as const,
      criteria: [{ id: "C-test", text: "`bun test` passes", method: { kind: "command" as const, commandId: "test" }, source: "command" as const }],
      commands: [{ id: "test", argv: ["bun", "test"], label: "bun test", timeoutMs: 180_000, family: "node" as const }],
      facts: {
        contentHash: "stale-hash", files: [], filesOmitted: 0,
        toolchain: [{ tool: "bun" as const, available: true, version: "1.3.2" }], commandChecks: [],
      },
      steps: [{ id: "S1", intent: "existing step", files: ["src/a.ts"], prediction: "it exists", observation: "file:src/a.ts" }] as unknown as WorkLedger["steps"],
      grant: { workspace: root, edits: true as const, commandIds: ["test"], grantedAt: new Date().toISOString() },
    }),
  });
  try {
    expect(run.schemaNames.filter((name) => name === "stage_frame" || name === "stage_plan")).toHaveLength(0);
    expect(run.approvals.filter((approval) => approval.name === "session_grant_addendum")).toHaveLength(0);
    expect(run.result.ledger?.facts?.contentHash).toBe("stale-hash");
    expect(run.result.ledger?.steps).toEqual([
      { id: "S1", intent: "existing step", files: ["src/a.ts"], prediction: "it exists", observation: "file:src/a.ts" },
    ]);
    expect(run.result.ledger?.records ?? []).toHaveLength(0);
    expect(run.briefs.length).toBeGreaterThan(0);
  } finally {
    await cleanupStageRun(run);
  }
});

test("a resumed ledger with an explicitly empty contract keeps it and re-runs neither baseline nor front stages", async () => {
  const run = await frontStageRun({
    workId: "front-empty-resume",
    message: "Add a parser flag to src/a.ts",
    files: { "src/a.ts": "export const a = 1;\n" },
    frontStages: true,
    frameContent: () => exampleFrameReply,
    planContent: () => planReplyOf(),
    ledger: (root) => ({
      ...createLedger({ workId: "front-empty-resume", sessionId: "test", objective: "Add a parser flag to src/a.ts", workspace: root }),
      criteria: [],
    }),
  });
  try {
    expect(run.schemaNames.filter((name) => name === "stage_frame" || name === "stage_plan")).toHaveLength(0);
    expect(run.approvals).toHaveLength(0);
    expect(run.result.ledger?.criteria).toEqual([]);
    expect(run.result.ledger?.records ?? []).toHaveLength(0);
  } finally {
    await cleanupStageRun(run);
  }
});

test("the owner declining the addendum turns examples into judged criteria and leaves the grant unchanged", async () => {
  if (!Bun.which("python")) return;
  const run = await frontStageRun({
    workId: "front-declined",
    message: "Add a parser flag to src/a.ts",
    files: {
      "src/a.ts": "export const a = 1;\n",
      "tests/test_a.py": "import unittest\nclass TestA(unittest.TestCase):\n def test_ok(self): self.assertTrue(True)\n",
    },
    frontStages: true,
    approved: false,
    frameContent: () => exampleFrameReply,
    planContent: () => planReplyOf(),
    ledger: (root) => ({
      ...createLedger({ workId: "front-declined", sessionId: "test", objective: "Add a parser flag to src/a.ts", workspace: root }),
      grant: { workspace: root, edits: true as const, commandIds: ["unittest"], grantedAt: new Date().toISOString() },
    }),
  });
  try {
    const addenda = run.approvals.filter((approval) => approval.name === "session_grant_addendum");
    expect(addenda).toHaveLength(1);
    expect(addenda[0]!.call_id).toBe("session-grant-addendum:front-declined");
    expect(addenda[0]!.arguments).toMatchObject({
      commands: ["acceptance examples: 1 checks, offline, in a temporary copy"],
      edits_inside_workspace: false,
    });
    expect(run.briefs.length).toBeGreaterThan(0);
    expect(run.result.ledger?.examples).toEqual([]);
    const drafted = run.result.ledger?.criteria?.find((criterion) => criterion.id === "F1")!;
    expect(drafted.method).toEqual({ kind: "judged_at_review" });
    expect(drafted.text).toContain("Does it do this:");
    expect(run.result.ledger?.grant?.commandIds).toEqual(["unittest"]);
    expect(run.result.ledger?.tier).toBe("S");
  } finally {
    await cleanupStageRun(run);
  }
});

test("no grant: the addendum is never requested and examples stay executable", async () => {
  if (!Bun.which("python")) return;
  const run = await frontStageRun({
    workId: "front-nogrant",
    message: "Add a parser flag to src/a.ts",
    files: {
      "src/a.ts": "export const a = 1;\n",
      "tests/test_a.py": "import unittest\nclass TestA(unittest.TestCase):\n def test_ok(self): self.assertTrue(True)\n",
    },
    frontStages: true,
    frameContent: () => exampleFrameReply,
    planContent: () => planReplyOf(),
  });
  try {
    expect(run.approvals.filter((approval) => approval.name === "session_grant_addendum")).toHaveLength(0);
    expect(run.approvals).toHaveLength(0);
    expect(run.result.ledger?.commands?.map((command) => command.id)).toEqual(["unittest"]);
    expect(run.result.ledger?.examples).toHaveLength(1);
    expect(run.result.ledger?.criteria?.find((criterion) => criterion.id === "F1")?.method).toEqual({
      kind: "example", exampleId: "F1",
    });
    expect(run.briefs.length).toBeGreaterThan(0);
  } finally {
    await cleanupStageRun(run);
  }
});

test("an empty frame reply is repaired once and an empty plan reply is repaired once, leaving no steps", async () => {
  const run = await frontStageRun({
    workId: "front-empty",
    message: M_MESSAGE,
    files: { "src/a.ts": "export const a = 1;\n", "a.test.ts": "export const t = 1;\n" },
    frontStages: true,
    frameContent: () => "",
    planContent: () => "",
  });
  try {
    expect(run.schemaNames.filter((name) => name === "stage_frame")).toHaveLength(2);
    expect(run.schemaNames.filter((name) => name === "stage_plan")).toHaveLength(2);
    expect(run.result.ledger?.criteria?.map((criterion) => criterion.id)).not.toContain("F1");
    expect(run.result.ledger?.steps).toEqual([]);
    expect(run.briefs.length).toBeGreaterThan(0);
    expect(run.briefs[0]).not.toContain("Plan (tracked by the app)");
  } finally {
    await cleanupStageRun(run);
  }
});

test("a stalled front model leaves the session on the floor contract and still reaches its first worker brief", async () => {
  const stall = (): string => { throw new StopCauseError("stalled_model"); };
  const run = await frontStageRun({
    workId: "front-stalled",
    message: "Add a parser flag to src/a.ts",
    files: { "src/a.ts": "export const a = 1;\n", "a.test.ts": "export const t = 1;\n" },
    frontStages: true,
    frameContent: stall,
    planContent: stall,
  });
  try {
    expect(run.schemaNames.filter((name) => name === "stage_frame")).toHaveLength(1);
    expect(run.schemaNames.filter((name) => name === "stage_plan")).toHaveLength(0);
    expect(run.result.ledger?.criteria?.map((criterion) => criterion.id)).not.toContain("F1");
    expect(run.result.ledger?.steps).toEqual([]);
    expect(run.briefs.length).toBeGreaterThan(0);
    expect(run.briefs[0]).not.toContain("Plan (tracked by the app)");
    const frameTrace = listStageTraces("front-stalled", run.dbPath).find((row) => row.stage === "frame")!;
    expect((frameTrace.output as { notes: string[] }).notes.join("\n")).toContain("frame failed: stalled model");
  } finally {
    await cleanupStageRun(run);
  }
});

test("baseline: with frontStages on the survey trace still carries the baseline", async () => {
  if (!Bun.which("python")) return;
  const run = await frontStageRun({
    workId: "front-baseline",
    message: "Update the report layout",
    files: FAILING_PYTHON_FILES,
    frontStages: true,
    frameContent: () => exampleFrameReply,
    planContent: () => planReplyOf(),
    ledger: grantedUnittestLedger("front-baseline", "Update the report layout"),
  });
  try {
    expect(run.result.ledger?.taskKind).toBe("fix");
    expect(run.briefs.length).toBeGreaterThan(0);
    const survey = listStageTraces("front-baseline", run.dbPath).find((row) => row.stage === "survey");
    expect(survey?.output).toMatchObject({
      baseline: { ran: true, check: "unittest", outcome: "fail", recorded: true },
    });
  } finally {
    await cleanupStageRun(run);
  }
});

test("unrunnable cargo: the downgraded criterion stays open and not judged with its reason, and G-no-executable-check is accepted as a deliver_partial cause", async () => {
  const cargoExe = Bun.which("cargo");
  const sep = process.platform === "win32" ? ";" : ":";
  const savedPath = process.env.PATH;
  if (cargoExe) {
    const cargoDir = path.resolve(path.dirname(cargoExe)).toLowerCase();
    const kept = (savedPath ?? "").split(sep).filter((entry) => entry && path.resolve(entry).toLowerCase() !== cargoDir);
    process.env.PATH = kept.join(sep);
  }
  let run: Awaited<ReturnType<typeof frontStageRun>> | undefined;
  try {
    run = await frontStageRun({
      workId: "front-cargo",
      message: "Fix the Rust crate so cargo test passes",
      files: { "Cargo.toml": "[package]\nname = \"demo\"\nversion = \"0.1.0\"\nedition = \"2021\"\n", "src/lib.rs": "pub fn total() -> i32 { 3 }\n" },
      frontStages: true,
      frameContent: () => frameReplyOf({
        judged: [{ from: "cargo test", question: "the crate handles empty input" }],
      }),
      planContent: () => planReplyOf(),
      makerMove: "deliver_partial",
      makerCauseRef: "G-no-executable-check",
    });
  } finally {
    if (savedPath !== undefined) process.env.PATH = savedPath;
  }
  try {
    expect(run!.schemaNames.filter((name) => name === "stage_frame")).toHaveLength(1);
    expect(run!.result.ledger?.gaps).toContain("G-no-executable-check");
    const ledger = run!.result.ledger!;
    const downgraded = ledger.criteria?.find((criterion) =>
      criterion.text.includes("[cannot be run here: cargo was not found on this machine]"));
    expect(downgraded).toBeDefined();
    expect(downgraded!.method).toEqual({ kind: "judged_at_review" });
    const hash = await workspaceContentHash(run!.root);
    expect(criterionStatus(ledger, downgraded!, hash).status).toBe("not_judged");
    // Report wording belongs to later renderer tasks; only require that this
    // criterion is shown as not passed, never as a passing/verified claim.
    const receipt = run!.result.text.split("\n").find((entry) => entry.includes(downgraded!.id));
    expect(receipt).toBeDefined();
    expect(receipt!).toMatch(/not judged|open/);
    expect(receipt!).not.toMatch(/passed|verified/);
    expect(run!.result.text).toContain("Outcome: partial — G-no-executable-check");
    expect(run!.briefs.length).toBeGreaterThan(0);
  } finally {
    if (run) await cleanupStageRun(run);
  }
});

test("a floor criterion downgraded by Survey is reported open, never verified, even when the session succeeds", async () => {
  const cargoExe = Bun.which("cargo");
  const sep = process.platform === "win32" ? ";" : ":";
  const savedPath = process.env.PATH;
  if (cargoExe) {
    const cargoDir = path.resolve(path.dirname(cargoExe)).toLowerCase();
    const kept = (savedPath ?? "").split(sep).filter((entry) => entry && path.resolve(entry).toLowerCase() !== cargoDir);
    process.env.PATH = kept.join(sep);
  }
  let run: Awaited<ReturnType<typeof frontStageRun>> | undefined;
  try {
    run = await frontStageRun({
      workId: "front-cargo-open",
      message: "Fix the Rust crate so cargo test passes",
      files: { "Cargo.toml": "[package]\nname = \"demo\"\nversion = \"0.1.0\"\nedition = \"2021\"\n", "src/lib.rs": "pub fn total() -> i32 { 3 }\n" },
      frontStages: true,
      frameContent: () => frameReplyOf({
        judged: [{ from: "cargo test", question: "the crate handles empty input" }],
      }),
      planContent: () => planReplyOf(),
    });
  } finally {
    if (savedPath !== undefined) process.env.PATH = savedPath;
  }
  try {
    expect(run!.result.subtype).toBe("success");
    const downgraded = run!.result.ledger?.criteria?.find((criterion) =>
      criterion.text.includes("[cannot be run here:"));
    expect(downgraded).toBeDefined();
    const requirement = run!.result.ledger?.requirements?.find((item) => item.id === downgraded!.id);
    expect(requirement?.state).toBe("open");
  } finally {
    if (run) await cleanupStageRun(run);
  }
});

test("a tiered review sees the stage card and the questions gate; an unresolved judged requirement stays open on success", async () => {
  const reviewPayloads: string[] = [];
  // "cli" gives the contract an R-cli requirement, which Frame keeps as a
  // judged criterion with the same id the requirement-state helper uses.
  const message = "Add a CLI parser flag, log each use, save a summary, print help text and validate input now";
  const run = await frontStageRun({
    workId: "front-review-card",
    message,
    files: { "src/a.ts": "export const a = 1;\n" },
    frontStages: true,
    frameContent: () => judgedFrameReply,
    planContent: () => planReplyOf(),
    reviewPayloads,
  });
  try {
    expect(run.result.subtype).toBe("success");
    const payload = reviewPayloads.at(-1) ?? "";
    expect(payload).toContain("Executable criteria pass on the current files. Questions listed under 'Questions for you' have not been checked by any run.");
    expect(payload).not.toContain("Every stage criterion has a passing runtime record");
    expect(payload).toContain("Criteria (id · method · status · evidence):");
    expect(payload).toContain("Questions for you (answer each):");
    expect(payload).toContain("the flag output reads clearly");
    expect(payload).toContain("Request:\n" + message);
    const judged = run.result.ledger?.criteria?.find((criterion) => criterion.id === "R-cli");
    expect(judged?.method.kind).toBe("judged_at_review");
    const requirement = run.result.ledger?.requirements?.find((item) => item.id === "R-cli");
    expect(requirement?.state).toBe("open");
  } finally {
    await cleanupStageRun(run);
  }
});

test("a failed replan (two invalid attempts) keeps the previous steps", async () => {
  const run = await frontStageRun({
    workId: "front-replan-invalid",
    message: M_MESSAGE,
    files: { "src/a.ts": "export const a = 1;\n" },
    frontStages: true,
    frameContent: () => exampleFrameReply,
    planContent: (index) => index === 0 ? planReplyOf() : planReplyOf([]),
    makerMoves: ["replan", "deliver_partial"],
    makerCauseRef: "F1",
  });
  try {
    expect(run.schemaNames.filter((name) => name === "stage_plan")).toHaveLength(3);
    expect(run.result.ledger?.steps).toEqual([{
      id: "S1",
      intent: "create the parser module",
      files: ["src/parser.ts"],
      closes: ["F1"],
      redAtStart: ["F1"],
    }]);
    expect(run.result.ledger?.extras ?? []).toEqual([]);
  } finally {
    await cleanupStageRun(run);
  }
});

test("a stalled replan keeps the previous steps", async () => {
  const run = await frontStageRun({
    workId: "front-replan-stall",
    message: M_MESSAGE,
    files: { "src/a.ts": "export const a = 1;\n" },
    frontStages: true,
    frameContent: () => exampleFrameReply,
    planContent: (index) => {
      if (index === 0) return planReplyOf();
      throw new StopCauseError("stalled_model");
    },
    makerMoves: ["replan", "deliver_partial"],
    makerCauseRef: "F1",
  });
  try {
    expect(run.result.ledger?.steps).toEqual([{
      id: "S1",
      intent: "create the parser module",
      files: ["src/parser.ts"],
      closes: ["F1"],
      redAtStart: ["F1"],
    }]);
    expect(run.result.ledger?.extras ?? []).toEqual([]);
  } finally {
    await cleanupStageRun(run);
  }
});

test("a long addendum wait does not starve the Plan turn: the live deadline, not the frozen one, bounds front asks", async () => {
  if (!Bun.which("python")) return;
  const startedAt = Date.now();
  const run = await frontStageRun({
    workId: "front-live-deadline",
    message: M_MESSAGE,
    files: { "src/a.ts": "export const a = 1;\n" },
    frontStages: true,
    approved: true,
    frameContent: () => failingExampleFrameReply,
    planContent: () => planReplyOf(),
    ledger: (root) => ({
      ...createLedger({ workId: "front-live-deadline", sessionId: "test", objective: M_MESSAGE, workspace: root }),
      grant: { workspace: root, edits: true as const, commandIds: ["unittest"], grantedAt: new Date().toISOString() },
    }),
    deadlineInMs: 1_500,
    liveDeadlineAt: () => startedAt + 600_000,
    approvalDelayMs: 1_800,
  });
  try {
    expect(run.approvals.filter((approval) => approval.name === "session_grant_addendum")).toHaveLength(1);
    expect(Date.now() - startedAt).toBeGreaterThan(1_500);
    const planTraces = listStageTraces("front-live-deadline", run.dbPath).filter((row) => row.stage === "plan");
    expect(planTraces.length).toBeGreaterThan(0);
    const output = planTraces[0]!.output as { accepted: boolean; problems: string[] };
    expect(output.accepted).toBe(true);
    expect(output.problems.join("\n")).not.toContain("segment_budget");
    expect(output.problems.join("\n")).not.toContain("segment budget");
    expect(run.result.ledger?.steps).toHaveLength(1);
  } finally {
    await cleanupStageRun(run);
  }
});

test("the addendum prompt names acceptance examples as offline checks in a temporary copy", async () => {
  if (!Bun.which("python")) return;
  const run = await frontStageRun({
    workId: "front-addendum-examples",
    message: "Add a parser flag to src/a.ts",
    files: {
      "src/a.ts": "export const a = 1;\n",
      "tests/test_a.py": "import unittest\nclass TestA(unittest.TestCase):\n def test_ok(self): self.assertTrue(True)\n",
    },
    frontStages: true,
    approved: true,
    frameContent: () => exampleFrameReply,
    planContent: () => planReplyOf(),
    ledger: (root) => ({
      ...createLedger({ workId: "front-addendum-examples", sessionId: "test", objective: "Add a parser flag to src/a.ts", workspace: root }),
      grant: { workspace: root, edits: true as const, commandIds: ["unittest"], grantedAt: new Date().toISOString() },
    }),
  });
  try {
    const addenda = run.approvals.filter((approval) => approval.name === "session_grant_addendum");
    expect(addenda).toHaveLength(1);
    expect(addenda[0]!.arguments).toMatchObject({
      commands: ["acceptance examples: 1 checks, offline, in a temporary copy"],
    });
    expect(run.result.ledger?.grant?.commandIds).toContain("accept");
  } finally {
    await cleanupStageRun(run);
  }
});

test("baseline: without a grant on the ledger no baseline runs and the session stays a change", async () => {
  if (!Bun.which("python")) return;
  const run = await capturedStageRun({
    workId: "baseline-nogrant",
    message: "Update the report layout",
    files: FAILING_PYTHON_FILES,
    ledger: (root) => createLedger({
      workId: "baseline-nogrant", sessionId: "test", objective: "Update the report layout", workspace: root,
    }),
  });
  try {
    expect(run.result.ledger?.taskKind).toBe("change");
    expect(run.result.ledger?.records ?? []).toHaveLength(0);
    const survey = listStageTraces("baseline-nogrant", run.dbPath).find((row) => row.stage === "survey");
    expect(survey?.output).toMatchObject({ baseline: { ran: false, reason: "no-grant" } });
  } finally {
    await cleanupStageRun(run);
  }
});

const reviewLedgerSeed = (workId: string, message: string) => (root: string): WorkLedger => ({
  ...createLedger({ workId, sessionId: "test", objective: message, workspace: root }),
  files: [{
    path: "src/a.ts", lines: 1, sha256: "seed", outline: [], seen: [],
    written: true, changedOutside: false, writtenHashes: [],
  }],
});

test("reviewVerdicts on: the structured ask uses stage_review_verdicts and sends back once on a verified defect", async () => {
  const message = "Add a parser flag to src/a.ts";
  const reviewPrompts: string[] = [];
  const run = await frontStageRun({
    workId: "front-review-verdicts", message,
    files: { "src/a.ts": "export const a = 1;\n" },
    frontStages: true, reviewVerdicts: true,
    frameContent: () => judgedFrameReply, planContent: () => planReplyOf(),
    ledger: reviewLedgerSeed("front-review-verdicts", message),
    reviewPrompts,
    reviewContent: () => JSON.stringify({
      verdicts: [], defects: [{ file: "src/a.ts", line: 1, text: "export const a = 1;" }],
    }),
  });
  try {
    expect(run.schemaNames.filter((name) => name === "stage_review_verdicts")).toHaveLength(2);
    expect(run.schemaNames).not.toContain("segment_review");
    expect(reviewPrompts[0]).toContain("1| export const a = 1;");
    expect(reviewPrompts[0]).toContain("src/a.ts");
    expect(run.result.subtype).toBe("partial");
    expect(run.result.text).toContain("Review flags: Review: defect src/a.ts:1 export const a = 1;");
    expect(run.result.ledger?.reviewSendBacks).toBe(1);
    expect(run.result.ledger?.verdicts ?? []).toHaveLength(0);
  } finally {
    await cleanupStageRun(run);
  }
});

test("reviewVerdicts off: the ordinary segment review still answers and no structured verdict request is made", async () => {
  const message = "Add a parser flag to src/a.ts";
  const run = await frontStageRun({
    workId: "front-review-flag-off", message,
    files: { "src/a.ts": "export const a = 1;\n" },
    frontStages: true, reviewVerdicts: false,
    frameContent: () => judgedFrameReply, planContent: () => planReplyOf(),
    ledger: reviewLedgerSeed("front-review-flag-off", message),
  });
  try {
    expect(run.schemaNames).toContain("segment_review");
    expect(run.schemaNames).not.toContain("stage_review_verdicts");
    expect(run.result.subtype).toBe("success");
    expect(run.result.completionGate).toEqual({ ok: true });
    expect(run.result.ledger?.reviewSendBacks ?? 0).toBe(0);
  } finally {
    await cleanupStageRun(run);
  }
});

test("a workspace change during a structured verdict request discards its evidence", async () => {
  const message = "Add a parser flag to src/a.ts";
  let rootPath = "";
  const run = await frontStageRun({
    workId: "front-review-changed", message,
    files: { "src/a.ts": "export const a = 1;\n" },
    frontStages: true, reviewVerdicts: true,
    frameContent: () => judgedFrameReply, planContent: () => planReplyOf(),
    ledger: (root) => {
      rootPath = root;
      return reviewLedgerSeed("front-review-changed", message)(root);
    },
    reviewContent: () => JSON.stringify({
      verdicts: [{ id: "F1", verdict: "yes", file: "src/a.ts", line: 1, quote: "export const a = 1;" }],
      defects: [],
    }),
    mutateDuringReview: async () => {
      await writeFile(path.join(rootPath, "src", "a.ts"), "export const a = 2;\n");
    },
  });
  try {
    expect(run.schemaNames.filter((name) => name === "stage_review_verdicts")).toHaveLength(1);
    expect(run.result.subtype).toBe("partial");
    expect(run.result.text).toContain("workspace changed during the review");
    expect(run.result.ledger?.verdicts ?? []).toHaveLength(0);
    expect(run.result.ledger?.reviewSendBacks ?? 0).toBe(0);
  } finally {
    await cleanupStageRun(run);
  }
});
