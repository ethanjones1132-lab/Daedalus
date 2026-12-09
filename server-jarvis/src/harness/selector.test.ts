import { Database } from "bun:sqlite";
import { expect, spyOn, test } from "bun:test";
import { createHash } from "node:crypto";
import { createConnection } from "node:net";
import { mkdir, mkdtemp, readFile, rm, unlink, writeFile } from "node:fs/promises";
import { tmpdir } from "node:os";
import path from "node:path";
import { defaultConfig } from "../config";
import type { PreparedMemoryTurn } from "../memory-contract";
import { fingerprintBytes } from "../orchestration/content-fingerprint";
import { createTurnBudget, StopCauseError } from "../orchestration/turn-budget";
import { SERVER_PORT } from "../server-guards";
import type { HarnessSensorBatch } from "./controller";
import { runEngine, type EngineInput } from "./engine";
import { createHarnessExecution } from "./execution";
import { parsePythonUnittest, getHarnessCommand } from "./commands";
import { requestHarnessChoice, SELECTOR_SYSTEM } from "./selector-model";
import { buildCheckPlan, type WorkspaceFiles } from "./selector-checks";
import {
  applyReport, batchCertifies, decideAuditCompletion, decideCompletion, decideWorkspaceRoute, isArtifactRequest, isAuditTurn, isPlanningOnlyRequest, isPlanningRequest, isReadOnlyTurn, isSelectorWork, parseChoice, parseFusedChoice, sensorPassed,
} from "./selector-gate";
import { runSelectorLoop, type AttachmentEvidence } from "./selector-loop";
import { browserLayoutRequired, runChatHarnessSelector } from "./chat-selector";
import { createHarnessMakerTools } from "./maker-tools";
import { runInklingMaker } from "./inkling-maker";
import { deriveContract } from "./selector-contract";
import { HarnessStore } from "./store";
import { loadLedger, migrateSelectorJournal, recordDispatchRoute, recoverCheckpoint, recoverUnfinishedWork, saveLedger } from "./selector-checkpoints";
import { createLedger, observeFile, recordRead, renderStateCard } from "./work-ledger";
import { capWorkSegmentBudget, extendWorkSegmentBudget } from "./work-session-limits";

const ROOT = "/workspace/project";

test("a request without a browser contract does not require a narrow-layout launcher receipt", () => {
  expect(browserLayoutRequired("Fix the stock parser")).toBe(false);
  expect(browserLayoutRequired("Build a browser game")).toBe(true);
});

async function assertServerPortAvailable(): Promise<void> {
  await new Promise<void>((resolve, reject) => {
    const socket = createConnection({ host: "127.0.0.1", port: SERVER_PORT });
    const timer = setTimeout(() => {
      socket.destroy();
      reject(new Error(`Timed out checking whether server port ${SERVER_PORT} is available`));
    }, 1_000);
    timer.unref();
    socket.once("connect", () => {
      clearTimeout(timer);
      socket.destroy();
      reject(new Error(`Server port ${SERVER_PORT} is already in use; refusing to test another process`));
    });
    socket.once("error", (error: Error & { code?: string }) => {
      clearTimeout(timer);
      socket.destroy();
      if (error.code === "ECONNREFUSED") resolve();
      else reject(error);
    });
  });
}

/**
 * The owned server may launch Edge for browser checks with its profile under the fixture root;
 * Windows keeps those files locked briefly after the server exits. Retry, then leave the
 * system-temp folder behind rather than fail an otherwise passing test.
 */
async function removeFixtureRoot(root: string): Promise<void> {
  try {
    await rm(root, { recursive: true, force: true, maxRetries: 40, retryDelay: 500 });
  } catch (error) {
    console.warn(`[selector.test] could not remove ${root}: ${error instanceof Error ? error.message : String(error)}`);
  }
}

async function expectSelfTuningStoreUntouched(root: string): Promise<void> {
  const dbPath = path.join(root, "self-tuning.db");
  const exists = await Bun.file(dbPath).exists();
  if (!exists) {
    expect(exists).toBe(false);
    return;
  }
  using db = new Database(dbPath, { readonly: true });
  expect(db.query("SELECT COUNT(*) AS count FROM stage_runs").get()).toEqual({ count: 0 });
  expect(db.query("SELECT COUNT(*) AS count FROM model_attributions").get()).toEqual({ count: 0 });
}

test("only gate_passed is labelled success, and segment checkpoints are not scored as failures", async () => {
  const fixtureRoot = await mkdtemp(path.join(tmpdir(), "jarvis-work-session-live-"));
  const workspace = path.join(fixtureRoot, "workspace");
  const dbPath = path.join(fixtureRoot, "server-state.db");
  const modelName = "work-session-fixture";
  const next = "Write reorder.txt now";
  const content = "gloves,3\nribbon,5\n";
  const makerSteps = [
    { action: "tool_call", tool: "read_file", arguments: { path: "stock.csv" } },
    { action: "tool_call", tool: "write_file", arguments: { path: "reorder.txt", content } },
    { action: "tool_call", tool: "read_file", arguments: { path: "reorder.txt" } },
    { action: "finish", summary: "Done D1: Wrote reorder.txt and matched both entries against stock.csv." },
  ];
  let reviews = 0;
  let unfinishedReplies = 0;
  let artifactExistedAtReview = false;
  const model = Bun.serve({ hostname: "127.0.0.1", port: 0, async fetch(request) {
    if (new URL(request.url).pathname.endsWith("/models")) return Response.json({ data: [{ id: modelName }] });
    const body = await request.json() as { stream?: boolean; response_format?: { json_schema?: { name?: string } } };
    const schema = body.response_format?.json_schema?.name;
    let reply: unknown;
    let finishReason = "stop";
    if (schema === "harness_choice") reply = { choice: "worker" };
    else if (schema === "segment_review") {
      reviews += 1;
      artifactExistedAtReview = await Bun.file(path.join(workspace, "reorder.txt")).exists();
      reply = { decision: "continue", next, why: "The first worker did not write the requested file." };
    } else if (schema === "harness_maker_action") {
      if (reviews === 0) {
        unfinishedReplies += 1;
        if (unfinishedReplies > 2) return new Response("A cut-off attachment should have ended the segment", { status: 500 });
        reply = '{"action":"tool_call","tool":"write_file","arguments":';
        finishReason = "length";
      } else {
        reply = makerSteps.shift();
      }
    } else if (!schema && body.stream) reply = "Stock quantities come from stock.csv.";
    if (reply === undefined) return new Response(`Unexpected model request: ${schema}`, { status: 500 });
    const text = typeof reply === "string" ? reply : JSON.stringify(reply);
    if (!body.stream) return Response.json({ choices: [{ message: { content: text }, finish_reason: "stop" }] });
    const chunks = [
      { choices: [{ delta: { content: text }, finish_reason: null }] },
      { choices: [{ delta: {}, finish_reason: finishReason }], usage: { prompt_tokens: 20, completion_tokens: 10 + unfinishedReplies } },
    ];
    return new Response(chunks.map(chunk => `data: ${JSON.stringify(chunk)}\n\n`).join("") + "data: [DONE]\n\n",
      { headers: { "Content-Type": "text/event-stream" } });
  } });
  const token = crypto.randomUUID();
  const memoryCapability = crypto.randomUUID();
  const appInstanceId = crypto.randomUUID();
  const headers = { Authorization: `Bearer ${token}`, "Content-Type": "application/json" };
  const memoryHeaders = { Authorization: `Bearer ${memoryCapability}`, "X-Jarvis-Token": token, "Content-Type": "application/json" };
  const base = `http://127.0.0.1:${SERVER_PORT}`;
  const sessionId = crypto.randomUUID();
  const directSession = crypto.randomUUID();
  let child: ReturnType<typeof Bun.spawn> | undefined;
  try {
    await mkdir(workspace);
    await writeFile(path.join(workspace, "stock.csv"), "item,quantity\ngloves,3\nribbon,5\nboxes,9\n");
    await writeFile(path.join(fixtureRoot, "config.json"), JSON.stringify({
      active_backend: "llama_cpp", jarvis_path: workspace,
      llama_cpp: { base_url: `http://127.0.0.1:${model.port}/v1`, model: modelName },
      claude_cli: { enabled: false }, tools: { enabled: true },
      orchestrator: { enabled: true, allow_cloud_helpers: false, agents: [],
        conductor: { enabled: false }, work_session: { segment_ms: 300_000, max_segments: 2 },
        conductor_learning: { enabled: false, trajectory_export: false },
        skill_distillation: { enabled: false }, session_memory: { enabled: false } },
    }));
    using db = new Database(dbPath);
    migrateSelectorJournal(db);
    db.exec(`
      CREATE TABLE ledger_writes (session_id TEXT, segment INTEGER);
      CREATE TRIGGER ledger_insert AFTER INSERT ON selector_work_ledger BEGIN
        INSERT INTO ledger_writes VALUES (new.session_id, json_extract(new.payload_json, '$.segment'));
      END;
      CREATE TRIGGER ledger_update AFTER UPDATE ON selector_work_ledger BEGIN
        INSERT INTO ledger_writes VALUES (new.session_id, json_extract(new.payload_json, '$.segment'));
      END;
    `);
    await assertServerPortAvailable();
    child = Bun.spawn([process.execPath, "--no-env-file", path.join(import.meta.dir, "..", "index.ts")], {
      cwd: path.join(import.meta.dir, "..", ".."), stdin: "ignore", stdout: "ignore", stderr: "pipe", windowsHide: true,
      env: { PATH: process.env.PATH ?? "", SystemRoot: process.env.SystemRoot ?? "",
        USERPROFILE: fixtureRoot, APPDATA: fixtureRoot, LOCALAPPDATA: fixtureRoot, TEMP: fixtureRoot, TMP: fixtureRoot,
        NODE_ENV: "test", JARVIS_TEST_STATE_ROOT: fixtureRoot, JARVIS_SERVER_HOST: "127.0.0.1", JARVIS_SERVER_TOKEN: token,
        JARVIS_NATIVE_MEMORY_CAPABILITY: memoryCapability, JARVIS_NATIVE_APP_INSTANCE_ID: appInstanceId },
    });
    const errors = new Response(child.stderr).text();
    let ready = false;
    for (let tries = 0; tries < 120; tries++) {
      if (child.exitCode !== null) throw new Error(`Owned Bun exited: ${await errors}`);
      const health = await fetch(`${base}/health`, { headers, signal: AbortSignal.timeout(500) }).catch(() => undefined);
      if (health?.ok) {
        const identity = await health.json() as { ok?: boolean; bind_host?: string; bind_port?: number; git_sha?: string };
        expect(identity).toMatchObject({ ok: true, bind_host: "127.0.0.1", bind_port: SERVER_PORT, git_sha: "dev" });
        ready = true;
        break;
      }
      await Bun.sleep(50);
    }
    expect(ready).toBe(true);

    type Frame = {
      type: string;
      phase?: string;
      segment?: number;
      reason?: string;
      next?: string;
      call_id?: string;
      name?: string;
      arguments?: unknown;
      work_id?: string | null;
    };
    const registerMemoryTurn = async (session_id: string, message: string) => {
      const turnId = crypto.randomUUID();
      const preparationId = crypto.randomUUID();
      const preparedAt = new Date().toISOString();
      const envelope: PreparedMemoryTurn = {
        schema_version: 1,
        preparation_id: preparationId,
        turn_id: turnId,
        session_id,
        message_hash: createHash("sha256").update(message, "utf8").digest("hex"),
        scope: { kind: "agent", agent_id: "selector-fixture", project_root: null },
        include_user_scope: false,
        effective_workspace: workspace,
        store_revision: 1,
        selected: [],
        block: "",
        prepared_at: preparedAt,
        expires_at: new Date(Date.now() + 60_000).toISOString(),
        app_instance_id: appInstanceId,
      };
      const registered = await fetch(`${base}/internal/memory/preparations`, {
        method: "POST", headers: memoryHeaders, body: JSON.stringify(envelope),
      });
      expect(registered.status).toBe(200);
      return { turnId, preparationId };
    };
    const memoryReceipt = async (preparationId: string) => {
      const response = await fetch(`${base}/internal/memory/turns/${preparationId}`, { headers: memoryHeaders });
      expect(response.status).toBe(200);
      return await response.json() as { terminal_status: string | null; finished_at: string | null };
    };
    const chat = async (
      session_id: string,
      message: string,
      memoryTurn?: { turnId: string; preparationId: string },
      onFrame?: (frame: Frame) => Promise<void> | void,
    ) => {
      const response = await fetch(`${base}/chat/stream`, {
        method: "POST", headers: { ...headers, "X-Jarvis-Approval-UI": "1" },
        body: JSON.stringify({ message, session_id, history: [], ...(memoryTurn ? {
          turn_id: memoryTurn.turnId, memory_preparation_id: memoryTurn.preparationId,
        } : {}) }), signal: AbortSignal.timeout(20_000),
      });
      expect(response.status).toBe(200);
      const frames: Frame[] = [];
      const reader = response.body!.getReader();
      const decoder = new TextDecoder();
      let pending = "";
      for (;;) {
        const { done, value } = await reader.read();
        if (done) break;
        pending += decoder.decode(value, { stream: true });
        const lines = pending.split("\n");
        pending = lines.pop()!;
        for (const line of lines) {
          if (!line.startsWith("data: {")) continue;
          const frame = JSON.parse(line.slice(6)) as Frame;
          frames.push(frame);
          await onFrame?.(frame);
          if (frame.type === "tool_approval_request") {
            expect(frame.name).toBe("write_file");
            expect(frame.arguments).toMatchObject({ path: "reorder.txt", content });
            const decision = await fetch(`${base}/tool/decision`, {
              method: "POST", headers, body: JSON.stringify({ call_id: frame.call_id, approved: true }),
            });
            expect(await decision.json()).toMatchObject({ ok: true });
          }
        }
      }
      return frames;
    };
    const message = "Write reorder.txt listing items at 5 or under from stock.csv.";
    const memoryTurn = await registerMemoryTurn(sessionId, message);
    let receiptAtSecondSegmentStart: Awaited<ReturnType<typeof memoryReceipt>> | undefined;
    const startFrames: number[] = [];
    const frames = await chat(sessionId, message, memoryTurn, async (frame) => {
      if (frame.type === "work_segment" && frame.phase === "start") {
        startFrames.push(frame.segment);
        if (startFrames.length === 2) receiptAtSecondSegmentStart = await memoryReceipt(memoryTurn.preparationId);
      }
    });
    const starts = frames.filter(frame => frame.type === "work_segment" && frame.phase === "start");
    expect(starts).toHaveLength(2);
    expect(frames.filter(frame => frame.type === "work_segment" && frame.phase === "end")).toEqual([
      expect.objectContaining({ reason: "gate_passed" }),
    ]);
    expect(receiptAtSecondSegmentStart).toMatchObject({ terminal_status: null, finished_at: null });
    expect(frames.filter(frame => frame.type === "work_segment" && frame.phase === "review")).toEqual([
      expect.objectContaining({ segment: starts[0]!.segment, next }),
    ]);
    expect(reviews).toBe(1);
    expect(unfinishedReplies).toBe(2);
    expect(artifactExistedAtReview).toBe(false);
    expect(makerSteps).toHaveLength(0);
    expect(await readFile(path.join(workspace, "reorder.txt"), "utf8")).toBe(content);
    const outcomes = frames.filter(frame => ["result", "error", "cancelled"].includes(frame.type));
    expect(outcomes).toEqual([expect.objectContaining({ type: "result", subtype: "success", result: expect.stringContaining("Verified read-back: reorder.txt") })]);
    expect(frames.filter(frame => frame.type === "message_stop")).toHaveLength(1);
    const writes = db.query("SELECT segment FROM ledger_writes WHERE session_id = ? ORDER BY rowid");
    expect(writes.all(sessionId)).toEqual(starts.map(({ segment }) => ({ segment })));
    const ledger = loadLedger(frames.find(frame => frame.type === "route_decision")!.work_id!, dbPath);
    expect(ledger?.terminalSubtype).toBe("success");
    expect(ledger?.failedAttempts).toEqual([
      expect.objectContaining({ tool: "write_file", reason: "generation cut off", tokens: 12, count: 2 }),
    ]);
    expect(outcomes[0]).not.toHaveProperty("code");
    expect(outcomes[0]).not.toHaveProperty("reason");
    const metrics = await (await fetch(`${base}/health/inference`, { headers })).json() as { recent_attempts: unknown[] };
    expect(metrics.recent_attempts).toContainEqual(expect.objectContaining({
      session_id: sessionId, stage: "segment_review", run_id: expect.stringMatching(new RegExp(`:segment-review:${starts[0]!.segment}$`)),
    }));
    const terminal = await memoryReceipt(memoryTurn.preparationId);
    expect(terminal).toMatchObject({ terminal_status: "completed", finished_at: expect.any(String) });
    await expectSelfTuningStoreUntouched(fixtureRoot);

    const direct = await chat(directSession, "Where do the stock quantities come from?");
    expect(direct).toContainEqual(expect.objectContaining({ type: "route_decision", route: "direct", work_id: null }));
    expect(writes.all(directSession)).toEqual([]);
  } finally {
    if (child && child.exitCode === null) { child.kill(); await child.exited; }
    model.stop(true);
    await removeFixtureRoot(fixtureRoot);
  }
}, 30_000);

