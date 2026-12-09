import { Database } from "bun:sqlite";
import { expect, test } from "bun:test";
import { mkdtempSync } from "fs";
import { tmpdir } from "os";
import { join } from "path";
import { contentSha256 } from "../orchestration/content-fingerprint";
import { createTurnJournal, loadLedger, projectWorkHandoff, recoverCheckpoint, recordWorkHandoff, resumeWorkWrite, saveLedger } from "./selector-checkpoints";
import { addRecord, recordDecision, toStageLedger } from "./stages/ledger";
import type { ContractCommand, Criterion, RecordDraft } from "./stages/types";
import { createLedger, recordWrite, renderStateCard, setRequirements } from "./work-ledger";

test("a settled write is recovered once and a prepared intent proves nothing", () => {
  const journal = createTurnJournal({ sessionId: "s", turnId: "t" });
  journal.record({
    kind: "intent",
    eventKey: "intent:pricing.py:abc",
    payload: { path: "pricing.py", beforeSha256: null, afterSha256: "abc", content: "secret file body" },
  });
  const prepared = journal.checkpoint();
  expect(prepared.effects).toEqual([]);
  expect(prepared.intents).toHaveLength(1);
  expect(JSON.stringify(prepared)).not.toContain("secret file body");

  journal.record({
    kind: "effect",
    eventKey: "effect:pricing.py:abc",
    payload: { path: "pricing.py", beforeSha256: null, afterSha256: "abc" },
  });
  journal.record({
    kind: "effect",
    eventKey: "effect:pricing.py:abc",
    payload: { path: "pricing.py", beforeSha256: null, afterSha256: "abc" },
  });
  expect(journal.checkpoint().effects).toHaveLength(1);
  expect(journal.read(1).map((row) => row.kind)).toEqual(["effect"]);
});

test("a cancelled hash stays unverified and a matching after-hash is only observed", () => {
  const cancelled = createTurnJournal({ sessionId: "s", turnId: "hash" });
  cancelled.record({
    kind: "intent",
    eventKey: "intent:pricing.py:abc",
    payload: { path: "pricing.py", beforeSha256: "old", afterSha256: "abc" },
  });
  cancelled.reconcile("pricing.py", null);
  expect(cancelled.checkpoint().effects).toEqual([]);
  expect(cancelled.checkpoint().conflicts[0]).toMatchObject({ path: "pricing.py", observedSha256: null });

  const observed = createTurnJournal({ sessionId: "s", turnId: "match" });
  observed.record({
    kind: "intent",
    eventKey: "intent:pricing.py:abc",
    payload: { path: "pricing.py", beforeSha256: "old", afterSha256: "abc" },
  });
  observed.reconcile("pricing.py", "abc");
  expect(observed.checkpoint().effects).toEqual([
    { path: "pricing.py", beforeSha256: "old", afterSha256: "abc", observed: true },
  ]);
  observed.reconcile("pricing.py", "abc");
  expect(observed.checkpoint().effects).toHaveLength(1);
});

test("maker activity aggregates tool calls and real usage without retaining token-like payload fields", () => {
  const journal = createTurnJournal({ sessionId: "s", turnId: "activity" });
  journal.record({
    kind: "maker_activity",
    eventKey: "activity:tool:one",
    payload: { activityType: "tool_started", callId: "call-1", tool: "read_file", target: "src/a.ts" },
  });
  journal.record({
    kind: "maker_activity",
    eventKey: "activity:usage:one",
    payload: { activityType: "usage", requestKey: "1:1", inputCount: 1200, completionCount: 5482, generated_tokens: 5482 },
  });
  journal.record({
    kind: "maker_activity",
    eventKey: "activity:usage:two",
    payload: { activityType: "usage", requestKey: "1:2", inputCount: 300, completionCount: 10 },
  });
  expect(journal.checkpoint().makerActivity).toEqual({ toolCalls: 1, requests: 2, promptTokens: 1500, completionTokens: 5492 });
  expect(journal.read().some((row) => "generated_tokens" in row.payload)).toBe(false);
});

test("sessions, denials, and same basenames stay distinct across a restart", () => {
  const dir = mkdtempSync(join(tmpdir(), "jarvis-journal-"));
  const dbPath = join(dir, "server-state.db");
  const first = createTurnJournal({ sessionId: "alpha", turnId: "turn-1", dbPath });
  first.record({
    kind: "effect",
    eventKey: "effect:a/readme.md:one",
    payload: { path: "pkg-a/readme.md", beforeSha256: null, afterSha256: "one" },
  });
  first.record({
    kind: "effect",
    eventKey: "effect:b/readme.md:two",
    payload: { path: "pkg-b/readme.md", beforeSha256: null, afterSha256: "two" },
  });
  first.record({
    kind: "denial",
    eventKey: "denial:pkg-a/readme.md",
    payload: { path: "pkg-a/readme.md", code: "approval_rejected" },
  });
  first.close();

  const restarted = createTurnJournal({ sessionId: "alpha", turnId: "turn-1", dbPath });
  const checkpoint = restarted.checkpoint();
  expect(checkpoint.effects.map((effect) => effect.path)).toEqual(["pkg-a/readme.md", "pkg-b/readme.md"]);
  expect(checkpoint.denials).toEqual([{ path: "pkg-a/readme.md", code: "approval_rejected" }]);
  restarted.close();

  const other = createTurnJournal({ sessionId: "beta", turnId: "turn-1", dbPath });
  expect(other.checkpoint().effects).toEqual([]);
  other.close();
  expect(recoverCheckpoint("alpha", dbPath)?.effects).toHaveLength(2);

  const db = new Database(dbPath);
  const meta = db.query("SELECT version FROM selector_journal_meta").get() as { version: number };
  expect(meta.version).toBe(2);
  db.close();
});

