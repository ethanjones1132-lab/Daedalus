/** App-built suite and named-test commands, plus vetting for model-supplied examples.
 *
 * The model never supplies code or an executable: argv here is fixed by the app
 * from the suite runner and the survey test index, and every model-supplied
 * path, CLI argument and call field is vetted before it can reach a runner.
 */

import { statSync } from "node:fs";
import { join } from "node:path";
import { classifyCommand, PY, unsafeArgvArgument } from "./commands";
import type { ContractCommand, FactSheet } from "./types";

export type SuiteRunner = "bun_test" | "node_test" | "python_unittest" | "python_pytest" | "cargo_test" | "none";

const PATH_SHAPE = /^[A-Za-z0-9_][A-Za-z0-9_./-]{0,118}$/;
const SECRET_BASENAME = /secret|token|credential|\.pem$|\.key$/i;
const EXPORT_SHAPE = /^[A-Za-z_$][A-Za-z0-9_$]{0,63}$/;
// S6: prototype-chain names are never callable through an example. "default"
// stays available for a module's default export, only as that literal string.
const BLOCKED_EXPORTS: ReadonlySet<string> = new Set(["__proto__", "constructor", "prototype"]);
const INLINE_CODE_ARG = /^[-]{1,2}(e|c|p|eval|print|import|require|loader)\b/;
const CONTROL_CHARS = /[\u0000-\u001f\u007f]/;

function appCommand(id: string, argv: string[], timeoutMs: number, family: ContractCommand["family"]): ContractCommand {
  return { id, argv, label: argv.join(" "), timeoutMs, family };
}

function isAllowlisted(argv: string[], root?: string): boolean {
  return classifyCommand(argv, null, root) === "allowlisted";
}

/** Rule R3, shared by vetted paths and the acceptance copy. */
export function isSecretLikeBasename(name: string): boolean {
  return name.toLowerCase().startsWith(".env") || SECRET_BASENAME.test(name);
}

/** Rule S5 (and R3 for secret-looking basenames). Returns the problem, or `null`. */
export function vetPath(path: string): string | null {
  if (typeof path !== "string" || path.length === 0) return "path is empty";
  if (!PATH_SHAPE.test(path)) return `unsafe path "${path}"`;
  const segments = path.split("/");
  if (segments.includes("..")) return `path "${path}" contains ".."`;
  // Windows strips a trailing "." or " " from a segment, so "node_modules."
  // would otherwise resolve into the real node_modules directory.
  if (segments.some((segment) => segment !== "." && (segment.endsWith(".") || segment.endsWith(" ")))) {
    return `path "${path}" has a segment ending in "." or " "`;
  }
  if (segments.some((segment) => segment.toLowerCase() === "node_modules")) {
    return `path "${path}" is inside node_modules`;
  }
  const base = segments[segments.length - 1] ?? "";
  if (isSecretLikeBasename(base)) {
    return `path "${path}" names a secret-looking file`;
  }
  return null;
}

export function vetCliExample(raw: { runtime: string; entry: string; args: string[]; stdin: string }): string | null {
  const extensions: Record<string, string[]> = {
    python: [".py"],
    node: [".js", ".mjs", ".cjs"],
    bun: [".ts", ".tsx", ".js", ".mjs"],
  };
  const allowed = Object.hasOwn(extensions, raw.runtime) ? extensions[raw.runtime] : undefined;
  if (!allowed) return `unknown runtime "${raw.runtime}"`;
  if (typeof raw.entry !== "string") return "entry is missing";
  const pathProblem = vetPath(raw.entry);
  if (pathProblem !== null) return pathProblem;
  if (!allowed.some((extension) => raw.entry.toLowerCase().endsWith(extension))) {
    return `entry "${raw.entry}" has the wrong extension for ${raw.runtime}`;
  }
  if (!Array.isArray(raw.args)) return "args must be an array";
  if (raw.args.length > 4) return "at most 4 arguments are allowed";
  for (const arg of raw.args) {
    if (typeof arg !== "string" || arg.length > 40) return "each argument must be at most 40 characters";
    if (CONTROL_CHARS.test(arg) || arg.startsWith("@")) {
      return `unsafe argument ${JSON.stringify(arg)}`;
    }
    if (arg.startsWith("-")) {
      // Attached option values ("-o../out") must not smuggle a path past the
      // checks on the part after "=". The after-"=" value keeps its existing
      // check through unsafeArgvArgument below.
      const eq = arg.indexOf("=");
      const head = eq >= 0 ? arg.slice(0, eq) : arg;
      if (head.includes("/") || head.includes("\\") || head.includes("..")) {
        return `unsafe argument ${JSON.stringify(arg)}`;
      }
    }
    if (arg.includes("://") || INLINE_CODE_ARG.test(arg) || unsafeArgvArgument([raw.runtime, arg]) !== undefined) {
      return `unsafe argument "${arg}"`;
    }
  }
  if (typeof raw.stdin !== "string" || raw.stdin.length > 200) return "stdin must be at most 200 characters";
  return null;
}