test("a work session that ended session_budget with a playable artifact is labelled partial, never success", async () => {
  const fixtureRoot = await mkdtemp(path.join(tmpdir(), "jarvis-work-session-budget-live-"));
  const workspace = path.join(fixtureRoot, "workspace");
  const modelName = "work-session-budget-fixture";
  const game = `<!doctype html>
<html><head><meta name="viewport" content="width=device-width, initial-scale=1"><title>Keyboard Chase</title>
<style>body{font-family:sans-serif}#board{position:relative;width:1200px;height:300px;background:#eee;overflow:hidden}#player{position:absolute;left:0;top:100px;width:40px;height:40px;background:#1463ff}</style>
</head><body><h1>Keyboard Chase</h1><p>Score: <output id="score">0</output></p><button id="start">Start</button><div id="board"><div id="player"></div></div>
<script>let x=0,score=0;const player=document.querySelector('#player'),out=document.querySelector('#score');function move(){x=(x+40)%1160;score++;player.style.left=x+'px';out.value=String(score)}document.querySelector('#start').addEventListener('click',move);document.addEventListener('keydown',e=>{if(e.key.startsWith('Arrow'))move()})</script>
</body></html>`;
  const firstSegment = [
    { action: "tool_call", tool: "write_file", arguments: { path: "index.html", content: game } },
    { action: "tool_call", tool: "read_file", arguments: { path: "index.html" } },
    { action: "finish", summary: "Done D1: Created a playable browser game with a start button, keyboard controls, and a visible score." },
  ];
  const secondSegment = [
    { action: "tool_call", tool: "read_file", arguments: { path: "index.html" } },
    { action: "finish", summary: "Open D1: The game artifact is present, but the requested browser checks are not all verified." },
  ];
  let reviews = 0;
  const model = Bun.serve({ hostname: "127.0.0.1", port: 0, async fetch(request) {
    if (new URL(request.url).pathname.endsWith("/models")) return Response.json({ data: [{ id: modelName }] });
    const body = await request.json() as { stream?: boolean; response_format?: { json_schema?: { name?: string } } };
    const schema = body.response_format?.json_schema?.name;
    let reply: unknown;
    if (schema === "harness_choice") reply = { choice: "worker" };
    else if (schema === "segment_review") {
      reviews += 1;
      reply = { decision: "continue", next: "Verify the game interaction and narrow layout", why: "The runtime gate still has open browser requirements." };
    } else if (schema === "harness_maker_action") {
      reply = (reviews === 0 ? firstSegment : secondSegment).shift();
    } else if (!schema && body.stream) reply = "The game is present in index.html.";
    if (reply === undefined) return new Response(`Unexpected model request: ${schema}`, { status: 500 });
    const text = typeof reply === "string" ? reply : JSON.stringify(reply);
    if (!body.stream) return Response.json({ choices: [{ message: { content: text }, finish_reason: "stop" }] });
    const chunks = [
      { choices: [{ delta: { content: text }, finish_reason: null }] },
      { choices: [{ delta: {}, finish_reason: "stop" }], usage: { prompt_tokens: 20, completion_tokens: 10 } },
    ];
    return new Response(chunks.map(chunk => `data: ${JSON.stringify(chunk)}\n\n`).join("") + "data: [DONE]\n\n",
      { headers: { "Content-Type": "text/event-stream" } });
  } });
  const token = crypto.randomUUID();
  const memoryCapability = crypto.randomUUID();
  const appInstanceId = crypto.randomUUID();
  const headers = { Authorization: `Bearer ${token}`, "Content-Type": "application/json" };
  const memoryHeaders = { Authorization: `Bearer ${memoryCapability}`, "X-Jarvis-Token": token, "Content-Type": "application/json" };
  const base = `http://127.0.0.1:${SERVER_PORT}`;
  const sessionId = crypto.randomUUID();
  const turnId = crypto.randomUUID();
  const preparationId = crypto.randomUUID();
  const message = "Create a playable browser game with a start button, keyboard controls, and a visible score.";
  let child: ReturnType<typeof Bun.spawn> | undefined;
  try {
    await mkdir(workspace);
    await writeFile(path.join(fixtureRoot, "config.json"), JSON.stringify({
      active_backend: "llama_cpp", jarvis_path: workspace,
      llama_cpp: { base_url: `http://127.0.0.1:${model.port}/v1`, model: modelName },
      claude_cli: { enabled: false }, tools: { enabled: true },
      orchestrator: { enabled: true, allow_cloud_helpers: false, agents: [],
        conductor: { enabled: false }, work_session: { segment_ms: 300_000, max_segments: 2 },
        conductor_learning: { enabled: false, trajectory_export: false },
        skill_distillation: { enabled: false }, session_memory: { enabled: false } },
    }));
    await assertServerPortAvailable();
    child = Bun.spawn([process.execPath, "--no-env-file", path.join(import.meta.dir, "..", "index.ts")], {
      cwd: path.join(import.meta.dir, "..", ".."), stdin: "ignore", stdout: "ignore", stderr: "pipe", windowsHide: true,
      env: { PATH: process.env.PATH ?? "", SystemRoot: process.env.SystemRoot ?? "",
        USERPROFILE: fixtureRoot, APPDATA: fixtureRoot, LOCALAPPDATA: fixtureRoot, TEMP: fixtureRoot, TMP: fixtureRoot,
        NODE_ENV: "test", JARVIS_TEST_STATE_ROOT: fixtureRoot, JARVIS_SERVER_HOST: "127.0.0.1", JARVIS_SERVER_TOKEN: token,
        JARVIS_NATIVE_MEMORY_CAPABILITY: memoryCapability, JARVIS_NATIVE_APP_INSTANCE_ID: appInstanceId },
    });
    const errors = new Response(child.stderr).text();
    let ready = false;
    for (let tries = 0; tries < 120; tries++) {
      if (child.exitCode !== null) throw new Error(`Owned Bun exited: ${await errors}`);
      const health = await fetch(`${base}/health`, { headers, signal: AbortSignal.timeout(500) }).catch(() => undefined);
      if (health?.ok) {
        const identity = await health.json() as { ok?: boolean; bind_host?: string; bind_port?: number; git_sha?: string };
        expect(identity).toMatchObject({ ok: true, bind_host: "127.0.0.1", bind_port: SERVER_PORT, git_sha: "dev" });
        ready = true;
        break;
      }
      await Bun.sleep(50);
    }
    expect(ready).toBe(true);

    const now = new Date().toISOString();
    const envelope: PreparedMemoryTurn = {
      schema_version: 1, preparation_id: preparationId, turn_id: turnId, session_id: sessionId,
      message_hash: createHash("sha256").update(message, "utf8").digest("hex"),
      scope: { kind: "agent", agent_id: "selector-fixture", project_root: null },
      include_user_scope: false, effective_workspace: workspace, store_revision: 1, selected: [], block: "",
      prepared_at: now, expires_at: new Date(Date.now() + 60_000).toISOString(), app_instance_id: appInstanceId,
    };
    const registered = await fetch(`${base}/internal/memory/preparations`, {
      method: "POST", headers: memoryHeaders, body: JSON.stringify(envelope),
    });
    expect(registered.status).toBe(200);

    const response = await fetch(`${base}/chat/stream`, {
      method: "POST", headers: { ...headers, "X-Jarvis-Approval-UI": "1" },
      body: JSON.stringify({ message, session_id: sessionId, turn_id: turnId, memory_preparation_id: preparationId, history: [] }),
      signal: AbortSignal.timeout(60_000),
    });
    expect(response.status).toBe(200);
    const frames: Array<{ type: string; phase?: string; segment?: number; reason?: string; subtype?: string; code?: string; name?: string; call_id?: string; arguments?: unknown }> = [];
    const reader = response.body!.getReader();
    const decoder = new TextDecoder();
    let pending = "";
    let receiptAtSecondSegmentStart: { terminal_status: string | null; finished_at: string | null } | undefined;
    for (;;) {
      const { done, value } = await reader.read();
      if (done) break;
      pending += decoder.decode(value, { stream: true });
      const lines = pending.split("\n");
      pending = lines.pop()!;
      for (const line of lines) {
        if (!line.startsWith("data: {")) continue;
        const frame = JSON.parse(line.slice(6)) as typeof frames[number];
        frames.push(frame);
        if (frame.type === "work_segment" && frame.phase === "start" && frames.filter(item => item.type === "work_segment" && item.phase === "start").length === 2) {
          const receipt = await fetch(`${base}/internal/memory/turns/${preparationId}`, { headers: memoryHeaders });
          expect(receipt.status).toBe(200);
          receiptAtSecondSegmentStart = await receipt.json() as typeof receiptAtSecondSegmentStart;
        }
        if (frame.type === "tool_approval_request") {
          expect(frame.name).toBe("write_file");
          expect(frame.arguments).toMatchObject({ path: "index.html", content: game });
          const decision = await fetch(`${base}/tool/decision`, {
            method: "POST", headers, body: JSON.stringify({ call_id: frame.call_id, approved: true }),
          });
          expect(await decision.json()).toMatchObject({ ok: true });
        }
      }
    }
    expect(receiptAtSecondSegmentStart).toMatchObject({ terminal_status: null, finished_at: null });
    const starts = frames.filter(frame => frame.type === "work_segment" && frame.phase === "start");
    expect(starts).toHaveLength(2);
    expect(frames.filter(frame => frame.type === "work_segment" && frame.phase === "end")).toEqual([
      expect.objectContaining({ reason: "session_budget" }),
    ]);
    expect(reviews).toBe(2);
    expect(await readFile(path.join(workspace, "index.html"), "utf8")).toBe(game);
    expect(game).toContain("addEventListener('keydown'");
    expect(frames.filter(frame => frame.type === "result")).toEqual([
      expect.objectContaining({ subtype: "partial", code: "session_budget" }),
    ]);
    const receiptResponse = await fetch(`${base}/internal/memory/turns/${preparationId}`, { headers: memoryHeaders });
    expect(receiptResponse.status).toBe(200);
    expect(await receiptResponse.json()).toMatchObject({ terminal_status: "partial", finished_at: expect.any(String) });
    await expectSelfTuningStoreUntouched(fixtureRoot);
  } finally {
    if (child && child.exitCode === null) { child.kill(); await child.exited; }
    model.stop(true);
    await removeFixtureRoot(fixtureRoot);
  }
}, 120_000);

test("a selector turn without a work ID leaves no durable ledger or checkpoint", async () => {
  const fixtureRoot = await mkdtemp(path.join(import.meta.dir, ".selector-no-work-id-"));
  const originalRoot = process.env.JARVIS_TEST_STATE_ROOT;
  process.env.JARVIS_TEST_STATE_ROOT = fixtureRoot;
  try {
    const sessionId = crypto.randomUUID();
    const result = await runChatHarnessSelector({
      workspace: fixtureRoot, message: "Plan how to organize the stock report.", readOnly: true,
      baseUrl: "http://127.0.0.1:1/v1", model: "fixture", sessionId,
      deadlineAt: Date.now() + 300_000, signal: new AbortController().signal,
      fetch: (async () => Response.json({ choices: [{ message: { content: '{"choice":"planner"}' } }] })) as typeof fetch,
      sensors: async () => ({ counter_vector: {}, sensors: [] }),
      runMaker: async () => ({ narrative: "Done D1: Outline the stock report and identify its data sources." }),
    });
    expect(result.kind).toBe("done");
    const dbPath = path.join(fixtureRoot, "server-state.db");
    expect(recoverCheckpoint(sessionId, dbPath)).toBeUndefined();
    using db = new Database(dbPath);
    expect(db.query("SELECT work_id FROM selector_work_ledger WHERE session_id = ?").all(sessionId)).toEqual([]);
  } finally {
    if (originalRoot === undefined) delete process.env.JARVIS_TEST_STATE_ROOT;
    else process.env.JARVIS_TEST_STATE_ROOT = originalRoot;
    await rm(fixtureRoot, { recursive: true, force: true, maxRetries: 5 });
  }
});

