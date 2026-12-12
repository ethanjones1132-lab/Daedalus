import { expect, test } from "bun:test";
import { mkdir, mkdtemp, readFile, rm, writeFile } from "node:fs/promises";
import { tmpdir } from "node:os";
import path from "node:path";
import { defaultConfig } from "../../config";
import { fingerprintBytes } from "../../orchestration/content-fingerprint";
import { runChatHarnessSelector } from "../chat-selector";
import { runInklingMaker } from "../inkling-maker";
import { createHarnessMakerTools } from "../maker-tools";
import { createEditLinesTool } from "./edit-lines-tool";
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
    const cards: string[] = [];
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
        cards.push(maker.stateCard ?? "");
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
    return { root, dbPath, briefs, cards, result };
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

test("baseline: a failing first check makes the session a fix and reaches the maker's first card", async () => {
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
    expect(run.cards[0]).toContain("X1");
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
