import { readdir, readFile, stat } from "node:fs/promises";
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

const HIDE_TOOLS: ReadonlySet<string> = new Set(["bun", "node", "python", "cargo"]);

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
    if (spec.id !== name) throw new Error(`${file}: id must match the folder name`);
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
    if (spec.workspace !== undefined
      && (typeof spec.workspace !== "string"
        || !spec.workspace.trim()
        || spec.workspace !== spec.workspace.trim()
        || spec.workspace === "."
        || spec.workspace.includes("/")
        || spec.workspace.includes("\\")
        || spec.workspace.includes("..")
        || /^[a-zA-Z]:/.test(spec.workspace)
        || path.isAbsolute(spec.workspace))) {
      throw new Error(`${file}: workspace must be a plain folder name when given`);
    }
    if (spec.hideTools !== undefined
      && (!Array.isArray(spec.hideTools) || !spec.hideTools.every((tool) => HIDE_TOOLS.has(tool)))) {
      throw new Error(`${file}: hideTools must contain only bun, node, python, or cargo`);
    }
    probes.push({ spec, dir: probeDir });
  }
  return probes.sort((a, b) => a.spec.id.localeCompare(b.spec.id));
}