test("local warmup extensions stay within the configured work segment wall", () => {
  const startedAt = 1_000_000;
  const segmentMs = 300_000;
  const segmentDeadlineAt = startedAt + segmentMs;
  const budget = createTurnBudget("full_execution", "high", startedAt, { deepTask: true });
  capWorkSegmentBudget(budget, segmentDeadlineAt);
  extendWorkSegmentBudget(budget, "executor", 600_000, segmentDeadlineAt);

  expect(budget.turn_ms).toBeLessThanOrEqual(segmentMs);
  expect(budget.deadlineAt).toBeLessThanOrEqual(segmentDeadlineAt);
  expect(budget.deadlineAt).toBe(segmentDeadlineAt);
});

function files(paths: Record<string, string>): WorkspaceFiles {
  return {
    has: (relativePath) => Object.prototype.hasOwnProperty.call(paths, relativePath),
    read: (relativePath) => paths[relativePath],
    files: () => Object.keys(paths),
  };
}

function passed(id: string, stdout = "Ran 2 tests in 0.01s\n\nOK"): HarnessSensorBatch["sensors"][number] {
  return { sensor_id: id, status: "zero", counter: 0, exit_code: 0, stdout };
}

function failedUnit(): HarnessSensorBatch {
  return {
    counter_vector: { python_unittest: 1 },
    sensors: [{
      sensor_id: "python_unittest", status: "nonzero", counter: 1, exit_code: 1,
      stdout: "FAILED (failures=1)",
    }],
  };
}

test("do not edit stays a read-only audit", () => {
  const message = 'Audit "D:/lab/stock.py" and say which changes to make later. Do not edit it.';
  expect(isReadOnlyTurn(message)).toBe(true);
  expect(isAuditTurn(message)).toBe(true);
  expect(isAuditTurn("Audit stock.py and fix the bug.")).toBe(false);
});

test("a denied write ends the turn with the finding and does not ask again", async () => {
  let choices = 0;
  const result = await runSelectorLoop({
    request: "fix stock.py", readOnly: false, planning: false, gaps: [], requiredIds: ["python_unittest"],
    deadlineAt: Date.now() + 600_000, signal: new AbortController().signal,
    choose: async () => { choices += 1; return JSON.stringify({ choice: "worker" }); },
    runAttachment: async (): Promise<AttachmentEvidence> => ({
      harnessId: "worker", run_id: "r", stop_reason: "write_denied", rounds: 1,
      narrative: "receive overwrites and low uses the wrong comparison",
      written_paths: ["note.txt"],
      write_block: { code: "approval_required", path: "reorder.txt", reason: "this surface cannot prompt" },
    }),
  });
  expect(choices).toBe(1);
  expect(result.subtype).toBe("partial");
  expect(result.code).toBe("write_denied");
  expect(result.text).toContain("receive overwrites");
  expect(result.text).toContain("note.txt");
  expect(result.text).toContain("reorder.txt");
  expect(result.text).toContain("cannot prompt");
});

test("a write-shaped objective with no recorded write never ends success", async () => {
  const request = "Build and deliver a polished, original falling-block puzzle called Night Shift that plays offline in the browser. Give it a distinctive arcade cabinet design, responsive controls, scoring, pause and restart, and satisfying visual feedback. Include everything it needs in this workspace and tell me how to play.";
  const result = await runSelectorLoop({
    request, readOnly: false, planning: false, gaps: [], requiredIds: ["tests"],
    deadlineAt: Date.now() + 600_000, signal: new AbortController().signal,
    choose: async () => JSON.stringify({ choice: "worker" }),
    runAttachment: async (harnessId): Promise<AttachmentEvidence> => ({
      harnessId, run_id: "r", stop_reason: "passed", rounds: 1,
      narrative: "Done D1: built the game",
      sensors: { counter_vector: { tests: 0 }, sensors: [passed("tests")] },
    }),
  });
  expect(result.subtype).toBe("partial");
  expect(result.subtype).not.toBe("success");
  expect(result.code).toBe("missing_deliverable");
  expect(result.text).toContain("No workspace write was recorded for a requested deliverable.");
});

test.each([
  "plan how to build the game",
  "Plan how to build the game.",
  "Make a plan to build the game.",
  "Make a plan for rebuilding the game.",
  "Make a plan for the game.",
  "Create a plan for the game.",
  "Write a plan for src/game.js.",
  "Draft the plan for the game.",
  "Put together my plan for the game.",
])("a planner report delivers a requested plan without writing files (%s)", async (request) => {
  const planning = isPlanningRequest(request);
  const result = await runSelectorLoop({
    request, readOnly: false, planning, gaps: [], requiredIds: [],
    deadlineAt: Date.now() + 600_000, signal: new AbortController().signal,
    choose: async () => JSON.stringify({ choice: "planner" }),
    runAttachment: async (harnessId): Promise<AttachmentEvidence> => ({
      harnessId, run_id: "r", stop_reason: "harness_stop", rounds: 1,
      narrative: "Done D1: Plan the playfield, controls, and scoring tests.",
    }),
  });
  expect(result.kind).toBe("done");
  expect(result.subtype).toBe("success");
  expect(result.text).toContain("Plan the playfield, controls, and scoring tests.");
  expect(planning).toBe(true);
  expect(isArtifactRequest(request)).toBe(false);
  expect(isSelectorWork(request)).toBe(true);
});

test.each([false, true])("a mixed plan and build needs a recorded write (force planning: %s)", async (forcePlanning) => {
  const request = "Make a plan and build the game in this workspace.";
  const planning = isPlanningRequest(request);
  const result = await runSelectorLoop({
    request, readOnly: false, planning: forcePlanning || planning, gaps: [], requiredIds: ["tests"],
    deadlineAt: Date.now() + 600_000, signal: new AbortController().signal,
    choose: async () => JSON.stringify({ choice: "worker" }),
    runAttachment: async (harnessId): Promise<AttachmentEvidence> => ({
      harnessId, run_id: "r", stop_reason: "passed", rounds: 1,
      narrative: "Done D1: made the plan and built the game.",
      sensors: { counter_vector: { tests: 0 }, sensors: [passed("tests")] },
    }),
  });
  expect(result.subtype).toBe("partial");
  expect(result.code).toBe("missing_deliverable");
  expect(result.text).toContain("No workspace write was recorded for a requested deliverable.");
  expect(planning).toBe(false);
});

test.each([
  "Make a plan to build the game in this workspace.",
  "Make a plan and build the game in this workspace.",
  "Write a plan in plan.md.",
  "Make a plan for the game in this workspace.",
  "Plan how to build the game in this project.",
  "Make a plan to build the game in C:/work/night-shift.",
  "Make a plan to build the game in ./night-shift/.",
  "Make a plan to build the game in `docs/game plan.md`.",
  "Make a plan for the game. Update it.",
  "Make a plan and building the game.",
  "Make a plan and rebuild the game.",
  "Make a plan for rebuilding the game and updating it.",
  "Make a plan and add dark mode.",
  "Make a plan and refactor the game.",
  "Make a plan and rename the project.",
  "Make a plan and install the formatter.",
  "Make a plan and migrate the data.",
  "Make a plan and delete the old mode.",
  "Make a plan and redo the menu.",
])("planning words cannot exempt a targeted or mixed request from the write fence (%s)", async (request) => {
  // Passing checks and a Done report reach delivered(); neither proves a write.
  // Exercise both the normal classifier and a caller that forces planning on.
  for (const planning of new Set([isPlanningRequest(request), true])) {
    const result = await runSelectorLoop({
      request, readOnly: false, planning, gaps: [], requiredIds: ["tests"],
      deadlineAt: Date.now() + 600_000, signal: new AbortController().signal,
      choose: async () => JSON.stringify({ choice: "worker" }),
      runAttachment: async (harnessId): Promise<AttachmentEvidence> => ({
        harnessId, run_id: "r", stop_reason: "passed", rounds: 1,
        narrative: "Done D1: made the plan and built the game.",
        sensors: { counter_vector: { tests: 0 }, sensors: [passed("tests")] },
      }),
    });
    expect(result.subtype).toBe("partial");
    expect(result.code).toBe("missing_deliverable");
    expect(result.text).toContain("No workspace write was recorded for a requested deliverable.");
  }
});

test.each([
  "Write a plan in plan.md.",
  "Draft a plan for the game in docs/plan.md.",
  "Put together a plan in `docs/game plan.md`.",
])("writing a plan to a named file is an artifact request (%s)", (request) => {
  expect(isPlanningRequest(request)).toBe(false);
  expect(isArtifactRequest(request)).toBe(true);
});

test.each([
  "build", "make", "create", "write", "implement", "fix", "edit", "change", "update", "produce", "remake", "deliver",
  "building", "builds", "built", "fixes", "fixing", "fixed", "implementing", "rebuild", "rebuilt", "remade", "made",
  "wrote", "written", "creating", "updated", "changing", "editing", "produced", "delivering", "pre-building", "re-written",
  "add", "refactor", "rename", "install", "migrate", "delete", "redo",
])("planning-only exemption checks implementation verb positions (%s)", (verb) => {
  expect(isPlanningOnlyRequest(`Plan how to ${verb} the game.`)).toBe(true);
  expect(isPlanningOnlyRequest(`Make a plan to ${verb} the game.`)).toBe(true);
  expect(isPlanningOnlyRequest(`I need you to create a plan to ${verb} the game.`)).toBe(true);
  expect(isPlanningOnlyRequest(`Make a plan and ${verb} the game.`)).toBe(false);
  expect(isPlanningOnlyRequest(`Make a plan to ${verb} the game in this workspace.`)).toBe(false);
});

test.each(["add", "refactor", "rename", "install", "migrate", "delete", "redo"])("an unlisted implementation verb keeps a mixed plan out of planning-only mode (%s)", (verb) => {
  const request = `Make a plan and ${verb} dark mode.`;
  expect(isPlanningRequest(request)).toBe(false);
  expect(isPlanningOnlyRequest(request)).toBe(false);
});

test.each([
  "Make a plan and tweak the header.",
  "Make a plan, then reset the database.",
  "Make a plan and drop the legacy table.",
  "Make a plan and wire up the new route.",
  "Make a plan and set up the CI.",
  "Make a plan; push the branch.",
  "Make a plan for the menu. Then ship it.",
  "Write a plan and please polish everything.",
])("a mixed plan with a verb no list names stays out of planning-only mode: %s", (request) => {
  expect(isPlanningOnlyRequest(request)).toBe(false);
  expect(isPlanningRequest(request)).toBe(false);
});

test.each([
  "Make a plan for the login and signup pages.",
  "Make a plan for the menu, the score and the controls.",
  "Make a plan for login, signup, and settings.",
  "Write a plan; explain the tradeoffs and list the risks.",
  "Plan how to migrate the data, and tell me the order.",
])("a plan whose other clauses are nouns or planning words stays planning-only: %s", (request) => {
  expect(isPlanningOnlyRequest(request)).toBe(true);
});

test("a saved finding survives the cap and the deadline", async () => {
  const evidence = (): AttachmentEvidence => ({
    harnessId: "worker", run_id: "r", stop_reason: "harness_stop", rounds: 1,
    narrative: "receive overwrites the quantity",
  });
  let calls = 0;
  let attachments = 0;
  const capped = await runSelectorLoop({
    request: "fix stock.py", readOnly: false, planning: false, gaps: [], requiredIds: [],
    deadlineAt: Date.now() + 600_000, signal: new AbortController().signal,
    choose: async () => { calls += 1; return JSON.stringify({ choice: "worker" }); },
    runAttachment: async () => { attachments += 1; return evidence(); },
  });
  expect(capped.code).toBe("missing_deliverable");
  expect(capped.text).toContain("receive overwrites the quantity");
  expect(calls).toBe(1);
  expect(attachments).toBe(2);

  let clock = 0;
  const expired = await runSelectorLoop({
    request: "fix stock.py", readOnly: false, planning: false, gaps: [], requiredIds: [],
    deadlineAt: 120_000, now: () => clock, signal: new AbortController().signal,
    choose: async () => JSON.stringify({ choice: "worker" }),
    runAttachment: async () => { clock = 120_000; return evidence(); },
  });
  expect(expired.code).toBe("segment_budget");
  expect(expired.text).toContain("receive overwrites the quantity");
});

test("the selector reports chooser stop causes using its result codes", async () => {
  for (const [cause, code] of [
    ["stalled_model", "stalled_model"],
    ["segment_budget", "segment_budget"],
    ["user_cancelled", "cancelled"],
  ] as const) {
    const result = await runSelectorLoop({
      request: "fix stock.py", readOnly: false, planning: false, gaps: [], requiredIds: [],
      deadlineAt: Date.now() + 600_000, signal: new AbortController().signal,
      choose: async () => { throw new StopCauseError(cause); },
      runAttachment: async () => { throw new Error("a stopped chooser must not start an attachment"); },
    });
    expect(result).toMatchObject({ subtype: "partial", code, reason: code });
  }
});

test("an implementation retry that still makes no write stops with its blocker", async () => {
  let choices = 0;
  let attachments = 0;
  const result = await runSelectorLoop({
    request: "Create a useful app.", readOnly: false, planning: false, gaps: [], requiredIds: [],
    deadlineAt: Date.now() + 600_000, signal: new AbortController().signal,
    choose: async () => { choices += 1; return JSON.stringify({ choice: "worker" }); },
    runAttachment: async (harnessId): Promise<AttachmentEvidence> => {
      attachments += 1;
      return {
        harnessId, run_id: `r${attachments}`, stop_reason: "harness_stop", rounds: 1,
        narrative: attachments === 1
          ? "Inspected the project; no app code has been written."
          : "The app remains unimplemented because the workspace has no writable entry point.",
      };
    },
  });
  expect(choices).toBe(1);
  expect(attachments).toBe(2);
  expect(result.code).toBe("missing_deliverable");
  expect(result.text).toContain("The app remains unimplemented because the workspace has no writable entry point.");
});

test("an audit finishes on findings and a missed read stays open", async () => {
  const request = "Audit stock.py and say which changes to make later. Do not edit it.";
  let choices = 0;
  const done = await runSelectorLoop({
    request, readOnly: true, audit: true, planning: false, gaps: [], requiredIds: [],
    deadlineAt: Date.now() + 600_000, signal: new AbortController().signal,
    choose: async () => { choices += 1; return JSON.stringify({ choice: "planner" }); },
    runAttachment: async (): Promise<AttachmentEvidence> => ({
      harnessId: "planner", run_id: "r", stop_reason: "harness_stop", rounds: 1,
      narrative: "Defect: receive overwrites. Recommendation: accumulate on the next edit.",
      reads: ["stock.py"],
    }),
  });
  expect(choices).toBe(1);
  expect(done.subtype).toBe("success");
  expect(done.text).toContain("receive overwrites");
  expect(decideAuditCompletion({
    report: "", reads: [], requested: ["stock.py"], wrote: false, requiredChecks: false, fullPass: false,
  }).ok).toBe(false);
});