export function vetCallExample(raw: {
  runtime: string;
  module: string;
  exportName: string;
  argsJson: string;
  valueJson: string;
  outcome: string;
}): string | null {
  const extensions: Record<string, string[]> = {
    bun: [".ts", ".tsx", ".js", ".mjs"],
    python: [".py"],
  };
  const allowed = Object.hasOwn(extensions, raw.runtime) ? extensions[raw.runtime] : undefined;
  if (!allowed) return `unknown runtime "${raw.runtime}"`;
  if (typeof raw.module !== "string") return "module is missing";
  const pathProblem = vetPath(raw.module);
  if (pathProblem !== null) return pathProblem;
  if (!allowed.some((extension) => raw.module.toLowerCase().endsWith(extension))) {
    return `module "${raw.module}" has the wrong extension for ${raw.runtime}`;
  }
  if (typeof raw.exportName !== "string" || !EXPORT_SHAPE.test(raw.exportName)) {
    return `unsafe export name "${raw.exportName}"`;
  }
  if (BLOCKED_EXPORTS.has(raw.exportName)) return `unsafe export name "${raw.exportName}"`;
  if (raw.outcome !== "returns" && raw.outcome !== "throws") return `unknown outcome "${raw.outcome}"`;
  if (typeof raw.argsJson !== "string" || raw.argsJson.length > 400) {
    return "argsJson must be at most 400 characters";
  }
  if (typeof raw.valueJson !== "string" || raw.valueJson.length > 400) {
    return "valueJson must be at most 400 characters";
  }
  let args: unknown;
  try {
    args = JSON.parse(raw.argsJson);
  } catch {
    return "argsJson is not valid JSON";
  }
  if (!Array.isArray(args)) return "argsJson must be a JSON array";
  if (args.length > 6) return "argsJson has more than 6 items";
  try {
    JSON.parse(raw.valueJson);
  } catch {
    return "valueJson is not valid JSON";
  }
  return null;
}

function escapeRegExp(value: string): string {
  return value.replace(/[.*+?^${}()|[\]\\]/g, "\\$&");
}

export function suiteCommand(
  runner: SuiteRunner,
  facts: FactSheet,
  root: string,
): { command: ContractCommand } | { problem: string } {
  if (runner === "none") return { problem: "no suite requested" };
  const tool: FactSheet["toolchain"][number]["tool"] = runner === "bun_test" ? "bun"
    : runner === "node_test" ? "node"
    : runner === "cargo_test" ? "cargo"
    : "python";
  const available = (facts.toolchain ?? []).some((entry) => entry.tool === tool && entry.available);
  if (!available) return { problem: `${tool} was not found on this machine` };

  let built: ContractCommand;
  switch (runner) {
    case "bun_test":
      built = appCommand("suite", ["bun", "--no-install", "test"], 180_000, "node");
      break;
    case "node_test":
      built = appCommand("suite", ["node", "--test"], 180_000, "node");
      break;
    case "python_unittest": {
      let hasTestsDir = false;
      try {
        hasTestsDir = statSync(join(root, "tests")).isDirectory();
      } catch { /* no tests/ directory */ }
      built = appCommand("suite", hasTestsDir
        ? [PY, "-m", "unittest", "discover", "-s", "tests"]
        : [PY, "-m", "unittest", "discover"], 180_000, "python");
      break;
    }
    case "python_pytest":
      if (!facts.modules?.pytest) return { problem: "pytest is not installed on this machine" };
      built = appCommand("suite", [PY, "-m", "pytest", "-q"], 180_000, "python");
      break;
    case "cargo_test":
      built = appCommand("suite", ["cargo", "test", "--offline"], 600_000, "rust");
      break;
    default:
      return { problem: "no suite requested" };
  }
  if (!isAllowlisted(built.argv, root)) {
    return { problem: `command is not allowlisted: ${built.argv.join(" ")}` };
  }
  return { command: built };
}

export function namedTestCommand(
  test: { file: string; name: string },
  facts: FactSheet,
  index: number,
): { command: ContractCommand } | { problem: string } {
  const indexed = (facts.tests ?? []).find((entry) => entry.file === test.file && entry.name === test.name);
  if (!indexed) return { problem: `test is not in the index: ${test.file} :: ${test.name}` };
  const pathProblem = vetPath(test.file);
  if (pathProblem !== null) return { problem: pathProblem };

  const id = `t_${index}`;
  let built: ContractCommand;
  if (indexed.runner === "bun") {
    built = appCommand(id, ["bun", "--no-install", "test", `./${test.file}`, "-t", escapeRegExp(test.name)], 180_000, "node");
  } else if (indexed.runner === "python") {
    if (test.name.includes(".")) {
      // Class.method: discover from the file's own directory. The dotted
      // module form can import an unrelated installed package of the same
      // name (e.g. a site-packages "tests"), so it is never built.
      const slashFile = test.file.replace(/\\/g, "/");
      const cut = slashFile.lastIndexOf("/");
      const dir = cut >= 0 ? slashFile.slice(0, cut) : ".";
      const base = cut >= 0 ? slashFile.slice(cut + 1) : slashFile;
      built = appCommand(
        id,
        [PY, "-m", "unittest", "discover", "-s", dir, "--pattern", base, "-k", test.name],
        180_000,
        "python",
      );
    } else {
      // A bare module-level function cannot be selected by unittest, and an
      // empty unittest selection can exit 0, so it needs pytest or a problem.
      if (!facts.modules?.pytest) {
        return {
          problem: `bare test function ${test.name} in ${test.file} needs pytest, which is not installed on this machine`,
        };
      }
      const nodeId = `${test.file.replace(/\\/g, "/")}::${test.name}`;
      built = appCommand(id, [PY, "-m", "pytest", "-q", nodeId], 180_000, "python");
    }
  } else {
    return { problem: `unknown test runner for ${test.file}` };
  }
  if (!isAllowlisted(built.argv)) {
    return { problem: `command is not allowlisted: ${built.argv.join(" ")}` };
  }
  return { command: built };
}
