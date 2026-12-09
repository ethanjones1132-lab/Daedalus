import { expect, test } from "bun:test";
import { getHarnessCommand } from "./commands";
import { buildCheckPlan, type WorkspaceFiles } from "./selector-checks";

const ROOT = "/workspace/project";
const PACKAGE_REQUEST = "Build a tally CLI with __init__.py and __main__.py";

function files(paths: Record<string, string>): WorkspaceFiles {
  return {
    has: (relativePath) => Object.prototype.hasOwnProperty.call(paths, relativePath),
    read: (relativePath) => paths[relativePath],
    files: () => Object.keys(paths),
  };
}

const packageFiles = () => files({
  "tally/__init__.py": "",
  "tally/core.py": "",
  "tests/test_core.py": "",
});

test("quickFixes: a Python package gets an unittest_dir check and no phantom gaps", () => {
  const plan = buildCheckPlan(ROOT, PACKAGE_REQUEST, packageFiles(), false, false, { quickFixes: true });
  expect(plan.requiredIds).toEqual(["python_unittest_dir"]);
  expect(plan.gaps).toEqual([]);
  const sensor = plan.manifest.sensors.find((item) => item.id === "python_unittest_dir");
  expect(sensor?.command_id).toBe("python_unittest_dir");

  const plain = buildCheckPlan(ROOT, PACKAGE_REQUEST, packageFiles(), false);
  expect(plain.gaps).toContain("__init__.py");
  expect(plain.gaps).toContain("__main__.py");
});

test("quickFixes: package and tests markers alone select Python", () => {
  const workspace = files({ "tally/__init__.py": "", "tests/test_core.py": "" });
  const plan = buildCheckPlan(ROOT, "fix the tally package", workspace, false, false, { quickFixes: true });
  expect(plan.requiredIds).toEqual(["python_unittest_dir"]);
  const plain = buildCheckPlan(ROOT, "fix the tally package", workspace, false);
  expect(plain.requiredIds).toEqual([]);
});

test("quickFixes: a named source without a marker joins the root families", () => {
  const workspace = files({ "Cargo.toml": "", "tests/test_core.py": "" });
  const plan = buildCheckPlan(ROOT, "fix src/helper.py", workspace, false, false, { quickFixes: true });
  expect(plan.gaps).toEqual([]);
  expect(plan.requiredIds).toContain("python_unittest_dir");
  const plain = buildCheckPlan(ROOT, "fix src/helper.py", workspace, false);
  expect(plain.gaps).toContain("src/helper.py");
});

test("quickFixes: a fresh Python build gets a Python check from the first segment", () => {
  const message = "Build a tally CLI as a package with tally/__init__.py and tally/__main__.py and a unittest suite under tests/";
  const plan = buildCheckPlan(ROOT, message, files({}), false, false, { quickFixes: true });
  expect(plan.requiredIds).toContain("python_unittest");
  expect(plan.gaps).not.toContain("tally/__init__.py");
  expect(plan.gaps).not.toContain("tally/__main__.py");
});

test("without quickFixes: a fresh Python build still treats named files as gaps", () => {
  const message = "Build a tally CLI as a package with tally/__init__.py and tally/__main__.py and a unittest suite under tests/";
  const plan = buildCheckPlan(ROOT, message, files({}), false, false);
  expect(plan.requiredIds).toEqual([]);
  expect(plan.gaps).toContain("tally/__init__.py");
  expect(plan.gaps).toContain("tally/__main__.py");
});

test("quickFixes: a non-empty workspace without a marker still treats a named file as a gap", () => {
  const plan = buildCheckPlan(ROOT, "fix tool.py", files({ "README.md": "" }), false, false, { quickFixes: true });
  expect(plan.gaps).toContain("tool.py");
  expect(plan.requiredIds).toEqual([]);
});

test("quickFixes: a tests package keeps the ordinary unittest command", () => {
  const workspace = files({
    "tally/__init__.py": "",
    "tests/__init__.py": "",
    "tests/test_core.py": "",
  });
  const plan = buildCheckPlan(ROOT, PACKAGE_REQUEST, workspace, false, false, { quickFixes: true });
  expect(plan.requiredIds).toEqual(["python_unittest"]);
});

test("python_unittest_dir reuses the unittest command and only adds the tests directory flags", () => {
  const original = getHarnessCommand("python_unittest");
  const directed = getHarnessCommand("python_unittest_dir");
  expect(original).toBeDefined();
  expect(directed).toBeDefined();
  expect(directed?.executable).toBe(original?.executable);
  expect(directed?.default_timeout_ms).toBe(original?.default_timeout_ms);
  expect(directed?.parse).toBe(original?.parse);
  expect(directed?.fixed_args).toEqual([...(original?.fixed_args ?? []), "-s", "tests"]);
});