test("a question and a bare path stay out of the selector", () => {
  expect(isSelectorWork("What does foo.py do?")).toBe(false);
  expect(isSelectorWork("How do I write a test?")).toBe(false);
  expect(isSelectorWork("test")).toBe(false);
  expect(isSelectorWork("look at src/foo.py")).toBe(false);
  expect(isSelectorWork("fix the tests")).toBe(true);
  expect(isSelectorWork("audit this diff")).toBe(true);
  expect(isSelectorWork("run the tests")).toBe(true);
  expect(isSelectorWork("Write `reorder.txt` for items at 5 or under.")).toBe(true);
  expect(isSelectorWork("Write a short poem.")).toBe(false);
  expect(isSelectorWork("Run the checks.")).toBe(true);
  expect(isArtifactRequest("The HTML and CSS are there but the game engine is missing. Write the JavaScript engine so the game actually runs.")).toBe(true);
  expect(isArtifactRequest("Write `reorder.txt` for items at 5 or under.")).toBe(true);
  expect(isArtifactRequest("How do I build this?")).toBe(false);
});

test("a Python audit runs discovered unittest and leads with the actual failing result", async () => {
  let choices = 0;
  let batches = 0;
  const result = await runChatHarnessSelector({
    workspace: ROOT, message: "Audit stock.py. Do not edit it.", baseUrl: "http://127.0.0.1:1/v1", model: "fixture",
    deadlineAt: Date.now() + 600_000, signal: new AbortController().signal,
    files: files({ "stock.py": "", "test_stock.py": "" }),
    fetch: (async () => {
      if (++choices > 1) throw new Error("Audit should finish");
      return Response.json({ choices: [{ message: { content: '{"choice":"planner"}' } }] });
    }) as typeof fetch,
    runMaker: async ({ onFileEvidence, briefValues, read_only }) => {
      expect(read_only).toBe(true);
      expect(briefValues?.task).toContain("one sentence");
      expect(briefValues?.task).toContain("AssertionError: expected 12, got 7");
      onFileEvidence?.("read", { path: ROOT + "/stock.py", exists: true, bytes: 1, sha256: "fixture" });
      return { narrative: "Defect: receive overwrites. Later change: add the received quantity." };
    },
    sensors: async ({ manifest }) => {
      batches += 1;
      expect(manifest.sensors.map((sensor) => sensor.id)).toEqual(["python_unittest"]);
      const result = failedUnit();
      result.sensors[0]!.stdout = "FAIL: test_receive\nAssertionError: expected 12, got 7\nRan 3 tests in 0.001s\nFAILED (failures=1)";
      return result;
    },
  });
  expect(batches).toBe(1);
  expect(result.subtype).toBe("success");
  expect(result.text.split("\n")[0]).toContain("python_unittest: failed (3 tests");
  expect(result.text).toContain("receive overwrites");
  expect(result.ledger?.checks).toEqual([
    { id: "python_unittest", outcome: "fail", excerpt: expect.stringContaining("AssertionError: expected 12, got 7"), fingerprint: null, boundary: "s1·a1·r1" },
  ]);
});

test("an audit that forbids commands does not attach a discovered suite", () => {
  const plan = buildCheckPlan(ROOT, "Audit stock.py without running tests.", files({ "stock.py": "", "test_stock.py": "" }), true, true);
  expect(plan.manifest.sensors).toEqual([]);
});

test("chat stops at the first complete worker batch without another model choice", async () => {
  let choices = 0;
  let makers = 0;
  let batches = 0;
  const result = await runChatHarnessSelector({
    workspace: ROOT, message: "Fix stock.py", baseUrl: "http://127.0.0.1:1/v1", model: "fixture",
    deadlineAt: Date.now() + 600_000, signal: new AbortController().signal,
    files: files({ "pyproject.toml": "", "stock.py": "" }),
    fetch: (async () => {
      if (++choices > 1) throw new Error("Completed work should not need another choice");
      return Response.json({ choices: [{ message: { content: '{"choice":"worker"}' } }] });
    }) as typeof fetch,
    runMaker: async () => {
      makers += 1;
      return { narrative: "Done: receive accumulates\nDone: low includes the threshold", written_paths: ["stock.py"] };
    },
    sensors: async () => {
      batches += 1;
      return { sensors: [passed("python_unittest", "Ran 3 tests in 0.01s\n\nOK")], counter_vector: { python_unittest: 0 } };
    },
  });
  expect([makers, batches, choices]).toEqual([1, 1, 1]);
  expect(result.subtype).toBe("success");
  expect(result.text).toContain("low includes the threshold");
  expect(result.completionGate).toEqual({ ok: true });
  expect(result.ledger).toBeDefined();
});

test("the second attachment sees what the first one read", async () => {
  const workspace = await mkdtemp(path.join(tmpdir(), "jarvis-selector-state-card-read-"));
  const source = "export function existing() { return 1; }\n";
  let attachment = 0;
  let secondAttachmentCard = "";
  try {
    await writeFile(path.join(workspace, "sample.ts"), source);
    const sha256 = fingerprintBytes(Buffer.from(source), "sample.ts").sha256;
    const result = await runChatHarnessSelector({
      workspace, message: "Fix sample.ts", baseUrl: "http://127.0.0.1:1/v1", model: "fixture",
      deadlineAt: Date.now() + 600_000, signal: new AbortController().signal,
      files: files({ "sample.ts": source }), flags: { checkpoints: false },
      fetch: (async () => Response.json({ choices: [{ message: { content: '{"choice":"worker"}' } }] })) as typeof fetch,
      runMaker: async (maker) => {
        if (maker.round === 1) attachment += 1;
        if (attachment === 1 && maker.round === 1) {
          await maker.onActivity?.({
            type: "tool_result", round: maker.round, request: 1, call_id: "read-sample", tool: "read_file", ok: true,
            target: "sample.ts", summary: "Read sample.ts.", range: { from: 1, to: 1, sha256 },
          });
          return { narrative: "Read sample.ts; the requested edit is still open." };
        }
        if (attachment === 2 && maker.round === 1) {
          secondAttachmentCard = maker.stateCard ?? "";
          return { narrative: "Done D1: updated the sample implementation", written_paths: ["sample.ts"] };
        }
        return { narrative: "The edit remains open." };
      },
      sensors: async () => ({ sensors: [], counter_vector: {} }),
    });

    expect(attachment).toBeGreaterThanOrEqual(2);
    expect(secondAttachmentCard).toContain("You last saw lines 1-1");
    expect(result.ledger?.files[0]?.path).toBe("sample.ts");
  } finally {
    await rm(workspace, { recursive: true, force: true });
  }
});

test("selector snapshots use the state card and eligible choices", async () => {
  let snapshot = "";
  let seenBudget: { segmentsLeft: number; segmentMsLeft: number; sessionMsLeft: number } | undefined;
  await runSelectorLoop({
    request: "Fix the handler", readOnly: false, planning: false, gaps: [], requiredIds: [],
    allowAnswer: true,
    deadlineAt: Date.now() + 600_000, signal: new AbortController().signal,
    cardBudget: { segmentsLeft: 3, segmentMsLeft: 600_000, sessionMsLeft: 1_200_000 },
    sessionDeadlineAt: Date.now() + 1_200_000,
    stateCard: (audience, budget) => {
      seenBudget = budget;
      return `State card for ${audience}. ${budget.attachmentsLeft} attachments left.`;
    },
    choose: async (value) => { snapshot = value; return JSON.stringify({ choice: "answer" }); },
    runAttachment: async () => { throw new Error("answer must not start an attachment"); },
  });
  expect(snapshot).toContain("Request: Fix the handler");
  expect(snapshot).toContain("State card for selector. 4 attachments left.");
  expect(snapshot).toContain("Eligible choices:");
  expect(snapshot).not.toContain("Last harness:");
  expect(seenBudget?.segmentsLeft).toBe(3);
  expect(seenBudget?.sessionMsLeft).toBeGreaterThan(seenBudget?.segmentMsLeft ?? 0);
});

test("chat selector cards use the current session segment and wall budgets", async () => {
  let choices = 0;
  let makerCard = "";
  const now = Date.now();
  await runChatHarnessSelector({
    workspace: ROOT,
    message: "Make a plan for a text parser",
    baseUrl: "http://127.0.0.1:1/v1",
    model: "fixture",
    deadlineAt: now + 180_000,
    sessionDeadlineAt: now + 360_000,
    cardBudget: { segmentsLeft: 2, segmentMsLeft: 180_000, sessionMsLeft: 360_000 },
    signal: new AbortController().signal,
    files: files({}),
    fetch: (async () => {
      const choice = choices++ === 0 ? "planner" : "request_complete";
      return Response.json({ choices: [{ message: { content: JSON.stringify({ choice }) } }] });
    }) as typeof fetch,
    runMaker: async ({ stateCard }) => {
      makerCard = stateCard ?? "";
      return { narrative: "Done D1: Plan the parser around its input and output." };
    },
    sensors: async () => ({ sensors: [] }),
  });
  expect(makerCard).toContain("2 segments left");
  expect(makerCard).toContain("5 min left in session");
});

test("the chat selector carries plan, refusal and failing check evidence into the next round", async () => {
  const snapshots: string[] = [];
  const workerCards: string[] = [];
  const plan = "Fix the comparison and run the stock tests.";
  let checks = 0;
  const result = await runChatHarnessSelector({
    workspace: ROOT, message: "Fix stock.py", baseUrl: "http://127.0.0.1:1/v1", model: "fixture",
    deadlineAt: Date.now() + 600_000, signal: new AbortController().signal,
    files: files({ "stock.py": "", "test_stock.py": "" }), flags: { checkpoints: false },
    fetch: (async (_url, init) => {
      snapshots.push(JSON.parse(String(init?.body)).messages[1].content);
      const choice = ["planner", "request_complete", "worker"][snapshots.length - 1];
      return Response.json({ choices: [{ message: { content: JSON.stringify({ choice }) } }] });
    }) as typeof fetch,
    runMaker: async ({ read_only, stateCard }) => {
      if (read_only) return { narrative: plan };
      workerCards.push(stateCard ?? "");
      return {
        narrative: snapshots.length < 3
          ? "Done D1: fix the comparison\nOpen D2: verify the empty stock case"
          : "Done D2: verified the empty stock case",
        written_paths: ["stock.py"],
      };
    },
    sensors: async () => {
      if (++checks === 1) {
        const batch = failedUnit();
        batch.sensors[0]!.stdout = "AssertionError: empty stock should be zero";
        return batch;
      }
      return { counter_vector: { python_unittest: 0 }, sensors: [passed("python_unittest")] };
    },
  });

  expect(snapshots).toHaveLength(3);
  expect(workerCards[0]).toContain(`Plan (yours): ${plan}`);
  expect(workerCards[1]).toContain("AssertionError: empty stock should be zero");
  expect(snapshots[1]).toContain("Open D2: verify the empty stock case");
  expect(snapshots[1]).toContain("AssertionError: empty stock should be zero");
  expect(snapshots[2]).toContain("Refused completion: Still open: verify the empty stock case.");
  expect(workerCards.at(-1)).toContain("Refused completion: Still open: verify the empty stock case.");
  expect(result.subtype).toBe("success");
  expect(result.ledger?.refusal).toBeNull();
});

test("midWorkChecks: a chat maker's mid-work check runs through the selector check path", async () => {
  let choices = 0;
  let midWorkCalls = 0;
  let boundaryCalls = 0;
  const result = await runChatHarnessSelector({
    workspace: ROOT, message: "Fix stock.py", baseUrl: "http://127.0.0.1:1/v1", model: "fixture",
    deadlineAt: Date.now() + 600_000, signal: new AbortController().signal,
    files: files({ "stock.py": "", "test_stock.py": "" }), flags: { checkpoints: false, midWorkChecks: true },
    fetch: (async () => Response.json({ choices: [{ message: {
      content: JSON.stringify({ choice: choices++ === 0 ? "worker" : "request_complete" }),
    } }] })) as typeof fetch,
    runMaker: async ({ runSensors, manifest, signal }) => {
      if (runSensors) {
        await runSensors({ manifest, signal });
        midWorkCalls += 1;
      }
      return { narrative: "Done D1: fixed and checked stock.py", written_paths: ["stock.py"] };
    },
    sensors: async () => {
      boundaryCalls += 1;
      return { counter_vector: { python_unittest: 0 }, sensors: [passed("python_unittest")] };
    },
  });

  expect(midWorkCalls).toBe(1);
  expect(boundaryCalls).toBe(2); // one mid-work call plus the attachment boundary
  expect(result.subtype).toBe("success");
  expect(result.ledger?.checks.some((check) => check.id === "python_unittest" && check.outcome === "pass")).toBe(true);
  expect(result.ledger?.usage.checkRuns).toBe(boundaryCalls);
});

test("a seven-read zero-write partial result persists real activity and an honest next action", async () => {
  const dir = await mkdtemp(path.join(tmpdir(), "jarvis-selector-handoff-"));
  const dbPath = path.join(dir, "state.db");
  let recordedActivity = false;
  const result = await runChatHarnessSelector({
      workspace: ROOT, message: "Build a complete browser game", baseUrl: "http://127.0.0.1:1/v1", model: "fixture",
      deadlineAt: Date.now() + 600_000, signal: new AbortController().signal,
      files: files({}),
      handoff: { workId: "work-seven-reads", objective: "Build a complete browser game", model: "maker-fixture", startedAt: "2026-12-06T00:00:00.000Z", dbPath },
      fetch: (async () => Response.json({ choices: [{ message: { content: '{"choice":"worker"}' } }] })) as typeof fetch,
      runMaker: async ({ onActivity, onFileEvidence }) => {
        if (!recordedActivity) {
          recordedActivity = true;
          for (let index = 1; index <= 7; index += 1) {
            onActivity?.({ type: "tool_started", round: 1, request: 1, call_id: `read-${index}`, tool: "read_file", target: `src/file-${index}.ts` });
            onFileEvidence?.("read", { path: `${ROOT}/src/file-${index}.ts`, exists: true, bytes: 20, sha256: `hash-${index}` });
          }
          onActivity?.({ type: "usage", round: 1, request: 1, model_id: "maker-fixture", generated_tokens: 5482, prefill_tokens: 0, cached_tokens: null, decode_tokens_per_second: null });
        }
        return { narrative: "Inspected seven files. The requested game engine and interactive controls are not implemented." };
      },
      sensors: async () => ({ sensors: [] }),
  });
  const ledger = loadLedger("work-seven-reads", dbPath);
  expect(result.subtype).toBe("partial");
  expect(ledger).toMatchObject({
    usage: { toolCalls: 7, promptTokens: 0, completionTokens: 5482 },
    files: [],
    deliverables: [],
    lastReport: expect.stringContaining("The requested game engine and interactive controls are not implemented"),
  });
  expect(ledger?.usage.requests).toBeGreaterThan(0);
  expect(ledger?.requirements.some((requirement) => requirement.state !== "verified")).toBe(true);
  expect(ledger?.nextAction).toMatch(/^Resolve /);
  expect(ledger?.checks.filter((check) => check.id === "browser_interaction").at(-1)).toMatchObject({
    id: "browser_interaction", outcome: "missing", excerpt: expect.stringMatching(/index\.html/i),
  });
  expect(result.text).toMatch(/Browser interaction · missing · .*index\.html/i);
  expect(result.text).toContain("Tool calls: 7");
  expect(result.text).toContain(`Next (yours): ${ledger?.nextAction}`);
});

