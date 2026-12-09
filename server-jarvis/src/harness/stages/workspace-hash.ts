import { createHash } from "node:crypto";
import { lstatSync, readdirSync, readFileSync } from "node:fs";
import path from "node:path";

const MAX_INLINE_BYTES = 5 * 1024 * 1024;
const SKIPPED_NAMES = new Set(["node_modules", ".git", "dist", "build", "__pycache__", ".venv", ".jarvis"]);

interface WorkspaceFile {
  relativePath: string;
  target: string;
  size: number;
}

/** Hash the workspace content in sorted path order, framing each file as relativePath + "\0" + bytes + "\0". */
export async function workspaceContentHash(root: string): Promise<string> {
  const files: WorkspaceFile[] = [];
  const visit = (directory: string): void => {
    let entries;
    try { entries = readdirSync(directory, { withFileTypes: true }); }
    catch { return; }
    for (const entry of entries) {
      if (SKIPPED_NAMES.has(entry.name.toLowerCase())) continue;
      const target = path.join(directory, entry.name);
      if (entry.isDirectory()) {
        visit(target);
        continue;
      }
      if (!entry.isFile()) continue;
      try {
        files.push({
          relativePath: path.relative(root, target).replace(/\\/g, "/"),
          target,
          size: lstatSync(target).size,
        });
      } catch {
        // Skip files that changed or disappeared while walking the workspace.
      }
    }
  };
  visit(root);
  files.sort((left, right) => left.relativePath < right.relativePath ? -1 : left.relativePath > right.relativePath ? 1 : 0);

  const hash = createHash("sha256");
  for (const file of files) {
    try {
      const content = file.size > MAX_INLINE_BYTES ? `size:${file.size}` : readFileSync(file.target);
      hash.update(file.relativePath).update("\0").update(content).update("\0");
    } catch {
      // Skip files that changed or disappeared between the walk and the hash.
    }
  }
  return hash.digest("hex");
}
