import { Database } from "bun:sqlite";
import { expect, test } from "bun:test";
import { mkdtempSync } from "fs";
import { tmpdir } from "os";
import { join } from "path";
import { createTurnJournal, recoverCheckpoint } from "./selector-checkpoints";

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
  expect(meta.version).toBe(1);
  db.close();
});
