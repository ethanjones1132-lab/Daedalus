import { describe, expect, test } from "bun:test";
import { browserDependencyReceipt, deriveContract, evaluateContract } from "./selector-contract";

const REQUEST = "Hey bud, I want you to try and build me a remake of tetris that is fully comprehensive and plays in the browser.";

describe("browser deliverable requirements", () => {
  test("an empty workspace still names the entry, its dependencies, and an interaction", () => {
    const contract = deriveContract({ request: REQUEST, audit: false, readOnly: false, requiredVerifierIds: [] });
    expect(contract.requirements.map((item) => item.id)).toEqual(["R-entry", "R-deps", "R-interaction"]);
  });

  test("a missing script and a stale pass leave the deliverable open", () => {
    const contract = deriveContract({ request: REQUEST, audit: false, readOnly: false, requiredVerifierIds: [] });
    const files = [
      { path: "tetris-remake/index.html", text: '<script src="game.js"></script>' },
      { path: "tetris-remake/style.css", text: "body{}" },
    ];
    const fingerprint = "current";
    const deps = browserDependencyReceipt(files, fingerprint);
    expect(deps.outcome).toBe("missing");
    expect(deps.evidenceRef).toContain("tetris-remake/game.js");
    const open = evaluateContract(
      contract,
      { writes: ["tetris-remake/index.html", "tetris-remake/style.css"], reads: [], findings: "", fingerprint },
      [deps],
    );
    expect(open.states["R-deps"]).not.toBe("verified");
    expect(open.states["R-interaction"]).toBe("open");
    expect(open.terminal).toBe("partial");

    const stale = evaluateContract(
      contract,
      { writes: files.map((file) => file.path), reads: [], findings: "", provenBasenames: ["index.html"], fingerprint: "current" },
      [{
        verifierId: "browser_interaction",
        requirementIds: ["R-interaction"],
        inputFingerprint: "previous",
        outcome: "pass",
        fresh: true,
        evidenceRef: "old-run",
      }],
    );
    expect(stale.states["R-interaction"]).toBe("open");
  });

  test("a question does not become a browser deliverable", () => {
    const contract = deriveContract({
      request: "How do I build this?",
      audit: false,
      readOnly: false,
      requiredVerifierIds: [],
    });
    expect(contract.requirements).toEqual([]);
  });
});
