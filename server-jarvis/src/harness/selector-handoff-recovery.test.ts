import { Database } from "bun:sqlite";
import { expect, spyOn, test } from "bun:test";
import { mkdirSync, mkdtempSync, opendirSync, readFileSync, rmSync, writeFileSync } from "node:fs";
import { rm } from "node:fs/promises";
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
  recordDispatchRoute,
  recordWorkHandoff,
  recoverLegacyWorkspace,
  recoverUnfinishedWork,
  resolveResumeLedger,
  resumeWorkWrite,
  saveLedger,
} from "./selector-checkpoints";
import { decideWorkspaceRoute } from "./selector-gate";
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
  saveLedger(createLedger({
    workId: "work-other", sessionId: "session-other", objective: "Write another file", workspace: "C:/work/home-base",
  }), path);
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

test("a v1 handoff lazily migrates into a written ledger", async () => {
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

  const restored = (await resolveResumeLedger({ ...handoff, dbPath: path }))!;
  expect(restored.files).toMatchObject([{ path: "index.html", sha256: "entry-hash", written: true }]);
  expect(restored.deliverables).toEqual([{ id: "D1", text: "index.html", status: "done" }]);
  expect(restored.requirements).toEqual([
    { id: "legacy-missing-1", text: "Add the interaction loop", state: "open", evidence: null },
    { id: "legacy-unverified-1", text: "browser behavior", state: "open", evidence: null },
  ]);
  expect(restored.nextAction).toBe(handoff.nextAction);
});

test("a legacy session with files but no journal recovers only what inspection proves", async () => {
  const workspace = mkdtempSync(join(tmpdir(), "jarvis-legacy-workspace-"));
  const database = join(workspace, ".git", "state.db");
  const work = { workspace, workId: "legacy-work", sessionId: "legacy-session", objective: "Build a browser game" };
  const html = '<script src="game.js"></script>';
  try {
    mkdirSync(join(workspace, "game"), { recursive: true });
    writeFileSync(join(workspace, "game", "index.html"), html);
    writeFileSync(join(workspace, "game", "style.css"), "body { color: white; }\n");
    const inspected = ledgerFromHandoffV1({ ...recoverLegacyWorkspace({ workspace }), ...work });
    expect(inspected.files.map(({ path, written, writtenHashes }) => ({ path, written, writtenHashes }))).toEqual([
      { path: "game/index.html", written: false, writtenHashes: [] },
      { path: "game/style.css", written: false, writtenHashes: [] },
    ]);

    const recovered = (await resolveResumeLedger({ ...work, dbPath: database }))!;
    expect(recovered.files).toMatchObject(inspected.files.map(({ path, written }) => ({ path, written })));
    expect(recovered.requirements.map(({ text, state }) => ({ text, state }))).toEqual([
      { text: "game/game.js", state: "open" },
      { text: "browser behavior", state: "open" },
    ]);
    expect(recovered.deliverables).toEqual([]);
    expect(loadLedger(work.workId, database)?.files).toMatchObject([{ written: false }, { written: false }]);
    for (const workId of [work.workId, "another-work"]) {
      expect(resumeWorkWrite({ workId, path: "game/index.html", sha256: contentSha256(html), dbPath: database }))
        .toEqual({ apply: true, reason: "new_write" });
    }
  } finally {
    await rm(workspace, { recursive: true, force: true, maxRetries: 5 });
  }
});

test("resume prefers the persisted ledger over an older handoff and workspace inspection", async () => {
  const database = dbPath();
  const work = { workId: "work-resume-priority", sessionId: "session-resume-priority", workspace: "C:/work/project", objective: "Fix data.js" };
  const ledger = createLedger(work);
  ledger.nextAction = "Use the current plan";
  recordWorkHandoff({
    ...work, dbPath: database, completed: [], observed: [], lastCheck: null, nextAction: "Use the old plan",
    stopReason: "aborted", tokenUsage: "unavailable", missing: [], unverified: [],
  });
  saveLedger(ledger, database);
  expect((await resolveResumeLedger({ ...work, dbPath: database }))?.nextAction).toBe("Use the current plan");
});

