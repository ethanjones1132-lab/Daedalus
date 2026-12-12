import { expect, test } from "bun:test";
import { runBaselineCheck } from "./baseline";
import type { ContractCommand, RecordDraft, SessionGrant } from "./types";

function command(overrides: Partial<ContractCommand> = {}): ContractCommand {
  return {
    id: "unittest",
    argv: ["python", "-m", "unittest", "discover", "-s", "tests"],
    label: "python -m unittest discover -s tests",
    timeoutMs: 180_000,
    family: "python",
    ...overrides,
  };
}

function grant(commandIds: string[] = ["unittest"]): SessionGrant {
  return { workspace: "C:/repo", edits: true, commandIds, grantedAt: "2026-12-10T00:00:00.000Z" };
}

function draft(overrides: Partial<RecordDraft> = {}): RecordDraft {
  return {
    kind: "command",
    checkId: "unittest",
    label: "python -m unittest discover -s tests",
    contentHash: "h1",
    outcome: "fail",
    exitCode: 1,
    durationMs: 42,
    errors: [],
    errorsOmitted: 0,
    tail: "FAILED",
    ...overrides,
  };
}

function fakeRun(outcome: RecordDraft["outcome"] = "fail") {
  const calls: ContractCommand[] = [];
  return {
    calls,
    run: async (cmd: ContractCommand): Promise<RecordDraft> => {
      calls.push(cmd);
      return draft({ checkId: cmd.id, outcome, exitCode: outcome === "pass" ? 0 : 1 });
    },
  };
}

test("baseline is skipped without a grant and never calls run", async () => {
  const { calls, run } = fakeRun();
  const result = await runBaselineCheck({
    commands: [command()], grant: null, packageJson: null, root: "C:/repo", run, remainingMs: 600_000,
  });
  expect(result).toEqual({ ran: false, reason: "no-grant" });
  expect(calls).toHaveLength(0);
});

test("baseline is skipped for a command not in the grant and never calls run", async () => {
  const { calls, run } = fakeRun();
  const result = await runBaselineCheck({
    commands: [command()], grant: grant(["typecheck"]), packageJson: null, root: "C:/repo", run, remainingMs: 600_000,
  });
  expect(result).toEqual({ ran: false, reason: "not-granted" });
  expect(calls).toHaveLength(0);
});

test("baseline is skipped for a non-allowlisted command and never calls run", async () => {
  const { calls, run } = fakeRun();
  const result = await runBaselineCheck({
    commands: [command({ id: "make", argv: ["make"], label: "make" })],
    grant: grant(["make"]), packageJson: null, root: "C:/repo", run, remainingMs: 600_000,
  });
  expect(result).toEqual({ ran: false, reason: "not-allowlisted" });
  expect(calls).toHaveLength(0);
});

test("baseline is skipped when less than 300 seconds remain and never calls run", async () => {
  const { calls, run } = fakeRun();
  const result = await runBaselineCheck({
    commands: [command()], grant: grant(), packageJson: null, root: "C:/repo", run, remainingMs: 299_999,
  });
  expect(result).toEqual({ ran: false, reason: "insufficient-time" });
  expect(calls).toHaveLength(0);
});

test("baseline is skipped when there is no command and never calls run", async () => {
  const { calls, run } = fakeRun();
  const result = await runBaselineCheck({
    commands: [], grant: grant(), packageJson: null, root: "C:/repo", run, remainingMs: 600_000,
  });
  expect(result).toEqual({ ran: false, reason: "no-command" });
  expect(calls).toHaveLength(0);
});

test("baseline runs the first command only and caps its timeout at 60 seconds", async () => {
  const { calls, run } = fakeRun();
  const first = command({ timeoutMs: 180_000 });
  const second = command({ id: "pytest", argv: ["python", "-m", "pytest", "-q"], label: "pytest", timeoutMs: 180_000 });
  const result = await runBaselineCheck({
    commands: [first, second], grant: grant(["unittest", "pytest"]), packageJson: null, root: "C:/repo", run, remainingMs: 600_000,
  });
  expect(calls).toHaveLength(1);
  expect(calls[0]?.id).toBe("unittest");
  expect(calls[0]?.timeoutMs).toBe(60_000);
  expect(result.ran).toBe(true);
  if (result.ran) {
    expect(result.command).toEqual(first);
    expect(result.draft.outcome).toBe("fail");
    expect(result.draft.checkId).toBe("unittest");
  }
});

test("baseline keeps a timeout below the 60 second cap", async () => {
  const { calls, run } = fakeRun("pass");
  const result = await runBaselineCheck({
    commands: [command({ timeoutMs: 30_000 })], grant: grant(), packageJson: null, root: "C:/repo", run, remainingMs: 300_000,
  });
  expect(calls).toHaveLength(1);
  expect(calls[0]?.timeoutMs).toBe(30_000);
  expect(result.ran).toBe(true);
  if (result.ran) expect(result.draft.outcome).toBe("pass");
});
