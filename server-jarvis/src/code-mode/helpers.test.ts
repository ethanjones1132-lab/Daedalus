import { afterEach, expect, spyOn, test } from "bun:test";
import { Database } from "bun:sqlite";
import { mkdtemp, rm } from "node:fs/promises";
import { tmpdir } from "node:os";
import path from "node:path";
import { createLedger, renderStateCard } from "../harness/work-ledger";
import { openHelperLibrary } from "./helpers";
import { createRunCodeTool, type RunCodeResult } from "./run-code";

const temporaryDirectories: string[] = [];

afterEach(async () => {
  await Promise.all(temporaryDirectories.splice(0).map((directory) => rm(directory, { recursive: true, force: true })));
});

async function setup(workspace = "C:/workspace") {
  const directory = await mkdtemp(path.join(tmpdir(), "jarvis-code-helpers-"));
  temporaryDirectories.push(directory);
  const dbPath = path.join(directory, "server-state.db");
  const library = openHelperLibrary(workspace, dbPath);
  let wallDeadlineAt = Date.now() + 10_000;
  const tool = createRunCodeTool({
    available: new Set(["read_file"]),
    invoke: async () => ({ ok: true, output: "" }),
    helpers: library,
    wallDeadlineAt: () => wallDeadlineAt,
  });
  async function run(code: string, wallMs = 10_000): Promise<RunCodeResult> {
    wallDeadlineAt = Date.now() + wallMs;
    const result = await tool.execute({ code });
    return JSON.parse(result.output) as RunCodeResult;
  }
  return { dbPath, library, run };
}

test("define then call a helper in a later run_code", async () => {
  const { library, run } = await setup();
  const defined = await run(`ws.define("textLength", "(path) => ws.read(path).length", "Length of a file");`);
  expect(defined).toMatchObject({ ok: true, value: { ok: true, version: 1 }, calls: [{ tool: "define", ok: true }] });

  const called = await run(`return helpers.textLength("notes.txt");`);
  expect(called).toMatchObject({ ok: true, value: 0, calls: [{ tool: "read_file", ok: true, path: "notes.txt" }] });
  expect(await run(`return [Object.isFrozen(helpers), Object.getOwnPropertyDescriptor(helpers, "textLength").writable, Object.getOwnPropertyDescriptor(helpers, "textLength").configurable];`))
    .toMatchObject({ ok: true, value: [true, false, false] });
  expect(library.list()).toMatchObject([{ name: "textLength", signature: "(path)", doc: "Length of a file", version: 1, quarantined: false }]);
});

test("a redefinition bumps the version", async () => {
  const { library } = await setup();
  expect(await library.define({ name: "countLines", source: "(text) => text.length", doc: "Old description" }))
    .toEqual({ ok: true, version: 1 });
  expect(await library.define({ name: "countLines", source: "(text) => text.split('\\n').length", doc: "New description" }))
    .toEqual({ ok: true, version: 2 });
  expect(library.list()).toEqual([{
    name: "countLines", signature: "(text)", doc: "New description", version: 2, quarantined: false,
  }]);
  expect(library.source("countLines")).toBe("(text) => text.split('\\n').length");
});

test("invalid names and non-compiling source are refused", async () => {
  const { library, run } = await setup();
  expect(await library.define({ name: "A", source: "() => 1", doc: "invalid short name" })).toMatchObject({ ok: false });
  expect(await library.define({ name: "blocked", source: "() => host.call()", doc: "forbidden host reference" }))
    .toMatchObject({ ok: false });
  expect(await library.define({ name: "escaped", source: "() => global\\u0054his['h\\u006fst']", doc: "escaped identifier" }))
    .toMatchObject({ ok: false });
  const invalidCode = await run(`ws.define("broken", "(path) => {", "Unfinished function");`);
  expect(invalidCode).toMatchObject({ ok: false, calls: [{ tool: "define", ok: false }] });
  expect(library.list()).toEqual([]);
  expect(await library.define({ name: "tooLong", source: "() => " + "x".repeat(4_000), doc: "oversized" }))
    .toMatchObject({ ok: false });
});

const escapedExpression = '() => 1); throw new Error("x"); (() => 2';

test("the library rejects invalid QuickJS syntax and source that escapes the expression", async () => {
  const { library, run } = await setup();
  for (const source of [escapedExpression, "() => 1;", "() => { const = 1; }"]) {
    expect(await library.define({ name: "invalid", source, doc: "" })).toMatchObject({ ok: false });
  }
  const defined = await run(`ws.define("invalid", ${JSON.stringify(escapedExpression)}, "");`);
  expect(defined).toMatchObject({ ok: false, calls: [{ tool: "define", ok: false }] });
  expect(library.list()).toEqual([]);
});

test("delimiters in helper strings and comments do not escape the expression", async () => {
  const { library, run } = await setup();
  const source = '() => { /* ); */ return ");"; } // trailing comment )';
  expect(await library.define({ name: "delimiters", source, doc: "" })).toEqual({ ok: true, version: 1 });
  expect(await run("helpers.delimiters()")).toEqual({ ok: true, value: ");", calls: [] });
});

