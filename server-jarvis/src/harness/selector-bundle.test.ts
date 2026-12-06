import { expect, test } from "bun:test";
import { mkdir, mkdtemp, rm, writeFile } from "node:fs/promises";
import { tmpdir } from "node:os";
import path from "node:path";
import { defaultConfig } from "../config";
import type { ContentFingerprint } from "../orchestration/content-fingerprint";
import { createHarnessMakerTools } from "./maker-tools";

test("a read bundle keeps per-file results and proves only files that fit", async () => {
  const workspace = await mkdtemp(path.join(tmpdir(), "jarvis-bundle-"));
  const config = defaultConfig(workspace);
  config.tools.enabled = true;
  const proofs: ContentFingerprint[] = [];
  try {
    await mkdir(path.join(workspace, "dir"), { recursive: true });
    await writeFile(path.join(workspace, "a.txt"), "alpha\n");
    await writeFile(path.join(workspace, "dir", "a.txt"), "other\n");
    const page = Array.from({ length: 80 }, (_, index) => `line ${index} ${"y".repeat(40)}`).join("\n");
    await writeFile(path.join(workspace, "b.txt"), page);
    await writeFile(path.join(workspace, "c.txt"), page);
    const tools = createHarnessMakerTools({
      config, projectRoot: workspace, signal: new AbortController().signal, readBundle: true,
      onFileEvidence: (_kind, file) => { proofs.push(file); },
      runSensors: async () => { throw new Error("sensors must not run"); },
    });
    const bundle = tools.find(({ definition }) => definition.name === "read_bundle");
    expect(bundle).toBeDefined();
    const mixed = await bundle!.execute({
      files: [
        { path: "a.txt" },
        { path: "a.txt", offset: 1, limit: 1 },
        { path: "dir/a.txt" },
        { path: "../outside.txt" },
      ],
    });
    expect(mixed.output).toContain("FILE a.txt");
    expect(mixed.output.split("FILE a.txt").length).toBeGreaterThan(2);
    expect(mixed.output).toContain("FILE dir/a.txt");
    expect(mixed.output.toLowerCase()).toContain("outside");
    const bounded = await bundle!.execute({
      files: [{ path: "b.txt" }, { path: "c.txt" }],
    });
    expect(bounded.output).toContain("FILE b.txt");
    expect(bounded.output).toContain("Omitted from the bundle: c.txt");
    expect(proofs.map((file) => path.basename(file.path))).toContain("a.txt");
    expect(proofs.some((file) => file.path.replace(/\\/g, "/").endsWith("/c.txt") || file.path.endsWith("\\c.txt"))).toBe(false);
    expect((await bundle!.execute({ files: [] })).ok).toBe(false);
    expect((await bundle!.execute({ files: Array.from({ length: 7 }, () => ({ path: "a.txt" })) })).ok).toBe(false);
  } finally {
    await rm(workspace, { recursive: true, force: true });
  }
});