test("selector usage accumulates across segments, including token counts", async () => {
  let ledger = createLedger({ workId: "work-usage-total", sessionId: "session-usage-total", objective: "Make a plan for a text parser", workspace: ROOT });
  for (const segment of [1, 2]) {
    let choiceCalls = 0;
    const selectorTokens = segment === 1 ? [34, 33, 33] : [50, 50, 50];
    const makerRequests = segment === 1 ? 0 : 1;
    const result = await runChatHarnessSelector({
      workspace: ROOT,
      message: "Make a plan for a text parser",
      baseUrl: "http://127.0.0.1:1/v1",
      model: "fixture",
      deadlineAt: Date.now() + 180_000,
      signal: new AbortController().signal,
      files: files({}),
      sessionId: "session-usage-total",
      turnId: `session-usage-total:segment-${segment}`,
      ledger,
      handoff: {
        workId: "work-usage-total", objective: "Make a plan for a text parser", model: "fixture",
        startedAt: "2026-12-08T00:00:00.000Z", dbPath: ":memory:", deferLedgerSave: true,
      },
      flags: { checkpoints: true },
      fetch: (async () => {
        const choice = choiceCalls++ === 0 ? "planner" : "request_complete";
        return Response.json({
          choices: [{ message: { content: JSON.stringify({ choice }) } }],
          usage: { prompt_tokens: selectorTokens[choiceCalls - 1] ?? 0, completion_tokens: 0 },
        });
      }) as typeof fetch,
      runMaker: async ({ onActivity }) => {
        for (let call = 1; call <= segment; call += 1) {
          await onActivity?.({
            type: "tool_started", round: 1, request: 1, call_id: `segment-${segment}-tool-${call}`,
            tool: "read_file", target: "src/parser.ts",
          });
        }
        for (let request = 1; request <= makerRequests; request += 1) {
          await onActivity?.({
            type: "usage", round: 1, request, model_id: "fixture",
            prefill_tokens: 50,
            cached_tokens: 0,
            generated_tokens: 0,
            decode_tokens_per_second: null,
          });
        }
        return { narrative: "Done D1: Plan a game turn with scoring and controls." };
      },
      sensors: async () => ({ sensors: [] }),
    });
    expect(result.kind).toBe("done");
    ledger = result.ledger ?? ledger;
  }
  expect(ledger.usage.requests).toBe(7);
  expect(ledger.usage.toolCalls).toBe(3);
  expect((ledger.usage.promptTokens ?? 0) + (ledger.usage.completionTokens ?? 0)).toBe(300);
});

test("nested run_code reads record both file ranges in the work ledger", async () => {
  const workspace = await mkdtemp(path.join(tmpdir(), "jarvis-selector-nested-reads-"));
  try {
    await writeFile(path.join(workspace, "alpha.ts"), "one\ntwo\nthree\n", "utf8");
    await writeFile(path.join(workspace, "beta.ts"), "red\ngreen\nblue\n", "utf8");
    let choices = 0;
    const result = await runChatHarnessSelector({
      workspace,
      message: "Make a plan for a text parser",
      baseUrl: "http://127.0.0.1:1/v1",
      model: "fixture",
      deadlineAt: Date.now() + 180_000,
      signal: new AbortController().signal,
      sessionId: "session-nested-reads",
      turnId: "session-nested-reads:segment-1",
      ledger: createLedger({ workId: "work-nested-reads", sessionId: "session-nested-reads", objective: "Make a plan for a text parser", workspace }),
      handoff: {
        workId: "work-nested-reads", objective: "Make a plan for a text parser", model: "fixture",
        startedAt: "2026-12-08T00:00:00.000Z", dbPath: ":memory:", deferLedgerSave: true,
      },
      flags: { checkpoints: true, codeMode: true },
      fetch: (async () => {
        const choice = choices++ === 0 ? "planner" : "request_complete";
        return Response.json({
          choices: [{ message: { content: JSON.stringify({ choice }) } }],
          usage: { prompt_tokens: 0, completion_tokens: 0 },
        });
      }) as typeof fetch,
      runMaker: async (maker) => {
        const tools = createHarnessMakerTools({
          config: defaultConfig(workspace), projectRoot: workspace, signal: maker.signal,
          codeMode: true, chat_authority: true, onFileEvidence: maker.onFileEvidence,
          runSensors: async () => ({ sensors: [] }),
        });
        const runCode = tools.find(({ definition }) => definition.name === "run_code")!;
        await maker.onActivity?.({ type: "tool_started", round: maker.round, request: 1, call_id: "nested-read", tool: "run_code" });
        const code = await runCode.execute({ code: `
          ws.read("alpha.ts", { offset: 2, limit: 1 });
          ws.read("beta.ts", { offset: 3, limit: 1 });
        ` });
        await maker.onActivity?.({
          type: "tool_result", round: maker.round, request: 1, call_id: "nested-read", tool: "run_code",
          ok: code.ok, ...(code.ranges ? { ranges: code.ranges } : {}), summary: "Read two source ranges.",
        });
        return { narrative: "Done D1: Plan the parser around its input and output." };
      },
      sensors: async () => ({ sensors: [] }),
    });
    expect(result.ledger?.usage).toMatchObject({ reads: 2, runCodeCalls: 1 });
    expect(result.ledger?.files.map(({ path: file, seen }) => ({ path: file, seen: seen.map(({ from, to }) => ({ from, to })) }))).toEqual([
      { path: "alpha.ts", seen: [{ from: 2, to: 2 }] },
      { path: "beta.ts", seen: [{ from: 3, to: 3 }] },
    ]);
  } finally {
    await rm(workspace, { recursive: true, force: true });
  }
});

test("a successful resumed turn closes the partial work even when it had a next action", async () => {
  const workspace = ROOT;
  const databaseDir = await mkdtemp(path.join(tmpdir(), "jarvis-resume-terminal-"));
  const dbPath = path.join(databaseDir, "state.db");
  const sessionId = "resume-terminal";
  const objective = "Fix stock.py";
  const route = { eligible: true, explicitMode: "orchestrated" as const, workspace };
  const { workId } = recordDispatchRoute({
    sessionId, workspace, dbPath, decision: decideWorkspaceRoute({ ...route, message: objective }),
  });
  const initial = createLedger({ workId: workId!, sessionId, objective, workspace });
  initial.nextAction = "Accumulate stock before running unittest.";
  const turn = {
    workspace, sessionId, message: objective, baseUrl: "http://127.0.0.1:1/v1", model: "fixture",
    deadlineAt: Date.now() + 600_000, files: files({ "pyproject.toml": "", "stock.py": "" }),
    fetch: (async () => Response.json({ choices: [{ message: { content: '{"choice":"worker"}' } }] })) as typeof fetch,
    runMaker: async () => ({ narrative: "Done D1: stock now accumulates.", written_paths: ["stock.py"] }),
    sensors: async () => ({ sensors: [passed("python_unittest")], counter_vector: { python_unittest: 0 } }),
    handoff: { workId: workId!, objective, model: "fixture", startedAt: new Date().toISOString(), dbPath },
  };
  expect((await runChatHarnessSelector({
    ...turn, turnId: "first", ledger: initial, signal: AbortSignal.abort(),
  })).subtype).toBe("partial");
  const unfinished = recoverUnfinishedWork(sessionId, workspace, dbPath);
  expect(unfinished?.workId).toBe(workId!);
  const decision = decideWorkspaceRoute({ ...route, message: "continue", unfinished });
  expect(decision.reason).toBe("resume_unfinished");
  recordDispatchRoute({ sessionId, workspace, dbPath, decision });
  const ledger = loadLedger(workId!, dbPath)!;
  expect(ledger.nextAction).toBe("Accumulate stock before running unittest.");

  const resumed = await runChatHarnessSelector({
    ...turn, turnId: "resumed", ledger, signal: new AbortController().signal, resumeNote: "continue",
  });
  expect(resumed.subtype).toBe("success");
  expect(loadLedger(workId!, dbPath)?.nextAction).toBe("Review the completed result.");
  expect(recoverUnfinishedWork(sessionId, workspace, dbPath)).toBeUndefined();

  saveLedger({ ...loadLedger(workId!, dbPath)!, nextAction: "A different review message." }, dbPath);
  expect(recoverUnfinishedWork(sessionId, workspace, dbPath)).toBeUndefined();
});

test("a rejected ledger save is logged and reported without aborting the turn", async () => {
  const workspace = ROOT;
  const databaseDir = await mkdtemp(path.join(tmpdir(), "jarvis-ledger-save-error-"));
  const dbPath = path.join(databaseDir, "state.db");
  const objective = "Fix stock.py";
  const ledger = createLedger({ workId: "save-error", sessionId: "save-error-session", objective, workspace });
  const progress: string[] = [];
  const warn = spyOn(console, "warn").mockImplementation(() => {});
  try {
    saveLedger(ledger, dbPath);
    const db = new Database(dbPath);
    try {
      db.exec(`CREATE TRIGGER reject_ledger_save BEFORE INSERT ON selector_work_ledger
        BEGIN SELECT RAISE(ABORT, 'fixture ledger write refused'); END`);
    } finally {
      db.close();
    }
    const result = await runChatHarnessSelector({
      workspace, ledger, message: objective, baseUrl: "http://127.0.0.1:1/v1", model: "fixture",
      deadlineAt: Date.now() + 600_000, signal: new AbortController().signal,
      files: files({ "pyproject.toml": "", "stock.py": "" }),
      fetch: (async () => Response.json({ choices: [{ message: { content: '{"choice":"worker"}' } }] })) as typeof fetch,
      runMaker: async () => ({ narrative: "Done D1: stock now accumulates.", written_paths: ["stock.py"] }),
      sensors: async () => ({ sensors: [passed("python_unittest")], counter_vector: { python_unittest: 0 } }),
      handoff: { workId: ledger.workId, objective, model: "fixture", startedAt: new Date().toISOString(), dbPath },
      onProgress: (line) => { progress.push(line); },
    });
    expect(result).toMatchObject({ kind: "done", subtype: "success" });
    expect(result.text).toContain("stock now accumulates");
    expect(progress).toContain("Could not save the work ledger. Resume may use older state.");
    expect(warn.mock.calls.flat().map(String).join(" ")).toMatch(/save-error.*fixture ledger write refused/);
    expect(loadLedger(ledger.workId, dbPath)?.nextAction).toBeNull();
  } finally {
    warn.mockRestore();
  }
});

test("a scripted segment fills the ledger from receipts", async () => {
  const workspace = await mkdtemp(path.join(tmpdir(), "jarvis-selector-ledger-"));
  const initial = Array.from({ length: 80 }, (_, index) => `<!-- line ${index + 1} -->`).join("\n");
  const updated = "<!doctype html>\n<body>\n<h1>Updated game</h1>\n<main>ready</main>\n</body>\n";
  const config = defaultConfig(workspace);
  config.tools.enabled = true;
  let choices = 0;
  const readRanges: unknown[] = [];
  const browserFingerprints: string[] = [];
  try {
    await writeFile(path.join(workspace, "index.html"), initial);
    const result = await runChatHarnessSelector({
      workspace, message: "Create a browser game with working controls", baseUrl: "http://127.0.0.1:1/v1", model: "fixture",
      deadlineAt: Date.now() + 600_000, signal: new AbortController().signal,
      sessionId: "ledger-session",
      handoff: {
        workId: "ledger-work", objective: "Create a browser game", model: "maker-fixture",
        startedAt: "2026-12-07T00:00:00.000Z", dbPath: ":memory:",
      },
      flags: { checkpoints: true },
      requestApproval: async () => true,
      fetch: (async () => {
        const choice = choices++ === 0 ? "worker" : "request_complete";
        return Response.json({ choices: [{ message: { content: JSON.stringify({ choice }) } }] });
      }) as typeof fetch,
      browserVerifier: async (request) => {
        browserFingerprints.push(request.fingerprint);
        return {
          entry: {
            verifierId: "browser_entry", requirementIds: ["R-entry"], inputFingerprint: request.fingerprint,
            outcome: "pass", fresh: true, evidenceRef: "Loaded index.html in the isolated browser.",
          },
          interaction: {
            verifierId: "browser_interaction", requirementIds: ["R-interaction"], inputFingerprint: request.fingerprint,
            outcome: "fail", fresh: false, evidenceRef: "No visible page state changed after real input.",
          },
          layout: {
            verifierId: "browser_layout", requirementIds: ["R-layout"], inputFingerprint: request.fingerprint,
            outcome: "pass", fresh: true, evidenceRef: "390px viewport (deviceScaleFactor 3): main right edge 390px; document scrollWidth 390px.",
          },
        };
      },
      runMaker: async (maker) => {
        const tools = createHarnessMakerTools({
          config, projectRoot: workspace, signal: maker.signal, read_only: maker.read_only,
          chat_authority: maker.chat_authority, requestApproval: maker.requestApproval,
          onFileEvidence: maker.onFileEvidence, onWriteIntent: maker.onWriteIntent,
          onWriteSettled: maker.onWriteSettled,
          runSensors: async () => ({ counter_vector: {}, sensors: [] }),
        });
        const replies = [
          { action: "tool_call", tool: "read_file", arguments: { path: "index.html", offset: 1, limit: 80 } },
          { action: "tool_call", tool: "multi_edit", arguments: { path: "index.html", edits: [{ old_string: "not present", new_string: "replacement" }] } },
          { action: "tool_call", tool: "write_file", arguments: { path: "index.html", content: updated } },
          { action: "finish", summary: "Done D1: updated the entry point." },
        ];
        const makerResult = await runInklingMaker({
          prompt: maker.briefValues?.task ?? "Update index.html",
          backend: { base_url: "http://127.0.0.1:1/v1", model: "fixture" },
          round: maker.round, signal: maker.signal, tools, recordEvent: () => {},
          browserWriteFeedback: maker.browserWriteFeedback,
          onActivity: async (event) => {
            if (event.type === "tool_result" && event.tool === "read_file") readRanges.push(event.range);
            await maker.onActivity?.(event);
          },
          request: async () => Response.json({ choices: [{ finish_reason: "stop", message: { content: JSON.stringify(replies.shift()) } }] }),
        });
        expect(makerResult).toMatchObject({ ok: true, narrative: "Done D1: updated the entry point." });
        return { ...makerResult, written_paths: ["index.html"] };
      },
      sensors: async () => ({ counter_vector: {}, sensors: [] }),
    });

    expect(result.ledger).toBeDefined();
    expect(result.ledger).toMatchObject({
      workId: "ledger-work", sessionId: "ledger-session", objective: "Create a browser game", workspace,
    });
    expect(readRanges).toEqual([{ from: 1, to: 80, sha256: fingerprintBytes(initial, "index.html").sha256 }]);
    expect(result.ledger?.files).toHaveLength(1);
    const file = result.ledger?.files[0];
    expect(file).toMatchObject({ path: "index.html", written: true, sha256: fingerprintBytes(updated, "index.html").sha256 });
    expect(file?.outline.length).toBeGreaterThan(0);
    expect(file?.seen).toEqual([]);
    expect(result.ledger?.failedAttempts).toEqual([
      { tool: "multi_edit", path: "index.html", reason: "no exact match", count: 1, boundary: "s1·a1·r1" },
    ]);
    expect(browserFingerprints).toHaveLength(4);
    expect(result.ledger?.checks).toHaveLength(16);
    expect(result.ledger?.checks.map(({ id, outcome, fingerprint }) => ({ id, outcome, fingerprint }))).toEqual(
      browserFingerprints.flatMap((fingerprint) => [
        { id: "browser_dependencies", outcome: "pass", fingerprint },
        { id: "browser_entry", outcome: "pass", fingerprint },
        { id: "browser_interaction", outcome: "fail", fingerprint },
        { id: "browser_layout", outcome: "pass", fingerprint },
      ]),
    );
    expect(result.ledger?.requirements.map(({ id, state, text }) => ({ id, state, text }))).toEqual([
      { id: "R-entry", state: "verified", text: "Load index.html in the browser" },
      { id: "R-deps", state: "verified", text: "Resolve local browser dependencies" },
      { id: "R-interaction", state: "unverified", text: "Respond to browser input with a visible change" },
      { id: "R-layout", state: "verified", text: "Fit a 390-pixel-wide screen without sideways scrolling" },
    ]);
  } finally {
    await rm(workspace, { recursive: true, force: true });
  }
});

