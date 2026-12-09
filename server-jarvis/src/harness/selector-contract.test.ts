import { expect, test } from "bun:test";
import { decideCompletion } from "./selector-gate";
import {
  deriveBrowserContract, deriveContract, evaluateContract, proposeRequirements,
  type CheckReceipt, type TaskContract,
} from "./selector-contract";

const pricingRequest = "Update the pricing module, the CLI, and the README. Half a cent rounds up.";

function pricingContract(): TaskContract {
  return deriveContract({
    request: pricingRequest,
    audit: false,
    readOnly: false,
    requiredVerifierIds: ["python_unittest"],
  });
}

function pass(verifierId: string, requirementIds: string[], fingerprint = "manifest-a"): CheckReceipt {
  return {
    verifierId,
    requirementIds,
    inputFingerprint: fingerprint,
    outcome: "pass",
    fresh: true,
    evidenceRef: verifierId,
  };
}

test("a green pricing suite leaves a missing README partial", () => {
  const contract = pricingContract();
  const decision = evaluateContract(contract, {
    writes: ["pricing.py", "cli.py"],
    reads: ["pricing.py"],
    findings: "pricing tests passed",
  }, [pass("python_unittest", ["R-python_unittest"])]);
  expect(decision.states["R-python_unittest"]).toBe("verified");
  expect(decision.states["R-readme"]).toBe("open");
  expect(decision.terminal).toBe("partial");
  expect(decideCompletion({
    deliverables: [{ id: "D1", text: "pricing rounds half up", status: "done" }],
    readOnly: false, planning: false, wrote: true, gaps: [], fullPass: true,
    contract: decision,
  }).ok).toBe(false);
});

test("the same suite without a contract is the recorded false success", () => {
  expect(decideCompletion({
    deliverables: [{ id: "D1", text: "pricing rounds half up", status: "done" }],
    readOnly: false, planning: false, wrote: true, gaps: [], fullPass: true,
  }).ok).toBe(true);
});

test("a fully verified browser contract can close without command sensors", () => {
  const contract = deriveContract({
    request: "Create a browser game.", audit: false, readOnly: false, requiredVerifierIds: [],
  });
  const complete = evaluateContract(contract, {
    writes: ["index.html", "game.js"], reads: [], findings: "Done D1: created the playable game.",
  }, [
    pass("browser_entry", ["R-entry"]),
    pass("browser_dependencies", ["R-deps"]),
    pass("browser_interaction", ["R-interaction"]),
    pass("browser_layout", ["R-layout"]),
  ]);
  expect(decideCompletion({
    deliverables: [{ id: "D1", text: "created the playable game", status: "done" }],
    readOnly: false, planning: false, wrote: true, gaps: ["this workspace has no supported check"],
    fullPass: false, requiredChecks: false, contract: complete,
  })).toEqual({ ok: true });
});

test("reading the HTML cannot substitute for the browser loading the entry", () => {
  const contract = deriveContract({
    request: "Create a browser game.", audit: false, readOnly: false, requiredVerifierIds: [],
  });
  const decision = evaluateContract(contract, {
    writes: ["index.html"], reads: ["index.html"], provenBasenames: ["index.html"], findings: "",
  }, [
    { ...pass("browser_entry", ["R-entry"]), outcome: "fail" },
    pass("browser_dependencies", ["R-deps"]),
    pass("browser_interaction", ["R-interaction"]),
    pass("browser_layout", ["R-layout"]),
  ]);
  expect(decision.states["R-entry"]).not.toBe("verified");
  expect(decision.terminal).toBe("partial");
});

test("a browser contract without an interaction receipt stays incomplete", () => {
  const contract = deriveContract({
    request: "Create a browser game.", audit: false, readOnly: false, requiredVerifierIds: [],
  });
  const missingInteraction = evaluateContract(contract, {
    writes: ["index.html", "game.js"], reads: [], findings: "Done D1: created the game.",
    provenBasenames: ["index.html"],
  }, [
    pass("browser_entry", ["R-entry"]),
    pass("browser_dependencies", ["R-deps"]),
    pass("browser_layout", ["R-layout"]),
  ]);
  expect(missingInteraction.terminal).toBe("partial");
  expect(decideCompletion({
    deliverables: [{ id: "D1", text: "created the game", status: "done" }],
    readOnly: false, planning: false, wrote: true, gaps: [], fullPass: false,
    requiredChecks: false, contract: missingInteraction,
  }).ok).toBe(false);
});

test("a fabricated verifier or a rewritten id cannot close an item", () => {
  const contract = pricingContract();
  const fabricated = evaluateContract(contract, { writes: [], reads: [], findings: "" }, [
    pass("invented_suite", ["R-python_unittest", "R-readme", "R-cli"]),
  ]);
  expect(fabricated.states["R-python_unittest"]).not.toBe("verified");
  expect(fabricated.states["R-readme"]).not.toBe("verified");
  const rewritten = evaluateContract(contract, { writes: [], reads: [], findings: "" }, [
    pass("python_unittest", ["R-python_unittest-renamed"]),
  ]);
  expect(rewritten.states["R-python_unittest"]).toBe("open");
  const proposed = proposeRequirements(contract, [{
    id: "R-python_unittest",
    source: "model",
    mode: "implementation",
    verifierIds: ["invented_suite"],
  }]);
  expect(proposed.requirements.find((item) => item.id === "R-python_unittest")?.verifierIds).toEqual(["python_unittest"]);
  expect(proposed.revision).toBe(contract.revision);
});

