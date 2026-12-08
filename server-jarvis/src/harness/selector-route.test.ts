import { expect, test } from "bun:test";
import { mkdtempSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { recordDispatchRoute, recoverUnfinishedWork } from "./selector-checkpoints";
import { decideWorkspaceRoute } from "./selector-gate";

const TETRIS = "Hey bud, I want you to try and build me a remake of tetris that is fully comprehensive and plays in the browser. Be sure to include everything needed for the game to run completely, style it out with colors, contrast, and animated effects from CSS, then deliver it please. You were working on this previously and there may already be files for HTML and CSS, if not then please create them.";
const NIGHT_SHIFT = "Build and deliver a polished, original falling-block puzzle called Night Shift that plays offline in the browser. Give it a distinctive arcade cabinet design, responsive controls, scoring, pause and restart, and satisfying visual feedback. Include everything it needs in this workspace and tell me how to play.";
const CONTINUE = "continue";
const ENGINE = "The HTML and CSS are there but the game engine is missing. Write the JavaScript engine so the game actually runs.";
const POLITE_BUILD = "Can you build me a game in this workspace?";
const BUILD_WITH_QUESTION = "Build me a game in this workspace. Can it run offline?";
const QUESTION_WITH_FIX = "Is the build failing? Fix it.";
const LOADER_AUDIT = "audit src/loader.py";
const WORKSPACE_POEM = "Write a poem about the game in poem.txt.";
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

test("routes the December 6 prompts and controls", () => {
  const cases = [
    {
      name: "original tetris build",
      input: { ...eligible, message: TETRIS },
      route: "selector",
      reason: "work_request",
      objective: TETRIS,
      readOnly: false,
      workId: null,
    },
    {
      name: "Night Shift build",
      input: { ...eligible, message: NIGHT_SHIFT },
      route: "selector",
      reason: "work_request",
      objective: NIGHT_SHIFT,
      readOnly: false,
      workId: null,
    },
    {
      name: "engine request starts work without an unfinished objective",
      input: { ...eligible, message: ENGINE },
      route: "selector",
      reason: "work_request",
      objective: ENGINE,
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
      name: "engine continuation resumes the saved objective",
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
      name: "a question about choosing a language stays direct",
      input: { ...eligible, message: "Should I build the game in Rust?" },
      route: "direct",
      reason: "question",
      objective: null,
      readOnly: false,
      workId: null,
    },
    {
      name: "an imperative fix after a question starts work",
      input: { ...eligible, message: QUESTION_WITH_FIX },
      route: "selector",
      reason: "work_request",
      objective: QUESTION_WITH_FIX,
      readOnly: false,
      workId: null,
    },
    {
      name: "a follow-up question about a fix stays direct",
      input: { ...eligible, message: "Is the build failing? Should I fix it?" },
      route: "direct",
      reason: "question",
      objective: null,
      readOnly: false,
      workId: null,
    },
    {
      name: "a polite build request starts work",
      input: { ...eligible, message: POLITE_BUILD },
      route: "selector",
      reason: "work_request",
      objective: POLITE_BUILD,
      readOnly: false,
      workId: null,
    },
    {
      name: "a follow-up question keeps the preceding build request",
      input: { ...eligible, message: BUILD_WITH_QUESTION },
      route: "selector",
      reason: "work_request",
      objective: BUILD_WITH_QUESTION,
      readOnly: false,
      workId: null,
    },
    {
      name: "a poem about a workspace topic stays in chat",
      input: { ...eligible, message: "Write a poem about the game." },
      route: "direct",
      reason: "question",
      objective: null,
      readOnly: false,
      workId: null,
    },
    {
      name: "a poem requested in a file starts work",
      input: { ...eligible, message: WORKSPACE_POEM },
      route: "selector",
      reason: "work_request",
      objective: WORKSPACE_POEM,
      readOnly: false,
      workId: null,
    },
    {
      name: "audit a source file with read-only access",
      input: { ...eligible, message: LOADER_AUDIT },
      route: "selector",
      reason: "read_only",
      objective: LOADER_AUDIT,
      readOnly: true,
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
      reason: "read_only",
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
      reason: "new_objective",
      objective: "Write `reorder.txt` for items at 5 or under.",
      readOnly: false,
      workId: null,
    },
    {
      name: "continue without unfinished work stays direct",
      input: { ...eligible, message: "continue" },
      route: "direct",
      reason: "question",
      objective: null,
      readOnly: false,
      workId: null,
    },
    {
      name: "continue in another workspace does not inherit",
      input: { ...eligible, message: CONTINUE, workspace: "C:/work/other", unfinished },
      route: "direct",
      reason: "question",
      objective: null,
      readOnly: false,
      workId: null,
    },
    {
      name: "explicit direct mode wins",
      input: { ...eligible, message: TETRIS, explicitMode: "direct" as const },
      route: "direct",
      reason: "explicit_mode",
      objective: null,
      readOnly: false,
      workId: null,
    },
    {
      name: "explicit read-only permission blocks writes",
      input: { ...eligible, message: TETRIS, readOnlyPermission: true },
      route: "selector",
      reason: "read_only",
      objective: TETRIS,
      readOnly: true,
      workId: null,
    },
    {
      name: "ineligible backend stays direct",
      input: { ...eligible, message: TETRIS, eligible: false },
      route: "direct",
      reason: "question",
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