test.each(["load", "save"] as const)("a resume ledger %s database error degrades to no ledger", async (operation) => {
  const workspace = mkdtempSync(join(tmpdir(), "jarvis-resume-db-error-"));
  const work = { workId: "work-resume-db-error", sessionId: "session-resume-db-error", workspace, objective: "Fix data.js" };
  const database = operation === "load" ? workspace : join(workspace, "state.db");
  const warn = spyOn(console, "warn").mockImplementation(() => {});
  const progress: string[] = [];
  try {
    if (operation === "save") {
      saveLedger(createLedger({ ...work, workId: "another-work" }), database);
      const db = new Database(database);
      try {
        db.exec(`CREATE TRIGGER reject_recovery_save BEFORE INSERT ON selector_work_ledger
          BEGIN SELECT RAISE(ABORT, 'fixture recovery write refused'); END`);
      } finally {
        db.close();
      }
    }
    expect(await resolveResumeLedger({ ...work, dbPath: database, onProgress: (line) => { progress.push(line); } }))
      .toBeUndefined();
    expect(warn.mock.calls.flat().map(String).join(" ")).toContain(work.workId);
    expect(progress).toHaveLength(1);
    if (operation === "save") expect(loadLedger(work.workId, database)).toBeUndefined();
  } finally {
    warn.mockRestore();
    rmSync(workspace, { recursive: true, force: true });
  }
});

test("unreadable ledger data leaves the original objective available to resume", async () => {
  const database = dbPath();
  const workspace = "C:/work/project";
  const sessionId = "session-corrupt-ledger";
  const objective = "Fix data.js";
  const { workId } = recordDispatchRoute({
    sessionId, workspace, dbPath: database,
    decision: decideWorkspaceRoute({ eligible: true, explicitMode: "orchestrated", workspace, message: objective }),
  });
  const work = { workId: workId!, sessionId, objective, workspace };
  saveLedger(createLedger(work), database);
  const db = new Database(database);
  try {
    db.run("UPDATE selector_work_ledger SET payload_json = ? WHERE work_id = ?", ["broken JSON", workId!]);
  } finally {
    db.close();
  }
  const warn = spyOn(console, "warn").mockImplementation(() => {});
  try {
    expect(recoverUnfinishedWork(sessionId, workspace, database)).toEqual({ workId, workspace, objective });
    expect(await resolveResumeLedger({ ...work, dbPath: database })).toBeUndefined();
    expect(warn.mock.calls.flat().map(String).join(" ")).toContain(workId!);
  } finally {
    warn.mockRestore();
  }
});

test("legacy inspection skips dependency and build directories and stops at the depth limit", () => {
  const workspace = mkdtempSync(join(tmpdir(), "jarvis-legacy-limit-"));
  try {
    writeFileSync(join(workspace, ".git"), "gitdir: worktree metadata");
    for (const dir of [".venv", "venv", "__pycache__", "build", "out", ".next", "node_modules", "target", "dist"]) {
      mkdirSync(join(workspace, dir));
      writeFileSync(join(workspace, dir, "ignored.js"), "ignored");
    }
    const nested = Array.from({ length: 9 }, (_, index) => `level${index + 1}`);
    mkdirSync(join(workspace, ...nested), { recursive: true });
    writeFileSync(join(workspace, ...nested.slice(0, 8), "visible.js"), "visible");
    writeFileSync(join(workspace, ...nested, "too-deep.js"), "too deep");
    expect(recoverLegacyWorkspace({ workspace }).observed.map(({ path }) => path))
      .toEqual(["level1/level2/level3/level4/level5/level6/level7/level8/visible.js"]);
  } finally {
    rmSync(workspace, { recursive: true, force: true });
  }
});

