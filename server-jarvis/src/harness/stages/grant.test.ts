import { expect, test } from "bun:test";
import { mkdtemp, rm, symlink, writeFile } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join, resolve } from "node:path";
import type { ApprovalOutcome } from "../../approval-registry";
import { createGrantedApproval, grantRequest, type ApprovalRequest } from "./grant";
import type { ContractCommand, SessionGrant } from "./types";

// Path handling here is lexical; the workspace never needs to exist on disk.
const ROOT = join(tmpdir(), "jarvis stage grant root with space");

function grant(): SessionGrant {
  return {
    workspace: ROOT,
    edits: true,
    commandIds: ["unittest"],
    grantedAt: "2026-12-09T00:00:00.000Z",
  };
}

function request(name: string, args: Record<string, unknown>): ApprovalRequest {
  return { call_id: "call-1", name, arguments: args, policy_source: "test" };
}

function fakeAsk(outcomes: ApprovalOutcome[] = [{ approved: true, reason: "user" }]) {
  const calls: ApprovalRequest[] = [];
  const queue = [...outcomes];
  const ask = async (req: ApprovalRequest): Promise<ApprovalOutcome> => {
    calls.push(req);
    return queue.shift() ?? { approved: true, reason: "user" };
  };
  return { calls, ask };
}

function approval(
  grantValue: SessionGrant | null,
  ask: (req: ApprovalRequest) => Promise<ApprovalOutcome>,
) {
  return createGrantedApproval({ workspace: ROOT, grant: () => grantValue, ask });
}

test("edit_lines on src/a.ts with a grant returns true without calling ask", async () => {
  const { calls, ask } = fakeAsk();
  const decide = approval(grant(), ask);

  await expect(decide(request("edit_lines", { path: "src/a.ts" }))).resolves.toBe(true);
  expect(calls).toEqual([]);
});

test("write_file inside the workspace with a grant returns true without calling ask", async () => {
  const { calls, ask } = fakeAsk();
  const decide = approval(grant(), ask);

  await expect(decide(request("write_file", { path: "src/new.ts", content: "x" }))).resolves.toBe(true);
  expect(calls).toEqual([]);
});

test("write_file to ../outside.txt calls ask even with a grant", async () => {
  const { calls, ask } = fakeAsk();
  const decide = approval(grant(), ask);

  await expect(decide(request("write_file", { path: "../outside.txt" }))).resolves.toBe(true);
  expect(calls).toHaveLength(1);
  expect(calls[0].arguments.path).toBe("../outside.txt");
});

test("a nested path that escapes the workspace calls ask", async () => {
  const { calls, ask } = fakeAsk();
  const decide = approval(grant(), ask);

  await decide(request("edit_lines", { path: "src/../../outside.txt" }));
  expect(calls).toHaveLength(1);
});

test("a sibling directory sharing the workspace prefix calls ask", async () => {
  const { calls, ask } = fakeAsk();
  const decide = approval(grant(), ask);

  await decide(request("write_file", { path: join(ROOT + "-evil", "x.txt") }));
  expect(calls).toHaveLength(1);
});

test("an absolute outside path calls ask", async () => {
  const { calls, ask } = fakeAsk();
  const decide = approval(grant(), ask);
  const outside = resolve(ROOT, "..", "outside.txt");

  await decide(request("write_file", { path: outside }));
  expect(calls).toHaveLength(1);
  expect(calls[0].arguments.path).toBe(outside);
});

test("an absolute path inside the workspace returns true without calling ask", async () => {
  const { calls, ask } = fakeAsk();
  const decide = approval(grant(), ask);

  await expect(decide(request("write_file", { path: join(ROOT, "src", "a.ts") }))).resolves.toBe(true);
  expect(calls).toEqual([]);
});

const windowsOnly = process.platform === "win32" ? test : test.skip;

windowsOnly("an absolute inside path with different Windows casing returns true without asking", async () => {
  const { calls, ask } = fakeAsk();
  const decide = approval(grant(), ask);
  const differentlyCased = join(ROOT.toUpperCase(), "SRC", "A.TS");
  expect(differentlyCased.toLowerCase()).toBe(join(ROOT, "src", "a.ts").toLowerCase());

  await expect(decide(request("edit_lines", { path: differentlyCased }))).resolves.toBe(true);
  expect(calls).toEqual([]);
});

