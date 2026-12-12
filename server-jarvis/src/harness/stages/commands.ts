/** Workspace check-command detection, command vetting, and contract criteria.
 *
 * Detection is driven by workspace files, never by running package-manager code.
 * Vetting is deliberately narrow: package installs and network fetches always ask.
 */

import { existsSync, readFileSync, readdirSync, statSync } from "node:fs";
import { basename, isAbsolute, join, relative, resolve, sep } from "node:path";
import type { TaskContract } from "../selector-contract";
import type { ContractCommand, Criterion } from "./types";

/** Bun cannot launch the Windows `py` Store alias, so use the real executable. */
export const PY: string = process.platform === "win32" ? "python" : "python3";
export const IGNORED_DIRS: ReadonlySet<string> = new Set(["node_modules", ".git", "dist", "build", "__pycache__", ".venv", ".jarvis"]);
const TEST_FILE = /\.test\.(?:ts|tsx|js|mjs|mts)$/i;
const PYTHON_TEST_FILE = /^test_.*\.py$/i;

function command(id: string, argv: string[], timeoutMs: number, family: ContractCommand["family"]): ContractCommand {
  return { id, argv, label: argv.join(" "), timeoutMs, family };
}

/** Walk files below root, skipping dependency and generated directories. Symlinks are not followed. */
function walkFiles(root: string, visit: (name: string) => void): void {
  const pending = [""];
  while (pending.length > 0) {
    const directory = pending.pop() ?? "";
    let entries;
    try { entries = readdirSync(join(root, directory), { withFileTypes: true }); }
    catch { continue; }
    for (const entry of entries) {
      const path = join(directory, entry.name);
      if (entry.isDirectory()) {
        if (!IGNORED_DIRS.has(entry.name.toLowerCase())) pending.push(path);
      } else if (entry.isFile()) {
        visit(entry.name);
      }
    }
  }
}

function readPackageJson(root: string): { scripts?: Record<string, string> } | null {
  try {
    const parsed: unknown = JSON.parse(readFileSync(join(root, "package.json"), "utf8"));
    if (!parsed || typeof parsed !== "object") return null;
    return parsed as { scripts?: Record<string, string> };
  } catch {
    return null;
  }
}

function hasScript(packageJson: { scripts?: Record<string, string> } | null, name: string): boolean {
  const value = packageJson?.scripts?.[name];
  return typeof value === "string" && value.trim().length > 0;
}

function detectUnittest(root: string): ContractCommand | undefined {
  const tests = join(root, "tests");
  let isDirectory = false;
  try { isDirectory = statSync(tests).isDirectory(); } catch { /* no tests/ directory */ }
  if (isDirectory) {
    let hasTestFile = false;
    let packaged = false;
    try {
      for (const entry of readdirSync(tests, { withFileTypes: true })) {
        if (!entry.isFile()) continue;
        if (PYTHON_TEST_FILE.test(entry.name)) hasTestFile = true;
        if (entry.name === "__init__.py") packaged = true;
      }
    } catch { return undefined; }
    if (!hasTestFile) return undefined;
    // No `-t .`: Python 3.14 cannot import a non-package tests/ with it.
    return command("unittest", packaged
      ? [PY, "-m", "unittest", "discover"]
      : [PY, "-m", "unittest", "discover", "-s", "tests"], 180_000, "python");
  }

  let rootTest = false;
  let packageDirectory = false;
  try {
    for (const entry of readdirSync(root, { withFileTypes: true })) {
      if (entry.isFile() && PYTHON_TEST_FILE.test(entry.name)) rootTest = true;
      if (entry.isDirectory() && !IGNORED_DIRS.has(entry.name.toLowerCase())
        && existsSync(join(root, entry.name, "__init__.py"))) packageDirectory = true;
    }
  } catch { return undefined; }
  if (rootTest || packageDirectory) {
    return command("unittest", [PY, "-m", "unittest", "discover"], 180_000, "python");
  }
  return undefined;
}

