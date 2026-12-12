import { expect, test } from "bun:test";
import { createHash } from "node:crypto";
import { mkdirSync, mkdtempSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import {
  confirmCommands,
  defaultToolProbe,
  probeExecutable,
  renderFacts,
  scanWorkspace,
  type ToolProbe,
} from "./survey";
import type { ContractCommand, FactSheet } from "./types";

const okProbe: ToolProbe = async () => ({ available: true, version: "1.0.0" });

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
  expect(rendered).toContain("and ");
  expect(rendered).toContain(" more");
});