test("a malformed stored helper is evaluated only on demand and its error counts", async () => {
  const { dbPath, library, run } = await setup();
  expect(await library.define({ name: "stored", source: "() => 1", doc: "" })).toEqual({ ok: true, version: 1 });
  using db = new Database(dbPath);
  db.run("UPDATE code_helpers SET source = ? WHERE name = ?", [escapedExpression, "stored"]);
  expect(await run("40 + 2")).toEqual({ ok: true, value: 42, calls: [] });
  for (let attempt = 0; attempt < 2; attempt++) {
    expect(await run("helpers.stored()")).toEqual({ ok: false, error: "x", calls: [] });
  }
  expect(library.list()).toMatchObject([{ name: "stored", quarantined: true }]);
});

test("helpers run in the global scope without access to private prelude bindings", async () => {
  const { library, run } = await setup();
  const source = "() => [typeof call, typeof invoke, typeof helperFailureToken, typeof trackHelper, typeof ws]";
  expect(await library.define({ name: "bindings", source, doc: "" })).toEqual({ ok: true, version: 1 });
  expect(await run("helpers.bindings()")).toEqual({
    ok: true, value: ["undefined", "undefined", "undefined", "undefined", "object"], calls: [],
  });
});

test("CPU and wall caps count as one failure each for an active helper", async () => {
  const { library, run } = await setup();
  expect(await library.define({ name: "hangs", source: "() => { while (true) {} }", doc: "" }))
    .toEqual({ ok: true, version: 1 });
  expect(await run("helpers.hangs()")).toMatchObject({ ok: false, error: expect.stringMatching(/CPU.*cap/i), calls: [] });
  expect(library.list()).toMatchObject([{ name: "hangs", quarantined: false }]);
  expect(await run("helpers.hangs()", 750)).toMatchObject({ ok: false, error: expect.stringMatching(/wall.*deadline/i), calls: [] });
  expect(library.list()).toMatchObject([{ name: "hangs", quarantined: true }]);
});

test("run_code reads its helper snapshot in one database session", async () => {
  const { library, run } = await setup();
  for (const [name, source] of [["first", "() => 1"], ["second", "() => { throw new Error('second'); }"]] as const) {
    expect(await library.define({ name, source, doc: "" })).toMatchObject({ ok: true });
  }
  const close = spyOn(Database.prototype, "close");
  try {
    expect(await run(`
      ws.define("second", "() => 2", "replacement");
      try { helpers.second(); } catch {}
      try { helpers.second(); } catch {}
      return helpers.first();
    `)).toEqual({ ok: true, value: 1, calls: [{ tool: "define", ok: true }] });
    expect(close).toHaveBeenCalledTimes(1);
  } finally {
    close.mockRestore();
  }
  expect(library.list()).toContainEqual({
    name: "second", signature: "()", doc: "replacement", version: 2, quarantined: false,
  });
  expect(await run("helpers.second()")).toEqual({ ok: true, value: 2, calls: [] });
});

test("helper docs are saved with a 300 character cap", async () => {
  const { library } = await setup();
  const doc = "d".repeat(300);
  expect(await library.define({ name: "docCap", source: "() => 1", doc: doc + "overflow" }))
    .toEqual({ ok: true, version: 1 });
  expect(library.list()).toMatchObject([{ name: "docCap", doc }]);
});

test("two throws quarantine a helper and the card marks it", async () => {
  const { library, run } = await setup();
  expect((await run(`ws.define("brokenHelper", "() => { throw new Error('broken'); }", "Always fails");`)).ok).toBe(true);
  expect(await run("helpers.brokenHelper();")).toEqual({ ok: false, error: "broken", calls: [] });
  expect(library.list()).toMatchObject([{ name: "brokenHelper", quarantined: false }]);
  expect(await run("helpers.brokenHelper();")).toEqual({ ok: false, error: "broken", calls: [] });
  expect(library.list()).toMatchObject([{ name: "brokenHelper", quarantined: true }]);
  expect(await run('typeof helpers.brokenHelper')).toMatchObject({ ok: true, value: "undefined" });

  const ledger = createLedger({ workId: "helper-card", sessionId: "helper-card", objective: "Show reusable helpers", workspace: "C:/workspace" });
  const card = renderStateCard(ledger, {
    audience: "maker",
    budget: { segmentsLeft: 1, segmentMsLeft: 60_000, sessionMsLeft: 60_000 },
    helpers: library.list(),
  });
  expect(card).toContain("Helpers:");
  expect(card).toContain("brokenHelper() — Always fails (quarantined)");
});