function detectPytest(root: string): boolean {
  if (existsSync(join(root, "pytest.ini"))) return true;
  try { return /\[tool\.pytest/.test(readFileSync(join(root, "pyproject.toml"), "utf8")); }
  catch { return false; }
}

/** Detect the workspace's own checks without executing any of its code. */
export async function detectContractCommands(root: string): Promise<ContractCommand[]> {
  const commands: ContractCommand[] = [];
  const packageJson = readPackageJson(root);

  if (hasScript(packageJson, "test")) {
    commands.push(command("test", ["bun", "run", "test"], 180_000, "node"));
  } else {
    let found = false;
    walkFiles(root, (name) => { if (TEST_FILE.test(name)) found = true; });
    if (found) commands.push(command("test", ["bun", "test"], 180_000, "node"));
  }

  if (hasScript(packageJson, "typecheck")) {
    commands.push(command("typecheck", ["bun", "run", "typecheck"], 120_000, "typescript"));
  } else if (existsSync(join(root, "tsconfig.json")) && (
    existsSync(join(root, "node_modules", ".bin", "tsc"))
    || existsSync(join(root, "node_modules", ".bin", "tsc.cmd"))
  )) {
    commands.push(command("typecheck", ["node_modules/.bin/tsc", "--noEmit"], 120_000, "typescript"));
  }

  const unittest = detectUnittest(root);
  if (unittest) commands.push(unittest);
  if (detectPytest(root)) commands.push(command("pytest", [PY, "-m", "pytest", "-q"], 180_000, "python"));
  if (existsSync(join(root, "Cargo.toml"))) commands.push(command("cargo_test", ["cargo", "test"], 600_000, "rust"));

  return commands;
}

/** No shell chaining, package installs, downloads or deletions inside a package script. */
function safeScript(scripts: Record<string, string> | undefined, name: string): boolean {
  const body = scripts?.[name];
  if (typeof body !== "string" || !body.trim()) return false;
  if (/[;&|`$<>\n\r]/.test(body) || /https?:\/\//i.test(body)) return false;
  if (/\b(?:npm\s+(?:run|i|ci|exec)\b|bun\s+(?:run|i|x)\b|bun\s+-e\b|bun\s+--eval\b|node\s+-e\b|node\s+--eval\b|node\s+-p\b|node\s+--print\b|python3?\b[^;&|`$<>\n\r]*?\s-c\b|powershell\b|pwsh\b|cmd(?:\.exe)?\s+\/c\b|invoke-webrequest\b|invoke-expression\b|start-bitstransfer\b|iwr\b|certutil\b|bitsadmin\b)/i.test(body)) return false;
  return !/\b(?:install|uninstall|add|publish|fetch|clone|pull|push|curl|wget|ssh|scp|nc|netcat|sudo|apt(?:-get)?|brew|yum|pip(?:\d)?|pipx|npx|bunx|yarn|pnpm|uv|poetry|rm|rmdir|del)\b/i.test(body);
}

/** A script is only unattended-safe when its own body and any pre/post lifecycle hook are safe. */
function scriptAllowlisted(scripts: Record<string, string> | undefined, name: string): boolean {
  if (!safeScript(scripts, name)) return false;
  for (const hook of [`pre${name}`, `post${name}`]) {
    const body = scripts?.[hook];
    if (typeof body === "string" && body.trim() && !safeScript(scripts, hook)) return false;
  }
  return true;
}

function resolvedUnder(root: string | undefined, target: string): string | undefined {
  if (!root) return undefined;
  const base = resolve(root);
  const absolute = resolve(base, target);
  const path = relative(base, absolute);
  if (!path || path === ".." || path.startsWith(`..${sep}`) || isAbsolute(path)) return undefined;
  return absolute;
}

function isWorkspaceFile(root: string | undefined, candidate: string | undefined): boolean {
  if (!candidate || candidate.startsWith("-")) return false;
  const absolute = resolvedUnder(root, candidate);
  if (!absolute) return false;
  try { return statSync(absolute).isFile(); } catch { return false; }
}

