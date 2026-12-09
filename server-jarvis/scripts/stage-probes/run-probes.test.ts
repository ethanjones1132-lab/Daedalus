import { expect, test } from "bun:test";
import { mkdtemp, readdir, rm } from "node:fs/promises";
import path from "node:path";
import { createLedger, renderStateCard } from "../../src/harness/work-ledger";
import { assertMakerStateCard, MAKER_STATE_CARD_LINE, makerRequestMessages } from "./maker-state-card-check";

const serverRoot = path.resolve(import.meta.dir, "../..");

test("the state-card guard accepts the real maker card and rejects a task-only prompt", () => {
  const objective = "Fix the failing probe check.";
  const card = renderStateCard(createLedger({ workId: "w", sessionId: "s", objective, workspace: "/tmp" }), {
    audience: "maker",
    budget: { segmentsLeft: 1, segmentMsLeft: 60_000, sessionMsLeft: 180_000 },
  });
  expect(card).toMatch(MAKER_STATE_CARD_LINE);

  const oldMessages = [
    { role: "system", content: "You are the Harness maker." },
    { role: "user", content: objective },
  ];
  expect(() => assertMakerStateCard(oldMessages)).toThrow(/missing the selector state card/);
  expect(() => assertMakerStateCard([
    oldMessages[0],
    { role: "user", content: `[Harness brief]\n${objective}\n\n${card}` },
  ])).not.toThrow();
});

test("the guard reads model-request messages but ignores probe requests", () => {
  const messages = [{ role: "user", content: "Objective: hello" }];
  expect(makerRequestMessages({ method: "POST", body: JSON.stringify({ messages }) })).toEqual(messages);
  expect(makerRequestMessages({ method: "GET", headers: { Accept: "application/json" } })).toBeUndefined();
  expect(makerRequestMessages({ method: "POST", body: "not json" })).toBeUndefined();
});

test("fake-model probes run makers through the production execution with the selector state card", async () => {
  const out = await mkdtemp(path.join(process.env.TEMP ?? "/tmp", "jarvis-probe-state-card-"));
  try {
    const child = Bun.spawn({
      cmd: [
        process.execPath,
        path.join(serverRoot, "scripts/stage-probes/run-probes.ts"),
        "--dir", "scripts/stage-probes/step0",
        "--arm", "candidate",
        "--repeats", "1",
        "--out", out,
        "--min-free-ram-gb", "0",
        "--fake-model",
      ],
      cwd: serverRoot,
      stdout: "pipe",
      stderr: "pipe",
    });
    const [stdout, stderr, exitCode] = await Promise.all([
      child.stdout.text(),
      child.stderr.text(),
      child.exited,
    ]);
    expect(stderr).not.toContain("not used by local probe makers");
    expect(exitCode).toBe(0);
    expect(await readdir(out)).toHaveLength(4);
    // The hand-built maker passed a no-op recordEvent; production execution records this.
    expect(stdout).toContain('"event_type":"maker_selected"');
    expect(stdout).toContain('"provider":"llama_cpp"');
    expect(stdout).toContain("fake-model maker state card: ok");
  } finally {
    await rm(out, { recursive: true, force: true });
  }
}, 60_000);