test("legacy inspection stops after 10,000 entries even when the file cap is never reached", () => {
  const workspace = mkdtempSync(join(tmpdir(), "jarvis-legacy-entry-limit-"));
  try {
    for (let index = 0; index <= 10_000; index++) mkdirSync(join(workspace, `folder-${index}`));
    // Put the only file in the last directory in native enumeration order.
    const entries = opendirSync(workspace);
    let last = "";
    try {
      for (let entry = entries.readSync(); entry; entry = entries.readSync()) last = entry.name;
    } finally {
      entries.closeSync();
    }
    writeFileSync(join(workspace, last, "too-late.js"), "outside the entry budget");
    expect(recoverLegacyWorkspace({ workspace }).observed).toEqual([]);
  } finally {
    rmSync(workspace, { recursive: true, force: true });
  }
}, 30_000);

test("the journal opens a WAL database with an index for ownership lookup by path", () => {
  const database = dbPath();
  saveLedger(createLedger({ workId: "work-index", sessionId: "session-index", objective: "Write data", workspace: "C:/work/project" }), database);
  const db = new Database(database);
  try {
    expect(db.query("PRAGMA journal_mode").get()).toEqual({ journal_mode: "wal" });
    const plan = db.query("EXPLAIN QUERY PLAN SELECT work_id, sha256 FROM selector_work_files WHERE path = ?").get("data.js");
    expect(plan).toMatchObject({ detail: expect.stringMatching(/SEARCH .* USING .*INDEX.*\(path=\?\)/i) });
  } finally {
    db.close();
  }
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

  // loadLedger opens a fresh SQLite handle after saveLedger closes its handle.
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
  saveLedger(createLedger({ workId: "work-resume", sessionId: "session-resume", objective: OBJECTIVE, workspace }), database);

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
  const stop = new AbortController();

  await runChatHarnessSelector({
    workspace,
    message: objective,
    resumeNote: "continue",
    baseUrl: "http://127.0.0.1:1/v1",
    model: "fixture",
    deadlineAt: Date.now() + 600_000,
    signal: stop.signal,
    files: {
      has: (relativePath) => relativePath === "index.html",
      read: (relativePath) => relativePath === "index.html" ? content : undefined,
      files: () => ["index.html"],
    },
    ledger,
    fetch: (async (_url, init) => {
      snapshot = JSON.parse(String(init?.body)).messages.at(-1).content;
      stop.abort();
      return Response.json({ choices: [{ message: { content: '{"choice":"worker"}' } }] });
    }) as typeof fetch,
    runMaker: async () => { throw new Error("the snapshot is captured before any maker starts"); },
    sensors: async () => ({ sensors: [], counter_vector: {} }),
    handoff: { workId: "work-context", objective, model: "fixture", startedAt: new Date().toISOString(), dbPath: dbPath() },
  });

  expect(snapshot).toContain(`Request: ${objective}`);
  expect(snapshot).toContain("index.html");
  expect(snapshot).toContain("Resume note: continue");
  expect(snapshot).not.toContain("Continue the unfinished objective");
  expect(snapshot).not.toContain("Resume note: Build a browser");
  // The selector offers `answer` only when the work session grants it (never here); the resume gate itself
  // is pinned in work-session.test.ts ("a resumed session never offers an answer").
  expect(snapshot).toMatch(/Eligible choices: [^\n]*request_complete/u);
  expect(snapshot).not.toMatch(/Eligible choices: [^\n]*\banswer\b/u);
});

