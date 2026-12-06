import { expect, test } from "bun:test";
import { mkdtempSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { recordDispatchRoute, recoverUnfinishedWork } from "./selector-checkpoints";
import { decideWorkspaceRoute } from "./selector-gate";

const TETRIS = "Hey bud, I want you to try and build me a remake of tetris that is fully comprehensive and plays in the browser. Be sure to include everything needed for the game to run completely, style it out with colors, contrast, and animated effects from CSS, then deliver it please";
const CONTINUE = "Continue through the build please";
const ENGINE = "Continue through the build please, youre on the game engine";
const WORKSPACE = "C:/work/home-base";

const unfinished = {
  workId: "work-tetris",
  objective: TETRIS,
  workspace: WORKSPACE,
};

const eligible = {
  eligible: true,
  explicitMode: "orchestrated" as const,
  workspace: WORKSPACE,
};

test("saved prompts and route controls choose selector or direct", () => {
  const cases = [
    {
      name: "original tetris build",
      input: { ...eligible, message: TETRIS },
      route: "selector",
      reason: "artifact_request",
      objective: TETRIS,
      readOnly: false,
      workId: null,
    },
    {
      name: "continue resumes the saved objective",
      input: { ...eligible, message: CONTINUE, unfinished },
      route: "selector",
      reason: "resume_unfinished",
      objective: TETRIS,
      readOnly: false,
      workId: "work-tetris",
    },
    {
      name: "engine nudge resumes the same objective",
      input: { ...eligible, message: ENGINE, unfinished },
      route: "selector",
      reason: "resume_unfinished",
      objective: TETRIS,
      readOnly: false,
      workId: "work-tetris",
    },
    {
      name: "how do I build this stays direct",
      input: { ...eligible, message: "How do I build this?", unfinished },
      route: "direct",
      reason: "question",
      objective: null,
      readOnly: false,
      workId: null,
    },
    {
      name: "explain the failure stays direct",
      input: { ...eligible, message: "Explain why the build failed", unfinished },
      route: "direct",
      reason: "question",
      objective: null,
      readOnly: false,
      workId: null,
    },
    {
      name: "read-only audit does not inherit unfinished work",
      input: {
        ...eligible,
        message: 'Audit "D:/lab/stock.py" and say which changes to make later. Do not edit it.',
        unfinished,
      },
      route: "selector",
      reason: "read_only_work",
      objective: 'Audit "D:/lab/stock.py" and say which changes to make later. Do not edit it.',
      readOnly: true,
      workId: null,
    },
    {
      name: "unrelated write starts new work",
      input: {
        ...eligible,
        message: "Write `reorder.txt` for items at 5 or under.",
        unfinished,
      },
      route: "selector",
      reason: "explicit_work",
      objective: "Write `reorder.txt` for items at 5 or under.",
      readOnly: false,
      workId: null,
    },
    {
      name: "continue without unfinished work stays direct",
      input: { ...eligible, message: "continue" },
      route: "direct",
      reason: "continuation_without_work",
      objective: null,
      readOnly: false,
      workId: null,
    },
    {
      name: "continue in another workspace does not inherit",
      input: { ...eligible, message: CONTINUE, workspace: "C:/work/other", unfinished },
      route: "direct",
      reason: "continuation_without_work",
      objective: null,
      readOnly: false,
      workId: null,
    },
    {
      name: "explicit direct mode wins",
      input: { ...eligible, message: TETRIS, explicitMode: "direct" as const },
      route: "direct",
      reason: "explicit_direct_mode",
      objective: null,
      readOnly: false,
      workId: null,
    },
    {
      name: "explicit read-only permission blocks writes",
      input: { ...eligible, message: TETRIS, readOnlyPermission: true },
      route: "selector",
      reason: "permission_read_only",
      objective: TETRIS,
      readOnly: true,
      workId: null,
    },
    {
      name: "ineligible backend stays direct",
      input: { ...eligible, message: TETRIS, eligible: false },
      route: "direct",
      reason: "not_eligible",
      objective: null,
      readOnly: false,
      workId: null,
    },
  ];

  for (const item of cases) {
    const decision = decideWorkspaceRoute(item.input);
    expect({ name: item.name, ...decision }).toEqual({
      name: item.name,
      route: item.route,
      reason: item.reason,
      objective: item.objective,
      readOnly: item.readOnly,
      workId: item.workId,
    });
  }
});

test("a dispatch record survives a question and a continuation, and a new request replaces it", () => {
  const dbPath = join(mkdtempSync(join(tmpdir(), "jarvis-route-")), "state.db");
  const sessionId = "795c2271-4558-4fb6-a24e-b0cf6a52df57";
  const first = decideWorkspaceRoute({ ...eligible, message: TETRIS });
  const recorded = recordDispatchRoute({ sessionId, workspace: WORKSPACE, decision: first, dbPath });
  expect(recorded.workId).toBeTruthy();
  expect(recoverUnfinishedWork(sessionId, WORKSPACE, dbPath)).toEqual({
    workId: recorded.workId,
    objective: TETRIS,
    workspace: WORKSPACE,
  });

  const question = decideWorkspaceRoute({
    ...eligible,
    message: "How do I build this?",
    unfinished: recoverUnfinishedWork(sessionId, WORKSPACE, dbPath),
  });
  recordDispatchRoute({ sessionId, workspace: WORKSPACE, decision: question, dbPath });
  expect(recoverUnfinishedWork(sessionId, WORKSPACE, dbPath)?.objective).toBe(TETRIS);

  const nudge = decideWorkspaceRoute({
    ...eligible,
    message: ENGINE,
    unfinished: recoverUnfinishedWork(sessionId, WORKSPACE, dbPath),
  });
  expect(nudge.reason).toBe("resume_unfinished");
  recordDispatchRoute({ sessionId, workspace: WORKSPACE, decision: nudge, dbPath });
  expect(recoverUnfinishedWork(sessionId, WORKSPACE, dbPath)?.workId).toBe(recorded.workId);

  const unrelated = decideWorkspaceRoute({
    ...eligible,
    message: "Write `reorder.txt` for items at 5 or under.",
    unfinished: recoverUnfinishedWork(sessionId, WORKSPACE, dbPath),
  });
  recordDispatchRoute({ sessionId, workspace: WORKSPACE, decision: unrelated, dbPath });
  const replaced = recoverUnfinishedWork(sessionId, WORKSPACE, dbPath);
  expect(replaced?.objective).toBe("Write `reorder.txt` for items at 5 or under.");
  expect(replaced?.workId).not.toBe(recorded.workId);
  expect(recoverUnfinishedWork(sessionId, "C:/work/other", dbPath)).toBeUndefined();
});
