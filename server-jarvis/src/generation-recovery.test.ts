import { describe, expect, test } from "bun:test";
import { lengthLimitRecovery, repeatedInspectionCall, repeatedInspectionRedirect, repeatedReadRedirect, toolArgumentsComplete } from "./generation-recovery";

describe("oversized generation recovery", () => {
  test("a cut-off tool call is not applied and one smaller edit is offered", () => {
    expect(toolArgumentsComplete("{\"path\":\"tetris-remake/game.js\",\"content\":\"")).toBe(false);
    const first = lengthLimitRecovery({
      argumentsText: "{\"path\":\"tetris-remake/game.js\",\"content\":\"",
      lastConfirmedEffect: { path: "tetris-remake/style.css", sha256: "abcdef1234567890" },
      used: false,
    });
    expect(first.retry).toBe(true);
    expect(first.message).toContain("Your last reply was cut off before a valid action.");
    expect(first.message).toContain("Last confirmed effect: tetris-remake/style.css + abcdef12.");
    expect(first.message).toContain("No tool was run and no file changed.");
    expect(first.message).toContain("Make one smaller, independently valid edit now.");
    const second = lengthLimitRecovery({
      argumentsText: "{\"path\":\"tetris-remake/game.js\",\"content\":\"",
      lastConfirmedEffect: { path: "tetris-remake/style.css", sha256: "abcdef1234567890" },
      used: true,
    });
    expect(second.retry).toBe(false);
  });

  test("a complete tool call can still run", () => {
    const args = "{\"path\":\"tetris-remake/game.js\",\"content\":\"ok\"}";
    expect(toolArgumentsComplete(args)).toBe(true);
    expect(lengthLimitRecovery({
      argumentsText: args,
      used: false,
    }).retry).toBe(false);
  });

  test("only the first repeated read of an already supplied range redirects", () => {
    const seen = [{ path: "tetris-remake/style.css", start: 1, end: 40 }];
    const first = repeatedReadRedirect({
      path: "tetris-remake/style.css",
      start: 10,
      end: 30,
      seen,
      missing: ["tetris-remake/game.js"],
      used: false,
    });
    expect(first.redirect).toBe(true);
    expect(first.note).toContain("tetris-remake/game.js");
    const extending = repeatedReadRedirect({
      path: "tetris-remake/style.css",
      start: 30,
      end: 70,
      seen,
      missing: ["tetris-remake/game.js"],
      used: false,
    });
    expect(extending.redirect).toBe(false);
    const second = repeatedReadRedirect({
      path: "tetris-remake/style.css",
      start: 10,
      end: 30,
      seen,
      missing: ["tetris-remake/game.js"],
      used: true,
    });
    expect(second.redirect).toBe(false);
  });

  test("two consecutive redundant inspection requests redirect once", () => {
    const firstRead = repeatedReadRedirect({
      path: "tetris-remake/style.css", start: 1, end: 40, seen: [], missing: ["engine.js"], used: false,
    });
    const secondRead = repeatedReadRedirect({
      path: "tetris-remake/style.css", start: 10, end: 30,
      seen: [{ path: "tetris-remake/style.css", start: 1, end: 40 }], missing: ["engine.js"], used: false,
    });
    const thirdRead = repeatedReadRedirect({
      path: "tetris-remake/style.css", start: 10, end: 30,
      seen: [{ path: "tetris-remake/style.css", start: 1, end: 40 }], missing: ["engine.js"], used: false,
    });
    expect(firstRead.redirect).toBe(false);
    expect(secondRead.redirect).toBe(true);
    expect(thirdRead.redirect).toBe(true);
    expect(repeatedInspectionRedirect({
      previousRequestRedundant: secondRead.redirect,
      currentRequestRedundant: thirdRead.redirect,
      missing: ["engine.js"],
      used: false,
    })).toEqual({
      redirect: true,
      note: "You have already seen this. Still missing: engine.js. Make the change now, or finish with the exact blocker.",
    });
    expect(repeatedInspectionRedirect({
      previousRequestRedundant: true, currentRequestRedundant: true, missing: ["engine.js"], used: true,
    }).redirect).toBe(false);
    expect(repeatedInspectionRedirect({
      previousRequestRedundant: true, currentRequestRedundant: true, missing: [], used: false,
    }).redirect).toBe(false);
  });

  test("identical read-only tools are tracked within the Direct turn", () => {
    const seen = new Set<string>();
    expect(repeatedInspectionCall({ name: "grep", args: { pattern: "color", path: "src" }, seen })).toBe(false);
    expect(repeatedInspectionCall({ name: "grep", args: { path: "src", pattern: "color" }, seen })).toBe(true);
    expect(repeatedInspectionCall({ name: "grep", args: { pattern: "engine" }, seen })).toBe(false);
    expect(repeatedInspectionCall({ name: "glob", args: { pattern: "*.css" }, seen })).toBe(false);
  });
});