test("a CLI failure and a valid README are reported separately", () => {
  const contract = pricingContract();
  const decision = evaluateContract(contract, {
    writes: ["README.md"],
    reads: ["README.md"],
    findings: "README names the rounding rule",
    provenBasenames: ["README.md"],
  }, [
    { ...pass("cli_behavior", ["R-cli"]), outcome: "fail", fresh: true },
  ]);
  expect(decision.states["R-cli"]).toBe("unverified");
  expect(decision.states["R-readme"]).toBe("verified");
  expect(decision.visible.join(" ")).toContain("fail");
  expect(decision.terminal).toBe("partial");
});

test("a read-only audit can succeed while a failing check stays visible", () => {
  const contract = deriveContract({
    request: "Audit stock.py. Do not edit it.",
    audit: true,
    readOnly: true,
    requiredVerifierIds: ["python_unittest"],
  });
  const decision = evaluateContract(contract, {
    writes: [],
    reads: ["stock.py"],
    findings: "receive overwrites the stored quantity",
  }, [{
    verifierId: "read_coverage",
    requirementIds: ["R-audit"],
    inputFingerprint: "",
    outcome: "fail",
    fresh: true,
    evidenceRef: "python_unittest",
  }]);
  expect(decision.terminal).toBe("success");
  expect(decision.visible.join(" ")).toContain("fail");
});

test("a denied check stays blocked and a missing check stays visible", () => {
  const contract = pricingContract();
  const decision = evaluateContract(contract, { writes: ["pricing.py"], reads: [], findings: "" }, [
    { ...pass("python_unittest", ["R-python_unittest"]), outcome: "denied", fresh: true },
    { ...pass("cli_behavior", ["R-cli"]), outcome: "missing", fresh: false },
  ]);
  expect(decision.states["R-python_unittest"]).toBe("blocked");
  expect(decision.states["R-cli"]).toBe("unverified");
  expect(decision.visible.join(" ")).toContain("denied");
  expect(decision.visible.join(" ")).toContain("missing");
  expect(decision.terminal).toBe("partial");
});

test("a current artifact proof satisfies the requirement and a stale pass does not", () => {
  const contract = deriveContract({
    request: "Write README with the rounding rule.",
    audit: false,
    readOnly: false,
    artifactPath: "README.md",
    requiredVerifierIds: [],
  });
  const current = evaluateContract(contract, {
    writes: ["README.md"], reads: ["README.md"], findings: "wrote the rule", provenBasenames: ["README.md"],
  });
  expect(current.terminal).toBe("success");
  const stale = evaluateContract(pricingContract(), {
    writes: ["pricing.py"], reads: [], findings: "", fingerprint: "after-edit",
  }, [pass("python_unittest", ["R-python_unittest"], "before-edit")]);
  expect(stale.states["R-python_unittest"]).toBe("open");
  const empty = evaluateContract(pricingContract(), { writes: [], reads: [], findings: "" }, [
    { ...pass("python_unittest", ["R-python_unittest"]), outcome: "zero_tests", fresh: false },
  ]);
  expect(empty.states["R-python_unittest"]).toBe("unverified");
});

test("quickFixes: a requirement no check can observe does not block a verified suite", () => {
  const contract: TaskContract = {
    revision: 1,
    request: "Build a tally CLI with tests",
    requirements: [
      { id: "R-cli", text: "Verify the requested CLI behavior", source: "request", mode: "implementation", verifierIds: ["cli_behavior"] },
      { id: "R-bun_test", source: "request", mode: "implementation", verifierIds: ["bun_test"] },
    ],
  };
  const checkpoint = { writes: ["cli.ts"], reads: [], findings: "" };
  const receipts = [pass("bun_test", ["R-bun_test"])];
  const plain = evaluateContract(contract, checkpoint, receipts);
  expect(plain.states["R-cli"]).toBe("unverified");
  expect(plain.terminal).toBe("partial");
  expect(plain.gaps).toContain("R-cli is unverified");

  const fixed = evaluateContract(contract, checkpoint, receipts, { quickFixes: true });
  expect(fixed.states["R-cli"]).toBe("unverified");
  expect(fixed.terminal).toBe("success");
  expect(fixed.gaps).toEqual([]);
  expect(fixed.visible).toContain("R-cli: no check can observe this; not verified");
});

test("an explicit desktop-only browser request has no narrow-layout requirement", () => {
  const ids = (request: string) => deriveBrowserContract(request)?.requirements.map((requirement) => requirement.id);
  expect(ids("Build a desktop-only browser dashboard for the shop")).toEqual(["R-entry", "R-deps", "R-interaction"]);
  expect(ids("Create a browser game, desktop app only, no mobile")).toEqual(["R-entry", "R-deps", "R-interaction"]);
  expect(ids("Build a browser game with touch controls")).toContain("R-layout");
  expect(ids("Build a desktop-only browser game that also works on phones")).toContain("R-layout");
  expect(ids("Create a browser game with working controls")).toContain("R-layout");
});

test("browser repairs require narrow layout only when the request calls for it", () => {
  const ids = (request: string) => deriveBrowserContract(request)?.requirements.map((requirement) => requirement.id) ?? [];
  expect(ids("Fix the browser game controls")).not.toContain("R-layout");
  expect(ids("Polish the browser puzzle for responsive screens")).toContain("R-layout");
  expect(ids("Repair the browser game for touch input")).toContain("R-layout");
  expect(ids("Build a browser puzzle" )).toContain("R-layout");
  expect(ids("Fix the desktop-only browser game")).not.toContain("R-layout");
});
