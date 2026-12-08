import { Database } from "bun:sqlite";
import { expect, test } from "bun:test";
import { mkdtempSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import * as selectorHandoff from "./selector-handoff";
import {
  projectWorkHandoff,
  readWorkHandoff,
  recordWorkHandoff,
  recoverLegacyWorkspace,
  resumeWorkWrite,
} from "./selector-checkpoints";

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