test.each([
  ["plain UTF-8", ""],
  ["UTF-8 with BOM", "\uFEFF"],
  ["invalid UTF-8", Buffer.from([0xff])],
] as const)("paged reads record both ranges at the whole-file hash for %s", async (_encoding, prefix) => {
  const workspace = await mkdtemp(path.join(tmpdir(), "jarvis-selector-ledger-read-"));
  const source = ["// sample", "export function run() {}", ...Array.from({ length: 198 }, (_, index) => `// line ${index + 3}`)].join("\n");
  const bytes = Buffer.concat([typeof prefix === "string" ? Buffer.from(prefix) : prefix, Buffer.from(source)]);
  const config = defaultConfig(workspace);
  config.tools.enabled = true;
  const wholeFileReads: string[] = [];
  const pastEnd: Array<{ ok: boolean; range?: unknown }> = [];
  try {
    await writeFile(path.join(workspace, "sample.ts"), bytes);
    const result = await runChatHarnessSelector({
      workspace, message: "Make a plan for sample.ts", baseUrl: "http://127.0.0.1:1/v1", model: "fixture",
      deadlineAt: Date.now() + 600_000, signal: new AbortController().signal,
      files: files({}), flags: { checkpoints: false },
      fetch: (async () => Response.json({ choices: [{ message: { content: '{"choice":"planner"}' } }] })) as typeof fetch,
      runMaker: async (maker) => {
        const tools = createHarnessMakerTools({
          config, projectRoot: workspace, signal: maker.signal, read_only: maker.read_only,
          chat_authority: maker.chat_authority, requestApproval: maker.requestApproval,
          onFileEvidence: (kind, file) => {
            if (kind === "read") wholeFileReads.push(file.path);
            maker.onFileEvidence?.(kind, file);
          },
          runSensors: async () => ({ counter_vector: {}, sensors: [] }),
        });
        const read = tools.find(({ definition }) => definition.name === "read_file")!;
        for (const offset of [1, 81, 201]) {
          const callId = `read-${offset}`;
          const readResult = await read.execute({ path: "sample.ts", offset, limit: 80 }, callId);
          if (offset === 201) pastEnd.push({ ok: readResult.ok, range: readResult.range });
          await maker.onActivity?.({
            type: "tool_result", round: maker.round, request: offset, call_id: callId, tool: "read_file", ok: readResult.ok,
            target: "sample.ts", summary: "Read sample.ts.", range: readResult.range,
          });
        }
        return { narrative: "Plan: update run() after checking its current behavior." };
      },
      sensors: async () => ({ counter_vector: {}, sensors: [] }),
    });

    const sha256 = fingerprintBytes(bytes, "sample.ts").sha256;
    expect(wholeFileReads).toEqual([]);
    expect(pastEnd.length).toBeGreaterThan(0);
    expect(pastEnd.every(({ ok, range }) => ok && range === undefined)).toBe(true);
    expect(result.ledger?.files).toHaveLength(1);
    expect(result.ledger?.files[0]).toMatchObject({ path: "sample.ts", lines: 200, written: false, sha256 });
    expect(result.ledger?.files[0]?.outline.length).toBeGreaterThan(0);
    expect(result.ledger?.files[0]?.seen.map(({ from, to, sha256 }) => ({ from, to, sha256 }))).toEqual([
      { from: 1, to: 80, sha256 }, { from: 81, to: 160, sha256 },
    ]);
    const card = renderStateCard(result.ledger!, {
      audience: "maker", budget: { segmentsLeft: 1, segmentMsLeft: 1, sessionMsLeft: 1 },
    });
    expect(card).toContain("You last saw lines 1-80");
    expect(card).toContain("You last saw lines 81-160");
  } finally {
    await rm(workspace, { recursive: true, force: true });
  }
});

test.each([
  ["an outside edit between segments is detected", false],
  ["a file deleted between segments is removed from the ledger", true],
] as const)("%s", async (_name, deleted) => {
  const workspace = await mkdtemp(path.join(tmpdir(), "jarvis-selector-ledger-external-"));
  const before = "<body>before</body>\n";
  try {
    await writeFile(path.join(workspace, "index.html"), before);
    let persisted = createLedger({ workId: "ledger-work", sessionId: "ledger-session", objective: "Inspect index.html", workspace });
    persisted = observeFile(persisted, { path: "index.html", text: before });
    persisted = recordRead(persisted, { path: "index.html", sha256: persisted.files[0]!.sha256, from: 1, to: 1 });
    persisted = {
      ...persisted,
      requirements: [{ id: "R-entry", text: "Load index.html in the browser", state: "verified", evidence: "Loaded index.html." }],
    };
    await writeFile(path.join(workspace, "empty.txt"), "");
    persisted = observeFile(persisted, { path: "empty.txt", text: "" });
    if (deleted) await unlink(path.join(workspace, "index.html"));
    else await writeFile(path.join(workspace, "index.html"), "<body>changed elsewhere</body>\n");

    const result = await runChatHarnessSelector({
      workspace, message: "Fix index.html in the browser", baseUrl: "http://127.0.0.1:1/v1", model: "fixture", allowAnswer: true,
      deadlineAt: Date.now() + 600_000, signal: new AbortController().signal,
      files: files({ "empty.txt": "" }), ledger: persisted, flags: { checkpoints: true },
      fetch: (async () => Response.json({ choices: [{ message: { content: '{"choice":"answer"}' } }] })) as typeof fetch,
      runMaker: async () => { throw new Error("the direct answer must not attach a maker"); },
      sensors: async () => ({ counter_vector: {}, sensors: [] }),
    });

    expect(result.ledger?.files.map(({ path }) => path)).toEqual(deleted ? ["empty.txt"] : ["index.html", "empty.txt"]);
    expect(result.ledger?.files.find(({ path }) => path === "empty.txt")).toMatchObject({ lines: 0, changedOutside: false });
    expect(result.ledger?.requirements).toHaveLength(3);
    expect(result.ledger?.requirements.some(({ id }) => id === "R-layout")).toBe(false);
    expect(result.ledger?.requirements.every(({ evidence }) => !evidence?.includes("index.html"))).toBe(true);
    const card = renderStateCard(result.ledger!, {
      audience: "maker", budget: { segmentsLeft: 1, segmentMsLeft: 1, sessionMsLeft: 1 },
    });
    if (deleted) {
      const fileSection = card.split("Files you have worked on (current version):\n")[1];
      const fileRows = fileSection?.split("\n").filter((line) => /^\s+\S+\s+\d+ lines\b/.test(line));
      expect(fileRows?.map((line) => line.trim().split(/\s+/)[0])).toEqual(["empty.txt"]);
    }
    else {
      expect(result.ledger?.files[0]).toMatchObject({ changedOutside: true, seen: [] });
      expect(card).toContain("Changed outside this run since you read it.");
    }
    expect(card).not.toContain("You last saw lines 1-1");
    expect(card).not.toContain("PASS");
  } finally {
    await rm(workspace, { recursive: true, force: true });
  }
});

test("a denied write records an approval_denied blocker", async () => {
  const result = await runChatHarnessSelector({
    workspace: ROOT, message: "Write note.txt with the requested summary", baseUrl: "http://127.0.0.1:1/v1", model: "fixture",
    deadlineAt: Date.now() + 600_000, signal: new AbortController().signal,
    files: files({}),
    fetch: (async () => Response.json({ choices: [{ message: { content: '{"choice":"worker"}' } }] })) as typeof fetch,
    runMaker: async () => ({
      narrative: "The write was denied by the approval boundary.",
      write_block: { code: "approval_rejected", path: "note.txt", reason: "user denied the write" },
    }),
    sensors: async () => ({ counter_vector: {}, sensors: [] }),
  });

  expect(result.ledger?.blockers).toEqual([
    { kind: "approval_denied", detail: "user denied the write note.txt", boundary: "s1·a1·r1" },
  ]);
});

test("truncated generations and invalid actions are recorded as failed attempts", async () => {
  let requestCount = 0;
  const responses = [
    { choices: [{ finish_reason: "length", message: { content: '{"action":' } }] },
    { choices: [{ finish_reason: "stop", message: { content: "not a maker action" } }] },
    { choices: [{ finish_reason: "stop", message: { content: JSON.stringify({ action: "finish", summary: "Draft a small implementation plan." }) } }] },
  ];
  const result = await runChatHarnessSelector({
    workspace: ROOT, message: "Make a plan for the requested update", baseUrl: "http://127.0.0.1:1/v1", model: "fixture",
    deadlineAt: Date.now() + 600_000, signal: new AbortController().signal,
    files: files({}),
    fetch: (async () => Response.json({ choices: [{ message: { content: '{"choice":"planner"}' } }] })) as typeof fetch,
    runMaker: async (maker) => runInklingMaker({
      prompt: maker.briefValues?.task ?? "Plan the update",
      backend: { base_url: "http://127.0.0.1:1/v1", model: "fixture" },
      round: maker.round, signal: maker.signal, tools: [], recordEvent: () => {}, onActivity: maker.onActivity,
      request: async () => Response.json(responses[Math.min(requestCount++, responses.length - 1)]),
    }),
    sensors: async () => ({ counter_vector: {}, sensors: [] }),
  });

  expect(requestCount).toBeGreaterThanOrEqual(3);
  expect(result.ledger?.failedAttempts).toContainEqual(expect.objectContaining({
    tool: "maker", path: null, reason: "generation cut off", tokens: 3072, count: 1,
  }));
  expect(result.ledger?.failedAttempts).toContainEqual(expect.objectContaining({
    tool: "maker", path: null, reason: "invalid action", count: 1,
  }));
});

test.each(["redundant reads", "cut-offs with a confirmed write"])(
  "the selector forwards ledger callbacks through the execution boundary for %s",
  async (scenario) => {
    const workspace = await mkdtemp(path.join(import.meta.dir, ".selector-recovery-"));
    const store = new HarnessStore({ dbPath: ":memory:" });
    const config = defaultConfig(workspace);
    config.tools.enabled = true;
    const readCss = { action: "tool_call", tool: "read_file", arguments: { path: "style.css" } };
    const write = (content: string) => ({ action: "tool_call", tool: "write_file", arguments: { path: "engine.txt", content } });
    const readBack = { action: "tool_call", tool: "read_file", arguments: { path: "engine.txt" } };
    const finish = { action: "finish", summary: "Done D1: Wrote and read back engine.txt." };
    const steps = scenario === "redundant reads"
      ? [readCss, readCss, readCss, readCss, write("ready"), readBack, finish]
      : [write("first slice"), "length", write("ready"), "length", readBack, finish];
    const requests: Array<Array<{ role: string; content: string }>> = [];
    const unexpected = () => { throw new Error("Unexpected model call"); };
    const execution = createHarnessExecution({
      store, agents: [], getConfig: () => config, runMakerTurn: unexpected, callModel: unexpected,
      makerDelegate: { config: unexpected, isAvailable: unexpected },
      requestMaker: async (_url, init) => {
        if (init.method === "GET") return Response.json({ n_ctx: 32_768 });
        requests.push(JSON.parse(String(init.body)).messages);
        const step = steps.shift();
        if (!step) return new Response("Script exhausted", { status: 500 });
        return Response.json({ choices: [step === "length"
          ? { finish_reason: "length", message: { content: '{"action":"tool_call","tool":"write_file","arguments":' } }
          : { finish_reason: "stop", message: { content: JSON.stringify(step) } }] });
      },
    });
    try {
      await writeFile(path.join(workspace, "style.css"), "body { color: red; }\n");
      const result = await runChatHarnessSelector({
        workspace, message: "Write engine.txt with the result.",
        baseUrl: "http://127.0.0.1:1/v1", model: "fixture", deadlineAt: Date.now() + 120_000,
        signal: new AbortController().signal, runMaker: execution.runMaker, sensors: execution.sensors,
        requestApproval: async () => true,
        fetch: (async () => Response.json({ choices: [{ message: { content: '{"choice":"worker"}' } }] })) as typeof fetch,
      });
      if (scenario === "redundant reads") {
        const redirect = "You have already seen this. Still missing: Deliver and verify engine.txt. Make the change now, or finish with the exact blocker.";
        expect(requests[2]?.some(({ content }) => content.includes(redirect))).toBe(false);
        const resultMessage = requests[3]?.at(-1);
        expect(resultMessage?.role).toBe("user");
        expect(resultMessage?.content).toContain(redirect);
        expect(resultMessage?.content).toContain('{"tool_result":"read_file"');
        expect(requests[3]?.at(-2)?.role).toBe("assistant");
        expect(requests[4]?.filter(({ content }) => content.includes(redirect))).toHaveLength(1);
      } else {
        expect(requests[2]?.at(-1)?.content).toContain(`Last confirmed effect: engine.txt + ${fingerprintBytes("first slice", "engine.txt").sha256!.slice(0, 8)}.`);
        expect(result.code).not.toBe("generation_cut_off");
      }
      expect(steps).toHaveLength(0);
      expect(result.subtype).toBe("success");
      expect(await readFile(path.join(workspace, "engine.txt"), "utf8")).toBe("ready");
    } finally {
      await rm(workspace, { recursive: true, force: true });
    }
  },
);

