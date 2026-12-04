import { realpathSync, statSync } from "node:fs";
import { isAbsolute, relative, sep } from "node:path";

/**
 * Build the harness's app-known project resolver. Both configured roots and
 * requested roots are compared after realpath, so junctions cannot extend
 * authority outside a configured tree.
 */
export function createKnownProjectRootResolver(knownRoots: readonly string[]): (requestedRoot: string) => string | null {
  const canonicalRoots = knownRoots.flatMap((root) => {
    // realpath resolves "" and relative entries against the process directory,
    // which would authorize a folder nobody configured.
    if (!isAbsolute(root)) return [];
    try {
      const canonical = realpathSync(root);
      return statSync(canonical).isDirectory() ? [canonical] : [];
    } catch {
      return [];
    }
  });

  return (requestedRoot) => {
    if (!requestedRoot || !isAbsolute(requestedRoot) || requestedRoot.split(/[\\/]+/).includes("..")) return null;
    try {
      const canonical = realpathSync(requestedRoot);
      if (!statSync(canonical).isDirectory()) return null;
      for (const knownRoot of canonicalRoots) {
        const rel = relative(knownRoot, canonical);
        if (rel === "" || (!isAbsolute(rel) && rel !== ".." && !rel.startsWith(`..${sep}`))) return canonical;
      }
      return null;
    } catch {
      return null;
    }
  };
}
