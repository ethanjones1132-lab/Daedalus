import { Database } from "bun:sqlite";
import { expect, test } from "bun:test";
import { mkdirSync, mkdtempSync, readFileSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { defaultConfig } from "../config";
import { contentSha256 } from "../orchestration/content-fingerprint";
import { runChatHarnessSelector } from "./chat-selector";
import { createHarnessMakerTools } from "./maker-tools";
import * as selectorHandoff from "./selector-handoff";
import {
  ledgerFromHandoffV1,
  loadLedger,
  projectWorkHandoff,
  readWorkHandoff,
  recordWorkHandoff,
  recoverLegacyWorkspace,
  resumeWorkWrite,
  saveLedger,
} from "./selector-checkpoints";
import { createLedger, recordWrite, renderStateCard } from "./work-ledger";

const OBJECTIVE = "Hey bud, I want you to try and build me a remake of tetris that is fully comprehensive and plays in the browser. Be sure to include everything needed for the game to run completely, style it out with colors, contrast, and animated effects from CSS, then deliver it please";

test("selector-handoff exports only renderSensorEvidence", () => {
  expect(Object.keys(selectorHandoff)).toEqual(["renderSensorEvidence"]);
});

function dbPath(): string {
  return join(mkdtempSync(join(tmpdir(), "jarvis-handoff-")), "state.db");
}

test("interruption after each write, restart, stop, and retry keep one work identity", () => {
  const path = dbPath();
  const base = {
    workId: "work-tetris",
    sessionId: "795c2271-4558-4fb6-a24e-b0cf6a52df57",
    objective: OBJECTIVE,
    workspace: "C:/work/home-base",
    model: "Qwen4-35B-A3B-UD-IQ3_XXS.gguf",
    startedAt: "2026-12-06T17:46:57.000Z",
  };
  recordWorkHandoff({
    ...base,
    dbPath: path,
    endedAt: "2026-12-06T17:55:04.000Z",
    stopReason: "aborted",
    toolCount: 2,
    tokenUsage: "unavailable",
    completed: [],
    observed: [{ path: "tetris-remake/index.html", sha256: "html-1" }],
    lastCheck: null,
    nextAction: "Write tetris-remake/style.css",
  });
  recordWorkHandoff({
    ...base,
    dbPath: path,
    endedAt: "2026-12-06T17:57:34.000Z",
    stopReason: "aborted",
    toolCount: 3,
    tokenUsage: "unavailable",
    completed: [],
    observed: [
      { path: "tetris-remake/index.html", sha256: "html-1" },
      { path: "tetris-remake/style.css", sha256: "css-1" },
    ],
    lastCheck: null,
    nextAction: "Write the missing game engine and verify the browser behavior",
  });
  const reopened = new Database(path);
  reopened.close();
  const restored = readWorkHandoff("work-tetris", path);
  expect(restored?.observed.map((file) => file.path)).toEqual([
    "tetris-remake/index.html",
    "tetris-remake/style.css",
  ]);
  expect(restored?.tokenUsage).toBe("unavailable");
  expect(restored?.nextAction).toContain("game engine");

  recordWorkHandoff({
    ...base,
    dbPath: path,
    endedAt: "2026-12-06T18:19:54.000Z",
    stopReason: "cancelled",
    toolCount: 11,
    tokenUsage: { prompt: 1200, completion: 400 },
    completed: [],
    observed: restored!.observed,
    lastCheck: null,
    nextAction: restored!.nextAction,
  });
  expect(readWorkHandoff("work-tetris", path)?.stopReason).toBe("cancelled");

  expect(resumeWorkWrite({
    workId: "work-tetris",
    path: "tetris-remake/index.html",
    sha256: "html-1",
    dbPath: path,
  })).toEqual({ apply: false, reason: "already_applied" });
  expect(resumeWorkWrite({
    workId: "work-tetris",
    path: "tetris-remake/style.css",
    sha256: "css-edited",
    dbPath: path,
  })).toEqual({ apply: false, reason: "invalidated" });
  expect(readWorkHandoff("work-tetris", path)?.observed.map((file) => file.path)).toEqual([
    "tetris-remake/index.html",
  ]);
  expect(resumeWorkWrite({
    workId: "work-other",
    path: "tetris-remake/index.html",
    sha256: "html-1",
    dbPath: path,
  })).toEqual({ apply: false, reason: "different_work" });
  expect(readWorkHandoff("work-tetris", path)?.workId).toBe("work-tetris");
});

test("the incident handoff agrees across the journal, native history, and rendered session", () => {
  const path = dbPath();
  recordWorkHandoff({
    workId: "work-tetris",
    sessionId: "795c2271-4558-4fb6-a24e-b0cf6a52df57",
    objective: OBJECTIVE,
    workspace: "C:/work/home-base",
    model: "Qwen4-35B-A3B-UD-IQ3_XXS.gguf",
    startedAt: "2026-12-06T17:53:47.000Z",
    endedAt: "2026-12-06T18:02:25.000Z",
    dbPath: path,
    stopReason: "aborted",
    toolCount: 4,
    tokenUsage: "unavailable",
    completed: [],
    observed: [
      { path: "tetris-remake/index.html", sha256: "html-1" },
      { path: "tetris-remake/style.css", sha256: "css-1" },
    ],
    lastCheck: null,
    nextAction: "Write tetris-remake/game.js and verify the page in the browser",
    missing: ["tetris-remake/game.js"],
    unverified: ["browser behavior"],
  });
  const views = projectWorkHandoff(readWorkHandoff("work-tetris", path)!);
  for (const view of [views.journal, views.nativeMessage, views.rendered]) {
    expect(view).toContain("tetris-remake/index.html");
    expect(view).toContain("tetris-remake/style.css");
    expect(view).toContain("tetris-remake/game.js");
    expect(view.toLowerCase()).toContain("browser");
  }
  expect(views.nativeMessage).toBe(views.rendered);
});

test("a legacy session with files and no journal claims only what inspection proves", () => {
  const recovered = recoverLegacyWorkspace({
    workspace: "C:/work/home-base",
    files: [
      { path: "tetris-remake/index.html", sha256: "html-1", text: "<script src=\"game.js\"></script>" },
      { path: "tetris-remake/style.css", sha256: "css-1", text: "body{}" },
    ],
  });
  expect(recovered.observed.map((file) => file.path)).toEqual([
    "tetris-remake/index.html",
    "tetris-remake/style.css",
  ]);
  expect(recovered.missing).toEqual(["tetris-remake/game.js"]);
  expect(recovered.completed).toEqual([]);
  expect(recovered.unverified).toEqual(["browser behavior"]);
  expect(recovered.workId).toBeNull();
});

test("resumeWorkWrite matches paths exactly", () => {
  const path = dbPath();
  recordWorkHandoff({
    workId: "work-src",
    sessionId: "session-src",
    objective: "Update source data",
    workspace: "C:/work/project",
    completed: [],
    observed: [{ path: "src/data.js", sha256: "source-hash" }],
    lastCheck: null,
    nextAction: "Review source data",
    stopReason: "aborted",
    tokenUsage: "unavailable",
    missing: [],
    unverified: [],
    dbPath: path,
  });

  expect(resumeWorkWrite({ workId: "work-other", path: "a.js", sha256: "other-hash", dbPath: path }))
    .toEqual({ apply: true, reason: "new_write" });
});

test("a partial ledger keeps done deliverables and the model's next step", () => {
  const database = dbPath();
  const ledger = createLedger({ workId: "work-partial", sessionId: "session-partial", objective: OBJECTIVE, workspace: "C:/work/project" });
  ledger.deliverables = [
    { id: "D1", text: "The entry point is implemented", status: "done" },
    { id: "D2", text: "The interaction loop remains open", status: "open" },
  ];
  ledger.requirements = [{ id: "R-interaction", text: "Implement the interaction loop", state: "open", evidence: null }];
  ledger.nextAction = "Implement the interaction loop without changing the entry point";
  saveLedger(ledger, database);

  const restored = loadLedger("work-partial", database)!;
  expect(restored.deliverables).toEqual(ledger.deliverables);
  expect(restored.nextAction).toBe(ledger.nextAction);
});

test("saveLedger bounds persisted history after merging adjacent reads", () => {
  const database = dbPath();
  const ledger = createLedger({ workId: "work-bounded", sessionId: "session-bounded", objective: "Inspect files", workspace: "C:/work/project" });
  ledger.checks = Array.from({ length: 60 }, (_, index) => ({
    id: `check-${index}`,
    outcome: "pass" as const,
    excerpt: `check ${index}`,
    fingerprint: null,
    boundary: "s1·a1·r1",
  }));
  ledger.failedAttempts = Array.from({ length: 35 }, (_, index) => ({
    tool: "edit_file",
    path: `file-${index}.ts`,
    reason: `failed ${index}`,
    count: 1,
    boundary: "s1·a1·r1",
  }));
  ledger.files.push({
    path: "src/data.js",
    lines: 0,
    sha256: "written-hash",
    outline: [],
    seen: [
      ...Array.from({ length: 22 }, (_, index) => ({ from: 1_000 + index, to: 1_000 + index, sha256: "same", boundary: "s1·a1·r1" })),
      ...Array.from({ length: 25 }, (_, index) => ({ from: index * 3 + 1, to: index * 3 + 1, sha256: `hash-${index}`, boundary: "s1·a1·r1" })),
    ],
    written: true,
    changedOutside: false,
    writtenHashes: ["written-hash"],
  });

  saveLedger(ledger, database);
  const restored = loadLedger("work-bounded", database)!;
  expect(restored.checks).toHaveLength(50);
  expect(restored.failedAttempts).toHaveLength(30);
  expect(restored.files[0]!.seen.length).toBeLessThanOrEqual(20);
  expect(restored.files[0]!.seen).toContainEqual({ from: 1_000, to: 1_021, sha256: "same", boundary: "s1·a1·r1" });
});

test("a v1 handoff lazily migrates into a written ledger", () => {
  const path = dbPath();
  const handoff = {
    workId: "work-v1",
    sessionId: "session-v1",
    objective: "Build a browser game",
    workspace: "C:/work/project",
    completed: ["index.html"],
    observed: [{ path: "index.html", sha256: "entry-hash" }],
    lastCheck: "browser checks remain open",
    nextAction: "Resolve R-game: Add the interaction loop",
    stopReason: "aborted",
    tokenUsage: "unavailable" as const,
    missing: ["Add the interaction loop"],
    unverified: ["browser behavior"],
  };
  recordWorkHandoff({ ...handoff, dbPath: path });

  const restored = loadLedger("work-v1", path)!;
  expect(restored.files).toMatchObject([{ path: "index.html", sha256: "entry-hash", written: true }]);
  expect(restored.deliverables).toEqual([{ id: "D1", text: "index.html", status: "done" }]);
  expect(restored.requirements).toEqual([
    { id: "legacy-missing-1", text: "Add the interaction loop", state: "open", evidence: null },
    { id: "legacy-unverified-1", text: "browser behavior", state: "open", evidence: null },
  ]);
  expect(restored.nextAction).toBe(handoff.nextAction);
});

test("a legacy session with files but no journal recovers only what inspection proves", () => {
  const workspace = mkdtempSync(join(tmpdir(), "jarvis-legacy-workspace-"));
  mkdirSync(join(workspace, "game"), { recursive: true });
  writeFileSync(join(workspace, "game", "index.html"), '<script src="game.js"></script>');
  writeFileSync(join(workspace, "game", "style.css"), "body { color: white; }\n");

  const recovered = recoverLegacyWorkspace({ workspace });
  const ledger = ledgerFromHandoffV1({
    ...recovered,
    workId: "legacy-work",
    sessionId: "legacy-session",
    objective: "Build a browser game",
  });

  expect(recovered.observed.map((file) => file.path)).toEqual(["game/index.html", "game/style.css"]);
  expect(recovered.missing).toEqual(["game/game.js"]);
  expect(ledger.files.map((file) => ({ path: file.path, written: file.written }))).toEqual([
    { path: "game/index.html", written: true },
    { path: "game/style.css", written: true },
  ]);
  expect(ledger.requirements.every((requirement) => requirement.state === "open")).toBe(true);
  expect(ledger.deliverables).toEqual([]);
});

test("resume after restart reuses an applied write with no second approval", async () => {
  const workspace = mkdtempSync(join(tmpdir(), "jarvis-resume-write-"));
  const database = dbPath();
  const content = "export const value = 1;\n";
  mkdirSync(join(workspace, "src"), { recursive: true });
  writeFileSync(join(workspace, "src", "data.js"), content);
  let ledger = createLedger({ workId: "work-restart", sessionId: "session-restart", objective: "Write the data module", workspace });
  ledger = recordWrite(ledger, { path: "src/data.js", text: content });
  saveLedger(ledger, database);

  // A restarted process opens a fresh SQLite handle against the durable file.
  const restartedDb = new Database(database);
  restartedDb.close();
  const restored = loadLedger("work-restart", database)!;
  const sha256 = contentSha256(content);
  expect(resumeWorkWrite({ workId: "work-restart", path: "src/data.js", sha256, dbPath: database }))
    .toEqual({ apply: false, reason: "already_applied" });
  expect(restored.files[0]).toMatchObject({ path: "src/data.js", sha256, written: true });
  expect(renderStateCard(restored, {
    audience: "selector", budget: { segmentsLeft: 1, segmentMsLeft: 60_000, sessionMsLeft: 60_000 },
  })).toContain("src/data.js");

  const config = defaultConfig(workspace);
  config.tools.enabled = true;
  let approvals = 0;
  const tools = createHarnessMakerTools({
    config,
    projectRoot: workspace,
    signal: new AbortController().signal,
    chat_authority: true,
    requestApproval: async () => { approvals += 1; return true; },
    resumeWork: { workId: "work-restart", dbPath: database },
    runSensors: async () => ({ sensors: [], counter_vector: {} }),
  });
  const result = await tools.find(({ definition }) => definition.name === "write_file")!.execute({ path: "src/data.js", content });

  expect(result).toMatchObject({ ok: true, output: "already applied", changed: false });
  expect(approvals).toBe(0);
  expect(readFileSync(join(workspace, "src", "data.js"), "utf8")).toBe(content);
});

test("different-work and invalidated writes continue through normal approval", async () => {
  const workspace = mkdtempSync(join(tmpdir(), "jarvis-resume-conflict-"));
  const database = dbPath();
  mkdirSync(join(workspace, "src"), { recursive: true });
  const original = "export const value = 1;\n";
  writeFileSync(join(workspace, "src", "data.js"), original);
  writeFileSync(join(workspace, "src", "stale.js"), original);
  let owner = createLedger({ workId: "work-owner", sessionId: "session-owner", objective: "Write the data files", workspace });
  owner = recordWrite(owner, { path: "src/data.js", text: original });
  owner = recordWrite(owner, { path: "src/stale.js", text: original });
  saveLedger(owner, database);

  const config = defaultConfig(workspace);
  config.tools.enabled = true;
  let approvals = 0;
  const conflicts: string[] = [];
  const tools = createHarnessMakerTools({
    config,
    projectRoot: workspace,
    signal: new AbortController().signal,
    chat_authority: true,
    requestApproval: async () => { approvals += 1; return true; },
    resumeWork: { workId: "work-resume", dbPath: database },
    onResumeWriteConflict: (filePath) => conflicts.push(filePath),
    runSensors: async () => ({ sensors: [], counter_vector: {} }),
  });
  const write = tools.find(({ definition }) => definition.name === "write_file")!;
  const updated = "export const value = 2;\n";
  const differentWorkResult = await write.execute({ path: "src/data.js", content: updated });
  expect(differentWorkResult.ok).toBe(true);
  expect(conflicts).toEqual(["src/data.js"]);
  expect(approvals).toBe(1);
  expect(readFileSync(join(workspace, "src", "data.js"), "utf8")).toBe(updated);

  writeFileSync(join(workspace, "src", "stale.js"), "changed outside this work\n");
  const sameWorkTools = createHarnessMakerTools({
    config,
    projectRoot: workspace,
    signal: new AbortController().signal,
    chat_authority: true,
    requestApproval: async () => { approvals += 1; return true; },
    resumeWork: { workId: "work-owner", dbPath: database },
    runSensors: async () => ({ sensors: [], counter_vector: {} }),
  });
  const staleResult = await sameWorkTools.find(({ definition }) => definition.name === "write_file")!
    .execute({ path: "src/stale.js", content: updated });
  expect(staleResult.ok).toBe(true);
  expect(approvals).toBe(2);
  expect(readFileSync(join(workspace, "src", "stale.js"), "utf8")).toBe(updated);
});

test("a resumed turn starts from the ledger, not from a concatenated message", async () => {
  const workspace = mkdtempSync(join(tmpdir(), "jarvis-resume-context-"));
  const objective = "Build a browser game with a working play loop";
  const content = "<main>Game entry</main>";
  writeFileSync(join(workspace, "index.html"), content);
  let ledger = createLedger({ workId: "work-context", sessionId: "session-context", objective, workspace });
  ledger = recordWrite(ledger, { path: "index.html", text: content });
  let snapshot = "";

  await runChatHarnessSelector({
    workspace,
    message: objective,
    resumeNote: "continue",
    baseUrl: "http://127.0.0.1:1/v1",
    model: "fixture",
    deadlineAt: Date.now() + 600_000,
    signal: new AbortController().signal,
    files: {
      has: (relativePath) => relativePath === "index.html",
      read: (relativePath) => relativePath === "index.html" ? content : undefined,
      files: () => ["index.html"],
    },
    ledger,
    fetch: (async (_url, init) => {
      snapshot = JSON.parse(String(init?.body)).messages.at(-1).content;
      return Response.json({ choices: [{ message: { content: '{"choice":"answer"}' } }] });
    }) as typeof fetch,
    runMaker: async () => { throw new Error("answer choice should not start a maker"); },
    sensors: async () => ({ sensors: [], counter_vector: {} }),
    handoff: { workId: "work-context", objective, model: "fixture", startedAt: new Date().toISOString(), dbPath: dbPath() },
  });

  expect(snapshot).toContain(`Request: ${objective}`);
  expect(snapshot).toContain("index.html");
  expect(snapshot).toContain("Resume note: continue");
  expect(snapshot).not.toContain("Continue the unfinished objective");
  expect(snapshot).not.toContain("Resume note: Build a browser");
});
