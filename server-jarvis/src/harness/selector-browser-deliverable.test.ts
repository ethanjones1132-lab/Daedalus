import { describe, expect, test } from "bun:test";
import { browserDependencyReceipt, browserInteractionReceipt, deriveContract, evaluateContract } from "./selector-contract";
import { buildCheckPlan, type WorkspaceFiles } from "./selector-checks";
import { fingerprintTextFiles } from "./selector-verify";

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

  test("an empty workspace browser request yields entry, dependency and interaction requirements", () => {
    const contract = deriveContract({ request: REQUEST, audit: false, readOnly: false, requiredVerifierIds: [] });
    expect(contract.requirements.map((item) => item.id)).toEqual(["R-entry", "R-deps", "R-interaction", "R-layout"]);
    expect(contract.requirements.find((item) => item.id === "R-layout")?.verifierIds).toEqual(["browser_layout"]);
    const browserProject = deriveContract({ request: REQUEST, audit: false, readOnly: false, requiredVerifierIds: ["bun_typecheck"] });
    expect(browserProject.requirements.map((item) => item.id)).toEqual(["R-entry", "R-deps", "R-interaction", "R-layout"]);
  });

  test("a non-browser artifact selects checks for its type, and unsupported ones stay unverified", () => {
    const projectSource: Record<string, string> = {
      "package.json": JSON.stringify({ scripts: { typecheck: "tsc --noEmit" }, devDependencies: { vitest: "1" } }),
      "src/cli.test.ts": "test('cli', () => {});",
    };
    const projectFiles: WorkspaceFiles = {
      has: (file) => Object.hasOwn(projectSource, file),
      read: (file) => projectSource[file],
      files: () => Object.keys(projectSource),
    };
    const request = "Create a CLI script";
    const plan = buildCheckPlan("/workspace/cli", request, projectFiles, false);
    const contract = deriveContract({ request, audit: false, readOnly: false, requiredVerifierIds: plan.requiredIds });
    expect(contract.requirements.map((item) => item.id)).toEqual(["R-bun_typecheck", "R-vitest_run", "R-cli"]);
    const sensorReceipts = plan.requiredIds.map((id) => ({
      verifierId: id, requirementIds: [`R-${id}`], inputFingerprint: "", outcome: "pass" as const,
      fresh: true, evidenceRef: id,
    }));
    const sensorDecision = evaluateContract(contract, { writes: [], reads: [], findings: "" }, sensorReceipts);
    expect(sensorDecision.states["R-bun_typecheck"]).toBe("verified");
    expect(sensorDecision.states["R-vitest_run"]).toBe("verified");
    expect(sensorDecision.states["R-cli"]).toBe("unverified");

    const unsupported = deriveContract({ request, audit: false, readOnly: false, requiredVerifierIds: ["cli_behavior"] });
    const unsupportedDecision = evaluateContract(unsupported, { writes: [], reads: [], findings: "" }, [{
      verifierId: "cli_behavior", requirementIds: ["R-cli"], inputFingerprint: "", outcome: "pass", fresh: true, evidenceRef: "unsupported",
    }]);
    expect(unsupportedDecision.states["R-cli_behavior"]).toBe("unverified");

    const textPlan = buildCheckPlan("/workspace/text", "Write notes.md", projectFiles, false);
    expect(textPlan.artifactPath).toBe("notes.md");
    const textContract = deriveContract({
      request: "Write notes.md", audit: false, readOnly: false, artifactPath: textPlan.artifactPath,
      requiredVerifierIds: textPlan.requiredIds,
    });
    expect(textContract.requirements[0]?.verifierIds).toEqual(["artifact:notes.md"]);
    const withoutReadBack = evaluateContract(textContract, {
      writes: ["notes.md"], reads: ["notes.md"], findings: "wrote notes",
    });
    expect(withoutReadBack.states["R-artifact"]).toBe("unverified");
    const withReadBack = evaluateContract(textContract, {
      writes: ["notes.md"], reads: ["notes.md"], findings: "wrote notes", provenBasenames: ["notes.md"],
    });
    expect(withReadBack.states["R-artifact"]).toBe("verified");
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

  test("receipts bind to the tested file hashes, and a later write makes them stale", () => {
    const contract = deriveContract({ request: REQUEST, audit: false, readOnly: false, requiredVerifierIds: [] });
    const original = [{ path: "index.html", text: "<main>before</main>" }];
    const fingerprint = fingerprintTextFiles(original);
    const receipt = {
      verifierId: "browser_entry", requirementIds: ["R-entry"], inputFingerprint: fingerprint,
      outcome: "pass" as const, fresh: true, evidenceRef: "Loaded index.html",
    };
    const current = evaluateContract(contract, {
      writes: ["index.html"], reads: [], findings: "", fingerprint,
    }, [receipt]);
    expect(current.states["R-entry"]).toBe("verified");

    const updated = [{ path: "index.html", text: "<main>after</main>" }];
    const afterWrite = evaluateContract(contract, {
      writes: ["index.html"], reads: [], findings: "", fingerprint: fingerprintTextFiles(updated),
    }, [receipt]);
    expect(afterWrite.states["R-entry"]).not.toBe("verified");
    expect(afterWrite.visible).toContain("R-entry browser_entry: stale");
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
