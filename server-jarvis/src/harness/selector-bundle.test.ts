import { expect, test } from "bun:test";
import { mkdir, mkdtemp, rm, writeFile } from "node:fs/promises";
import { tmpdir } from "node:os";
import path from "node:path";
import { defaultConfig } from "../config";
import { fingerprintBytes, type ContentFingerprint } from "../orchestration/content-fingerprint";
import { runChatHarnessSelector } from "./chat-selector";
import { runInklingMaker } from "./inkling-maker";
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
    expect(mixed.output.match(/^\[lines /gm)).toHaveLength(3);
    expect(mixed.output).toContain(`[lines 1-2 of 2 · sha ${fingerprintBytes("alpha\n", "a.txt").sha256.slice(0, 8)} · next offset none]`);
    expect(mixed.output).toContain(`[lines 1-1 of 2 · sha ${fingerprintBytes("alpha\n", "a.txt").sha256.slice(0, 8)} · next offset 2]`);
    expect(mixed.output.toLowerCase()).toContain("outside");
    expect(mixed.ranges?.map(({ path }) => path)).toEqual(["a.txt", "a.txt", "dir/a.txt"]);
    const bounded = await bundle!.execute({
      files: [{ path: "b.txt" }, { path: "c.txt" }],
    });
    expect(bounded.output).toContain("FILE b.txt");
    expect(bounded.output).toContain("Omitted from the bundle: c.txt");
    expect(bounded.ranges).toEqual([
      { path: "b.txt", from: 1, to: 80, sha256: fingerprintBytes(page, "b.txt").sha256 },
    ]);
    expect(proofs.map((file) => path.basename(file.path))).toContain("a.txt");
    expect(proofs.some((file) => file.path.replace(/\\/g, "/").endsWith("/c.txt") || file.path.endsWith("\\c.txt"))).toBe(false);
    expect((await bundle!.execute({ files: [] })).ok).toBe(false);
    expect((await bundle!.execute({ files: Array.from({ length: 7 }, () => ({ path: "a.txt" })) })).ok).toBe(false);
  } finally {
    await rm(workspace, { recursive: true, force: true });
  }
});

test("the selector records each bundled file range at its whole-file hash", async () => {
  const workspace = await mkdtemp(path.join(tmpdir(), "jarvis-bundle-ledger-"));
  const page = Array.from({ length: 200 }, (_, index) => `line ${index + 1}`).join("\n");
  const short = "alpha\nbeta";
  const config = defaultConfig(workspace);
  config.tools.enabled = true;
  let bundled = false;
  try {
    await writeFile(path.join(workspace, "paged.txt"), page);
    await writeFile(path.join(workspace, "short.txt"), short);
    const result = await runChatHarnessSelector({
      workspace, message: "Make a plan for paged.txt and short.txt", baseUrl: "http://127.0.0.1:1/v1", model: "fixture",
      deadlineAt: Date.now() + 600_000, signal: new AbortController().signal,
      flags: { checkpoints: false, readBundle: true },
      fetch: (async () => Response.json({ choices: [{ message: { content: JSON.stringify({
        choice: bundled ? "request_complete" : "planner",
      }) } }] })) as typeof fetch,
      runMaker: async (maker) => {
        const tools = createHarnessMakerTools({
          config, projectRoot: workspace, signal: maker.signal, read_only: maker.read_only,
          chat_authority: maker.chat_authority, readBundle: maker.readBundle, onFileEvidence: maker.onFileEvidence,
          runSensors: async () => { throw new Error("sensors must not run"); },
        });
        const actions = [
          { action: "tool_call", tool: "read_bundle", arguments: { files: [
            { path: "paged.txt", limit: 80 }, { path: "short.txt" },
          ] } },
          { action: "finish", summary: "Done D1: plan the update using both files." },
        ];
        const reply = await runInklingMaker({
          prompt: maker.briefValues?.task ?? "Plan the update",
          backend: { base_url: "http://127.0.0.1:1/v1", model: "fixture" },
          round: maker.round, signal: maker.signal, tools, recordEvent: () => {}, onActivity: maker.onActivity,
          request: async () => {
            const action = actions.shift();
            if (!action) throw new Error("Unexpected maker request");
            return Response.json({ choices: [{ finish_reason: "stop", message: { content: JSON.stringify(action) } }] });
          },
        });
        bundled = reply.ok;
        return reply;
      },
      sensors: async () => ({ counter_vector: {}, sensors: [] }),
    });

    expect(bundled).toBe(true);
    expect(result.ledger?.files).toHaveLength(2);
    for (const { name, body, lines, to } of [
      { name: "paged.txt", body: page, lines: 200, to: 80 },
      { name: "short.txt", body: short, lines: 2, to: 2 },
    ]) {
      const sha256 = fingerprintBytes(body, name).sha256;
      const file = result.ledger?.files.find(({ path: filePath }) => filePath === name);
      expect(file).toMatchObject({ sha256, lines });
      expect(file?.seen.map(({ from, to, sha256 }) => ({ from, to, sha256 }))).toEqual([{ from: 1, to, sha256 }]);
    }
  } finally {
    await rm(workspace, { recursive: true, force: true });
  }
});

test("the bundled server includes the worker and the wasm", async () => {
  const outputDir = await mkdtemp(path.join(tmpdir(), "jarvis-code-mode-bundle-"));
  try {
    const main = await Bun.build({
      entrypoints: [path.resolve(import.meta.dir, "../code-mode/sandbox.ts")],
      outdir: outputDir,
      target: "bun",
    });
    const worker = await Bun.build({
      entrypoints: [path.resolve(import.meta.dir, "../code-mode/sandbox-worker.ts")],
      outdir: outputDir,
      naming: { entry: "sandbox-worker.ts", asset: "[name].[ext]" },
      target: "bun",
    });

    expect(main.success).toBe(true);
    expect(worker.success).toBe(true);
    const serverEntry = main.outputs.find(({ path: outputPath }) => path.basename(outputPath) === "sandbox.js");
    expect(await serverEntry?.text()).toMatch(/new URL\(["']\.\/sandbox-worker\.ts["'],\s*import\.meta\.url\)/);
    expect(worker.outputs.map(({ path: outputPath }) => path.basename(outputPath))).toContain("quickjs.wasm");
    const workerEntry = worker.outputs.find(({ path: outputPath }) => path.basename(outputPath) === "sandbox-worker.ts");
    expect(await workerEntry?.text()).toMatch(/["']\.\/quickjs\.wasm["']/);
  } finally {
    await rm(outputDir, { recursive: true, force: true });
  }
});

test("Tauri ships the sandbox worker and wasm beside the server bundle", async () => {
  const config = await Bun.file(path.resolve(import.meta.dir, "../../../src-tauri/tauri.conf.json")).json();
  expect(config.bundle.resources).toMatchObject({
    "../server-jarvis/dist/index.js": "index.js",
    "../server-jarvis/dist/sandbox-worker.ts": "sandbox-worker.ts",
    "../server-jarvis/dist/quickjs.wasm": "quickjs.wasm",
  });
});
