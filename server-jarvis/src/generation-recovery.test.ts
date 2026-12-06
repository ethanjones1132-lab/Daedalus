import { describe, expect, test } from "bun:test";
import { lengthLimitRecovery, repeatedReadRedirect, toolArgumentsComplete } from "./generation-recovery";

describe("oversized generation recovery", () => {
  test("a cut-off tool call is not applied and one smaller edit is offered", () => {
    expect(toolArgumentsComplete("{\"path\":\"tetris-remake/game.js\",\"content\":\"")).toBe(false);
    const first = lengthLimitRecovery({
      argumentsText: "{\"path\":\"tetris-remake/game.js\",\"content\":\"",
      verifiedPaths: ["tetris-remake/index.html", "tetris-remake/style.css"],
      nextAction: "Write tetris-remake/game.js.",
      used: false,
    });
    expect(first.retry).toBe(true);
    expect(first.message).toContain("not applied");
    expect(first.message).toContain("tetris-remake/style.css");
    expect(first.message).toContain("tetris-remake/game.js");
    const second = lengthLimitRecovery({
      argumentsText: "{\"path\":\"tetris-remake/game.js\",\"content\":\"",
      verifiedPaths: ["tetris-remake/index.html", "tetris-remake/style.css"],
      nextAction: "Write tetris-remake/game.js.",
      used: true,
    });
    expect(second.retry).toBe(false);
  });

  test("a complete tool call can still run", () => {
    const args = "{\"path\":\"tetris-remake/game.js\",\"content\":\"ok\"}";
    expect(toolArgumentsComplete(args)).toBe(true);
    expect(lengthLimitRecovery({
      argumentsText: args,
      verifiedPaths: [],
      nextAction: "Write tetris-remake/game.js.",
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
});