test("a slow approval that crosses the snapshot deadline still delivers the edit", async () => {
  let clock = 0;
  let deadline = 120_000;
  let pausedAt: number | undefined;
  let choices = 0;
  const result = await runChatHarnessSelector({
    workspace: ROOT, message: "Fix stock.py", baseUrl: "http://127.0.0.1:1/v1", model: "fixture",
    deadlineAt: deadline, now: () => clock,
    liveDeadlineAt: () => pausedAt === undefined ? deadline : deadline + (clock - pausedAt),
    signal: new AbortController().signal,
    files: files({ "pyproject.toml": "", "stock.py": "" }),
    fetch: (async () => {
      if (++choices > 1) throw new Error("Completed work should not need another choice");
      return Response.json({ choices: [{ message: { content: '{"choice":"worker"}' } }] });
    }) as typeof fetch,
    runMaker: async () => {
      pausedAt = clock;
      clock = 200_000;
      deadline += clock - pausedAt;
      pausedAt = undefined;
      return { narrative: "Done: receive accumulates\nDone: low includes the threshold", written_paths: ["stock.py"] };
    },
    sensors: async () => ({ sensors: [passed("python_unittest", "Ran 3 tests in 0.01s\n\nOK")], counter_vector: { python_unittest: 0 } }),
  });
  expect(choices).toBe(1);
  expect(result.subtype).toBe("success");
  expect(result.text).toContain("receive accumulates");
});

test("a green batch completes when the deliverable is prose rather than a Done line", async () => {
  let choices = 0;
  const prose = "Both defects fixed in stock.py. Done D1: receive() now accumulates. Done D2: low() includes the threshold.";
  const result = await runChatHarnessSelector({
    workspace: ROOT, message: "Fix stock.py", baseUrl: "http://127.0.0.1:1/v1", model: "fixture",
    deadlineAt: Date.now() + 600_000, signal: new AbortController().signal,
    files: files({ "pyproject.toml": "", "stock.py": "" }),
    fetch: (async () => {
      if (++choices > 1) throw new Error("A full pass should not ask for another role");
      return Response.json({ choices: [{ message: { content: '{"choice":"worker"}' } }] });
    }) as typeof fetch,
    runMaker: async () => ({ narrative: prose, written_paths: ["stock.py"] }),
    sensors: async () => ({ sensors: [passed("python_unittest", "Ran 3 tests in 0.01s\n\nOK")], counter_vector: { python_unittest: 0 } }),
  });
  expect(choices).toBe(1);
  expect(result.subtype).toBe("success");
  expect(result.text).toContain("receive() now accumulates");
  expect(applyReport([], prose).map((item) => item.id)).toEqual(["D1", "D2"]);
});

test("a later report cannot erase an unresolved deliverable", () => {
  const first = applyReport([], "Done: wrote the note\nOpen: confirm vendor names");
  const later = applyReport(first, "Done: read the note back");
  expect(later.some((item) => item.status === "open" && item.text === "confirm vendor names")).toBe(true);
});

test("quickFixes report parsing does not record an 'Open D6: none' line as open work", () => {
  const report = "Open D6: none — no requested behavior remains unimplemented";
  expect(applyReport([], report)).toEqual([
    { id: "D6", text: "none — no requested behavior remains unimplemented", status: "open" },
  ]);
  expect(applyReport([], report, { quickFixes: true })).toEqual([]);
});

test("quickFixes report parsing keys a bold bulleted item by its id", () => {
  expect(applyReport([], "- **Open D5 (critical):** fix the parser", { quickFixes: true })).toEqual([
    { id: "D5", text: "fix the parser", status: "open" },
  ]);
});

test("quickFixes report parsing closes an existing deliverable on 'n/a'", () => {
  const current = [{ id: "D2", text: "still open", status: "open" as const }];
  expect(applyReport(current, "Open D2: n/a", { quickFixes: true })).toEqual([
    { id: "D2", text: "still open", status: "done" },
  ]);
});

test("quickFixes report parsing keys an id-less item by its first 80 characters", () => {
  const body = "wire up the CLI flag parsing for -o and --version";
  expect(applyReport([], `Open: ${body}`, { quickFixes: true })).toEqual([
    { id: body.toLowerCase(), text: body, status: "open" },
  ]);
  const long = "x".repeat(100);
  expect(applyReport([], `Open: ${long}`, { quickFixes: true })[0]?.id).toBe("x".repeat(80));
  expect(applyReport([], `Open: ${long}`)[0]?.id).toBe(long.toLowerCase());
});

test("quickFixes report parsing keeps emphasis that belongs to the report body", () => {
  expect(applyReport([], "Open D2: __init__ is missing", { quickFixes: true })).toEqual([
    { id: "D2", text: "__init__ is missing", status: "open" },
  ]);
  expect(applyReport([], "Open: **kwargs handling absent", { quickFixes: true })).toEqual([
    { id: "**kwargs handling absent", text: "**kwargs handling absent", status: "open" },
  ]);
  expect(applyReport([], "Done: _helper wired", { quickFixes: true })).toEqual([
    { id: "_helper wired", text: "_helper wired", status: "done" },
  ]);
});

test("quickFixes report parsing strips only emphasis opened before the keyword", () => {
  expect(applyReport([], "__Done D3:__ shipped it", { quickFixes: true })).toEqual([
    { id: "D3", text: "shipped it", status: "done" },
  ]);
  expect(applyReport([], "**Open D5**: text", { quickFixes: true })).toEqual([
    { id: "D5", text: "text", status: "open" },
  ]);
  expect(applyReport([], "- **Open D5 (critical):** fix the parser", { quickFixes: true })).toEqual([
    { id: "D5", text: "fix the parser", status: "open" },
  ]);
});

test("quickFixes report parsing accepts bullet and numbered report lines", () => {
  expect(applyReport([], "• Done D4: shipped it", { quickFixes: true })).toEqual([
    { id: "D4", text: "shipped it", status: "done" },
  ]);
  expect(applyReport([], "1. Open D7: remaining work", { quickFixes: true })).toEqual([
    { id: "D7", text: "remaining work", status: "open" },
  ]);
});

test("an empty length-limited role reply reaches the correction path", async () => {
  const raw = await requestHarnessChoice({
    url: "http://127.0.0.1:1/v1/chat/completions", model: "fixture", system: "pick", snapshot: "state", allowed: ["worker"],
    signal: new AbortController().signal,
    fetch: (async () => Response.json({ choices: [{ finish_reason: "length", message: { content: "" } }] })) as typeof fetch,
  });
  expect(parseChoice(raw, ["worker"])).toBeUndefined();
});

test.each(["current", "stale", "missing"] as const)("artifact completion with %s read-back evidence", async (readBack) => {
  const workspace = await mkdtemp(path.join(tmpdir(), "jarvis-selector-"));
  const note = "printer ribbon — Inkline\ngloves large — MediWear\n";
  const config = defaultConfig(workspace);
  config.tools.enabled = true;
  let choices = 0;
  let checks = 0;
  try {
    await writeFile(path.join(workspace, "stock.py"), "# unrelated Python workspace marker\n");
    await writeFile(path.join(workspace, "note.txt"), "leave intact\n");
    const result = await runChatHarnessSelector({
      workspace, message: "Write `reorder.txt` for items at 5 or under.", baseUrl: "http://127.0.0.1:1/v1", model: "fixture",
      deadlineAt: Date.now() + 600_000, signal: new AbortController().signal,
      requestApproval: async () => true,
      fetch: (async () => {
        const choice = ["worker", "verify", "request_complete", "request_complete"][choices++];
        if (!choice) throw new Error("unexpected choice");
        return Response.json({ choices: [{ message: { content: JSON.stringify({ choice }) } }] });
      }) as typeof fetch,
      runMaker: async ({ signal, read_only, onFileEvidence, chat_authority, requestApproval }) => {
        const tools = createHarnessMakerTools({ config, projectRoot: workspace, signal, read_only, onFileEvidence, chat_authority, requestApproval,
          runSensors: async () => { throw new Error("not applicable"); } });
        if (!read_only) {
          const write = tools.find(({ definition }) => definition.name === "write_file")!;
          expect((await write.execute({ path: "reorder.txt", content: note })).ok).toBe(true);
          return { narrative: "Wrote reorder.txt with both eligible items and vendors.", written_paths: ["reorder.txt"] };
        }
        if (readBack !== "missing") {
          const read = tools.find(({ definition }) => definition.name === "read_file")!;
          expect((await read.execute({ path: "reorder.txt" })).ok).toBe(true);
          if (readBack === "stale") await writeFile(path.join(workspace, "reorder.txt"), "changed externally\n");
        }
        return { narrative: "Done: checked both requested lines against stock" };
      },
      sensors: async () => { checks += 1; return failedUnit(); },
    });
    expect(checks).toBe(0);
    expect(await readFile(path.join(workspace, "note.txt"), "utf8")).toBe("leave intact\n");
    if (readBack === "current") {
      expect(choices).toBe(2);
      expect(result.subtype).toBe("success");
      expect(result.text).toContain("Verified read-back: reorder.txt");
      expect(await readFile(path.join(workspace, "reorder.txt"), "utf8")).toBe(note);
    } else {
      expect(result.subtype).toBe("partial");
    }
  } finally {
    await rm(workspace, { recursive: true, force: true });
  }
});

test("unittest parser requires a real run", () => {
  expect(parsePythonUnittest("Ran 2 tests in 0.01s\n\nOK\n", "", 0)).toEqual({ ok: true, counter: 0 });
  expect(parsePythonUnittest("FAILED (failures=1)\n", "", 1).ok).toBe(true);
  if (parsePythonUnittest("FAILED (failures=1)\n", "", 1).ok) {
    expect(parsePythonUnittest("FAILED (failures=1)\n", "", 1)).toEqual({ ok: true, counter: 1 });
  }
  expect(parsePythonUnittest("Ran 0 tests in 0.00s\n\nOK\n", "", 0).ok).toBe(false);
  expect(parsePythonUnittest("Ran 2 tests in 0.01s\n\nOK (skipped=2)\n", "", 0).ok).toBe(false);
  expect(parsePythonUnittest("Ran 2 tests in 0.01s\n\nOK\n", "", 1).ok).toBe(false);
  expect(parsePythonUnittest("", "command timed out", 0).ok).toBe(false);
  const command = getHarnessCommand("python_unittest");
  expect(command?.fixed_args).toContain("unittest");
  expect(command?.fixed_args).toContain("discover");
  expect(command?.executable).toBe(process.platform === "win32" ? "python" : "python3");
});

test("a failing unittest refuses completion and a later full pass accepts it", () => {
  const open = applyReport([], "Done D1: receive accumulates\nOpen D2: low stock still uses the wrong comparison");
  expect(decideCompletion({
    deliverables: open, readOnly: false, planning: false, wrote: true, gaps: [],
    fullPass: false, failedSensor: "python_unittest",
  }).ok).toBe(false);
  const done = applyReport(open, "Done D2: low stock uses <=");
  const certified = batchCertifies({
    counter_vector: { python_unittest: 0 },
    sensors: [passed("python_unittest")],
  }, ["python_unittest"]);
  expect(certified.fullPass).toBe(true);
  expect(decideCompletion({
    deliverables: done, readOnly: false, planning: false, wrote: true, gaps: [],
    fullPass: true,
  }).ok).toBe(true);
});

test("a zero-test or focused result cannot certify", () => {
  expect(sensorPassed(passed("bun_test", " 0 pass\n 0 fail"))).toBe(false);
  expect(batchCertifies(failedUnit(), ["python_unittest"]).fullPass).toBe(false);
  expect(decideCompletion({
    deliverables: applyReport([], "Done: the plan"), readOnly: true, planning: true, wrote: false, gaps: [],
    fullPass: false,
  }).ok).toBe(true);
  expect(decideCompletion({
    deliverables: applyReport([], "Done: edited loader"), readOnly: false, planning: false, wrote: true, gaps: [],
    fullPass: false, failedSensor: "focused check",
  }).ok).toBe(false);
});

test("the selector keeps a large transcript out of the next choice", async () => {
  const secret = `SECRET-TRANSCRIPT ${"x".repeat(8000)}`;
  const prompts: string[] = [];
  const result = await runSelectorLoop({
    request: "fix the tests in stock.py",
    readOnly: false,
    planning: false,
    gaps: ["untested package"],
    requiredIds: ["python_unittest"],
    deadlineAt: Date.now() + 60_000 * 10,
    signal: new AbortController().signal,
    choose: async (snapshot, allowed) => {
      prompts.push(snapshot);
      if (prompts.length === 1) return JSON.stringify({ choice: "worker" });
      expect(allowed).toContain("request_complete");
      return JSON.stringify({ choice: "request_complete" });
    },
    runAttachment: async (harnessId): Promise<AttachmentEvidence> => ({
      harnessId, run_id: "r", stop_reason: "passed", rounds: 1,
      narrative: `Done: receive accumulates\nOpen: verify the threshold\n${secret}`,
      written_paths: ["stock.py"],
      suggestion: { id: "verify", why: "check the threshold" },
      sensors: { counter_vector: { python_unittest: 0 }, sensors: [passed("python_unittest")] },
    }),
  });
  expect(result.code).toBe("completion_refused");
  expect(prompts[1]).not.toContain("SECRET-TRANSCRIPT");
  expect(prompts[1]).toContain("receive accumulates");
  expect(prompts[1]).toContain("Coverage gap: untested package");
  expect(prompts[1]).toContain("Suggested next (yours): verify — check the threshold");
  expect(prompts[1]).toContain("Refused completion: Still open: verify the threshold.");
});