test("long resume notes stay on one line inside both state card limits", async () => {
  const workspace = mkdtempSync(join(tmpdir(), "jarvis-resume-note-budget-"));
  const objective = "Fix data.js";
  const signal = new AbortController();
  const ledger = createLedger({ workId: "work-note", sessionId: "session-note", objective, workspace });
  ledger.deliverables = Array.from({ length: 12 }, (_, index) => ({
    id: `D${index + 1}`, status: "open", text: `Item ${index} ${"evidence ".repeat(120)}`,
  }));
  let selectorCard = "";
  let makerCard = "";
  try {
    await runChatHarnessSelector({
      workspace, ledger, message: objective, resumeNote: "continue\r\n  with detail\t" + "x".repeat(20_000),
      baseUrl: "http://127.0.0.1:1/v1", model: "fixture", flags: { checkpoints: false },
      deadlineAt: Date.now() + 600_000, signal: signal.signal,
      files: { has: () => false, read: () => undefined, files: () => ["data.js"] },
      fetch: (async (_url, init) => {
        const snapshot: string = JSON.parse(String(init?.body)).messages.at(-1).content;
        selectorCard = snapshot.slice(snapshot.indexOf("Objective:"), snapshot.indexOf("\n\nEligible choices:"));
        return Response.json({ choices: [{ message: { content: '{"choice":"worker"}' } }] });
      }) as typeof fetch,
      runMaker: async (maker) => {
        makerCard = maker.stateCard ?? "";
        signal.abort();
        return {};
      },
      sensors: async () => ({ sensors: [] }),
    });
    for (const [card, max] of [[selectorCard, 6000], [makerCard, 10000]] as const) {
      const note = card.split("\n").find((line) => line.startsWith("Resume note: "));
      expect(note).toMatch(/^Resume note: continue with detail x+…?$/u);
      expect(note!.length).toBeLessThanOrEqual(600);
      expect(card.length).toBeLessThanOrEqual(max);
      expect(card.split("\n").at(-1)).toStartWith("Budget:");
    }
  } finally {
    rmSync(workspace, { recursive: true, force: true });
  }
});

test("an approved write to another work's file leaves a durable note", async () => {
  const workspace = mkdtempSync(join(tmpdir(), "jarvis-resume-note-conflict-"));
  const database = dbPath();
  const objective = "Fix data.js";
  const ledger = createLedger({ workId: "conflict-work", sessionId: "conflict-session", workspace, objective });
  const owner = createLedger({ ...ledger, workId: "owner-work" });
  const original = "export const value = 1;\n";
  const updated = "export const value = 2;\n";
  const signal = new AbortController();
  const config = defaultConfig(workspace);
  config.tools.enabled = true;
  let approvals = 0;
  try {
    writeFileSync(join(workspace, "data.js"), original);
    saveLedger(recordWrite(owner, { path: "data.js", text: original }), database);
    saveLedger(ledger, database);
    const result = await runChatHarnessSelector({
      workspace, message: objective, ledger, resumeNote: "continue", baseUrl: "http://127.0.0.1:1/v1", model: "fixture",
      deadlineAt: Date.now() + 600_000, signal: signal.signal,
      fetch: (async () => Response.json({ choices: [{ message: { content: '{"choice":"worker"}' } }] })) as typeof fetch,
      requestApproval: async () => { approvals += 1; return true; },
      sensors: async () => ({ sensors: [] }),
      handoff: { workId: ledger.workId, objective, model: "fixture", startedAt: new Date().toISOString(), dbPath: database },
      runMaker: async (maker) => {
        const tools = createHarnessMakerTools({
          config, projectRoot: workspace, signal: maker.signal, chat_authority: maker.chat_authority,
          requestApproval: maker.requestApproval, resumeWork: maker.resumeWork,
          onResumeWriteConflict: maker.onResumeWriteConflict, onWriteSettled: maker.onWriteSettled,
          runSensors: async () => ({ sensors: [] }),
        });
        const write = await tools.find(({ definition }) => definition.name === "write_file")!
          .execute({ path: "data.js", content: updated });
        expect(write).toMatchObject({ ok: true, changed: true });
        signal.abort();
        return { written_paths: ["data.js"] };
      },
    });
    expect(approvals).toBe(1);
    expect(readFileSync(join(workspace, "data.js"), "utf8")).toBe(updated);
    const persisted = loadLedger(ledger.workId, database)!;
    expect(persisted.failedAttempts).toEqual([]);
    expect(projectWorkHandoff(persisted).rendered).toContain("Note: data.js was last written by another task");
    expect(result.text).toContain("Note: data.js was last written by another task");
  } finally {
    await rm(workspace, { recursive: true, force: true });
  }
});
