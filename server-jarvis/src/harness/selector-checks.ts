import path from "node:path";
import { getHarnessCommand } from "./commands";
import { validateManifest, type HarnessManifest, type HarnessSensor, type HarnessTemplateFamily } from "./manifest";
import { wantsChecks } from "./selector-gate";
import { deriveBrowserContract } from "./selector-contract";

export interface WorkspaceFiles {
  has(relativePath: string): boolean;
  read(relativePath: string): string | undefined;
  files(): string[];
}

export interface CheckPlan {
  manifest: HarnessManifest;
  gaps: string[];
  requiredIds: string[];
  artifactPath?: string;
}

export function buildCheckPlan(root: string, message: string, files: WorkspaceFiles, readOnly: boolean, audit = false, options?: { quickFixes?: boolean }): CheckPlan {
  const quickFixes = options?.quickFixes === true;
  const rootFamilies = markersAt(files, "", quickFixes);
  const artifactPath = readOnly || wantsChecks(message) ? undefined : standaloneArtifactPath(message);
  const named = artifactPath ? [] : namedSources(message);
  const families = new Set<Family>();
  const gaps: string[] = [];
  if (!artifactPath && named.length === 0) {
    for (const family of rootFamilies) families.add(family);
  } else {
    for (const file of named) {
      const nearest = nearestMarker(files, file);
      if (nearest === undefined) {
        if (quickFixes && (rootFamilies.length > 0 || files.files().length === 0)) {
          families.add(familyOf(file));
          continue;
        }
        gaps.push(file);
        continue;
      }
      if (nearest !== "") {
        gaps.push(`${file} is under ${nearest}, which is not the workspace root`);
        continue;
      }
      families.add(familyOf(file));
    }
  }
  const explicitlyChecks = wantsChecks(message);
  const browserDeliverable = !readOnly && !artifactPath && deriveBrowserContract(message) !== undefined;
  const skipAuditChecks = readOnly && /\b(?:only read|read only|static audit|no\s+(?:tests|commands|execution))\b|\b(?:do not|don't|without)\s+(?:run(?:ning)?|execut(?:e|ing))\b/i.test(message);
  const includeSensors = !artifactPath && !skipAuditChecks && (!readOnly || explicitlyChecks);
  const sensors: HarnessSensor[] = [];
  if (includeSensors) {
    if (families.has("rust")) sensors.push(commandSensor("cargo_fmt_check"), commandSensor("cargo_check"), commandSensor("cargo_test"));
    if (families.has("typescript")) sensors.push(...typescriptSensors(files, gaps));
    if (families.has("python")) {
      const hasTestsDir = files.files().some((file) => file.startsWith("tests/"));
      const commandId = quickFixes && hasTestsDir && !files.has("tests/__init__.py")
        ? "python_unittest_dir" : "python_unittest";
      sensors.push(commandSensor(commandId, "Python unittest must pass with at least one executed test."));
    }
    if (families.size === 0 && !browserDeliverable) gaps.push("this workspace has no supported check");
  }
  if (audit && !includeSensors && !skipAuditChecks && families.has("python") &&
    files.files().some((file) => /^test[^/]*\.py$/i.test(file) ||
      (/^tests\/test[^/]*\.py$/i.test(file) && files.has("tests/__init__.py")))) {
    sensors.push({ ...commandSensor("python_unittest"), required: false });
  }
  const family = primaryFamily(families);
  const manifest = manifestFor(root, message, family, sensors);
  const checked = validateManifest(manifest);
  if (!checked.ok) throw new Error(`Invalid selector manifest: ${checked.errors.join("; ")}`);
  return { manifest: checked.manifest, gaps, requiredIds: sensors.filter((sensor) => sensor.required).map((sensor) => sensor.id), ...(artifactPath ? { artifactPath } : {}) };
}

type Family = "rust" | "typescript" | "python";

function standaloneArtifactPath(message: string): string | undefined {
  const target = message.trim().match(/^(?:please\s+)?(?:write|create|update|edit)\s+[`"']?([\w./\\-]+\.(?:txt|md|rst|csv|tsv))(?=$|[`"'\s,.])/i)?.[1];
  if (!target || /\b(?:and|then|also)\s+(?:fix|implement|refactor|edit|create|change|update|write)\b/i.test(message)) return undefined;
  const relative = target.replace(/\\/g, "/");
  if (relative.startsWith("/") || relative.split("/").includes("..")) return undefined;
  return path.posix.normalize(relative);
}

function namedSources(message: string): string[] {
  return [...message.matchAll(/(?:^|[\s"'`(])([\w./\\-]+\.(?:py|rs|ts|tsx|js|jsx))\b/gi)]
    .map((match) => match[1]?.replace(/\\/g, "/") ?? "")
    .filter((file) => file.length > 0);
}

function familyOf(file: string): Family {
  if (file.endsWith(".rs")) return "rust";
  if (file.endsWith(".py")) return "python";
  return "typescript";
}

function markersAt(files: WorkspaceFiles, directory: string, quickFixes = false): Family[] {
  const prefix = directory ? `${directory.replace(/\/+$/, "")}/` : "";
  const found: Family[] = [];
  if (files.has(`${prefix}Cargo.toml`)) found.push("rust");
  if (files.has(`${prefix}package.json`)) found.push("typescript");
  if (files.has(`${prefix}pyproject.toml`) || files.has(`${prefix}requirements.txt`) ||
    files.files().some((file) => file.startsWith(prefix) && file.endsWith(".py") && !file.slice(prefix.length).includes("/"))) {
    found.push("python");
  }
  if (quickFixes && directory === "" && !found.includes("python")) {
    const paths = files.files();
    if (paths.some((file) => /^[^/]+\/__init__\.py$/.test(file)) ||
      paths.some((file) => /^tests\/test[^/]*\.py$/.test(file))) found.push("python");
  }
  return found;
}

/** Directory relative to the workspace, or "" for the workspace itself. */
function nearestMarker(files: WorkspaceFiles, file: string): string | undefined {
  const parts = path.posix.dirname(file).split("/");
  if (parts[0] === ".") parts.shift();
  for (let length = parts.length; length >= 0; length--) {
    const directory = parts.slice(0, length).join("/");
    if (markersAt(files, directory).includes(familyOf(file))) return directory;
  }
  return undefined;
}

function typescriptSensors(files: WorkspaceFiles, gaps: string[]): HarnessSensor[] {
  let pkg: { scripts?: Record<string, unknown>; dependencies?: Record<string, unknown>; devDependencies?: Record<string, unknown> } = {};
  try { pkg = JSON.parse(files.read("package.json") ?? "{}") as typeof pkg; }
  catch { gaps.push("package.json could not be read"); return []; }
  const deps = { ...pkg.dependencies, ...pkg.devDependencies };
  const sensors: HarnessSensor[] = [];
  if (typeof pkg.scripts?.typecheck === "string") sensors.push(commandSensor("bun_typecheck"));
  else gaps.push("package has no typecheck script");
  if (typeof deps.vitest === "string") sensors.push(commandSensor("vitest_run"));
  else if (files.files().some((file) => /\.(?:test|spec)\.[cm]?[jt]sx?$/.test(file))) sensors.push(commandSensor("bun_test"));
  return sensors;
}

function commandSensor(commandId: string, failure?: string): HarnessSensor {
  const command = getHarnessCommand(commandId);
  if (!command) throw new Error(`missing harness command ${commandId}`);
  return {
    id: commandId,
    kind: "command",
    command_id: commandId,
    args: [],
    timeout_ms: Math.min(command.default_timeout_ms, 600_000),
    zero_threshold: 0,
    failure_message: failure ?? `${commandId} must pass`,
    required: true,
  };
}

function primaryFamily(families: Set<Family>): HarnessTemplateFamily {
  if (families.has("rust")) return "rust_cargo";
  if (families.has("typescript")) return "typescript_node";
  if (families.has("python")) return "generic_audit";
  return "generic_audit";
}

function manifestFor(root: string, message: string, family: HarnessTemplateFamily, sensors: HarnessSensor[]): HarnessManifest {
  const bug = /\b(fix|bug|failing|failed|broken)\b/i.test(message);
  return {
    schema_version: 1,
    id: "chat-selector",
    project_root: root,
    project_kind: family,
    purpose: bug ? "bug_fix" : "feature",
    template_family: family,
    guides: {
      rules: ["Follow the project's conventions and report verification evidence honestly."],
      brief_template: "{{task}}",
      skills: [],
      references: [],
      banned_defaults: ["Never claim a check passed unless its runtime result confirms it."],
    },
    maker_agent_id: "maker",
    checker: { enabled: false, agent_id: "checker", rubric: "Sensors are the check." },
    sensors,
    loop: { max_rounds: 5, abort_on_no_progress: false },
    approval: { required_for_new_commands: false },
  };
}
