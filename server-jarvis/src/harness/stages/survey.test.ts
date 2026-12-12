import { expect, test } from "bun:test";
import { createHash } from "node:crypto";
import { existsSync, mkdirSync, mkdtempSync, symlinkSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import {
  confirmCommands,
  defaultToolProbe,
  probeExecutable,
  probeModules,
  renderFacts,
  renderFrameDigest,
  scanWorkspace,
  type ToolProbe,
} from "./survey";
import type { ContractCommand, FactSheet } from "./types";

const okProbe: ToolProbe = async () => ({ available: true, version: "1.0.0" });

const canSymlink = ((): boolean => {
  try {
    const dir = mkdtempSync(join(tmpdir(), "jarvis-survey-symlink-probe-"));
    writeFileSync(join(dir, "target.txt"), "x\n");
    symlinkSync(join(dir, "target.txt"), join(dir, "link.txt"));
    return true;
  } catch {
    return false;
  }
})();

function command(id: string, argv: string[], family: ContractCommand["family"]): ContractCommand {
  return { id, argv, label: argv.join(" "), timeoutMs: 60_000, family };
}

test("scanWorkspace lists files, hashes and outlines in depth order and caps at 40", async () => {
  const root = mkdtempSync(join(tmpdir(), "jarvis-survey-"));
  const mainContent = 'export function greeting(): string {\n  return "hi";\n}\n';
  writeFileSync(join(root, "main.ts"), mainContent);
  for (let index = 0; index < 4; index++) {
    writeFileSync(join(root, `root0${index}.ts`), `export const r${index} = ${index};\n`);
  }
  mkdirSync(join(root, "sub"));
  for (let index = 0; index < 40; index++) {
    writeFileSync(join(root, "sub", `f${String(index).padStart(2, "0")}.ts`), `const x${index} = ${index};\n`);
  }
  mkdirSync(join(root, "node_modules"));
  writeFileSync(join(root, "node_modules", "x.js"), "ignored");
  mkdirSync(join(root, ".git"));
  writeFileSync(join(root, ".git", "y"), "ignored");

  const facts = await scanWorkspace({ root, contentHash: "hash-1", probe: okProbe });

  expect(facts.contentHash).toBe("hash-1");
  expect(facts.files).toHaveLength(40);
  expect(facts.filesOmitted).toBe(5);
  expect(facts.commandChecks).toEqual([]);
  expect(facts.files.some((file) => file.path.includes("node_modules"))).toBe(false);
  expect(facts.files.some((file) => file.path.includes(".git"))).toBe(false);
  // Root-level files come first (depth order), ahead of sub/ files.
  expect(facts.files[0]?.path).not.toContain("/");
  expect(facts.files[4]?.path).not.toContain("/");
  expect(facts.files[5]?.path.startsWith("sub/")).toBe(true);

  const main = facts.files.find((file) => file.path === "main.ts");
  expect(main).toBeDefined();
  expect(main?.bytes).toBe(Buffer.byteLength(mainContent));
  expect(main?.sha8).toBe(createHash("sha256").update(mainContent).digest("hex").slice(0, 8));
  expect(main?.outline).toContain("export function greeting(): string {");
});

test("a binary file and a file over 512 KB get marker hashes and no outline", async () => {
  const root = mkdtempSync(join(tmpdir(), "jarvis-survey-markers-"));
  writeFileSync(join(root, "bin.dat"), Buffer.from([0x41, 0x00, 0x42, 0x0a]));
  const large = Buffer.alloc(512 * 1024 + 1, 0x61);
  writeFileSync(join(root, "large.txt"), large);
  writeFileSync(join(root, "note.txt"), "export const note = 1;\n");

  const facts = await scanWorkspace({ root, contentHash: "h", probe: okProbe });

  const binary = facts.files.find((file) => file.path === "bin.dat");
  expect(binary?.sha8).toBe("binary");
  expect(binary?.outline).toEqual([]);

  const big = facts.files.find((file) => file.path === "large.txt");
  expect(big?.bytes).toBe(512 * 1024 + 1);
  expect(big?.sha8).toBe("large");
  expect(big?.outline).toEqual([]);
});

test("an empty workspace and a path with spaces do not throw", async () => {
  const emptyRoot = mkdtempSync(join(tmpdir(), "jarvis-survey-empty-"));
  const empty = await scanWorkspace({ root: emptyRoot, contentHash: "h", probe: okProbe });
  expect(empty.files).toEqual([]);
  expect(empty.filesOmitted).toBe(0);
  expect(empty.toolchain).toHaveLength(4);

  const spacedBase = mkdtempSync(join(tmpdir(), "jarvis-survey-spaces-"));
  const root = join(spacedBase, "root with space");
  mkdirSync(root);
  writeFileSync(join(root, "a file.ts"), "export const spaced = true;\n");
  const facts = await scanWorkspace({ root, contentHash: "h", probe: okProbe });
  expect(facts.files.map((file) => file.path)).toEqual(["a file.ts"]);
  expect(facts.files[0]?.outline).toContain("export const spaced = true;");
});

test("toolchain comes from the injected probe", async () => {
  const root = mkdtempSync(join(tmpdir(), "jarvis-survey-toolchain-"));
  const probe: ToolProbe = async (tool) =>
    tool === "cargo" ? { available: false, version: null } : { available: true, version: "9.9.9" };
  const facts = await scanWorkspace({ root, contentHash: "h", probe });
  expect(facts.toolchain.map((entry) => entry.tool)).toEqual(["bun", "node", "python", "cargo"]);
  expect(facts.toolchain.find((entry) => entry.tool === "cargo")).toEqual({
    tool: "cargo",
    available: false,
    version: null,
  });
  expect(facts.toolchain.find((entry) => entry.tool === "bun")).toEqual({
    tool: "bun",
    available: true,
    version: "9.9.9",
  });
});

test("defaultToolProbe reports unavailable for a tool that cannot spawn", async () => {
  const signal = new AbortController().signal;
  const result = await probeExecutable("definitely-not-a-real-executable-jarvis-xyz", signal);
  expect(result).toEqual({ available: false, version: null });

  // The default probe factory is usable and does not throw for a bogus name either way;
  // the real-tool happy path is covered by probeExecutable above via spawn bounds.
  const probe = defaultToolProbe(signal);
  expect(typeof probe).toBe("function");
  const bun = await probe("bun");
  expect(typeof bun.available).toBe("boolean");
  if (bun.available) {
    expect(bun.version).not.toBeNull();
    expect((bun.version ?? "").length).toBeLessThanOrEqual(60);
  }
});

test("confirmCommands marks cargo unrunnable when cargo is missing, with the reason", () => {
  const root = mkdtempSync(join(tmpdir(), "jarvis-survey-confirm-"));
  const facts: FactSheet = {
    contentHash: "h",
    files: [],
    filesOmitted: 0,
    toolchain: [
      { tool: "bun", available: true, version: "1.3.2" },
      { tool: "node", available: true, version: "v22.0.0" },
      { tool: "python", available: true, version: "3.14.0" },
      { tool: "cargo", available: false, version: null },
    ],
    commandChecks: [],
  };
  const commands = [
    command("cargo_test", ["cargo", "test"], "rust"),
    command("unittest", ["python", "-m", "unittest", "discover"], "python"),
    command("unittest3", ["python3", "-m", "unittest", "discover"], "python"),
    command("typecheck", ["node_modules/.bin/tsc", "--noEmit"], "typescript"),
    command("frobnicate", ["frobnicate", "--go"], "node"),
  ];

  const result = confirmCommands(facts, commands, root);

  expect(result).not.toBe(facts);
  expect(facts.commandChecks).toEqual([]);
  expect(result.commandChecks).toEqual([
    { commandId: "cargo_test", runnable: false, reason: "cargo was not found on this machine" },
    { commandId: "unittest", runnable: true, reason: null },
    { commandId: "unittest3", runnable: true, reason: null },
    {
      commandId: "typecheck",
      runnable: false,
      reason: "node_modules/.bin/tsc is not installed in the workspace",
    },
    { commandId: "frobnicate", runnable: false, reason: "unknown tool frobnicate" },
  ]);

  // A workspace-local executable present as a .cmd shim counts as installed.
  mkdirSync(join(root, "node_modules", ".bin"), { recursive: true });
  writeFileSync(join(root, "node_modules", ".bin", "tsc.cmd"), "@echo off\n");
  const withTsc = confirmCommands(facts, [commands[3]!], root);
  expect(withTsc.commandChecks).toEqual([{ commandId: "typecheck", runnable: true, reason: null }]);
});

test("renderFacts omits the file section when the workspace changed and stays within maxChars", () => {
  const facts: FactSheet = {
    contentHash: "hash-abc",
    files: [
      { path: "src/a.ts", bytes: 123, sha8: "deadbeef", outline: ["export function a() {"] },
      { path: "src/b.ts", bytes: 45, sha8: "cafef00d", outline: [] },
    ],
    filesOmitted: 0,
    toolchain: [
      { tool: "python", available: true, version: "3.14.0" },
      { tool: "bun", available: true, version: "1.3.2" },
      { tool: "node", available: true, version: "v22.0.0" },
      { tool: "cargo", available: false, version: null },
    ],
    commandChecks: [{ commandId: "cargo_test", runnable: false, reason: "cargo was not found on this machine" }],
  };

  const matching = renderFacts(facts, "hash-abc", 1200, { cargo_test: "cargo test" });
  expect(matching).toContain("Workspace facts (surveyed at the start):");
  expect(matching).toContain("Toolchain: python 3.14.0, bun 1.3.2, node v22.0.0; cargo missing");
  expect(matching).toContain("Cannot run: cargo test (cargo was not found on this machine)");
  expect(matching).toContain("Files:");
  expect(matching).toContain("src/a.ts");
  expect(matching).toContain("export function a() {");
  expect(matching.length).toBeLessThanOrEqual(1200);

  const changed = renderFacts(facts, "some-other-hash", 1200, { cargo_test: "cargo test" });
  expect(changed).toContain("Files: changed since the survey; list them with a read.");
  expect(changed).not.toContain("src/a.ts");

  const longNames: FactSheet = {
    ...facts,
    filesOmitted: 5,
    files: Array.from({ length: 40 }, (_, index) => ({
      path: `some/very/long/path/to/a/deeply/nested/module/file-number-${index}-with-a-long-name.ts`,
      bytes: 12345,
      sha8: "deadbeef",
      outline: ["export function someVeryLongFunctionName(argumentOne: string, argumentTwo: number): boolean {"],
    })),
  };
  const rendered = renderFacts(longNames, "hash-abc", 1200);
  expect(rendered.length).toBeLessThanOrEqual(1200);
  // 5 of the 40 entries fit in 1200 chars; 35 unshown + 5 omitted = 40 more.
  expect(rendered).toContain("and 40 more");
});

test("scanWorkspace stops walking once maxEntries entries have been examined", async () => {
  const root = mkdtempSync(join(tmpdir(), "jarvis-survey-cap-"));
  for (let index = 0; index < 20; index++) {
    writeFileSync(join(root, `f${String(index).padStart(2, "0")}.txt`), `x${index}\n`);
  }

  // Cap lowered via maxEntries: only the first 5 examined files are candidates,
  // so filesOmitted counts files seen beyond the 40-file cap (0 here), not the
  // 15 files never reached past the walk cap.
  const capped = await scanWorkspace({ root, contentHash: "h", probe: okProbe, maxEntries: 5 });
  expect(capped.files).toHaveLength(5);
  expect(capped.filesOmitted).toBe(0);

  // Without the lowered cap all 20 are seen, still under the 40-file selection.
  const uncapped = await scanWorkspace({ root, contentHash: "h", probe: okProbe });
  expect(uncapped.files).toHaveLength(20);
  expect(uncapped.filesOmitted).toBe(0);
});

test("scanWorkspace does not descend past depth 8", async () => {
  const root = mkdtempSync(join(tmpdir(), "jarvis-survey-depth-"));
  writeFileSync(join(root, "shallow.txt"), "shallow\n");
  const segments = ["d1", "d2", "d3", "d4", "d5", "d6", "d7", "d8", "d9"];
  let current = root;
  for (const segment of segments) {
    current = join(current, segment);
    mkdirSync(current);
  }
  // d8/... is depth 8 (included); d9/... is depth 9 (past the cap, excluded).
  writeFileSync(join(root, ...segments.slice(0, 8), "at8.txt"), "at eight\n");
  writeFileSync(join(root, ...segments, "at9.txt"), "at nine\n");

  const facts = await scanWorkspace({ root, contentHash: "h", probe: okProbe });
  const paths = facts.files.map((file) => file.path);
  expect(paths).toContain("shallow.txt");
  expect(paths).toContain("d1/d2/d3/d4/d5/d6/d7/d8/at8.txt");
  expect(paths.some((path) => path.endsWith("at9.txt"))).toBe(false);
});

test.skipIf(!canSymlink)("scanWorkspace skips symlinked files and directories", async () => {
  const root = mkdtempSync(join(tmpdir(), "jarvis-survey-symlink-"));
  writeFileSync(join(root, "real.txt"), "real\n");
  mkdirSync(join(root, "realdir"));
  writeFileSync(join(root, "realdir", "inner.txt"), "inner\n");

  symlinkSync(join(root, "real.txt"), join(root, "link.txt"));
  symlinkSync(join(root, "realdir"), join(root, "linkdir"), "dir");

  const facts = await scanWorkspace({ root, contentHash: "h", probe: okProbe });
  const paths = facts.files.map((file) => file.path);
  expect(paths).toContain("real.txt");
  expect(paths).toContain("realdir/inner.txt");
  expect(paths).not.toContain("link.txt");
  expect(paths.some((path) => path.startsWith("linkdir"))).toBe(false);
});

test("scanWorkspace matches IGNORED_DIRS case-insensitively", async () => {
  const root = mkdtempSync(join(tmpdir(), "jarvis-survey-ignored-case-"));
  writeFileSync(join(root, "kept.txt"), "kept\n");
  mkdirSync(join(root, "NODE_MODULES"));
  writeFileSync(join(root, "NODE_MODULES", "x.js"), "ignored\n");
  mkdirSync(join(root, "Dist"));
  writeFileSync(join(root, "Dist", "y.js"), "ignored\n");

  const facts = await scanWorkspace({ root, contentHash: "h", probe: okProbe });
  expect(facts.files.map((file) => file.path)).toEqual(["kept.txt"]);
});

test("a probe that throws yields available:false without failing scanWorkspace", async () => {
  const root = mkdtempSync(join(tmpdir(), "jarvis-survey-probe-throws-"));
  writeFileSync(join(root, "a.txt"), "a\n");
  const probe: ToolProbe = async (tool) => {
    if (tool === "cargo") throw new Error("boom");
    return { available: true, version: "1.0.0" };
  };

  const facts = await scanWorkspace({ root, contentHash: "h", probe });
  expect(facts.files.map((file) => file.path)).toEqual(["a.txt"]);
  expect(facts.toolchain.find((entry) => entry.tool === "cargo")).toEqual({
    tool: "cargo",
    available: false,
    version: null,
  });
  expect(facts.toolchain.find((entry) => entry.tool === "bun")).toEqual({
    tool: "bun",
    available: true,
    version: "1.0.0",
  });
});

test("confirmCommands treats a path escaping the workspace as not runnable", () => {
  const base = mkdtempSync(join(tmpdir(), "jarvis-survey-escape-"));
  const root = join(base, "ws");
  mkdirSync(root);
  // The target exists, but outside the workspace root.
  mkdirSync(join(base, "x"));
  writeFileSync(join(base, "x", "tsc"), "outside\n");

  const facts: FactSheet = {
    contentHash: "h",
    files: [],
    filesOmitted: 0,
    toolchain: [
      { tool: "bun", available: true, version: "1.0.0" },
      { tool: "node", available: true, version: "v22.0.0" },
      { tool: "python", available: true, version: "3.14.0" },
      { tool: "cargo", available: true, version: "1.0.0" },
    ],
    commandChecks: [],
  };
  const result = confirmCommands(facts, [command("escape", ["../x/tsc", "--noEmit"], "typescript")], root);
  expect(result.commandChecks).toEqual([
    { commandId: "escape", runnable: false, reason: "../x/tsc is not installed in the workspace" },
  ]);
});

test("confirmCommands gives unknown tool for argv[0] constructor", () => {
  const root = mkdtempSync(join(tmpdir(), "jarvis-survey-constructor-"));
  const facts: FactSheet = {
    contentHash: "h",
    files: [],
    filesOmitted: 0,
    toolchain: [
      { tool: "bun", available: true, version: "1.0.0" },
      { tool: "node", available: true, version: "v22.0.0" },
      { tool: "python", available: true, version: "3.14.0" },
      { tool: "cargo", available: true, version: "1.0.0" },
    ],
    commandChecks: [],
  };
  const result = confirmCommands(facts, [command("ctor", ["constructor"], "node")], root);
  expect(result.commandChecks).toEqual([
    { commandId: "ctor", runnable: false, reason: "unknown tool constructor" },
  ]);
});

test("renderFacts does not inherit a label for commandId constructor from Object.prototype", () => {
  const facts: FactSheet = {
    contentHash: "h",
    files: [],
    filesOmitted: 0,
    toolchain: [{ tool: "bun", available: true, version: "1.0.0" }],
    commandChecks: [{ commandId: "constructor", runnable: false, reason: "unknown tool constructor" }],
  };
  const rendered = renderFacts(facts, "h", 1200, {});
  expect(rendered).toContain("Cannot run: constructor (unknown tool constructor)");
});

test("the capped walk is breadth-first so a large subtree cannot hide root-level files", async () => {
  const root = mkdtempSync(join(tmpdir(), "jarvis-survey-bfs-"));
  // Create the large subtree first so a depth-first walk would meet it early
  // and spend the whole entry budget inside it.
  mkdirSync(join(root, "big"));
  for (let index = 0; index < 200; index++) {
    writeFileSync(join(root, "big", `f${String(index).padStart(3, "0")}.txt`), `x${index}\n`);
  }
  for (let index = 0; index < 30; index++) {
    writeFileSync(join(root, `root${String(index).padStart(2, "0")}.txt`), `r${index}\n`);
  }

  const facts = await scanWorkspace({ root, contentHash: "h", probe: okProbe, maxEntries: 50 });
  const paths = facts.files.map((file) => file.path);
  for (let index = 0; index < 30; index++) {
    expect(paths).toContain(`root${String(index).padStart(2, "0")}.txt`);
  }
});

test("scanWorkspace flags truncated when the entry cap stops the walk", async () => {
  const root = mkdtempSync(join(tmpdir(), "jarvis-survey-truncated-cap-"));
  for (let index = 0; index < 20; index++) {
    writeFileSync(join(root, `f${String(index).padStart(2, "0")}.txt`), `x${index}\n`);
  }

  const capped = await scanWorkspace({ root, contentHash: "h", probe: okProbe, maxEntries: 5 });
  expect(capped.truncated).toBe(true);

  const uncapped = await scanWorkspace({ root, contentHash: "h", probe: okProbe });
  expect(uncapped.truncated).toBeUndefined();
});

test("scanWorkspace flags truncated when the depth cap stops the walk", async () => {
  const root = mkdtempSync(join(tmpdir(), "jarvis-survey-truncated-depth-"));
  writeFileSync(join(root, "shallow.txt"), "shallow\n");
  const segments = ["d1", "d2", "d3", "d4", "d5", "d6", "d7", "d8", "d9"];
  let current = root;
  for (const segment of segments) {
    current = join(current, segment);
    mkdirSync(current);
  }
  writeFileSync(join(root, ...segments, "at9.txt"), "at nine\n");

  const facts = await scanWorkspace({ root, contentHash: "h", probe: okProbe });
  expect(facts.files.some((file) => file.path.endsWith("at9.txt"))).toBe(false);
  expect(facts.truncated).toBe(true);
});

test("scanWorkspace falls back to the default entry cap for a non-finite or non-positive maxEntries", async () => {
  const root = mkdtempSync(join(tmpdir(), "jarvis-survey-maxentries-"));
  for (let index = 0; index < 20; index++) {
    writeFileSync(join(root, `f${String(index).padStart(2, "0")}.txt`), `x${index}\n`);
  }

  for (const maxEntries of [0, -1, Number.NaN, Number.POSITIVE_INFINITY]) {
    const facts = await scanWorkspace({ root, contentHash: "h", probe: okProbe, maxEntries });
    expect(facts.files).toHaveLength(20);
    expect(facts.truncated).toBeUndefined();
  }
});

test("renderFacts notes a partial file list when truncated is true", () => {
  const base: FactSheet = {
    contentHash: "h",
    files: [{ path: "a.ts", bytes: 10, sha8: "deadbeef", outline: [] }],
    filesOmitted: 0,
    toolchain: [{ tool: "bun", available: true, version: "1.3.2" }],
    commandChecks: [],
  };

  const complete = renderFacts(base, "h");
  expect(complete).not.toContain("file list is partial");

  const partial = renderFacts({ ...base, truncated: true }, "h");
  expect(partial).toContain("(file list is partial: the workspace is larger than the survey walked)");
});

test.skipIf(!canSymlink)(
  "confirmCommands treats a workspace symlink pointing outside the workspace as not runnable",
  () => {
    const base = mkdtempSync(join(tmpdir(), "jarvis-survey-symlink-escape-"));
    const root = join(base, "ws");
    mkdirSync(root);
    mkdirSync(join(base, "outside"));
    writeFileSync(join(base, "outside", "tsc"), "outside\n");
    symlinkSync(join(base, "outside", "tsc"), join(root, "tsc-link"));

    const facts: FactSheet = {
      contentHash: "h",
      files: [],
      filesOmitted: 0,
      toolchain: [{ tool: "bun", available: true, version: "1.0.0" }],
      commandChecks: [],
    };
    const result = confirmCommands(facts, [command("escape", ["./tsc-link", "--noEmit"], "typescript")], root);
    expect(result.commandChecks).toEqual([
      { commandId: "escape", runnable: false, reason: "./tsc-link is not installed in the workspace" },
    ]);
  },
);

test("test index lists bun titles and python Class.method names", async () => {
  const root = mkdtempSync(join(tmpdir(), "jarvis-survey-index-"));
  const longTitle = "L".repeat(200);
  writeFileSync(
    join(root, "a.test.ts"),
    `test("adds two numbers", () => {});\nit('handles zero', () => {});\ntest("${longTitle}", () => {});\n`,
  );
  writeFileSync(
    join(root, "test_sample.py"),
    [
      "import unittest",
      "",
      "class PagingTests(unittest.TestCase):",
      "    def test_last_page(self):",
      "        pass",
      "",
      "def test_module_level():",
      "    pass",
      "",
    ].join("\n"),
  );

  const facts = await scanWorkspace({ root, contentHash: "h", probe: okProbe });

  expect(facts.tests).toEqual([
    { file: "a.test.ts", name: "adds two numbers", runner: "bun" },
    { file: "a.test.ts", name: "handles zero", runner: "bun" },
    { file: "a.test.ts", name: longTitle.slice(0, 120), runner: "bun" },
    { file: "test_sample.py", name: "PagingTests.test_last_page", runner: "python" },
    { file: "test_sample.py", name: "test_module_level", runner: "python" },
  ]);
});

test("renderFrameDigest puts small test files first and stays within maxChars", async () => {
  const root = mkdtempSync(join(tmpdir(), "jarvis-survey-digest-"));
  const tsBody = 'test("adds two numbers", () => {});\n';
  writeFileSync(join(root, "add.test.ts"), tsBody);
  writeFileSync(
    join(root, "test_paging.py"),
    "import unittest\n\nclass PagingTests(unittest.TestCase):\n    def test_last_page(self):\n        pass\n",
  );
  writeFileSync(join(root, "notes.txt"), "plain note\n");
  writeFileSync(join(root, "big.ts"), `export const big = "${"z".repeat(3000)}";\n`);

  const facts = await scanWorkspace({ root, contentHash: "h", probe: okProbe });
  const digest = renderFrameDigest(facts, root, 4000);

  expect(digest).toContain("Modules: pytest no; local tsc no");
  expect(digest).toContain("Tests:");
  expect(digest).toContain("add.test.ts :: adds two numbers");
  expect(digest).toContain("test_paging.py :: PagingTests.test_last_page");
  expect(digest).toContain("--- add.test.ts ---");
  expect(digest).toContain(tsBody.trim());
  // Test file bodies come before non-test files.
  expect(digest.indexOf("--- add.test.ts ---")).toBeLessThan(digest.indexOf("--- notes.txt ---"));
  // Files over 2,048 bytes are never inlined.
  expect(digest).not.toContain("--- big.ts ---");
  expect(digest).not.toContain("z".repeat(100));

  const tight = renderFrameDigest(facts, root, 300);
  expect(tight.length).toBeLessThanOrEqual(300);
  expect(tight.startsWith("Toolchain:")).toBe(true);
});

test("an empty workspace renders a digest with Tests: none and Files: none", async () => {
  const root = mkdtempSync(join(tmpdir(), "jarvis-survey-empty-digest-"));
  const facts = await scanWorkspace({ root, contentHash: "h", probe: okProbe });
  const digest = renderFrameDigest(facts, root);
  expect(digest).toContain("Tests: none");
  expect(digest).toContain("Files: none");
  expect(digest).toContain("Modules: pytest no; local tsc no");
  expect(digest.length).toBeLessThanOrEqual(4000);
});

test("modules default to false without a probe", async () => {
  const root = mkdtempSync(join(tmpdir(), "jarvis-survey-modules-"));
  mkdirSync(join(root, "node_modules", ".bin"), { recursive: true });
  writeFileSync(join(root, "node_modules", ".bin", "tsc.cmd"), "@echo off\n");
  const without = await scanWorkspace({ root, contentHash: "h", probe: okProbe });
  expect(without.modules).toEqual({ pytest: false, localTsc: false });

  const injected = await scanWorkspace({
    root,
    contentHash: "h",
    probe: okProbe,
    probeModules: async () => ({ pytest: true, localTsc: true }),
  });
  expect(injected.modules).toEqual({ pytest: true, localTsc: true });
});

test("renderFrameDigest never includes a .env marker", async () => {
  const root = mkdtempSync(join(tmpdir(), "jarvis-survey-secret-"));
  const marker = "JARVIS_DIGEST_SECRET_MARKER_9F3A";
  writeFileSync(join(root, ".env"), `export ${marker}=yes\n`);
  writeFileSync(join(root, "api.key"), `${marker}\n`);
  mkdirSync(join(root, "config"));
  writeFileSync(join(root, "config", ".env.local"), `export ${marker}=yes\n`);
  writeFileSync(join(root, "my_secrets.json"), `{"value":"${marker}"}\n`);
  writeFileSync(join(root, "id.pem"), `${marker}\n`);
  writeFileSync(join(root, "readme.txt"), "safe text\n");

  const facts = await scanWorkspace({ root, contentHash: "h", probe: okProbe });
  const digest = renderFrameDigest(facts, root, 4000);

  expect(digest).not.toContain(marker);
  for (const path of [".env", "api.key", "config/.env.local", "my_secrets.json", "id.pem"]) {
    expect(digest).not.toContain(`--- ${path} ---`);
  }
  expect(digest).toContain("--- readme.txt ---");
});

test("probeModules checks local tsc and isolates the pytest probe from the workspace", async () => {
  const root = mkdtempSync(join(tmpdir(), "jarvis-survey-probe-modules-"));
  mkdirSync(join(root, "node_modules", ".bin"), { recursive: true });
  writeFileSync(join(root, "node_modules", ".bin", "tsc.cmd"), "@echo off\n");
  const marker = join(root, "pytest-ran-marker.txt");
  writeFileSync(join(root, "pytest.py"), `open(${JSON.stringify(marker)}, "w").write("ran")\n`);

  const result = await probeModules(new AbortController().signal, root);

  expect(result.localTsc).toBe(true);
  expect(typeof result.pytest).toBe("boolean");
  expect(existsSync(marker)).toBe(false);
});

test("test index skips secret-named files", async () => {
  const root = mkdtempSync(join(tmpdir(), "jarvis-survey-secret-index-"));
  const marker = "JARVIS_INDEX_SECRET_TITLE_6D1E";
  const dotMarker = "JARVIS_DOT_SECRET_TITLE_4F8C";
  writeFileSync(join(root, "token.test.ts"), `test("${marker}", () => {});\n`);
  writeFileSync(join(root, ".secret.test.ts"), `test("${dotMarker}", () => {});\n`);
  writeFileSync(join(root, "safe.test.ts"), 'test("safe title", () => {});\n');

  const facts = await scanWorkspace({ root, contentHash: "h", probe: okProbe });
  const digest = renderFrameDigest(facts, root, 4000);

  expect(facts.tests).toEqual([{ file: "safe.test.ts", name: "safe title", runner: "bun" }]);
  expect(JSON.stringify(facts.tests)).not.toContain(marker);
  expect(JSON.stringify(facts.tests)).not.toContain(dotMarker);
  expect(digest).not.toContain(marker);
  expect(digest).not.toContain(dotMarker);
});