function isWorkspaceModule(root: string | undefined, name: string | undefined): boolean {
  if (!name || name.startsWith("-") || /[/\\]/.test(name)) return false;
  if (/^(?:pip|ensurepip|venv|http|idlelib|this|antigravity)(?:\.|$)/i.test(name)) return false;
  const absolute = resolvedUnder(root, join(...name.split(".")));
  if (!absolute) return false;
  return existsSync(join(absolute, "__init__.py")) || existsSync(`${absolute}.py`);
}

/** Vet a command before it can run without an approval prompt. */
export function classifyCommand(
  argv: string[],
  packageJson: { scripts?: Record<string, string> } | null,
  root?: string,
): "allowlisted" | "ask" {
  if (!Array.isArray(argv) || argv.length === 0) return "ask";
  const [executable, ...args] = argv;
  if (typeof executable !== "string") return "ask";
  const name = basename(executable).replace(/\.(?:cmd|bat|exe)$/i, "").toLowerCase();
  const scripts = packageJson?.scripts;

  if (name === "bun") {
    if (args[0] === "test") return "allowlisted";
    if (args[0] === "run" && typeof args[1] === "string") return scriptAllowlisted(scripts, args[1]) ? "allowlisted" : "ask";
    // `bun x`/`bunx` can fetch a package, so it never runs unattended.
    if (args[0] === "x") return "ask";
    return isWorkspaceFile(root, args[0]) ? "allowlisted" : "ask";
  }
  if (name === "npm") {
    if (args[0] === "test") return scriptAllowlisted(scripts, "test") ? "allowlisted" : "ask";
    if (args[0] === "run" && typeof args[1] === "string") return scriptAllowlisted(scripts, args[1]) ? "allowlisted" : "ask";
    return "ask";
  }
  if (name === "node") {
    if (args[0] === "--test") return "allowlisted";
    return isWorkspaceFile(root, args[0]) ? "allowlisted" : "ask";
  }
  if (name === "tsc") return args.includes("--noEmit") ? "allowlisted" : "ask";
  if (name === "python" || name === "python3") {
    if (args[0] === "-m") {
      if (args[1] === "unittest" || args[1] === "pytest") return "allowlisted";
      return isWorkspaceModule(root, args[1]) ? "allowlisted" : "ask";
    }
    return isWorkspaceFile(root, args[0]) ? "allowlisted" : "ask";
  }
  if (name === "cargo") return args[0] === "test" || args[0] === "check" ? "allowlisted" : "ask";
  return "ask";
}

const COMMAND_VERIFIERS: Record<string, string> = {
  bun_test: "test",
  vitest_run: "test",
  bun_typecheck: "typecheck",
  python_unittest: "unittest",
  python_unittest_dir: "unittest",
  cargo_test: "cargo_test",
};
const BROWSER_VERIFIERS = new Set(["browser_interaction", "browser_entry", "browser_layout"]);

/** Give every requirement an observation method; add explicit criteria for unclaimed commands. */
export function criteriaFromContract(contract: TaskContract | undefined, commands: ContractCommand[]): Criterion[] {
  const available = new Set(commands.map((item) => item.id));
  const criteria: Criterion[] = [];

  for (const requirement of contract?.requirements ?? []) {
    const commandId = requirement.verifierIds
      .map((verifier) => COMMAND_VERIFIERS[verifier])
      .find((id) => id !== undefined && available.has(id));
    const method: Criterion["method"] = commandId
      ? { kind: "command", commandId }
      : requirement.verifierIds.some((verifier) => BROWSER_VERIFIERS.has(verifier))
        ? { kind: "browser_probe" }
        : { kind: "judged_at_review" };
    criteria.push({ id: requirement.id, text: requirement.text ?? requirement.id, method, source: "derived" });
  }

  const claimed = new Set(criteria.flatMap((criterion) =>
    criterion.method.kind === "command" ? [criterion.method.commandId] : []));
  for (const item of commands) {
    if (!claimed.has(item.id)) {
      criteria.push({
        id: `C-${item.id}`,
        text: `\`${item.label}\` passes`,
        method: { kind: "command", commandId: item.id },
        source: "command",
      });
    }
  }
  return criteria;
}