test("two denied writes inside a helper do not count toward quarantine", async () => {
  const directory = await mkdtemp(path.join(tmpdir(), "jarvis-code-helper-policy-"));
  temporaryDirectories.push(directory);
  const library = openHelperLibrary("C:/workspace", path.join(directory, "server-state.db"));
  let wallDeadlineAt = Date.now() + 10_000;
  const tool = createRunCodeTool({
    available: new Set(["write_file"]),
    invoke: async () => ({ ok: false, output: "approval denied", abortScript: true }),
    helpers: library,
    wallDeadlineAt: () => wallDeadlineAt,
  });
  async function run(code: string): Promise<RunCodeResult> {
    wallDeadlineAt = Date.now() + 10_000;
    return JSON.parse((await tool.execute({ code })).output) as RunCodeResult;
  }

  expect((await run(`ws.define("writer", "() => ws.write('a.txt', 'a')", "Writes a file");`)).ok).toBe(true);
  for (let attempt = 0; attempt < 2; attempt++) {
    expect(await run("try { helpers.writer(); } catch {}")).toEqual({
      ok: false, error: "WsError: write_file: approval denied", stopped_at: 1,
      calls: [{ tool: "write_file", ok: false, path: "a.txt" }],
    });
  }
  expect(library.list()).toMatchObject([{ name: "writer", quarantined: false }]);
});

test("helpers are scoped to their workspace", async () => {
  const directory = await mkdtemp(path.join(tmpdir(), "jarvis-code-helper-scope-"));
  temporaryDirectories.push(directory);
  const dbPath = path.join(directory, "server-state.db");
  const first = openHelperLibrary("C:/projects/one", dbPath);
  const second = openHelperLibrary("C:/projects/two", dbPath);
  expect(await first.define({ name: "onlyHere", source: "() => 7", doc: "Scoped helper" }))
    .toEqual({ ok: true, version: 1 });
  expect(first.list().map(({ name }) => name)).toEqual(["onlyHere"]);
  expect(second.list()).toEqual([]);
});

test("workspace paths are normalized and case-insensitive on Windows", async () => {
  if (process.platform !== "win32") return;
  const directory = await mkdtemp(path.join(tmpdir(), "jarvis-code-helper-paths-"));
  temporaryDirectories.push(directory);
  const dbPath = path.join(directory, "server-state.db");
  const first = openHelperLibrary("C:/Projects/One/sub/..", dbPath);
  const equivalent = openHelperLibrary("c:/projects/one", dbPath);
  expect((await first.define({ name: "sameScope", source: "() => 1", doc: "Same workspace" })).ok).toBe(true);
  expect(equivalent.list().map(({ name }) => name)).toEqual(["sameScope"]);
});

test("a workspace can have at most 32 active helpers", async () => {
  const { library } = await setup();
  for (let index = 0; index < 32; index += 1) {
    expect((await library.define({ name: `helper${index}`, source: "() => 1", doc: "active" })).ok).toBe(true);
  }
  expect(await library.define({ name: "helper32", source: "() => 1", doc: "over limit" }))
    .toMatchObject({ ok: false, error: expect.stringContaining("32 active helpers") });
});

test("ws.define is absent when no helper library is supplied", async () => {
  let wallDeadlineAt = Date.now() + 10_000;
  const tool = createRunCodeTool({
    available: new Set(),
    invoke: async () => ({ ok: true, output: "" }),
    wallDeadlineAt: () => wallDeadlineAt,
  });
  wallDeadlineAt = Date.now() + 10_000;
  const response = await tool.execute({ code: "typeof ws.define" });
  expect(JSON.parse(response.output)).toMatchObject({ ok: true, value: "undefined" });
});

test("the state card caps helper rows at 12 and drops them before untouched outlines", async () => {
  const { library } = await setup();
  const ledger = createLedger({ workId: "helper-card-cap", sessionId: "helper-card-cap", objective: "Keep outlines visible", workspace: "C:/workspace" });
  const helpers = Array.from({ length: 13 }, (_, index) => ({
    name: `helper${String(index).padStart(2, "0")}`,
    signature: "(path)",
    doc: "d".repeat(200),
    version: 1,
    quarantined: false,
  }));
  const budget = { segmentsLeft: 1, segmentMsLeft: 60_000, sessionMsLeft: 60_000 };
  const capped = renderStateCard(ledger, { audience: "maker", budget, helpers });
  expect(capped).toContain("helper11(path)");
  expect(capped).not.toContain("helper12(path)");

  ledger.files = Array.from({ length: 36 }, (_, index) => ({
    path: `src/${String(index).padStart(2, "0")}-${"p".repeat(100)}`,
    lines: 2,
    sha256: "a".repeat(64),
    outline: [{ label: "important section ".repeat(5), from: 1, to: 2 }],
    seen: [],
    written: false,
    changedOutside: false,
    writtenHashes: [],
  }));
  const crowded = renderStateCard(ledger, { audience: "maker", budget, helpers });
  expect(crowded).not.toContain("Helpers:");
  expect(crowded).toContain("outline:");
  expect(library.list()).toEqual([]);
});