test("the first answer choice starts no harness and two bad choices recover to worker", async () => {
  let attachments = 0;
  const direct = await runSelectorLoop({
    request: "fix the tests", readOnly: false, planning: false, gaps: [], requiredIds: [],
    allowAnswer: true,
    deadlineAt: Date.now() + 60_000 * 10, signal: new AbortController().signal,
    choose: async () => JSON.stringify({ choice: "answer" }),
    runAttachment: async () => { attachments += 1; throw new Error("no harness"); },
  });
  expect(direct.kind).toBe("direct");
  expect(attachments).toBe(0);

  let calls = 0;
  const roles: string[] = [];
  const invalid = await runSelectorLoop({
    request: "fix the tests", readOnly: false, planning: false, gaps: [], requiredIds: ["tests"],
    deadlineAt: Date.now() + 60_000 * 10, signal: new AbortController().signal,
    choose: async () => { calls += 1; return "not json"; },
    runAttachment: async (harnessId): Promise<AttachmentEvidence> => {
      roles.push(harnessId);
      return {
        harnessId, run_id: "r", stop_reason: "passed", rounds: 1,
        narrative: "Done D1: repaired the requested behavior.", written_paths: ["src/app.ts"],
        sensors: { counter_vector: { tests: 0 }, sensors: [passed("tests")] },
      };
    },
  });
  expect(calls).toBe(2);
  expect(roles).toEqual(["worker"]);
  expect(invalid.subtype).toBe("success");
  expect(parseChoice('{"choice":"worker","extra":1}', ["worker"])).toBeUndefined();
});

test("answer is excluded when the work session has not authorized a direct route", async () => {
  const allowed: string[][] = [];
  let choices = 0;
  const result = await runSelectorLoop({
    request: "Fix the tests", readOnly: false, planning: false, gaps: [], requiredIds: [],
    allowAnswer: false,
    deadlineAt: Date.now() + 60_000,
    signal: new AbortController().signal,
    choose: async (_snapshot, values) => {
      allowed.push([...values]);
      if (choices++ === 0) return JSON.stringify({ choice: "answer" });
      throw new Error("stop after checking the correction choices");
    },
    runAttachment: async () => { throw new Error("an unauthorized direct choice must not reach a harness"); },
  });
  expect(result.kind).toBe("done");
  expect(allowed.length).toBeGreaterThan(0);
  expect(allowed.every((choicesInLoop) => !choicesInLoop.includes("answer"))).toBe(true);
});

test("an audit recovers invalid selector replies with a read-only role", async () => {
  let calls = 0;
  const roles: string[] = [];
  const result = await runSelectorLoop({
    request: "Audit stock.ts. Do not edit it.", readOnly: true, audit: true, planning: false,
    gaps: [], requiredIds: [], deadlineAt: Date.now() + 600_000,
    signal: new AbortController().signal,
    choose: async () => { calls += 1; return "not json"; },
    runAttachment: async (harnessId): Promise<AttachmentEvidence> => {
      roles.push(harnessId);
      return {
        harnessId, run_id: "r", stop_reason: "harness_stop", rounds: 1,
        narrative: "Defect: stock.ts drops the last item. Later change: preserve the final row.",
        reads: ["stock.ts"],
      };
    },
  });
  expect(calls).toBe(2);
  expect(roles).toEqual(["planner"]);
  expect(result.subtype).toBe("success");
});

test("an unfinished worker gets one bounded implementation retry with its prior report", async () => {
  let choices = 0;
  const briefs: string[] = [];
  const result = await runSelectorLoop({
    request: "Create an interactive dashboard.", readOnly: false, planning: false, gaps: [], requiredIds: [],
    artifact: { path: "index.html", verified: async () => true },
    deadlineAt: Date.now() + 600_000, signal: new AbortController().signal,
    choose: async () => { choices += 1; return JSON.stringify({ choice: "worker" }); },
    runAttachment: async (harnessId, brief): Promise<AttachmentEvidence> => {
      briefs.push(brief);
      if (briefs.length === 1) {
        return {
          harnessId, run_id: "r1", stop_reason: "harness_stop", rounds: 1,
          narrative: "The project was inspected; the requested interface has not been implemented.",
        };
      }
      return {
        harnessId, run_id: "r2", stop_reason: "harness_stop", rounds: 1,
        narrative: "Done D1: created the requested interface.", written_paths: ["index.html"],
      };
    },
  });
  expect(choices).toBe(1);
  expect(briefs).toHaveLength(2);
  expect(briefs[0]).toContain("Do not conduct a broad inventory");
  expect(briefs[0]).toContain("smallest runnable or directly usable end-to-end slice");
  expect(briefs[1]).toContain("The project was inspected; the requested interface has not been implemented.");
  expect(briefs[1]).toContain("Do not return another survey, plan, or probe");
  expect(result.subtype).toBe("success");
  expect(result.text).toContain("Verified read-back: index.html.");
});

test("a role choice turns thinking off and does not send a reasoning effort", async () => {
  const bodies: Array<Record<string, unknown>> = [];
  const fetchImpl = (async (_url: string, init?: RequestInit) => {
    const body = JSON.parse(String(init?.body)) as Record<string, unknown>;
    bodies.push(body);
    const kwargs = body.chat_template_kwargs as { enable_thinking?: boolean } | undefined;
    if (kwargs?.enable_thinking === false && ("reasoning_effort" in body || "reasoning_budget_tokens" in body || "reasoning_effort" in (kwargs ?? {}))) {
      return new Response("Conflicting thinking settings", { status: 500 });
    }
    return Response.json({ choices: [{ message: { content: '{"choice":"worker"}' } }] });
  }) as typeof fetch;
  const content = await requestHarnessChoice({
    url: "http://127.0.0.1:8080/v1/chat/completions",
    model: "qwen", system: "pick", snapshot: "state", allowed: ["worker"],
    signal: new AbortController().signal, fetch: fetchImpl,
  });
  expect(bodies).toHaveLength(1);
  expect(content).toContain("worker");
  expect(bodies[0]?.chat_template_kwargs).toEqual({ enable_thinking: false });
  expect(JSON.stringify(bodies[0])).not.toContain("reasoning_effort");
});

test("the selector prompt sends new artifact work directly to the worker", async () => {
  let system = "";
  const fetchImpl = (async (_url: string, init?: RequestInit) => {
    const body = JSON.parse(String(init?.body)) as { messages: Array<{ role: string; content: string }> };
    system = body.messages.find((message) => message.role === "system")?.content ?? "";
    return Response.json({ choices: [{ message: { content: '{"choice":"worker"}' } }] });
  }) as typeof fetch;
  await requestHarnessChoice({
    url: "http://127.0.0.1:8080/v1/chat/completions", model: "qwen", system: SELECTOR_SYSTEM,
    snapshot: "Request: create a useful app", allowed: ["planner", "worker", "verify"],
    signal: new AbortController().signal, fetch: fetchImpl,
  });
  expect(system).toContain("For a new user-facing artifact, choose worker directly");
  expect(system).toContain("verify only after a deliverable exists");
});

test("a template error is reported once and is not retried", async () => {
  let calls = 0;
  const fetchImpl = (async () => {
    calls += 1;
    return new Response("Conflicting thinking settings: enable_thinking=false with reasoning_effort=low", { status: 500 });
  }) as typeof fetch;
  await expect(requestHarnessChoice({
    url: "http://127.0.0.1:8080/v1/chat/completions",
    model: "qwen", system: "pick", snapshot: "state", allowed: ["worker"],
    signal: new AbortController().signal, fetch: fetchImpl,
  })).rejects.toThrow(/HTTP 500: Conflicting thinking settings/);
  expect(calls).toBe(1);
});

test("python, rust, and typescript plans name the catalog checks", () => {
  const python = buildCheckPlan(ROOT, "fix stock.py", files({ "pyproject.toml": "", "stock.py": "" }), false);
  expect(python.requiredIds).toContain("python_unittest");
  const rust = buildCheckPlan(ROOT, "fix the build", files({ "Cargo.toml": "" }), false);
  expect(rust.requiredIds).toEqual(["cargo_fmt_check", "cargo_check", "cargo_test"]);
  const ts = buildCheckPlan(ROOT, "fix the tests", files({
    "package.json": JSON.stringify({ scripts: { typecheck: "tsc", test: "vitest" }, devDependencies: { vitest: "1.0.0" } }),
  }), false);
  expect(ts.requiredIds).toContain("bun_typecheck");
  expect(ts.requiredIds).toContain("vitest_run");
  const scriptOnly = buildCheckPlan(ROOT, "fix the tests", files({
    "package.json": JSON.stringify({ scripts: { typecheck: "tsc", test: "vitest" } }),
  }), false);
  expect(scriptOnly.requiredIds).not.toContain("vitest_run");
  expect(scriptOnly.requiredIds).not.toContain("bun_test");
});

test("a selector attachment holds the planner switch and skips the command batch", async () => {
  let sensorCalls = 0;
  const store = new HarnessStore({ dbPath: ":memory:" });
  const input: EngineInput = {
    manifest: {
      schema_version: 1, id: "chat-selector", project_root: ROOT, project_kind: "python",
      purpose: "bug_fix", template_family: "generic_audit",
      guides: { rules: [], brief_template: "{{task}}", skills: [], references: [], banned_defaults: [] },
      maker_agent_id: "maker", checker: { enabled: false, agent_id: "checker", rubric: "sensors" },
      sensors: [{ id: "python_unittest", kind: "command", command_id: "python_unittest", args: [], timeout_ms: 1000,
        zero_threshold: 0, failure_message: "unittest must pass", required: true }],
      loop: { max_rounds: 5, abort_on_no_progress: false },
      approval: { required_for_new_commands: false },
    },
    store,
    admission: { acquire: async () => ({ release() {} }) },
    sensors: async () => { sensorCalls += 1; return failedUnit(); },
    runMaker: async () => ({ narrative: "Done: look at stock.py" }),
    runChecker: async () => { throw new Error("checker must not run"); },
    initial: { id: "planner" },
    singleAttachment: true,
    onControl: () => {},
    briefValues: { task: "fix the tests" },
  };
  const result = await runEngine(input);
  expect(sensorCalls).toBe(0);
  expect(result.stop_reason).toBe("harness_stop");
  expect(result.rounds).toBe(1);
  expect(result.suggestion?.id).toBe("worker");
  expect(result.skipped_sensors).toBe(true);
  const run = store.getRun(result.run_id);
  expect(run?.events.some((event) => event.event_type === "switch")).toBe(false);
});

test("a green pricing suite does not close a missing README", async () => {
  let choices = 0;
  const result = await runSelectorLoop({
    request: "Update the pricing module, the CLI, and the README.",
    readOnly: false, planning: false, gaps: [], requiredIds: ["python_unittest"],
    contract: deriveContract({
      request: "Update the pricing module, the CLI, and the README.",
      audit: false, readOnly: false, requiredVerifierIds: ["python_unittest"],
    }),
    deadlineAt: Date.now() + 600_000, signal: new AbortController().signal,
    choose: async () => {
      choices += 1;
      return JSON.stringify({ choice: choices === 1 ? "worker" : "request_complete" });
    },
    runAttachment: async (): Promise<AttachmentEvidence> => ({
      harnessId: "worker", run_id: "r", stop_reason: "passed", rounds: 1,
      narrative: "Done: pricing rounds half up",
      written_paths: ["pricing.py", "cli.py"],
      sensors: { sensors: [passed("python_unittest")], counter_vector: { python_unittest: 0 } },
    }),
  });
  expect(result.subtype).toBe("partial");
  expect(result.text.toLowerCase()).toContain("readme");
  expect(choices).toBe(3);
});

test("quickFixes: a successful report names a requirement no check can observe", async () => {
  const request = "Build a tally CLI with bun_test";
  const contract = deriveContract({ request, audit: false, readOnly: false, requiredVerifierIds: ["bun_test"] });
  expect(contract.requirements.map((requirement) => requirement.id)).toEqual(["R-bun_test", "R-cli"]);
  const note = "R-cli: no check can observe this; not verified";
  const run = (quickFixes?: boolean) => {
    let choices = 0;
    return runSelectorLoop({
      request, readOnly: false, planning: false, gaps: [], requiredIds: ["bun_test"],
      contract, ...(quickFixes === true ? { quickFixes: true } : {}),
      deadlineAt: Date.now() + 600_000, signal: new AbortController().signal,
      choose: async () => {
        choices += 1;
        return JSON.stringify({ choice: choices === 1 ? "worker" : "request_complete" });
      },
      runAttachment: async (): Promise<AttachmentEvidence> => ({
        harnessId: "worker", run_id: "r", stop_reason: "passed", rounds: 1,
        narrative: "Done D1: implemented the tally CLI",
        written_paths: ["cli.ts"],
        sensors: { counter_vector: { bun_test: 0 }, sensors: [passed("bun_test")] },
      }),
    });
  };

  const fixed = await run(true);
  expect(fixed.subtype).toBe("success");
  expect(fixed.text).toContain(note);

  const plain = await run();
  expect(plain.subtype).toBe("partial");
  expect(plain.text).not.toContain(note);
});

test("the finalization window checks settled work instead of starting another harness", async () => {
  let clock = 0;
  let started = 0;
  const result = await runSelectorLoop({
    request: "fix stock.py", readOnly: false, planning: false, gaps: [], requiredIds: [],
    deadlineAt: 120_000, now: () => clock, finalizationReserveMs: 30_000,
    signal: new AbortController().signal,
    choose: async () => JSON.stringify({ choice: "worker" }),
    runAttachment: async (): Promise<AttachmentEvidence> => {
      started += 1;
      clock = 100_000;
      return {
        harnessId: "worker", run_id: "r", stop_reason: "harness_stop", rounds: 1,
        narrative: "receive overwrites the quantity",
      };
    },
  });
  expect(started).toBe(1);
  expect(result.code).toBe("finalization");
  expect(result.text).toContain("receive overwrites the quantity");
});

test("a combined read is used once and a write proposal falls back", async () => {
  expect(parseFusedChoice('{"choice":"planner","read":{"path":"stock.py"}}', ["planner"])).toEqual({
    choice: "planner", readPath: "stock.py",
  });
  expect(parseFusedChoice('{"choice":"worker","tool":"write_file"}', ["worker"])).toBeUndefined();
  let reads = 0;
  let attachments = 0;
  let choices = 0;
  const result = await runSelectorLoop({
    request: "Audit stock.py. Do not edit it.",
    readOnly: true, audit: true, planning: false, gaps: [], requiredIds: [],
    fusedFirstAction: true,
    readFile: async (filePath) => { reads += 1; return `contents of ${filePath}`; },
    deadlineAt: Date.now() + 600_000, signal: new AbortController().signal,
    choose: async () => {
      choices += 1;
      if (choices === 1) return JSON.stringify({ choice: "worker", tool: "write_file" });
      return JSON.stringify({ choice: "planner", read: { path: "stock.py" } });
    },
    runAttachment: async (_id, brief): Promise<AttachmentEvidence> => {
      attachments += 1;
      expect(brief).toContain("contents of stock.py");
      return {
        harnessId: "planner", run_id: "r", stop_reason: "harness_stop", rounds: 1,
        narrative: "Defect: receive overwrites the stored quantity.",
        reads: ["stock.py"],
      };
    },
  });
  expect(reads).toBe(1);
  expect(attachments).toBe(1);
  expect(result.subtype).toBe("success");
});
