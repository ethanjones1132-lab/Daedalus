import { lstat, readdir, readFile, stat } from "node:fs/promises";
import path from "node:path";

export type FrontHideTool = "bun" | "node" | "python" | "cargo";

export interface FrontProbeSpec {
  id: string;
  step: 2;
  source: "replay" | "sealed";
  catalogue: string[];
  request: string;
  workspace?: string;
  hideTools?: FrontHideTool[];
  expect: {
    minCriteria?: number;
    methodsInclude?: Array<"command" | "browser_probe" | "file_present">;
    commandIncludes?: string[];
    stepOneObservation?: "command" | "browser_probe" | "file";
    maxSteps?: number;
  };
}

/**
 * A mutation probe carries the same fields as a front probe. Its scored
 * states live at the fixed names `reference/` (a full workspace state
 * satisfying the request), `mutants/<name>/` (one folder per broken
 * variant, each a full workspace state) and `required.md` (the author's
 * explicit/implied/out-of-scope list); only `workspace` keeps the front
 * probe's optional override. The fixed layout has no spec knobs, so the
 * states a run measures are exactly the ones checked in.
 */
export type MutationProbeSpec = FrontProbeSpec;

/** A loaded mutation probe with the fixed layout resolved and mutants discovered. */
export interface LoadedMutationProbe {
  spec: MutationProbeSpec;
  dir: string;
  workspaceDir: string;
  /** Always `<dir>/reference`. */
  referenceDir: string;
  /** Always `<dir>/mutants`. */
  mutantsDir: string;
  /** Always `<dir>/required.md`. Its contents are not returned: see `loadMutationProbes`. */
  requiredPath: string;
  /** Mutant folders under `mutantsDir`, sorted by name; plain files are ignored. */
  mutants: Array<{ name: string; dir: string }>;
}

const HIDE_TOOLS: ReadonlySet<string> = new Set(["bun", "node", "python", "cargo"]);

const MUTATION_FIXED_NAMES: readonly string[] = ["reference", "mutants", "required.md"];

/** A single folder/file name: no separators, no `..`, no drive prefix, untrimmed whitespace rejected. */
function isPlainName(value: unknown): value is string {
  return typeof value === "string"
    && Boolean(value.trim())
    && value === value.trim()
    && value !== "."
    && !value.includes("/")
    && !value.includes("\\")
    && !value.includes("..")
    && !/^[a-zA-Z]:/.test(value);
}

function validateFrontSpec(spec: FrontProbeSpec, file: string, folderName: string): void {
  if (!spec || typeof spec !== "object" || Array.isArray(spec)) {
    throw new Error(`${file}: probe spec must be an object`);
  }
  if (spec.id !== folderName) throw new Error(`${file}: id must match the folder name`);
  if (spec.step !== 2 || !["replay", "sealed"].includes(spec.source)) {
    throw new Error(`${file}: step must be 2 and source replay or sealed`);
  }
  if (!spec.request?.trim()) throw new Error(`${file}: request must not be empty`);
  spec.catalogue ??= [];
  if (!Array.isArray(spec.catalogue) || !spec.catalogue.every((entry) => typeof entry === "string")) {
    throw new Error(`${file}: catalogue must be an array of strings`);
  }
  if (spec.expect === undefined) spec.expect = {};
  if (!spec.expect || typeof spec.expect !== "object" || Array.isArray(spec.expect)) {
    throw new Error(`${file}: expect must be an object`);
  }
  if (spec.workspace !== undefined && !isPlainName(spec.workspace)) {
    throw new Error(`${file}: workspace must be a plain folder name when given`);
  }
  if (spec.hideTools !== undefined
    && (!Array.isArray(spec.hideTools) || !spec.hideTools.every((tool) => HIDE_TOOLS.has(tool)))) {
    throw new Error(`${file}: hideTools must contain only bun, node, python, or cargo`);
  }
}

/** A required measured state folder: present, a real folder, never a symbolic link. */
async function requireRealDirectory(dir: string, label: string): Promise<void> {
  let info;
  try {
    info = await lstat(dir);
  } catch {
    throw new Error(`${dir}: ${label} folder is missing`);
  }
  if (info.isSymbolicLink()) throw new Error(`${dir}: ${label} must not be a symbolic link`);
  if (!info.isDirectory()) throw new Error(`${dir}: ${label} must be a folder`);
}

/** A required measured state file: present, a regular file, never a symbolic link. */
async function requireRealFile(file: string, label: string): Promise<void> {
  let info;
  try {
    info = await lstat(file);
  } catch {
    throw new Error(`${file}: ${label} file is missing`);
  }
  if (info.isSymbolicLink()) throw new Error(`${file}: ${label} must not be a symbolic link`);
  if (!info.isFile()) throw new Error(`${file}: ${label} must be a file`);
}