test("no grant calls ask for an inside edit", async () => {
  const { calls, ask } = fakeAsk();
  const decide = approval(null, ask);

  await expect(decide(request("edit_lines", { path: "src/a.ts" }))).resolves.toBe(true);
  expect(calls).toHaveLength(1);
});

test("a non-edit tool calls ask even with a grant", async () => {
  const { calls, ask } = fakeAsk();
  const decide = approval(grant(), ask);

  await decide(request("bash", { command: "bun test" }));
  expect(calls).toHaveLength(1);
});

test("an edit tool without a path argument calls ask", async () => {
  const { calls, ask } = fakeAsk();
  const decide = approval(grant(), ask);

  await decide(request("write_file", { content: "x" }));
  expect(calls).toHaveLength(1);
});

test("a user approval returns approved and a user rejection returns false", async () => {
  const approved = fakeAsk([{ approved: true, reason: "user" }]);
  await expect(approval(grant(), approved.ask)(request("bash", {}))).resolves.toBe(true);

  const denied = fakeAsk([{ approved: false, reason: "user" }]);
  await expect(approval(grant(), denied.ask)(request("bash", {}))).resolves.toBe(false);
  expect(denied.calls).toHaveLength(1);
});

test("a timeout re-asks exactly once with a :retry call id and the retry result is final", async () => {
  const { calls, ask } = fakeAsk([
    { approved: false, reason: "timeout" },
    { approved: true, reason: "user" },
  ]);
  const decide = approval(null, ask);

  await expect(decide(request("bash", { command: "bun test" }))).resolves.toBe(true);
  expect(calls).toHaveLength(2);
  expect(calls[1].call_id).toBe("call-1:retry");
  expect(calls[1].name).toBe("bash");
  expect(calls[1].arguments).toEqual({ command: "bun test" });
});

test("a second timeout is not re-asked again", async () => {
  const { calls, ask } = fakeAsk([
    { approved: false, reason: "timeout" },
    { approved: false, reason: "timeout" },
    { approved: true, reason: "user" },
  ]);
  const decide = approval(null, ask);

  await expect(decide(request("bash", {}))).resolves.toBe(false);
  expect(calls).toHaveLength(2);
});

test("an abort gives false with one call", async () => {
  const { calls, ask } = fakeAsk([{ approved: false, reason: "aborted" }]);
  const decide = approval(null, ask);

  await expect(decide(request("bash", {}))).resolves.toBe(false);
  expect(calls).toHaveLength(1);
});

test("grantRequest lists the command labels and edits_inside_workspace: true", () => {
  const commands: ContractCommand[] = [
    { id: "unittest", argv: ["python", "-m", "unittest", "discover"], label: "python -m unittest discover", timeoutMs: 180_000, family: "python" },
    { id: "test", argv: ["bun", "test"], label: "bun test", timeoutMs: 180_000, family: "typescript" },
  ];

  const req = grantRequest(ROOT, commands);

  expect(req.name).toBe("session_grant");
  expect(req.arguments.workspace).toBe(ROOT);
  expect(req.arguments.commands).toEqual(["python -m unittest discover", "bun test"]);
  expect(req.arguments.edits_inside_workspace).toBe(true);
});

test("a directory junction inside the workspace that points outside still asks", async () => {
  const root = await mkdtemp(join(tmpdir(), "jarvis grant junction "));
  const outsideDir = await mkdtemp(join(tmpdir(), "jarvis grant outside "));
  await writeFile(join(outsideDir, "secret.txt"), "secret");
  try {
    await symlink(outsideDir, join(root, "link"), "junction");
    const { calls, ask } = fakeAsk();
    const decide = createGrantedApproval({
      workspace: root,
      grant: () => ({ workspace: root, edits: true, commandIds: [], grantedAt: "now" }),
      ask,
    });
    await expect(decide(request("edit_lines", { path: "link/secret.txt" }))).resolves.toBe(true);
    expect(calls).toHaveLength(1);
  } finally {
    await rm(root, { recursive: true, force: true });
    await rm(outsideDir, { recursive: true, force: true });
  }
});
