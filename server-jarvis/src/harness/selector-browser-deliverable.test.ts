import { describe, expect, test } from "bun:test";
import { browserDependencyReceipt, browserInteractionReceipt, deriveContract, evaluateContract } from "./selector-contract";
import { buildCheckPlan, type WorkspaceFiles } from "./selector-checks";

const REQUEST = "Hey bud, I want you to try and build me a remake of tetris that is fully comprehensive and plays in the browser.";

describe("browser deliverable requirements", () => {
  test("repairing an existing browser game keeps the browser checks", () => {
    const contract = deriveContract({
      request: "Repair the existing Night Shift browser game for phones.",
      audit: false, readOnly: false, requiredVerifierIds: [],
    });
    expect(contract.requirements.flatMap(item => item.verifierIds)).toContain("browser_interaction");
  });

  test("a fresh static browser project selects the browser contract instead of claiming no supported check", () => {
    const source: Record<string, string> = {};
    const files: WorkspaceFiles = {
      has: (name) => Object.hasOwn(source, name),
      read: (name) => source[name],
      files: () => Object.keys(source),
    };
    const plan = buildCheckPlan("/workspace/game", REQUEST, files, false);
    expect(plan.requiredIds).toEqual([]);
    expect(plan.gaps).toEqual([]);
    expect(plan.manifest.sensors).toEqual([]);
  });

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

  test("source patterns and inline handlers cannot certify real interaction", () => {
    const fingerprint = "fixture-v1";
    const working = [
      { path: "index.html", text: '<main><canvas id="board"></canvas><button id="start">Start</button><script src="game.js"></script></main>' },
      { path: "game.js", text: 'const board = document.querySelector("#board"); document.querySelector("#start").addEventListener("click", () => { board.dataset.running = "true"; });' },
    ];
    const interaction = browserInteractionReceipt(working, fingerprint);
    const dependencies = browserDependencyReceipt(working, fingerprint);
    expect(interaction.outcome).toBe("missing");
    expect(interaction.fresh).toBe(false);
    expect(interaction.evidenceRef).toContain("browser interaction was not run");
    expect(dependencies.outcome).toBe("pass");
    const broken = [
      { path: "index.html", text: '<main><canvas></canvas><button id="start">Start</button><script src="game.js"></script></main>' },
      { path: "game.js", text: 'const canvas = document.querySelector("canvas");' },
    ];
    const brokenReceipt = browserInteractionReceipt(broken, fingerprint);
    expect(brokenReceipt.outcome).toBe("missing");
    expect(brokenReceipt.evidenceRef).toContain("browser interaction was not run");
    expect(browserInteractionReceipt([
      { path: "index.html", text: '<main><canvas></canvas><button id="start">Start</button><script src="game.js"></script></main>' },
      { path: "game.js", text: 'document.addEventListener("keydown", () => {});' },
    ], fingerprint).outcome).toBe("missing");
    expect(browserInteractionReceipt([
      { path: "index.html", text: '<main><canvas></canvas><button onclick="">Start</button></main>' },
    ], fingerprint).outcome).toBe("missing");
  });
});