test("different workspaces never conflict on the same relative path", () => {
  const database = join(mkdtempSync(join(tmpdir(), "jarvis-workspace-ownership-")), "state.db");
  const html = "<html></html>";
  const sha256 = contentSha256(html);
  let owner = createLedger({ workId: "work-a", sessionId: "session-a", objective: "Write index.html", workspace: "C:/w/a" });
  owner = recordWrite(owner, { path: "index.html", text: html });
  saveLedger(owner, database);
  saveLedger(createLedger({ workId: "work-b", sessionId: "session-b", objective: "Write index.html", workspace: "C:/w/b" }), database);
  saveLedger(createLedger({ workId: "work-c", sessionId: "session-c", objective: "Write index.html", workspace: "C:/w/a" }), database);

  expect(resumeWorkWrite({ workId: "work-b", path: "index.html", sha256, dbPath: database }))
    .toEqual({ apply: true, reason: "new_write" });
  expect(resumeWorkWrite({ workId: "work-c", path: "index.html", sha256, dbPath: database }))
    .toEqual({ apply: false, reason: "different_work" });
});

test("a legacy handoff in another workspace never claims the same relative path", () => {
  const database = join(mkdtempSync(join(tmpdir(), "jarvis-legacy-workspace-")), "state.db");
  const sha256 = contentSha256("<html></html>");
  const observed = [{ path: "index.html", sha256 }];
  recordWorkHandoff({
    workId: "legacy-a", sessionId: "session-a", objective: "Write index.html", workspace: "C:/w/a",
    completed: [], observed, lastCheck: null, nextAction: "Review index.html",
    stopReason: "aborted", tokenUsage: "unavailable", missing: [], unverified: [], dbPath: database,
  });
  recordWorkHandoff({
    workId: "legacy-b", sessionId: "session-b", objective: "Write index.html", workspace: "C:/w/b",
    completed: [], observed: [], lastCheck: null, nextAction: "Review index.html",
    stopReason: "aborted", tokenUsage: "unavailable", missing: [], unverified: [], dbPath: database,
  });
  recordWorkHandoff({
    workId: "legacy-c", sessionId: "session-c", objective: "Write index.html", workspace: "C:/w/a",
    completed: [], observed: [], lastCheck: null, nextAction: "Review index.html",
    stopReason: "aborted", tokenUsage: "unavailable", missing: [], unverified: [], dbPath: database,
  });

  expect(resumeWorkWrite({ workId: "legacy-b", path: "index.html", sha256, dbPath: database }))
    .toEqual({ apply: true, reason: "new_write" });
  expect(resumeWorkWrite({ workId: "legacy-c", path: "index.html", sha256, dbPath: database }))
    .toEqual({ apply: false, reason: "different_work" });
});

test("a v3 stage ledger round-trips with records and decisions while v2 still loads", () => {
  const database = join(mkdtempSync(join(tmpdir(), "jarvis-stage-ledger-")), "state.db");
  const criteria: Criterion[] = [
    { id: "c1", text: "typecheck passes", method: { kind: "command", commandId: "check" }, source: "derived" },
  ];
  const commands: ContractCommand[] = [
    { id: "check", argv: ["bun", "run", "typecheck"], label: "typecheck", timeoutMs: 30_000, family: "node" },
  ];
  let staged = toStageLedger(
    createLedger({ workId: "stage-work", sessionId: "session", objective: "Ship it", workspace: "C:/w" }),
    { criteria, commands },
  );
  const record: RecordDraft = {
    kind: "command", checkId: "check", label: "typecheck", contentHash: "hash-1",
    outcome: "pass", exitCode: 0, durationMs: 42, errors: [], errorsOmitted: 0, tail: "ok",
  };
  staged = addRecord(staged, record).ledger;
  staged = recordDecision(staged, {
    move: "review", reason: "all criteria pass", causeRef: "X1", question: "", ownerOnly: "none",
    summary: "ready", howToUse: "review the work", accepted: true, refusal: null,
    recordCount: 1, passingCount: 1,
  });
  saveLedger(staged, database);

  const loaded = loadLedger(staged.workId, database);
  expect(loaded).toEqual(staged);
  expect(loaded?.version).toBe(3);
  expect(loaded?.engine).toBe("stage");
  expect(loaded?.records?.[0]?.criterionIds).toEqual(["c1"]);
  expect(loaded?.decisions?.[0]?.accepted).toBe(true);

  const legacy = createLedger({ workId: "selector-work", sessionId: "session", objective: "Ship it", workspace: "C:/w" });
  saveLedger(legacy, database);
  const loadedLegacy = loadLedger(legacy.workId, database);
  expect(loadedLegacy).toEqual(legacy);
  expect(loadedLegacy?.version).toBe(2);
  expect(loadedLegacy?.engine).toBeUndefined();
});

test("a version-3 stage ledger is projected as a work ledger, not a v1 handoff", () => {
  let staged = toStageLedger(
    createLedger({ workId: "stage-handoff", sessionId: "session", objective: "Ship the parser", workspace: "C:/w" }),
    { criteria: [], commands: [] },
  );
  staged = setRequirements(staged, [{ id: "r1", text: "parser works", state: "open", evidence: null }]);
  const expected = `${renderStateCard(staged, {
    audience: "selector",
    budget: { segmentsLeft: 1, segmentMsLeft: 0, sessionMsLeft: 0 },
  })}\nTool calls: ${staged.usage.toolCalls}`;

  expect(projectWorkHandoff(staged).rendered).toBe(expected);
});