/**
 * Load every `<dir>/<probe-id>/probe.json` for Step 2 front probes, in id
 * order. The optional workspace folder defaults to `workspace/` inside the
 * probe folder; `spec.workspace` names a different subfolder. See
 * `step2/README.md` for the layout.
 */
export async function loadFrontProbes(dir: string): Promise<Array<{ spec: FrontProbeSpec; dir: string }>> {
  const entries = await readdir(dir);
  const probes: Array<{ spec: FrontProbeSpec; dir: string }> = [];
  for (const name of entries) {
    // stat follows a junction. Dirent.isDirectory() does not, and this machine uses junctions.
    if (!(await stat(path.join(dir, name))).isDirectory()) continue;
    const probeDir = path.join(dir, name);
    const file = path.join(probeDir, "probe.json");
    let raw: string;
    try {
      raw = await readFile(file, "utf8");
    } catch (error) {
      if ((error as NodeJS.ErrnoException).code === "ENOENT") continue;
      throw error;
    }
    let spec: FrontProbeSpec;
    try {
      spec = JSON.parse(raw) as FrontProbeSpec;
    } catch (error) {
      throw new Error(`${file}: invalid JSON: ${error instanceof Error ? error.message : String(error)}`);
    }
    validateFrontSpec(spec, file, name);
    probes.push({ spec, dir: probeDir });
  }
  return probes.sort((a, b) => a.spec.id.localeCompare(b.spec.id));
}

/**
 * Load every mutation probe under `dir`, reusing the front loader's
 * discovery and spec validation, then resolving the fixed layout. A
 * mutation probe must carry its reference workspace, mutants container
 * and required list as real folders/a regular file: a missing one is a
 * broken probe, not an empty start, and a symbolic link in any of those
 * positions (or a mutant child that is one) is refused so only the
 * intended states are measured. Names aliasing the fixed layout on a
 * case-insensitive filesystem — a probe-folder `Reference`, a mutant
 * named `MUTANTS`, two mutants differing only by case, or a `workspace`
 * override naming a fixed state — are refused for the same reason. The
 * required list is checked only for existence and non-blank content;
 * its contents are deliberately not returned, so they cannot be fed to
 * inference by accident (a reviewer-facing CLI may read `requiredPath`
 * itself). An empty mutants container loads with zero mutants; scoring
 * treats a run with no mutants as having no mutation-score denominator.
 */
export async function loadMutationProbes(dir: string): Promise<LoadedMutationProbe[]> {
  const probes: LoadedMutationProbe[] = [];
  for (const { spec, dir: probeDir } of await loadFrontProbes(dir)) {
    const file = path.join(probeDir, "probe.json");
    const workspaceName = spec.workspace ?? "workspace";
    if (MUTATION_FIXED_NAMES.includes(workspaceName.toLowerCase())) {
      throw new Error(`${file}: workspace must not alias reference, mutants or required.md`);
    }
    for (const entryName of await readdir(probeDir)) {
      const fixed = MUTATION_FIXED_NAMES.find((name) => name === entryName.toLowerCase());
      if (fixed && entryName !== fixed) {
        throw new Error(
          `${path.join(probeDir, entryName)}: name aliases the fixed mutation layout name ${fixed}`
          + " on a case-insensitive filesystem",
        );
      }
    }
    const workspaceDir = path.join(probeDir, workspaceName);
    const referenceDir = path.join(probeDir, "reference");
    const mutantsDir = path.join(probeDir, "mutants");
    const requiredPath = path.join(probeDir, "required.md");
    await requireRealDirectory(referenceDir, "reference workspace");
    await requireRealDirectory(mutantsDir, "mutants container");
    await requireRealFile(requiredPath, "required list");
    const requiredText = await readFile(requiredPath, "utf8");
    if (!requiredText.trim()) throw new Error(`${requiredPath}: required list must not be empty`);
    const mutants: Array<{ name: string; dir: string }> = [];
    const seenLowercase = new Map<string, string>();
    for (const mutantName of (await readdir(mutantsDir)).sort((a, b) => a.localeCompare(b))) {
      const mutantDir = path.join(mutantsDir, mutantName);
      const info = await lstat(mutantDir);
      if (info.isSymbolicLink()) throw new Error(`${mutantDir}: mutant must not be a symbolic link`);
      if (!info.isDirectory()) continue;
      const lower = mutantName.toLowerCase();
      if (MUTATION_FIXED_NAMES.includes(lower)) {
        throw new Error(`${mutantDir}: mutant name must not alias reference, mutants or required.md`);
      }
      const prior = seenLowercase.get(lower);
      if (prior !== undefined) {
        throw new Error(`${mutantDir}: mutant name aliases ${prior} on a case-insensitive filesystem`);
      }
      seenLowercase.set(lower, mutantName);
      mutants.push({ name: mutantName, dir: mutantDir });
    }
    probes.push({ spec, dir: probeDir, workspaceDir, referenceDir, mutantsDir, requiredPath, mutants });
  }
  return probes;
}
